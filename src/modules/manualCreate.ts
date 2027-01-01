/**
 * M04b · protected single-item manual creation, collection assignment,
 * duplicate-submission protection and same-session recoverable undo.
 *
 * Flow (write_item.manualCreate, strictly exclusive with legacy write_item):
 *   1. { action: "prepare", record: { libraryID?, itemType, fields?,
 *        creators?, tags?, collectionKeys? } }
 *      Server re-validates the record with the M04a preview/dedupe engine,
 *      re-resolves target library/collection identities and issues an opaque,
 *      single-use, expiring approval bound to the complete normalized record,
 *      target library/collections, dedupe evidence, session and expiry.
 *      Invalid records, unknown permissions, unverifiable/deleted/cross-library
 *      collections, incomplete/skipped dedupe, exact DOI hits (active OR trash),
 *      any weak candidate, or malformed candidate DOIs never receive approval.
 *   2. { action: "execute", approvalToken }
 *      No client replacement values are accepted. Under an in-memory mutex the
 *      approval is re-checked and the record/dedupe/target/permissions are
 *      recomputed before a single native transaction creates the item and its
 *      collection memberships. Persisted state is then read back through an
 *      independent native instance. Uncertain results are never auto-retried.
 *   3. { action: "undoPreview", operationId } -> verifies the complete
 *      post-create snapshot (content, ordered creators, tags, collections,
 *      children, relations, dirty state, identity, permissions) and issues a
 *      single-use undo token.
 *   4. { action: "undoExecute", undoToken } -> re-verifies inside a native
 *      transaction and only moves the created item to the trash (recoverable;
 *      never erases an item and never deletes the collection).
 *
 * Tokens and operations live only in this server instance (session) memory and
 * are lost on restart. Raw field values, creator names or candidate values are
 * never logged or placed in error messages.
 */

import { CreationCoordinator } from "./creationCoordinator";
import { isWriteEnabled } from "./toolAccess";
import {
  isPreviewImportError,
  previewImportDetailed,
} from "./previewImport";
import {
  createMetadataSnapshot,
  nativeMetadataSchema,
} from "./metadataPreview";
import type { MetadataSchema } from "./metadataPreview";
import {
  acquireDetachedNativeItem,
  cloneJson,
  defaultToken,
  digestString,
  readUnsavedState,
} from "./metadataWrite";

type Json = Record<string, any>;

export const MANUAL_CREATE_VERSION = 1;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_UNDO_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_UNDO_TOKEN_TTL_MS = 10 * 60 * 1000;

export type ManualCreateErrorCode = string;

export class ManualCreateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ManualCreateError";
    this.code = code;
  }
}

export function isManualCreateError(
  error: unknown,
): error is ManualCreateError {
  return error instanceof ManualCreateError;
}

function fail(code: string, message: string): ManualCreateError {
  return new ManualCreateError(code, message);
}

export function isPlainObject(value: unknown): value is Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

export function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

export function safeRead(object: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: object[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

export function safeWriteEnabled(): boolean {
  try {
    return isWriteEnabled() === true;
  } catch {
    return false;
  }
}

const RECORD_KEYS = new Set([
  "libraryID",
  "itemType",
  "fields",
  "creators",
  "tags",
  "collectionKeys",
]);

function validatePrepareRecord(raw: unknown): Json {
  if (Array.isArray(raw)) {
    throw fail("batch_not_supported", "Manual creation accepts exactly one record");
  }
  if (!isPlainObject(raw)) {
    throw fail("invalid_request", "manualCreate.record must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!RECORD_KEYS.has(key)) {
      throw fail(
        "invalid_request",
        "manualCreate.record contains an unsupported property",
      );
    }
  }
  if (raw.libraryID !== undefined && positiveInteger(raw.libraryID) === null) {
    throw fail("invalid_request", "manualCreate.record.libraryID is invalid");
  }
  if (raw.itemType === undefined || typeof raw.itemType !== "string" || raw.itemType.length === 0) {
    throw fail("invalid_request", "manualCreate.record.itemType is required");
  }
  if (raw.fields !== undefined && !isPlainObject(raw.fields)) {
    throw fail("invalid_request", "manualCreate.record.fields must be an object");
  }
  if (raw.creators !== undefined && !Array.isArray(raw.creators)) {
    throw fail("invalid_request", "manualCreate.record.creators must be an array");
  }
  if (raw.tags !== undefined && !Array.isArray(raw.tags)) {
    throw fail("invalid_request", "manualCreate.record.tags must be an array");
  }
  if (raw.collectionKeys !== undefined && !Array.isArray(raw.collectionKeys)) {
    throw fail("invalid_request", "manualCreate.record.collectionKeys must be an array");
  }
  return cloneJson(raw);
}

function requireTokenString(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f\s]/.test(value)
  ) {
    throw fail("invalid_request", field + " must be a non-empty opaque token string");
  }
  return value;
}

export type ManualCreateAction =
  | "prepare"
  | "execute"
  | "undoPreview"
  | "undoExecute";

export interface ParsedManualCreateRequest {
  action: ManualCreateAction;
  record?: Json;
  approvalToken?: string;
  operationId?: string;
  undoToken?: string;
}

const ACTION_KEYS: Record<ManualCreateAction, string[]> = {
  prepare: ["action", "record"],
  execute: ["action", "approvalToken"],
  undoPreview: ["action", "operationId"],
  undoExecute: ["action", "undoToken"],
};

/**
 * Strict structural validation before any object lookup. Unknown keys,
 * misspellings, mixed shapes and cross-action fields are rejected here.
 */
export function parseManualCreateEnvelope(
  raw: unknown,
): ParsedManualCreateRequest {
  if (!isPlainObject(raw)) {
    throw fail("invalid_request", "manualCreate must be an object");
  }
  const rawAction = raw.action;
  if (
    rawAction !== "prepare" &&
    rawAction !== "execute" &&
    rawAction !== "undoPreview" &&
    rawAction !== "undoExecute"
  ) {
    throw fail(
      "invalid_request",
      "manualCreate.action must be prepare, execute, undoPreview or undoExecute",
    );
  }
  const action = rawAction as ManualCreateAction;
  const allowed = ACTION_KEYS[action];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw fail(
        "invalid_request",
        "manualCreate." + action + " contains an unsupported property",
      );
    }
  }
  if (action === "prepare") {
    if (!hasOwn(raw, "record")) {
      throw fail("invalid_request", "manualCreate.prepare requires record");
    }
    return { action, record: validatePrepareRecord(raw.record) };
  }
  if (action === "execute") {
    return {
      action,
      approvalToken: requireTokenString(
        raw.approvalToken,
        "manualCreate.approvalToken",
      ),
    };
  }
  if (action === "undoPreview") {
    return {
      action,
      operationId: requireTokenString(
        raw.operationId,
        "manualCreate.operationId",
      ),
    };
  }
  return {
    action,
    undoToken: requireTokenString(raw.undoToken, "manualCreate.undoToken"),
  };
}

export function manualCreateEnvelopeFailureResult(error: unknown): Json {
  const code = isManualCreateError(error) ? error.code : "invalid_request";
  const message = isManualCreateError(error)
    ? error.message
    : "Protected manual create request is invalid";
  return {
    success: false,
    version: MANUAL_CREATE_VERSION,
    mode: "protected_manual_create",
    action: "manual_create",
    status: "rejected",
    executed: false,
    created: false,
    approvalIssued: false,
    error: { code, message },
  };
}

export interface ManualCreateServiceOptions {
  now?: () => number;
  token?: () => string;
  approvalTtlMs?: number;
  undoTtlMs?: number;
  undoTokenTtlMs?: number;
  coordinator?: CreationCoordinator;
}

export interface CollectionIdentity {
  key: string;
  id: number;
  libraryID: number;
}

export interface NormalizedPayload {
  libraryID: number;
  itemType: string;
  itemTypeID: number;
  fields: Json;
  fieldsList: Array<[string, string]>;
  creators: Json[];
  tags: string[];
  collectionKeys: string[];
  collections: CollectionIdentity[];
}

interface ApprovalRecord {
  token: string;
  stage: "issued" | "executing" | "consumed" | "expired";
  rawRecord: Json;
  libraryID: number;
  libraryType: string;
  normalized: NormalizedPayload;
  payloadDigest: string;
  bindingDigest: string;
  dedupeBindingDigest: string;
  createdAt: number;
  expiresAt: number;
  operationId: string | null;
  rejection: { code: string; message: string } | null;
}

interface CreatedOperation {
  operationId: string;
  status: "created" | "uncertain";
  itemID: number | null;
  itemKey: string | null;
  libraryID: number;
  libraryType: string;
  itemTypeID: number;
  itemType: string;
  payloadDigest: string;
  bindingDigest: string;
  collectionKeys: string[];
  collections: CollectionIdentity[];
  snapshot: Json | null;
  snapshotDigest: string | null;
  createdAt: number;
  expiresAt: number;
  undoState: "available" | "executing" | "undone" | "unverified";
}

interface UndoRecord {
  token: string;
  operationId: string;
  stage: "issued" | "executing" | "used";
  createdAt: number;
  expiresAt: number;
  snapshotDigest: string;
}

export const REQUIRED_READ_METHODS = [
  "getField",
  "getCreators",
  "getTags",
  "getCollections",
  "getNotes",
  "getAttachments",
  "getRelations",
  "isRegularItem",
  "hasChanged",
] as const;

function normalizeCreatorCanonical(creator: any): Json {
  const kind = creator && creator.kind === "organization" ? "organization" : "person";
  if (kind === "organization") {
    return {
      creatorType: String(creator?.creatorType ?? ""),
      kind,
      firstName: "",
      lastName: "",
      name: String(creator?.name ?? ""),
    };
  }
  return {
    creatorType: String(creator?.creatorType ?? ""),
    kind,
    firstName: String(creator?.firstName ?? ""),
    lastName: String(creator?.lastName ?? ""),
    name: "",
  };
}

function canonicalCreators(creators: any): Json[] {
  if (!Array.isArray(creators)) return [];
  return creators.map((creator) => normalizeCreatorCanonical(creator));
}

function canonicalFields(fields: Json): Array<[string, string]> {
  return Object.keys(fields || {})
    .sort()
    .map((name) => [name, String(fields[name])]);
}

export function computePayloadDigest(record: Json): string {
  return digestString(
    JSON.stringify({
      itemType: record.itemType,
      itemTypeID: record.itemTypeID,
      fields: canonicalFields(record.fields || {}),
      creators: canonicalCreators(record.creators),
      tags: Array.isArray(record.tags) ? [...record.tags] : [],
    }),
  );
}

export function computeDedupeBindingDigest(evidence: Json | null): string {
  if (!evidence) return "missing";
  return digestString(
    JSON.stringify({
      status: evidence.status,
      scanComplete: evidence.scanComplete,
      exactActiveCount: evidence.exactActiveCount,
      exactTrashedCount: evidence.exactTrashedCount,
      weakActiveCount: evidence.weakActiveCount,
      weakTrashedCount: evidence.weakTrashedCount,
      malformedCandidateDoiCount: evidence.malformedCandidateDoiCount,
      incompleteReasons: evidence.incompleteReasons,
      exactActiveDigest: evidence.exactActiveDigest,
      exactTrashedDigest: evidence.exactTrashedDigest,
      weakActiveDigest: evidence.weakActiveDigest,
      weakTrashedDigest: evidence.weakTrashedDigest,
    }),
  );
}

export function computeCollectionsDigest(collections: CollectionIdentity[]): string {
  const sorted = [...collections].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  return digestString(
    JSON.stringify(
      sorted.map((entry) => [entry.key, entry.id, entry.libraryID]),
    ),
  );
}

export function sameCollectionList(
  left: CollectionIdentity[],
  right: CollectionIdentity[],
): boolean {
  return computeCollectionsDigest(left) === computeCollectionsDigest(right);
}

export function inspectLibrarySync(libraryID: number): {
  libraryID: number;
  libraryType: string;
  deleted: boolean;
  editable: boolean;
  hasTrash: boolean;
} {
  const api = (Zotero as any)?.Libraries;
  if (!api || typeof api.get !== "function") {
    throw fail("library_unverifiable", "Target library could not be verified");
  }
  let library: any;
  try {
    library = api.get(libraryID);
  } catch {
    throw fail("library_unverifiable", "Target library could not be verified");
  }
  if (!library) {
    throw fail("library_not_found", "Target library was not found");
  }
  const identity = safeRead(library, "libraryID");
  if (!identity.ok || positiveInteger(identity.value) !== libraryID) {
    throw fail(
      "library_identity_mismatch",
      "Target library identity did not match the approval",
    );
  }
  const deletedRead = safeRead(library, "deleted");
  if (!deletedRead.ok) {
    throw fail("library_state_unverified", "Target library state could not be verified");
  }
  let deleted: boolean;
  if (deletedRead.value === undefined) deleted = false;
  else if (typeof deletedRead.value === "boolean") deleted = deletedRead.value;
  else {
    throw fail("library_state_unverified", "Target library state could not be verified");
  }
  if (deleted) {
    throw fail("library_deleted", "Target library is in the trash");
  }
  const typeRead = safeRead(library, "libraryType");
  if (!typeRead.ok || typeof typeRead.value !== "string" || typeRead.value.length === 0) {
    throw fail("library_type_unverified", "Target library type could not be verified");
  }
  if (typeRead.value === "feed") {
    throw fail("library_type_unsupported", "Feed libraries are not supported");
  }
  const editableRead = safeRead(library, "editable");
  if (!editableRead.ok || typeof editableRead.value !== "boolean") {
    throw fail("permission_unknown", "Target library permission is unknown");
  }
  if (editableRead.value !== true) {
    throw fail("permission_denied", "Target library is read-only for metadata");
  }
  const trashRead = safeRead(library, "hasTrash");
  if (!trashRead.ok || typeof trashRead.value !== "boolean") {
    throw fail(
      "library_trash_unavailable",
      "Target library trash capability could not be verified",
    );
  }
  if (trashRead.value !== true) {
    throw fail(
      "library_trash_unavailable",
      "Target library has no trash; protected creation requires recoverable undo",
    );
  }
  return {
    libraryID,
    libraryType: typeRead.value,
    deleted: false,
    editable: true,
    hasTrash: true,
  };
}

export async function resolveCollectionsFresh(
  libraryID: number,
  keys: string[],
): Promise<CollectionIdentity[]> {
  const result: CollectionIdentity[] = [];
  if (!Array.isArray(keys) || keys.length === 0) return result;
  const api = (Zotero as any)?.Collections;
  const lookup =
    api && typeof api.getByLibraryAndKeyAsync === "function"
      ? api.getByLibraryAndKeyAsync.bind(api)
      : null;
  if (!lookup) {
    throw fail("collection_lookup_unavailable", "Collections could not be verified");
  }
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "string" || seen.has(key)) {
      throw fail("collection_identity_mismatch", "Collection identities could not be confirmed");
    }
    seen.add(key);
    let collection: any;
    try {
      collection = await lookup(libraryID, key);
    } catch {
      throw fail("collection_unverifiable", "Collection could not be verified");
    }
    if (!collection) {
      throw fail("collection_not_found", "Target collection was not found");
    }
    const libRead = safeRead(collection, "libraryID");
    const keyRead = safeRead(collection, "key");
    const idRead = safeRead(collection, "id");
    const id = positiveInteger(idRead.ok ? idRead.value : null);
    if (
      libRead.value !== libraryID ||
      keyRead.value !== key ||
      id === null
    ) {
      throw fail(
        "collection_identity_mismatch",
        "Target collection identity did not match the approval",
      );
    }
    const delRead = safeRead(collection, "deleted");
    if (!delRead.ok || typeof delRead.value !== "boolean") {
      throw fail(
        "collection_state_unverified",
        "Target collection state could not be verified",
      );
    }
    if (delRead.value === true) {
      throw fail("collection_trashed", "Target collection is in the trash");
    }
    result.push({ key, id, libraryID });
  }
  return result;
}

export function assertCollectionsLiveSync(collections: CollectionIdentity[]): void {
  if (collections.length === 0) return;
  const api = (Zotero as any)?.Collections;
  if (!api || typeof api.get !== "function") {
    throw fail("collection_lookup_unavailable", "Collections could not be verified");
  }
  for (const expected of collections) {
    let collection: any;
    try {
      collection = api.get(expected.id);
    } catch {
      throw fail("collection_unverifiable", "Collection could not be verified");
    }
    if (!collection) {
      throw fail("collection_not_found", "Target collection was not found");
    }
    const idRead = safeRead(collection, "id");
    const keyRead = safeRead(collection, "key");
    const libRead = safeRead(collection, "libraryID");
    const delRead = safeRead(collection, "deleted");
    if (
      positiveInteger(idRead.value) !== expected.id ||
      keyRead.value !== expected.key ||
      libRead.value !== expected.libraryID
    ) {
      throw fail(
        "collection_identity_mismatch",
        "Target collection identity did not match the approval",
      );
    }
    if (delRead.value !== false) {
      throw fail(
        delRead.value === true ? "collection_trashed" : "collection_state_unverified",
        delRead.value === true
          ? "Target collection is in the trash"
          : "Target collection state could not be verified",
      );
    }
  }
}

function assertEnvironmentSync(approval: {
  libraryID: number;
  libraryType: string;
  normalized: NormalizedPayload;
}): void {
  if (!safeWriteEnabled()) {
    throw fail(
      "write_disabled",
      "Manager write operations are disabled",
    );
  }
  const env = inspectLibrarySync(approval.libraryID);
  if (env.libraryType !== approval.libraryType) {
    throw fail(
      "library_identity_mismatch",
      "Target library identity changed after approval",
    );
  }
  assertCollectionsLiveSync(approval.normalized.collections);
}

export function buildNormalizedPayload(
  result: Json,
  collections: CollectionIdentity[],
): NormalizedPayload {
  const record = result.record;
  const fields: Json = {};
  for (const [name, value] of Object.entries(record.fields || {})) {
    if (typeof value === "string") fields[name] = value;
  }
  const fieldsList = canonicalFields(fields);
  return {
    libraryID: result.target.libraryID,
    itemType: record.itemType,
    itemTypeID: record.itemTypeID,
    fields,
    fieldsList,
    creators: canonicalCreators(record.creators),
    tags: Array.isArray(record.tags) ? [...record.tags] : [],
    collectionKeys: Array.isArray(record.collectionKeys)
      ? [...record.collectionKeys]
      : [],
    collections,
  };
}

export function assessApproval(
  result: Json,
  evidence: Json | null,
): { blockers: Json[]; blockerCodes: string[]; risk: Json; eligible: boolean } {
  const blockers: Json[] = [];
  const add = (code: string) => {
    if (!blockers.some((entry) => entry.code === code)) blockers.push({ code });
  };
  if (Array.isArray(result.blockers)) {
    for (const entry of result.blockers) {
      if (entry && typeof entry === "object") {
        if (!blockers.some((b) => JSON.stringify(b) === JSON.stringify(entry))) {
          blockers.push(cloneJson(entry));
        }
      }
    }
  }
  if (result.record?.valid !== true) add("record_invalid");
  if (result.target?.valid !== true) add("target_invalid");
  if (result.target?.deleted !== false) add("library_deleted_or_unverified");
  if (result.target?.libraryType !== "user" && result.target?.libraryType !== "group") {
    add("library_type_unsupported");
  }
  if (result.permissions?.editable !== true) {
    add(
      result.permissions?.editable === false
        ? "library_read_only"
        : "library_permission_unknown",
    );
  }
  if (
    result.permissions?.managerWriteEnabled !== true ||
    result.writeGate?.enabled !== true
  ) {
    add("write_gate_disabled");
  }
  if (
    Array.isArray(result.collections) &&
    result.collections.some((entry: Json) => entry.valid !== true)
  ) {
    add("collection_invalid");
  }
  if (Array.isArray(result.missing?.required) && result.missing.required.length > 0) {
    add("record_invalid");
  }

  const dedupe = result.dedupe || {};
  if (dedupe.status === "skipped") add("dedupe_skipped");
  if (dedupe.status !== "complete" || dedupe.complete !== true) {
    add("dedupe_incomplete");
  }
  if (!evidence) add("dedupe_evidence_unavailable");
  const exactActiveTotal = dedupe.exact?.active?.totalCount;
  const exactTrashedTotal = dedupe.exact?.trashed?.totalCount;
  const weakActiveTotal = dedupe.weak?.active?.totalCount;
  const weakTrashedTotal = dedupe.weak?.trashed?.totalCount;
  const evidenceExactActive = evidence ? evidence.exactActiveCount : 0;
  const evidenceExactTrashed = evidence ? evidence.exactTrashedCount : 0;
  const evidenceWeakActive = evidence ? evidence.weakActiveCount : 0;
  const evidenceWeakTrashed = evidence ? evidence.weakTrashedCount : 0;
  if (evidenceExactActive > 0 || exactActiveTotal > 0) add("exact_doi_active");
  if (evidenceExactTrashed > 0 || exactTrashedTotal > 0) add("trashed_exact_doi");
  if (evidenceWeakActive > 0 || weakActiveTotal > 0) add("weak_title_candidates_present");
  if (evidenceWeakTrashed > 0 || weakTrashedTotal > 0) {
    add("trashed_weak_candidates_present");
  }
  if (
    (evidence && evidence.malformedCandidateDoiCount > 0) ||
    (typeof dedupe.malformedCandidateDoiCount === "number" &&
      dedupe.malformedCandidateDoiCount > 0)
  ) {
    add("malformed_candidate_doi_present");
  }
  if (evidence && evidence.scanComplete !== true) add("dedupe_incomplete");
  if (dedupe.risk?.level !== "none") add("dedupe_risk_not_clear");

  const blockerCodes = [...new Set(blockers.map((entry) => String(entry.code)))];
  const risk = {
    level: typeof dedupe.risk?.level === "string" ? dedupe.risk.level : "unknown",
    reasons: Array.isArray(dedupe.risk?.reasons) ? [...dedupe.risk.reasons] : [],
    approvalEligible: blockerCodes.length === 0,
    dedupeStatus: dedupe.status || "unknown",
    dedupeComplete: dedupe.complete === true,
    candidateTotal: dedupe.candidateTotal ?? null,
    scannedCount: dedupe.scannedCount ?? null,
    truncated: {
      exactActive: dedupe.exact?.active?.truncated === true,
      exactTrashed: dedupe.exact?.trashed?.truncated === true,
      weakActive: dedupe.weak?.active?.truncated === true,
      weakTrashed: dedupe.weak?.trashed?.truncated === true,
    },
    completeScanCounts: evidence
      ? {
          exactActive: evidence.exactActiveCount,
          exactTrashed: evidence.exactTrashedCount,
          weakActive: evidence.weakActiveCount,
          weakTrashed: evidence.weakTrashedCount,
          malformedCandidateDoi: evidence.malformedCandidateDoiCount,
        }
      : null,
    weakCandidatesMustBeResolved:
      evidenceWeakActive > 0 ||
      evidenceWeakTrashed > 0 ||
      (typeof weakActiveTotal === "number" && weakActiveTotal > 0) ||
      (typeof weakTrashedTotal === "number" && weakTrashedTotal > 0),
    exactDoiHitsMustBeResolved:
      evidenceExactActive > 0 ||
      evidenceExactTrashed > 0 ||
      (typeof exactActiveTotal === "number" && exactActiveTotal > 0) ||
      (typeof exactTrashedTotal === "number" && exactTrashedTotal > 0),
  };
  return { blockers, blockerCodes, risk, eligible: blockerCodes.length === 0 };
}

function positiveIntOrNull(value: unknown): number | null {
  return positiveInteger(value);
}

function readApplicableFieldNames(
  itemTypeID: number,
  schema: MetadataSchema,
): string[] {
  const fields = (Zotero as any)?.ItemFields;
  if (!fields || typeof fields.getItemTypeFields !== "function") {
    throw fail("field_schema_unavailable", "Item field schema could not be read");
  }
  let list: unknown;
  try {
    list = fields.getItemTypeFields(itemTypeID);
  } catch {
    throw fail("field_schema_unavailable", "Item field schema could not be read");
  }
  if (!Array.isArray(list)) {
    throw fail("field_schema_unavailable", "Item field schema could not be read");
  }
  const names: string[] = [];
  for (const entry of list) {
    const id = positiveInteger(entry);
    if (id === null) {
      throw fail("field_schema_unavailable", "Item field schema could not be read");
    }
    const name = schema.fieldName(id);
    if (!name) {
      throw fail("field_schema_unavailable", "Item field schema could not be read");
    }
    if (!names.includes(name)) names.push(name);
  }
  names.sort();
  return names;
}

function readStringList(item: any, method: string): number[] {
  if (typeof item[method] !== "function") {
    throw fail("read_back_mismatch", "Persisted item state could not be read");
  }
  let list: unknown;
  try {
    // include trashed children when supported
    list = item[method](true);
  } catch {
    throw fail("read_back_mismatch", "Persisted item state could not be read");
  }
  if (!Array.isArray(list)) {
    throw fail("read_back_mismatch", "Persisted item state could not be read");
  }
  const ids: number[] = [];
  for (const entry of list) {
    const id =
      typeof entry === "number"
        ? positiveInteger(entry)
        : positiveInteger(entry?.id);
    if (id === null) {
      throw fail("read_back_mismatch", "Persisted item state could not be read");
    }
    ids.push(id);
  }
  return ids.sort((a, b) => a - b);
}

function canonicalRelations(item: any): string {
  if (typeof item.getRelations !== "function") {
    throw fail("read_back_mismatch", "Persisted item relations could not be read");
  }
  let relations: any;
  try {
    relations = item.getRelations();
  } catch {
    throw fail("read_back_mismatch", "Persisted item relations could not be read");
  }
  if (!relations || typeof relations !== "object" || Array.isArray(relations)) {
    throw fail("read_back_mismatch", "Persisted item relations could not be read");
  }
  const out: Json = {};
  for (const predicate of Object.keys(relations).sort()) {
    const value = relations[predicate];
    const list = Array.isArray(value) ? value.map(String).sort() : null;
    if (!list) {
      throw fail("read_back_mismatch", "Persisted item relations could not be read");
    }
    if (list.length > 0) out[predicate] = list;
  }
  return JSON.stringify(out);
}

export function inspectPersistedItem(
  item: any,
  schema: MetadataSchema,
  options: { allowTrashed?: boolean } = {},
): Json {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw fail("read_back_mismatch", "Persisted item instance is unavailable");
  }
  for (const method of REQUIRED_READ_METHODS) {
    if (typeof item[method] !== "function") {
      throw fail("read_back_mismatch", "Persisted item instance is incomplete");
    }
  }
  const idRead = safeRead(item, "id");
  const keyRead = safeRead(item, "key");
  const libRead = safeRead(item, "libraryID");
  const typeRead = safeRead(item, "itemTypeID");
  const deletedRead = safeRead(item, "deleted");
  const parentRead = safeRead(item, "parentID");
  const id = positiveInteger(idRead.ok ? idRead.value : null);
  const libraryID = positiveInteger(libRead.ok ? libRead.value : null);
  const itemTypeID = positiveInteger(typeRead.ok ? typeRead.value : null);
  if (
    id === null ||
    typeof keyRead.value !== "string" ||
    keyRead.value.length === 0 ||
    libraryID === null ||
    itemTypeID === null
  ) {
    throw fail("read_back_mismatch", "Persisted item identity could not be read");
  }
  if (typeof deletedRead.value !== "boolean") {
    throw fail("read_back_mismatch", "Persisted item state could not be read");
  }
  if (deletedRead.value !== false && options.allowTrashed !== true) {
    throw fail("read_back_mismatch", "Persisted item is unexpectedly in the trash");
  }
  if (parentRead.ok && parentRead.value !== false && parentRead.value !== undefined) {
    throw fail("read_back_mismatch", "Persisted item unexpectedly has a parent");
  }
  let regular = false;
  try {
    regular = item.isRegularItem() === true;
  } catch {
    throw fail("read_back_mismatch", "Persisted item type could not be verified");
  }
  if (!regular) {
    throw fail("read_back_mismatch", "Persisted item is not a regular item");
  }
  let changed = true;
  try {
    changed = item.hasChanged();
  } catch {
    throw fail("read_back_mismatch", "Persisted item dirty state could not be read");
  }
  if (changed !== false) {
    throw fail("read_back_mismatch", "Freshly persisted item reports unsaved changes");
  }
  let snapshot: ReturnType<typeof createMetadataSnapshot>;
  try {
    snapshot = createMetadataSnapshot(item, schema, {
      requireCreators: true,
      strictFieldTypes: true,
    });
  } catch {
    throw fail("read_back_mismatch", "Persisted item metadata could not be read");
  }
  const fieldNames = readApplicableFieldNames(itemTypeID, schema);
  const fields = fieldNames.map((name) => [name, snapshot.readField(name)]);
  const creators = canonicalCreators(snapshot.creators);
  if (typeof item.getTags !== "function") {
    throw fail("read_back_mismatch", "Persisted item tags could not be read");
  }
  let rawTags: any;
  try {
    rawTags = item.getTags();
  } catch {
    throw fail("read_back_mismatch", "Persisted item tags could not be read");
  }
  if (!Array.isArray(rawTags)) {
    throw fail("read_back_mismatch", "Persisted item tags could not be read");
  }
  const tags: Array<[string, number]> = rawTags
    .map((entry: any): [string, number] => {
      if (entry === null || typeof entry !== "object" || typeof entry.tag !== "string") {
        throw fail("read_back_mismatch", "Persisted item tags could not be read");
      }
      const type = entry.type === undefined || entry.type === null ? 0 : Number(entry.type);
      if (type !== 0 && type !== 1) {
        throw fail("read_back_mismatch", "Persisted item tags could not be read");
      }
      return [entry.tag as string, type];
    })
    .sort((a: [string, number], b: [string, number]) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1],
    );
  if (typeof item.getCollections !== "function") {
    throw fail("read_back_mismatch", "Persisted item collections could not be read");
  }
  let rawCollections: any;
  try {
    rawCollections = item.getCollections();
  } catch {
    throw fail("read_back_mismatch", "Persisted item collections could not be read");
  }
  if (!Array.isArray(rawCollections)) {
    throw fail("read_back_mismatch", "Persisted item collections could not be read");
  }
  const collections = rawCollections.map((entry: any) => {
    const cid = positiveInteger(entry);
    if (cid === null) {
      throw fail("read_back_mismatch", "Persisted item collections could not be read");
    }
    return cid;
  }).sort((a: number, b: number) => a - b);
  const notes = readStringList(item, "getNotes");
  const attachments = readStringList(item, "getAttachments");
  const relations = canonicalRelations(item);
  const rawVersionRead = safeRead(item, "version");
  const version =
    rawVersionRead.ok &&
    typeof rawVersionRead.value === "number" &&
    Number.isSafeInteger(rawVersionRead.value) &&
    rawVersionRead.value >= 0
      ? rawVersionRead.value
      : null;
  const rawDateModified = safeRead(item, "dateModified").value;
  const rawDateAdded = safeRead(item, "dateAdded").value;
  const state: Json = {
    id,
    key: keyRead.value,
    libraryID,
    itemTypeID,
    itemType: snapshot.itemType,
    deleted: deletedRead.value === true,
    version,
    dateModified:
      typeof rawDateModified === "string" && rawDateModified.length > 0
        ? rawDateModified
        : null,
    dateAdded:
      typeof rawDateAdded === "string" && rawDateAdded.length > 0
        ? rawDateAdded
        : null,
    fields,
    creators,
    tags,
    collections,
    notes,
    attachments,
    relations,
  };
  // The trash flag and Zotero's trash timestamp update are tracked separately
  // so the same persisted-content digest can verify a created live item and
  // the same item after moving to trash. Same-second edits are still detected
  // through version, fields, creators, tags, collections, children and relations.
  const digestState: Json = { ...state };
  delete digestState.deleted;
  delete digestState.dateModified;
  const digest = digestString(JSON.stringify(digestState));
  return { state, digest };
}

export function inspectCreatedExpected(
  approval: { normalized: NormalizedPayload },
  schema: MetadataSchema,
): { expectedFields: Array<[string, string]>; expectedCreators: Json[]; expectedTags: any[]; expectedCollections: number[] } {
  const fieldNames = readApplicableFieldNames(
    approval.normalized.itemTypeID,
    schema,
  );
  const expectedFields: Array<[string, string]> = fieldNames.map((name): [string, string] => [
    name,
    hasOwn(approval.normalized.fields, name)
      ? approval.normalized.fields[name]
      : "",
  ]);
  const expectedCreators = canonicalCreators(approval.normalized.creators);
  const expectedTags: Array<[string, number]> = approval.normalized.tags
    .map((tag): [string, number] => [tag, 0])
    .sort((a: [string, number], b: [string, number]) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1],
    );
  const expectedCollections = approval.normalized.collections
    .map((entry) => entry.id)
    .sort((a, b) => a - b);
  return { expectedFields, expectedCreators, expectedTags, expectedCollections };
}

export function verifyCreatedState(
  approval: { normalized: NormalizedPayload; libraryID: number },
  inspected: Json,
  schema: MetadataSchema,
): { ok: boolean; reason: string | null } {
  const state = inspected.state;
  if (
    state.libraryID !== approval.libraryID ||
    state.itemTypeID !== approval.normalized.itemTypeID ||
    state.itemType !== approval.normalized.itemType
  ) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (state.deleted !== false) return { ok: false, reason: "item_in_trash" };
  if (state.notes.length > 0) return { ok: false, reason: "unexpected_notes" };
  if (state.attachments.length > 0) return { ok: false, reason: "unexpected_attachments" };
  if (state.relations !== "{}") return { ok: false, reason: "unexpected_relations" };
  const expected = inspectCreatedExpected(approval, schema);
  if (JSON.stringify(state.fields) !== JSON.stringify(expected.expectedFields)) {
    return { ok: false, reason: "fields_mismatch" };
  }
  if (JSON.stringify(state.creators) !== JSON.stringify(expected.expectedCreators)) {
    return { ok: false, reason: "creators_mismatch" };
  }
  if (JSON.stringify(state.tags) !== JSON.stringify(expected.expectedTags)) {
    return { ok: false, reason: "tags_mismatch" };
  }
  if (JSON.stringify(state.collections) !== JSON.stringify(expected.expectedCollections)) {
    return { ok: false, reason: "collections_mismatch" };
  }
  if (state.version === null || state.dateModified === null || state.dateAdded === null) {
    return { ok: false, reason: "metadata_state_incomplete" };
  }
  return { ok: true, reason: null };
}

function summarizeOperation(operation: CreatedOperation): Json {
  return {
    operationId: operation.operationId,
    status: operation.status,
    itemKey: operation.itemKey,
    itemID: operation.itemID,
    libraryID: operation.libraryID,
    undoAvailable:
      operation.status === "created" && operation.undoState === "available",
    undoState: operation.undoState,
  };
}

export class ManualCreateService {
  private readonly approvals = new Map<string, ApprovalRecord>();
  private readonly operations = new Map<string, CreatedOperation>();
  private readonly undoApprovals = new Map<string, UndoRecord>();
  private readonly coordinator: CreationCoordinator;
  private readonly now: () => number;
  private readonly tokenGenerator: () => string;
  private readonly approvalTtlMs: number;
  private readonly undoTtlMs: number;
  private readonly undoTokenTtlMs: number;

  constructor(options: ManualCreateServiceOptions = {}) {
    this.coordinator = options.coordinator || new CreationCoordinator();
    this.now = options.now || (() => Date.now());
    this.tokenGenerator = options.token || defaultToken;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.undoTtlMs = options.undoTtlMs ?? DEFAULT_UNDO_TTL_MS;
    this.undoTokenTtlMs = options.undoTokenTtlMs ?? DEFAULT_UNDO_TOKEN_TTL_MS;
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.coordinator.withLock(fn);
  }

  private nextToken(): string {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      let token: unknown;
      try {
        token = this.tokenGenerator();
      } catch {
        throw fail(
          "token_generation_unavailable",
          "A secure token could not be generated",
        );
      }
      if (
        typeof token !== "string" ||
        token.length === 0 ||
        token.length > 256 ||
        /[\u0000-\u001f\u007f\s]/.test(token)
      ) {
        throw fail(
          "token_generation_unavailable",
          "A secure token could not be generated",
        );
      }
      if (
        !this.approvals.has(token) &&
        !this.operations.has(token) &&
        !this.undoApprovals.has(token)
      ) {
        return token;
      }
    }
    throw fail(
      "token_generation_unavailable",
      "A unique token could not be generated",
    );
  }

  private buildPreparationView(
    result: Json,
    evidence: Json | null,
    collections: CollectionIdentity[] | null,
    assessment: ReturnType<typeof assessApproval>,
    env: ReturnType<typeof inspectLibrarySync> | null,
  ): Json {
    return {
      previewImportVersion: result.previewImportVersion,
      previewStatus: result.status,
      target: {
        ...cloneJson(result.target),
        hasTrash: env ? env.hasTrash : null,
        editableVerified: env ? env.editable : null,
      },
      collections: (result.collections || []).map((entry: Json, index: number) => ({
        ...cloneJson(entry),
        collectionID: collections && collections[index] ? collections[index].id : null,
      })),
      record: cloneJson(result.record),
      missing: cloneJson(result.missing),
      dedupe: cloneJson(result.dedupe),
      risk: assessment.risk,
      warnings: cloneJson(result.warnings),
      blockers: assessment.blockers,
      blockerCodes: assessment.blockerCodes,
      dedupeEvidenceDigest: evidence
        ? computeDedupeBindingDigest(evidence)
        : null,
    };
  }

  async prepare(rawRecord: unknown): Promise<Json> {
    const record = validatePrepareRecord(rawRecord);
    let detailed: { result: Json; dedupeEvidence: Json | null };
    try {
      detailed = await previewImportDetailed(record);
    } catch (error) {
      const code = isPreviewImportError(error)
        ? error.code
        : "preview_failed";
      return {
        success: false,
        version: MANUAL_CREATE_VERSION,
        mode: "protected_manual_create",
        action: "manual_create_prepare",
        status: "rejected",
        executed: false,
        created: false,
        prepared: false,
        approvalIssued: false,
        error: {
          code,
          message: "Manual creation preparation was rejected (" + code + ")",
        },
      };
    }
    const { result, dedupeEvidence } = detailed;
    const assessment = assessApproval(result, dedupeEvidence);

    let env: ReturnType<typeof inspectLibrarySync> | null = null;
    let collections: CollectionIdentity[] | null = null;
    let environmentError: ManualCreateError | null = null;
    try {
      env = inspectLibrarySync(result.target.libraryID);
      collections = await resolveCollectionsFresh(
        result.target.libraryID,
        result.record.collectionKeys || [],
      );
      // Re-read the library after the async collection lookups so a
      // permission/deletion change during the wait cannot reach approval.
      const after = inspectLibrarySync(result.target.libraryID);
      if (after.libraryType !== env.libraryType) {
        throw fail(
          "library_identity_mismatch",
          "Target library identity changed during preparation",
        );
      }
      env = after;
      if (!safeWriteEnabled()) {
        throw fail("write_gate_disabled", "Manager write operations are disabled");
      }
    } catch (error) {
      environmentError = isManualCreateError(error)
        ? error
        : fail("environment_unverifiable", "Target environment could not be verified");
    }

    const approvalBlockers: Json[] = [...assessment.blockers];
    const addBlocker = (code: string) => {
      if (!approvalBlockers.some((entry) => entry.code === code)) {
        approvalBlockers.push({ code });
      }
    };
    if (environmentError) addBlocker(environmentError.code);
    const blockerCodes = [...new Set(approvalBlockers.map((entry) => String(entry.code)))];
    const risk = { ...assessment.risk, approvalEligible: blockerCodes.length === 0 };
    const view = this.buildPreparationView(
      result,
      dedupeEvidence,
      collections,
      { ...assessment, blockers: approvalBlockers, blockerCodes, risk, eligible: blockerCodes.length === 0 },
      env,
    );

    if (blockerCodes.length > 0 || !env || !collections) {
      return {
        success: false,
        version: MANUAL_CREATE_VERSION,
        mode: "protected_manual_create",
        action: "manual_create_prepare",
        status: "blocked",
        executed: false,
        created: false,
        prepared: true,
        approvalIssued: false,
        ...view,
        approvalBlockers: approvalBlockers,
        error: {
          code: environmentError ? environmentError.code : "preparation_blocked",
          message:
            "Manual creation preparation is blocked; no approval was issued",
        },
      };
    }

    const normalized = buildNormalizedPayload(result, collections);
    const payloadDigest = computePayloadDigest(result.record);
    const dedupeBindingDigest = computeDedupeBindingDigest(dedupeEvidence);
    const registryKey = normalized.libraryID + ":" + payloadDigest;
    if (this.coordinator.getCreatedPayload(registryKey)) {
      const existingId = this.coordinator.getCreatedPayload(registryKey) as string;
      const existing = this.operations.get(existingId);
      return {
        success: false,
        version: MANUAL_CREATE_VERSION,
        mode: "protected_manual_create",
        action: "manual_create_prepare",
        status: "blocked",
        executed: false,
        created: false,
        prepared: true,
        approvalIssued: false,
        ...view,
        blockers: [...approvalBlockers, { code: "identical_content_already_created" }],
        blockerCodes: [...blockerCodes, "identical_content_already_created"],
        existingOperation: existing ? summarizeOperation(existing) : null,
        error: {
          code: "identical_content_already_created",
          message:
            "This server session already created an item with the same normalized content",
        },
      };
    }
    const bindingDigest = digestString(
      JSON.stringify({
        payloadDigest,
        libraryID: normalized.libraryID,
        libraryType: env.libraryType,
        collectionsDigest: computeCollectionsDigest(collections),
        collections: collections.map((c) => [c.key, c.id, c.libraryID]),
        dedupeBindingDigest,
      }),
    );

    let token: string;
    try {
      token = this.nextToken();
    } catch (error) {
      const code = isManualCreateError(error) ? error.code : "token_generation_unavailable";
      return {
        success: false,
        version: MANUAL_CREATE_VERSION,
        mode: "protected_manual_create",
        action: "manual_create_prepare",
        status: "failed",
        executed: false,
        created: false,
        prepared: true,
        approvalIssued: false,
        ...view,
        error: {
          code,
          message: "A secure approval token could not be generated",
        },
      };
    }
    const createdAt = this.now();
    const expiresAt = createdAt + this.approvalTtlMs;
    const approval: ApprovalRecord = {
      token,
      stage: "issued",
      rawRecord: cloneJson(record),
      libraryID: normalized.libraryID,
      libraryType: env.libraryType,
      normalized,
      payloadDigest,
      bindingDigest,
      dedupeBindingDigest,
      createdAt,
      expiresAt,
      operationId: null,
      rejection: null,
    };
    this.approvals.set(token, approval);
    return {
      success: true,
      version: MANUAL_CREATE_VERSION,
      mode: "protected_manual_create",
      action: "manual_create_prepare",
      status: "approval_issued",
      executed: false,
      created: false,
      prepared: true,
      approvalIssued: true,
      requiresConfirmation: true,
      sessionBound: true,
      sessionScope: "server_instance",
      approvalToken: token,
      issuedAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      payloadDigest,
      bindingDigest,
      dedupeBindingDigest,
      collectionsVerified: collections,
      ...view,
    };
  }

  private executeRejection(
    code: string,
    message: string,
    extra: Json = {},
  ): Json {
    return {
      success: false,
      version: MANUAL_CREATE_VERSION,
      mode: "protected_manual_create",
      action: "manual_create_execute",
      status: code === "approval_expired" ? "expired" : "rejected",
      executed: false,
      created: false,
      approvalConsumed: false,
      error: { code, message },
      ...extra,
    };
  }

  private alreadyUsedResult(record: ApprovalRecord, code?: string): Json {
    const existing =
      record.operationId && this.operations.has(record.operationId)
        ? this.operations.get(record.operationId) as CreatedOperation
        : null;
    const rejectionCode =
      code ||
      (record.stage === "expired"
        ? "approval_expired"
        : "approval_already_used");
    const message =
      rejectionCode === "approval_expired"
        ? "The manual create approval has expired"
        : "The manual create approval has already been used";
    return {
      success: false,
      version: MANUAL_CREATE_VERSION,
      mode: "protected_manual_create",
      action: "manual_create_execute",
      status: rejectionCode === "approval_expired" ? "expired" : "rejected",
      executed: false,
      created: false,
      approvalConsumed: true,
      error: {
        code: rejectionCode,
        message,
        ...(record.rejection && rejectionCode === "approval_already_used"
          ? { previousErrorCode: record.rejection.code }
          : {}),
      },
      existingOperation: existing ? summarizeOperation(existing) : null,
    };
  }

  private markConsumed(
    record: ApprovalRecord,
    code: string,
    message: string,
    operationId: string | null = null,
  ): void {
    record.stage = "consumed";
    record.rejection = { code, message };
    if (operationId !== null) record.operationId = operationId;
  }

  private async evaluateForExecute(record: ApprovalRecord): Promise<void> {
    let detailed: { result: Json; dedupeEvidence: Json | null };
    try {
      detailed = await previewImportDetailed(cloneJson(record.rawRecord));
    } catch (error) {
      const code = isPreviewImportError(error) ? error.code : "revalidation_failed";
      throw fail(
        "approval_revalidation_failed",
        "The approved record could not be revalidated (" + code + ")",
      );
    }
    const { result, dedupeEvidence } = detailed;
    const assessment = assessApproval(result, dedupeEvidence);
    if (!assessment.eligible) {
      const duplicateCodes = new Set([
        "exact_doi_active",
        "trashed_exact_doi",
        "weak_title_candidates_present",
        "trashed_weak_candidates_present",
        "malformed_candidate_doi_present",
        "dedupe_incomplete",
        "dedupe_skipped",
        "dedupe_evidence_unavailable",
        "dedupe_risk_not_clear",
      ]);
      const duplicate = assessment.blockerCodes.some((code) => duplicateCodes.has(code));
      if (duplicate) {
        throw fail(
          "duplicate_candidate_detected",
          "A duplicate candidate was found when re-checking immediately before saving",
        );
      }
      throw fail(
        "approval_revalidation_failed",
        "The approved record is no longer valid for creation",
      );
    }
    const env = inspectLibrarySync(record.libraryID);
    if (env.libraryType !== record.libraryType) {
      throw fail(
        "approval_conflict",
        "Target library identity changed after approval",
      );
    }
    const collections = await resolveCollectionsFresh(
      record.libraryID,
      result.record.collectionKeys || [],
    );
    const after = inspectLibrarySync(record.libraryID);
    if (after.libraryType !== env.libraryType) {
      throw fail(
        "approval_conflict",
        "Target library identity changed after approval",
      );
    }
    if (!safeWriteEnabled()) {
      throw fail("write_disabled", "Manager write operations are disabled");
    }
    if (result.target.libraryID !== record.libraryID) {
      throw fail("approval_conflict", "Target library changed after approval");
    }
    const freshPayload = computePayloadDigest(result.record);
    if (freshPayload !== record.payloadDigest) {
      throw fail(
        "approval_conflict",
        "The normalized record no longer matches the approval",
      );
    }
    if (!sameCollectionList(collections, record.normalized.collections)) {
      throw fail(
        "approval_conflict",
        "Target collection identities changed after approval",
      );
    }
    const freshDedupeDigest = computeDedupeBindingDigest(dedupeEvidence);
    if (freshDedupeDigest !== record.dedupeBindingDigest) {
      throw fail(
        "approval_conflict",
        "The duplicate scan no longer matches the approval",
      );
    }
    const registryKey = record.libraryID + ":" + record.payloadDigest;
    if (this.coordinator.getCreatedPayload(registryKey)) {
      const existingId = this.coordinator.getCreatedPayload(registryKey) as string;
      const existing = this.operations.get(existingId);
      throw Object.assign(
        fail(
          "duplicate_existing_creation",
          "This session already created an item with the same normalized content",
        ),
        { existingOperation: existing ? summarizeOperation(existing) : null },
      );
    }
  }

  private async readBackCreated(
    sharedItem: any,
    approval: ApprovalRecord,
    schema: MetadataSchema,
    options: { allowTrashed?: boolean } = {},
  ): Promise<{ ok: true; inspected: Json } | { ok: false; code: string }> {
    let work: any = null;
    try {
      work = await acquireDetachedNativeItem(sharedItem, REQUIRED_READ_METHODS);
    } catch {
      work = null;
    }
    if (!work) return { ok: false, code: "read_back_unavailable" };
    if (
      work.id !== sharedItem.id ||
      work.key !== sharedItem.key ||
      work.libraryID !== approval.libraryID
    ) {
      return { ok: false, code: "read_back_identity_mismatch" };
    }
    let inspected: Json;
    try {
      inspected = inspectPersistedItem(work, schema, options);
    } catch (error) {
      if (isManualCreateError(error)) {
        return { ok: false, code: error.code };
      }
      return { ok: false, code: "read_back_unreadable" };
    }
    return { ok: true, inspected };
  }

  private createUncertainOperation(
    record: ApprovalRecord,
    args: {
      itemKey: string | null;
      itemID: number | null;
      code: string;
    },
  ): CreatedOperation {
    const createdAt = this.now();
    const operationId = this.nextToken();
    const operation: CreatedOperation = {
      operationId,
      status: "uncertain",
      itemID: args.itemID,
      itemKey: args.itemKey,
      libraryID: record.libraryID,
      libraryType: record.libraryType,
      itemTypeID: record.normalized.itemTypeID,
      itemType: record.normalized.itemType,
      payloadDigest: record.payloadDigest,
      bindingDigest: record.bindingDigest,
      collectionKeys: [...record.normalized.collectionKeys],
      collections: record.normalized.collections.map((c) => ({ ...c })),
      snapshot: null,
      snapshotDigest: null,
      createdAt,
      expiresAt: createdAt + this.undoTtlMs,
      undoState: "unverified",
    };
    this.operations.set(operationId, operation);
    record.operationId = operationId;
    record.stage = "consumed";
    record.rejection = { code: args.code, message: "Creation result is uncertain" };
    return operation;
  }

  private uncertainResult(
    record: ApprovalRecord,
    operation: CreatedOperation,
    code: string,
  ): Json {
    return {
      success: false,
      version: MANUAL_CREATE_VERSION,
      mode: "protected_manual_create",
      action: "manual_create_execute",
      status: "uncertain",
      executed: null,
      created: null,
      approvalConsumed: true,
      operationId: operation.operationId,
      itemKey: operation.itemKey,
      itemID: operation.itemID,
      libraryID: record.libraryID,
      itemType: operation.itemType,
      payloadDigest: record.payloadDigest,
      bindingDigest: record.bindingDigest,
      readBackVerified: false,
      error: {
        code,
        message:
          "The creation outcome could not be verified; do not resubmit this approval",
      },
      operation: {
        operationId: operation.operationId,
        status: "uncertain",
        undoAvailable: false,
        undoState: operation.undoState,
      },
      verification: {
        method: "read_only_mcp_readback",
        itemKey: operation.itemKey,
        itemID: operation.itemID,
        libraryID: record.libraryID,
        collectionKeys: [...record.normalized.collectionKeys],
        contentDigest: record.payloadDigest,
        retryCreate: false,
        guidance:
          "Read the item with get_item_details (when itemKey is present) and the collection members with get_collection_items. Never resubmit the same approval token.",
      },
    };
  }

  async execute(args: { approvalToken: string }): Promise<Json> {
    const token = String(args.approvalToken);
    const record = this.approvals.get(token);
    if (!record) {
      return this.executeRejection(
        "unknown_approval",
        "Unknown manual create approval",
      );
    }
    if (record.stage === "consumed" || record.stage === "expired") {
      return this.alreadyUsedResult(record);
    }
    if (record.stage !== "issued") {
      return this.executeRejection(
        "approval_conflict",
        "The manual create approval is no longer active",
      );
    }
    if (this.now() > record.expiresAt) {
      record.stage = "expired";
      record.rejection = {
        code: "approval_expired",
        message: "The manual create approval has expired",
      };
      return this.alreadyUsedResult(record, "approval_expired");
    }
    return this.withLock(async () => {
      if (record.stage === "consumed" || record.stage === "expired") {
        return this.alreadyUsedResult(record);
      }
      if (record.stage !== "issued") {
        return this.executeRejection(
          "approval_conflict",
          "The manual create approval is no longer active",
        );
      }
      if (this.now() > record.expiresAt) {
        record.stage = "expired";
        record.rejection = {
          code: "approval_expired",
          message: "The manual create approval has expired",
        };
        return this.alreadyUsedResult(record, "approval_expired");
      }
      record.stage = "executing";
      return this.executeLocked(record);
    });
  }

  private async executeLocked(record: ApprovalRecord): Promise<Json> {
    const schema = nativeMetadataSchema();
    let item: any = null;
    let saveAttempted = false;
    let savedCandidateKey: string | null = null;
    let savedCandidateId: number | null = null;
    let failure: any = null;
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        if (record.stage !== "executing") {
          throw fail("approval_conflict", "The manual create approval is no longer active");
        }
        if (this.now() > record.expiresAt) {
          throw fail("approval_expired", "The manual create approval has expired");
        }
        if (!safeWriteEnabled()) {
          throw fail("write_disabled", "Manager write operations are disabled");
        }
        // Recompute record validity, dedupe and target collection identity
        // immediately before saving. All awaits happen before the final
        // synchronous environment check.
        await this.evaluateForExecute(record);
        assertEnvironmentSync(record);
        if (this.now() > record.expiresAt) {
          throw fail("approval_expired", "The manual create approval has expired");
        }
        if (record.stage !== "executing") {
          throw fail("approval_conflict", "The manual create approval is no longer active");
        }
        const ItemCtor = (Zotero as any)?.Item;
        if (typeof ItemCtor !== "function") {
          throw fail("item_creation_unavailable", "Native item creation is unavailable");
        }
        let work: any;
        try {
          work = new ItemCtor(record.normalized.itemType);
        } catch {
          throw fail("item_creation_failed", "Native item could not be constructed");
        }
        if (!work || typeof work !== "object") {
          throw fail("item_creation_failed", "Native item could not be constructed");
        }
        try {
          work.libraryID = record.libraryID;
        } catch {
          throw fail("item_creation_failed", "Native item library could not be set");
        }
        for (const [name, value] of record.normalized.fieldsList) {
          if (value === "") continue;
          try {
            work.setField(name, value);
          } catch {
            throw fail("field_write_failed", "A metadata field could not be applied");
          }
        }
        if (record.normalized.creators.length > 0) {
          const nativeCreators = record.normalized.creators.map((creator) =>
            creator.kind === "organization"
              ? { creatorType: creator.creatorType, name: creator.name }
              : {
                  creatorType: creator.creatorType,
                  firstName: creator.firstName,
                  lastName: creator.lastName,
                },
          );
          try {
            work.setCreators(nativeCreators, { strict: true });
          } catch {
            throw fail("creator_write_failed", "Creators could not be applied");
          }
        }
        for (const tag of record.normalized.tags) {
          try {
            work.addTag(tag, 0);
          } catch {
            throw fail("tag_write_failed", "Tags could not be applied");
          }
        }
        if (record.normalized.collections.length > 0) {
          try {
            work.setCollections(
              record.normalized.collections.map((entry) => entry.id),
            );
          } catch {
            throw fail(
              "collection_write_failed",
              "Collection membership could not be applied",
            );
          }
        }
        // No awaits between the final environment check and save() starting.
        saveAttempted = true;
        item = work;
        let saved: unknown;
        try {
          saved = await work.save();
        } catch {
          throw fail("save_failed", "The native save failed and was rolled back");
        }
        if (saved === false) {
          throw fail("save_not_applied", "The native save did not apply changes");
        }
        const idRead = safeRead(work, "id");
        const keyRead = safeRead(work, "key");
        const assignedId = positiveInteger(idRead.ok ? idRead.value : null);
        const assignedKey = keyRead.ok && typeof keyRead.value === "string" ? keyRead.value : null;
        if (assignedId === null || !assignedKey || assignedKey.length === 0) {
          throw fail("save_identity_missing", "The saved item identity could not be confirmed");
        }
        savedCandidateId = assignedId;
        savedCandidateKey = assignedKey;
      });
    } catch (error) {
      failure = error;
    }

    if (failure) {
      const manual = isManualCreateError(failure)
        ? failure
        : fail("internal_error", "Protected manual creation failed");
      // Nothing was attempted before save(): the transaction rolled back and
      // no item can exist.
      if (!saveAttempted) {
        this.markConsumed(record, manual.code, manual.message);
        const existingOperation =
          failure && typeof failure === "object" && (failure as any).existingOperation
            ? (failure as any).existingOperation
            : null;
        return this.executeRejection(manual.code, manual.message, {
          approvalConsumed: true,
          requiresNewPreparation: true,
          ...(existingOperation ? { existingOperation } : {}),
        });
      }
      // Save was attempted. Determine whether a persisted item exists without
      // creating or retrying anything.
      let persisted: any = null;
      let lookupFailed = false;
      try {
        if (savedCandidateKey) {
          const lookup = (Zotero as any)?.Items?.getByLibraryAndKeyAsync;
          if (typeof lookup === "function") {
            persisted = await lookup.call(
              Zotero.Items,
              record.libraryID,
              savedCandidateKey,
            );
          } else if (savedCandidateId !== null && typeof (Zotero as any)?.Items?.getAsync === "function") {
            persisted = await (Zotero as any).Items.getAsync(savedCandidateId);
          } else {
            lookupFailed = true;
          }
        }
      } catch {
        lookupFailed = true;
      }
      if (!persisted && !lookupFailed) {
        this.markConsumed(record, manual.code, manual.message);
        return this.executeRejection(manual.code, manual.message, {
          approvalConsumed: true,
          requiresNewPreparation: true,
          rollbackVerified: true,
        });
      }
      if (persisted && typeof persisted === "object" && savedCandidateKey && savedCandidateId !== null) {
        let inspected: Json;
        try {
          const work = await acquireDetachedNativeItem(persisted, REQUIRED_READ_METHODS);
          if (!work) throw fail("read_back_mismatch", "read back unavailable");
          inspected = inspectPersistedItem(work, schema);
        } catch {
          const operation = this.createUncertainOperation(record, {
            itemKey: savedCandidateKey,
            itemID: savedCandidateId,
            code: "save_outcome_uncertain",
          });
          return this.uncertainResult(record, operation, "save_outcome_uncertain");
        }
        const verdict = verifyCreatedState(record, inspected, schema);
        if (!verdict.ok) {
          const operation = this.createUncertainOperation(record, {
            itemKey: savedCandidateKey,
            itemID: savedCandidateId,
            code: "save_outcome_uncertain",
          });
          return this.uncertainResult(record, operation, "save_outcome_uncertain");
        }
        // The item is persisted and matches; continue through normal success
        // accounting below by constructing the operation as created.
        return this.completeCreated(record, persisted, pushedId(inspected), savedCandidateKey, inspected);
      }
      const operation = this.createUncertainOperation(record, {
        itemKey: savedCandidateKey,
        itemID: savedCandidateId,
        code: "save_outcome_uncertain",
      });
      return this.uncertainResult(record, operation, "save_outcome_uncertain");
    }

    if (!item || savedCandidateId === null || !savedCandidateKey) {
      const operation = this.createUncertainOperation(record, {
        itemKey: savedCandidateKey,
        itemID: savedCandidateId,
        code: "save_identity_missing",
      });
      return this.uncertainResult(record, operation, "save_identity_missing");
    }

    // Independent persisted read-back on a fresh native instance.
    const readBack = await this.readBackCreated(item, record, schema);
    if (!readBack.ok) {
      const code =
        readBack.code === "read_back_unavailable" ||
        readBack.code === "read_back_identity_mismatch" ||
        readBack.code === "read_back_unreadable"
          ? "read_back_failed"
          : "read_back_mismatch";
      const operation = this.createUncertainOperation(record, {
        itemKey: savedCandidateKey,
        itemID: savedCandidateId,
        code,
      });
      return this.uncertainResult(record, operation, code);
    }
    const verdict = verifyCreatedState(record, readBack.inspected, schema);
    if (!verdict.ok) {
      const operation = this.createUncertainOperation(record, {
        itemKey: savedCandidateKey,
        itemID: savedCandidateId,
        code: "read_back_mismatch",
      });
      const result = this.uncertainResult(record, operation, "read_back_mismatch");
      result.readBackMismatch = verdict.reason;
      return result;
    }
    return this.completeCreated(record, item, savedCandidateId, savedCandidateKey, readBack.inspected);
  }

  private completeCreated(
    record: ApprovalRecord,
    sharedItem: any,
    itemID: number,
    itemKey: string,
    inspected: Json,
  ): Json {
    const createdAt = this.now();
    const operationId = this.nextToken();
    const operation: CreatedOperation = {
      operationId,
      status: "created",
      itemID,
      itemKey,
      libraryID: record.libraryID,
      libraryType: record.libraryType,
      itemTypeID: record.normalized.itemTypeID,
      itemType: record.normalized.itemType,
      payloadDigest: record.payloadDigest,
      bindingDigest: record.bindingDigest,
      collectionKeys: [...record.normalized.collectionKeys],
      collections: record.normalized.collections.map((c) => ({ ...c })),
      snapshot: cloneJson(inspected.state),
      snapshotDigest: inspected.digest,
      createdAt,
      expiresAt: createdAt + this.undoTtlMs,
      undoState: "available",
    };
    this.operations.set(operationId, operation);
    this.coordinator.registerCreatedPayload(record.libraryID + ":" + record.payloadDigest, operationId);
    record.stage = "consumed";
    record.rejection = null;
    record.operationId = operationId;
    const state = inspected.state;
    const nonEmptyFields = state.fields.filter((entry: any[]) => entry[1] !== "").length;
    return {
      success: true,
      version: MANUAL_CREATE_VERSION,
      mode: "protected_manual_create",
      action: "manual_create_execute",
      status: "created",
      executed: true,
      created: true,
      approvalConsumed: true,
      operationId,
      itemKey,
      itemID,
      libraryID: record.libraryID,
      itemType: record.normalized.itemType,
      itemTypeID: record.normalized.itemTypeID,
      collectionKeys: [...record.normalized.collectionKeys],
      collections: record.normalized.collections.map((c) => ({ ...c })),
      payloadDigest: record.payloadDigest,
      bindingDigest: record.bindingDigest,
      independentReadBack: true,
      readBackVerified: true,
      persisted: {
        itemKey,
        itemID,
        libraryID: state.libraryID,
        itemType: state.itemType,
        itemTypeID: state.itemTypeID,
        deleted: state.deleted,
        version: state.version,
        dateAdded: state.dateAdded,
        dateModified: state.dateModified,
        nonEmptyFields,
        creatorsCount: state.creators.length,
        tagsCount: state.tags.length,
        collections: [...state.collections],
        collectionsCount: state.collections.length,
        notesCount: state.notes.length,
        attachmentsCount: state.attachments.length,
        relationsCount: 0,
        snapshotDigest: inspected.digest,
      },
      undo: {
        available: true,
        expiresAt: new Date(operation.expiresAt).toISOString(),
        requiresPreview: true,
      },
      operation: {
        operationId,
        status: "created",
        undoAvailable: true,
        undoState: "available",
        undoExpiresAt: new Date(operation.expiresAt).toISOString(),
      },
    };
  }

  private undoRejection(
    action: "manual_create_undo_preview" | "manual_create_undo_execute",
    code: string,
    message: string,
    extra: Json = {},
  ): Json {
    const expired = code === "undo_expired" || code === "approval_expired";
    const unavailable = code === "undo_unavailable" || code === "unknown_operation";
    return {
      success: false,
      version: MANUAL_CREATE_VERSION,
      mode: "protected_manual_create",
      action,
      status: expired
        ? "expired"
        : unavailable
          ? "undo_unavailable"
          : "rejected",
      executed: false,
      created: false,
      undoAvailable: false,
      error: { code, message },
      ...extra,
    };
  }

  private assertUndoExecutionActiveSync(
    token: string,
    undo: UndoRecord,
    operation: CreatedOperation,
  ): void {
    if (this.undoApprovals.get(token) !== undo) {
      throw fail("undo_conflict", "The manual undo token is no longer active");
    }
    if (this.operations.get(operation.operationId) !== operation) {
      throw fail("undo_conflict", "The manual undo operation is no longer active");
    }
    if (
      undo.stage !== "executing" ||
      operation.status !== "created" ||
      operation.undoState !== "executing"
    ) {
      throw fail("undo_conflict", "The manual undo operation is no longer active");
    }
    if (
      undo.operationId !== operation.operationId ||
      undo.snapshotDigest !== operation.snapshotDigest
    ) {
      throw fail("undo_conflict", "The manual undo binding no longer matches");
    }
    if (this.now() > undo.expiresAt || this.now() > operation.expiresAt) {
      throw fail("undo_expired", "The manual undo has expired");
    }
    if (!safeWriteEnabled()) {
      throw fail("write_disabled", "Manager write operations are disabled");
    }
  }

  private async verifyUndoState(
    operation: CreatedOperation,
    schema: MetadataSchema,
    expectDeleted: boolean,
  ): Promise<{ item: any; inspected: Json }> {
    if (!safeWriteEnabled()) {
      throw fail("write_disabled", "Manager write operations are disabled");
    }
    const lib = inspectLibrarySync(operation.libraryID);
    if (lib.libraryType !== operation.libraryType) {
      throw fail(
        "library_identity_mismatch",
        "Target library identity changed",
      );
    }
    assertCollectionsLiveSync(operation.collections);
    const ItemsApi = (Zotero as any)?.Items;
    if (
      !ItemsApi ||
      typeof ItemsApi.getByLibraryAndKeyAsync !== "function" ||
      !operation.itemKey
    ) {
      throw fail("undo_unavailable", "Created item could not be resolved");
    }
    let item: any;
    try {
      item = await ItemsApi.getByLibraryAndKeyAsync(
        operation.libraryID,
        operation.itemKey,
      );
    } catch {
      throw fail("undo_conflict", "Created item could not be resolved");
    }
    if (!item) {
      throw fail("undo_conflict", "Created item no longer exists");
    }
    const idRead = safeRead(item, "id");
    const keyRead = safeRead(item, "key");
    const libRead = safeRead(item, "libraryID");
    if (
      positiveInteger(idRead.value) !== operation.itemID ||
      keyRead.value !== operation.itemKey ||
      libRead.value !== operation.libraryID
    ) {
      throw fail("undo_conflict", "Created item identity no longer matches");
    }
    if (!expectDeleted) {
      if (readUnsavedState(item) !== "clean") {
        throw fail(
          "undo_conflict",
          "Created item has unsaved changes",
        );
      }
      const delRead = safeRead(item, "deleted");
      if (delRead.value !== false) {
        throw fail(
          delRead.value === true ? "undo_already_used" : "undo_conflict",
          delRead.value === true
            ? "The created item is already in the trash"
            : "Created item state could not be verified",
        );
      }
    }
    const work = await acquireDetachedNativeItem(item, REQUIRED_READ_METHODS);
    if (!work) {
      throw fail("undo_conflict", "Persisted item state could not be read back");
    }
    let inspected: Json;
    try {
      inspected = inspectPersistedItem(work, schema, {
        allowTrashed: expectDeleted,
      });
    } catch (error) {
      throw fail(
        "undo_conflict",
        "Persisted item state could not be verified",
      );
    }
    if (
      inspected.state.id !== operation.itemID ||
      inspected.state.key !== operation.itemKey ||
      inspected.state.libraryID !== operation.libraryID
    ) {
      throw fail("undo_conflict", "Persisted item identity no longer matches");
    }
    if (inspected.digest !== operation.snapshotDigest) {
      throw fail(
        "undo_conflict",
        expectDeleted
          ? "Persisted item state after trash did not match the creation snapshot"
          : "Created item was modified after creation",
      );
    }
    if (expectDeleted && inspected.state.deleted !== true) {
      throw fail("undo_conflict", "Created item was not moved to the trash");
    }
    if (!expectDeleted && inspected.state.deleted !== false) {
      throw fail("undo_already_used", "The created item is already in the trash");
    }
    // Shared cache must still be clean and match the persisted snapshot.
    if (readUnsavedState(item) !== "clean") {
      throw fail("undo_conflict", "Created item has unsaved changes");
    }
    // Fresh permission re-check after all async reads.
    inspectLibrarySync(operation.libraryID);
    assertCollectionsLiveSync(operation.collections);
    return { item, inspected };
  }

  async undoPreview(args: { operationId: string }): Promise<Json> {
    const operationId = String(args.operationId);
    const operation = this.operations.get(operationId);
    if (!operation) {
      return this.undoRejection(
        "manual_create_undo_preview",
        "undo_unavailable",
        "Unknown manual create operation",
      );
    }
    return this.withLock(async () => {
      const op = this.operations.get(operationId);
      if (!op) {
        return this.undoRejection(
          "manual_create_undo_preview",
          "undo_unavailable",
          "Unknown manual create operation",
        );
      }
      if (op.status !== "created") {
        return this.undoRejection(
          "manual_create_undo_preview",
          "undo_unavailable",
          "The creation outcome is uncertain and cannot be undone automatically",
          { operationId },
        );
      }
      if (op.undoState === "undone") {
        return this.undoRejection(
          "manual_create_undo_preview",
          "undo_already_used",
          "This manual create operation has already been undone",
          { operationId, undoAvailable: false },
        );
      }
      if (op.undoState !== "available") {
        return this.undoRejection(
          "manual_create_undo_preview",
          "undo_conflict",
          "The undo state for this operation is not available",
          { operationId },
        );
      }
      if (this.now() > op.expiresAt) {
        return this.undoRejection(
          "manual_create_undo_preview",
          "undo_expired",
          "The undo window for this manual create operation has expired",
          { operationId, undoAvailable: false },
        );
      }
      const schema = nativeMetadataSchema();
      let verified: { item: any; inspected: Json };
      try {
        verified = await this.verifyUndoState(op, schema, false);
      } catch (error) {
        const code = isManualCreateError(error) ? error.code : "undo_conflict";
        return this.undoRejection(
          "manual_create_undo_preview",
          code,
          isManualCreateError(error)
            ? error.message
            : "The creation could not be verified for undo",
          { operationId },
        );
      }
      if (this.now() > op.expiresAt) {
        return this.undoRejection(
          "manual_create_undo_preview",
          "undo_expired",
          "The undo window for this manual create operation has expired",
          { operationId, undoAvailable: false },
        );
      }
      let token: string;
      try {
        token = this.nextToken();
      } catch (error) {
        const code = isManualCreateError(error)
          ? error.code
          : "token_generation_unavailable";
        return this.undoRejection(
          "manual_create_undo_preview",
          code,
          "A secure undo token could not be generated",
          { operationId },
        );
      }
      const createdAt = this.now();
      const expiresAt = Math.min(
        createdAt + this.undoTokenTtlMs,
        op.expiresAt,
      );
      const undoRecord: UndoRecord = {
        token,
        operationId: op.operationId,
        stage: "issued",
        createdAt,
        expiresAt,
        snapshotDigest: op.snapshotDigest as string,
      };
      this.undoApprovals.set(token, undoRecord);
      return {
        success: true,
        version: MANUAL_CREATE_VERSION,
        mode: "protected_manual_create",
        action: "manual_create_undo_preview",
        status: "undo_ready",
        executed: false,
        created: false,
        undoAvailable: true,
        requiresConfirmation: true,
        sessionBound: true,
        operationId: op.operationId,
        undoToken: token,
        issuedAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        undoExpiresAt: new Date(op.expiresAt).toISOString(),
        itemKey: op.itemKey,
        itemID: op.itemID,
        libraryID: op.libraryID,
        itemType: op.itemType,
        collectionKeys: [...op.collectionKeys],
        snapshotDigest: op.snapshotDigest,
        verifiedSnapshotDigest: verified.inspected.digest,
        plan: {
          action: "move_item_to_trash",
          method: "native_trash",
          recoverable: true,
          permanent: false,
          itemKey: op.itemKey,
          itemID: op.itemID,
          libraryID: op.libraryID,
          collectionKeys: [...op.collectionKeys],
          collectionRetained: true,
          nativeMembershipRetained: true,
          visibleCollectionMemberAfterUndo: false,
          notes:
            "Only the created item is moved to the recoverable Zotero trash. The target collection is never deleted and no item is erased. Restore the item from the Zotero trash to recover it.",
        },
      };
    });
  }

  async undoExecute(args: { undoToken: string }): Promise<Json> {
    const token = String(args.undoToken);
    const undoRecord = this.undoApprovals.get(token);
    if (!undoRecord) {
      return this.undoRejection(
        "manual_create_undo_execute",
        "undo_unavailable",
        "Unknown manual undo token",
      );
    }
    if (undoRecord.stage === "used") {
      return this.undoRejection(
        "manual_create_undo_execute",
        "undo_already_used",
        "The manual undo token has already been used",
      );
    }
    if (undoRecord.stage !== "issued") {
      return this.undoRejection(
        "manual_create_undo_execute",
        "undo_conflict",
        "The manual undo token is no longer active",
      );
    }
    if (this.now() > undoRecord.expiresAt) {
      return this.undoRejection(
        "manual_create_undo_execute",
        "undo_expired",
        "The manual undo token has expired",
      );
    }
    return this.withLock(async () => {
      const undo = this.undoApprovals.get(token);
      if (!undo) {
        return this.undoRejection(
          "manual_create_undo_execute",
          "undo_unavailable",
          "Unknown manual undo token",
        );
      }
      if (undo.stage === "used") {
        return this.undoRejection(
          "manual_create_undo_execute",
          "undo_already_used",
          "The manual undo token has already been used",
        );
      }
      if (undo.stage !== "issued") {
        return this.undoRejection(
          "manual_create_undo_execute",
          "undo_conflict",
          "The manual undo token is no longer active",
        );
      }
      if (this.now() > undo.expiresAt) {
        return this.undoRejection(
          "manual_create_undo_execute",
          "undo_expired",
          "The manual undo token has expired",
        );
      }
      const op = this.operations.get(undo.operationId);
      if (!op || op.status !== "created") {
        return this.undoRejection(
          "manual_create_undo_execute",
          "undo_unavailable",
          "The manual create operation is not available for undo",
        );
      }
      if (op.undoState !== "available") {
        return this.undoRejection(
          "manual_create_undo_execute",
          op.undoState === "undone" ? "undo_already_used" : "undo_conflict",
          op.undoState === "undone"
            ? "This manual create operation has already been undone"
            : "The undo state for this operation is no longer available",
        );
      }
      if (this.now() > op.expiresAt) {
        undo.stage = "used";
        return this.undoRejection(
          "manual_create_undo_execute",
          "undo_expired",
          "The undo window for this manual create operation has expired",
        );
      }
      undo.stage = "executing";
      op.undoState = "executing";
      const schema = nativeMetadataSchema();
      let trashAttempted = false;
      let failure: any = null;
      let liveItem: any = null;
      try {
        // Preflight before opening the transaction.
        const preflight = await this.verifyUndoState(op, schema, false);
        liveItem = preflight.item;
        await (Zotero as any).DB.executeTransaction(async () => {
          if (undo.stage !== "executing" || op.undoState !== "executing") {
            throw fail("undo_conflict", "The undo operation is no longer active");
          }
          if (this.now() > undo.expiresAt || this.now() > op.expiresAt) {
            throw fail("undo_expired", "The manual undo has expired");
          }
          if (!safeWriteEnabled()) {
            throw fail("write_disabled", "Manager write operations are disabled");
          }
          // Re-verify complete persisted state inside the transaction.
          const current = await this.verifyUndoState(op, schema, false);
          // Final synchronous re-checks immediately before trash.
          const env = inspectLibrarySync(op.libraryID);
          if (env.libraryType !== op.libraryType) {
            throw fail("undo_conflict", "Target library identity changed");
          }
          assertCollectionsLiveSync(op.collections);
          const shared = current.item;
          if (readUnsavedState(shared) !== "clean") {
            throw fail("undo_conflict", "Created item has unsaved changes");
          }
          const sharedSnapshot = inspectPersistedItem(shared, schema);
          const delRead = safeRead(shared, "deleted");
          if (
            delRead.value !== false ||
            sharedSnapshot.digest !== op.snapshotDigest
          ) {
            throw fail(
              "undo_conflict",
              "Created item state changed before it could be moved to the trash",
            );
          }
          const ItemsApi = (Zotero as any)?.Items;
          if (!ItemsApi || typeof ItemsApi.trash !== "function") {
            throw fail(
              "undo_conflict",
              "Native recoverable trash operation is unavailable",
            );
          }
          // verifyUndoState is the final async wait. Re-check write gate,
          // token/operation state, binding and expiry synchronously here with
          // no await before the native trash call.
          this.assertUndoExecutionActiveSync(token, undo, op);
          trashAttempted = true;
          await ItemsApi.trash.call(ItemsApi, [shared.id]);
        });
      } catch (error) {
        failure = error;
      }

      if (!failure) {
        // Independent read-back of the trashed state; item must still exist.
        let inspected: Json | null = null;
        let readBackError: string | null = null;
        try {
          const ItemsApi = (Zotero as any)?.Items;
          let after: any = false;
          if (
            ItemsApi &&
            typeof ItemsApi.getByLibraryAndKeyAsync === "function" &&
            op.itemKey
          ) {
            after = await ItemsApi.getByLibraryAndKeyAsync(
              op.libraryID,
              op.itemKey,
            );
          }
          if (!after) {
            readBackError = "undo_readback_item_missing";
          } else {
            const work = await acquireDetachedNativeItem(after, REQUIRED_READ_METHODS);
            if (!work) {
              readBackError = "undo_readback_unavailable";
            } else {
              inspected = inspectPersistedItem(work, schema, {
                allowTrashed: true,
              });
            }
          }
        } catch {
          readBackError = "undo_readback_unavailable";
        }
        if (!inspected) {
          undo.stage = "used";
          op.undoState = "unverified";
          return {
            success: false,
            version: MANUAL_CREATE_VERSION,
            mode: "protected_manual_create",
            action: "manual_create_undo_execute",
            status: "uncertain",
            executed: null,
            created: null,
            undoAvailable: false,
            operationId: op.operationId,
            itemKey: op.itemKey,
            itemID: op.itemID,
            libraryID: op.libraryID,
            error: {
              code: readBackError || "undo_readback_unavailable",
              message:
                "The undo outcome could not be verified; do not resubmit this undo token",
            },
          };
        }
        if (
          inspected.state.deleted !== true ||
          inspected.digest !== op.snapshotDigest
        ) {
          undo.stage = "used";
          op.undoState = "unverified";
          return {
            success: false,
            version: MANUAL_CREATE_VERSION,
            mode: "protected_manual_create",
            action: "manual_create_undo_execute",
            status: "uncertain",
            executed: null,
            created: null,
            undoAvailable: false,
            operationId: op.operationId,
            error: {
              code: "undo_readback_mismatch",
              message:
                "The trashed item state did not match the creation snapshot",
            },
          };
        }
        let collectionStillLive = true;
        try {
          assertCollectionsLiveSync(op.collections);
        } catch {
          collectionStillLive = false;
        }
        undo.stage = "used";
        op.undoState = "undone";
        return {
          success: true,
          version: MANUAL_CREATE_VERSION,
          mode: "protected_manual_create",
          action: "manual_create_undo_execute",
          status: "undone",
          executed: true,
          created: false,
          trashed: true,
          permanent: false,
          recoverable: true,
          undoAvailable: false,
          operationId: op.operationId,
          itemKey: op.itemKey,
          itemID: op.itemID,
          libraryID: op.libraryID,
          itemType: op.itemType,
          collectionKeys: [...op.collectionKeys],
          collections: op.collections.map((c) => ({ ...c })),
          itemStillExists: true,
          itemDeleted: true,
          collectionStillExists: collectionStillLive,
          collectionDeleted: !collectionStillLive,
          nativeCollectionMembershipRetained: inspected.state.collections.includes(op.collections[0]?.id ?? -1) || op.collections.every((c) => inspected.state.collections.includes(c.id)),
          visibleCollectionMember: false,
          persisted: {
            itemKey: inspected.state.key,
            itemID: inspected.state.id,
            libraryID: inspected.state.libraryID,
            deleted: inspected.state.deleted,
            version: inspected.state.version,
            dateModified: inspected.state.dateModified,
            snapshotDigest: inspected.digest,
            collections: [...inspected.state.collections],
          },
          undo: {
            available: false,
            undoneAt: new Date(this.now()).toISOString(),
            trashedInZotero: true,
            erased: false,
          },
          plan: {
            action: "move_item_to_trash",
            method: "native_trash",
            recoverable: true,
            permanent: false,
            collectionRetained: collectionStillLive,
            nativeMembershipRetained: true,
            visibleCollectionMemberAfterUndo: false,
          },
        };
      }

      const manual = isManualCreateError(failure)
        ? failure
        : fail("undo_failed", "Protected manual undo failed");
      if (!trashAttempted) {
        // Transaction rolled back before trash; operation may be retried with
        // a new preview if still within the undo window. This token is spent.
        undo.stage = "used";
        op.undoState = "available";
        return this.undoRejection(
          "manual_create_undo_execute",
          manual.code,
          manual.message,
          {
            operationId: op.operationId,
            requiresNewUndoPreview: true,
          },
        );
      }
      // Trash was attempted. Verify whether the item is persisted as trashed.
      let after: any = false;
      let lookupFailed = false;
      try {
        const ItemsApi = (Zotero as any)?.Items;
        if (
          ItemsApi &&
          typeof ItemsApi.getByLibraryAndKeyAsync === "function" &&
          op.itemKey
        ) {
          after = await ItemsApi.getByLibraryAndKeyAsync(
            op.libraryID,
            op.itemKey,
          );
        } else {
          lookupFailed = true;
        }
      } catch {
        lookupFailed = true;
      }
      if (!lookupFailed && after && typeof after === "object") {
        let inspected: Json | null = null;
        try {
          const work = await acquireDetachedNativeItem(after, REQUIRED_READ_METHODS);
          if (work) {
            inspected = inspectPersistedItem(work, schema, {
              allowTrashed: true,
            });
          }
        } catch {
          inspected = null;
        }
        if (inspected && inspected.state.deleted === true && inspected.digest === op.snapshotDigest) {
          undo.stage = "used";
          op.undoState = "undone";
          return {
            success: true,
            version: MANUAL_CREATE_VERSION,
            mode: "protected_manual_create",
            action: "manual_create_undo_execute",
            status: "undone",
            executed: true,
            created: false,
            trashed: true,
            permanent: false,
            recoverable: true,
            undoAvailable: false,
            operationId: op.operationId,
            itemKey: op.itemKey,
            itemID: op.itemID,
            libraryID: op.libraryID,
            persisted: {
              itemKey: inspected.state.key,
              itemID: inspected.state.id,
              libraryID: inspected.state.libraryID,
              deleted: true,
              snapshotDigest: inspected.digest,
            },
          };
        }
        if (inspected && inspected.state.deleted === false && inspected.digest === op.snapshotDigest) {
          // Trash rolled back cleanly. Refresh the shared cache flag in case the
          // native trash attempt flipped it before the transaction rolled back;
          // only allow a new preview when the shared cache is clean and live.
          let cacheSynced = true;
          try {
            if (after && typeof after.reload === "function") {
              await after.reload(["primaryData"]);
            }
            if (
              safeRead(after, "deleted").value !== false ||
              readUnsavedState(after) !== "clean"
            ) {
              cacheSynced = false;
            }
          } catch {
            cacheSynced = false;
          }
          undo.stage = "used";
          op.undoState = cacheSynced ? "available" : "unverified";
          return this.undoRejection(
            "manual_create_undo_execute",
            manual.code,
            manual.message,
            {
              operationId: op.operationId,
              rollbackVerified: true,
              cacheSynchronized: cacheSynced,
              requiresNewUndoPreview: cacheSynced,
            },
          );
        }
      }
      if (!lookupFailed && !after) {
        // The item disappeared unexpectedly; treat as uncertain.
        undo.stage = "used";
        op.undoState = "unverified";
        return {
          success: false,
          version: MANUAL_CREATE_VERSION,
          mode: "protected_manual_create",
          action: "manual_create_undo_execute",
          status: "uncertain",
          executed: null,
          created: null,
          undoAvailable: false,
          operationId: op.operationId,
          error: {
            code: "undo_outcome_uncertain",
            message: "The undo outcome could not be verified",
          },
        };
      }
      undo.stage = "used";
      op.undoState = "unverified";
      return {
        success: false,
        version: MANUAL_CREATE_VERSION,
        mode: "protected_manual_create",
        action: "manual_create_undo_execute",
        status: "uncertain",
        executed: null,
        created: null,
        undoAvailable: false,
        operationId: op.operationId,
        error: {
          code: "undo_outcome_uncertain",
          message: "The undo outcome could not be verified",
        },
      };
    });
  }
}

function pushedId(inspected: Json): number {
  return positiveIntOrNull(inspected?.state?.id) as number;
}
