/**
 * M03c · protected single-item metadata write for the current item type.
 *
 * Protocol (all server-side state is in memory for this Zotero session only):
 *  1. get_item_details.metadataPreview + issueWriteApproval:true returns the
 *     unchanged M03a preview plus metadataWriteApproval with an opaque,
 *     expiring, single-use approval token bound to the exact target state and
 *     to the server-side recomputed plan. The client never sends a plan back.
 *  2. write_metadata.metadataWrite { action:"execute", approvalToken } checks
 *     the gate, library permission, target identity, unsaved cache changes,
 *     reloads the item from the database inside a transaction, compares a
 *     complete state digest, recomputes the same plan, validates every value
 *     before any setter, applies only planned changes in one transaction,
 *     reloads for an independent read-back and records a session operation.
 *  3. write_metadata.metadataWrite { action:"undoPreview", operationId }
 *     returns a read-only undo plan and an undo token only when the item still
 *     matches the verified post-write state.
 *  4. write_metadata.metadataWrite { action:"undoExecute", undoToken }
 *     restores only the recorded changed fields/creators in one transaction
 *     after re-checking the same post-write state, then verifies by reload.
 *
 * Raw field values and creator names never appear in responses, errors or
 * logs. Only schema field names, counts, hashes, booleans and stable codes do.
 */

import {
  buildMetadataPreviewPlan,
  createMetadataSnapshot,
  nativeMetadataSchema,
  parseMetadataPreviewRequest,
} from "./metadataPreview";
import type {
  MetadataPreviewPermissions,
  MetadataPreviewRequest,
  MetadataSchema,
  MetadataSnapshot,
  NormalizedCreator,
} from "./metadataPreview";
import { libraryPermissions } from "./objectLocator";
import { isWriteEnabled } from "./toolAccess";

type Json = Record<string, any>;

export const METADATA_WRITE_VERSION = 1;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_UNDO_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_UNDO_TOKEN_TTL_MS = 10 * 60 * 1000;

export type MetadataWriteAction = "execute" | "undoPreview" | "undoExecute";

export type MetadataWriteErrorCode =
  | "invalid_request"
  | "legacy_fields_not_allowed"
  | "unknown_approval"
  | "approval_expired"
  | "approval_already_used"
  | "approval_conflict"
  | "item_changed"
  | "unsaved_changes"
  | "unknown_operation"
  | "undo_expired"
  | "undo_already_used"
  | "undo_conflict"
  | "value_not_stable"
  | "whitespace_only_value"
  | "date_rule_unverified"
  | "field_normalization_unverified"
  | "write_failed"
  | "write_state_uncertain"
  | "read_back_mismatch"
  | "token_generation_unavailable"
  | "preview_plan_mismatch"
  | "internal_error";

export class MetadataWriteError extends Error {
  readonly code: MetadataWriteErrorCode;
  readonly safe = true;

  constructor(code: MetadataWriteErrorCode, message: string) {
    super(message);
    this.name = "MetadataWriteError";
    this.code = code;
  }
}

export function isMetadataWriteError(error: unknown): error is MetadataWriteError {
  return error instanceof MetadataWriteError;
}

function invalid(code: MetadataWriteErrorCode, message: string): MetadataWriteError {
  return new MetadataWriteError(code, message);
}

export interface ParsedMetadataWriteRequest {
  action: MetadataWriteAction;
  approvalToken?: string;
  operationId?: string;
  undoToken?: string;
}

export interface MetadataWriteServiceOptions {
  now?: () => number;
  token?: () => string;
  approvalTtlMs?: number;
  undoTtlMs?: number;
  undoTokenTtlMs?: number;
}

const TOP_LEVEL_KEYS = new Set([
  "itemKey",
  "itemID",
  "libraryID",
  "libraryRef",
  "metadataWrite",
]);
const WRITE_REQUEST_KEYS = new Set([
  "action",
  "approvalToken",
  "operationId",
  "undoToken",
]);

export function isPlainObject(value: unknown): value is Json {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

export function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function requireTokenString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw invalid("invalid_request", label + " is required and must be a non-empty string");
  }
  return value;
}

/**
 * Structural validation for the protected write envelope. It runs before any
 * locator resolution or item lookup and never falls back to the legacy write
 * path: legacy fields/creators cannot be combined with metadataWrite.
 */
export function parseProtectedWriteEnvelope(input: unknown): ParsedMetadataWriteRequest {
  if (!isPlainObject(input)) {
    throw invalid("invalid_request", "Protected metadata write request is invalid");
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      if (key === "fields" || key === "creators") {
        throw invalid(
          "legacy_fields_not_allowed",
          "Protected metadata write cannot include legacy fields or creators",
        );
      }
      throw invalid("invalid_request", "Protected metadata write has unsupported properties");
    }
  }
  return parseMetadataWriteRequest(input.metadataWrite);
}

export function parseMetadataWriteRequest(raw: unknown): ParsedMetadataWriteRequest {
  if (!isPlainObject(raw)) {
    throw invalid("invalid_request", "metadataWrite must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!WRITE_REQUEST_KEYS.has(key)) {
      throw invalid("invalid_request", "metadataWrite has unsupported properties");
    }
  }
  const action = raw.action;
  if (
    action !== "execute" &&
    action !== "undoPreview" &&
    action !== "undoExecute"
  ) {
    throw invalid(
      "invalid_request",
      "metadataWrite.action must be execute, undoPreview or undoExecute",
    );
  }
  if (action === "execute") {
    if (raw.operationId !== undefined || raw.undoToken !== undefined) {
      throw invalid("invalid_request", "metadataWrite.execute accepts only approvalToken");
    }
    return {
      action,
      approvalToken: requireTokenString(raw.approvalToken, "metadataWrite.approvalToken"),
    };
  }
  if (action === "undoPreview") {
    if (raw.approvalToken !== undefined || raw.undoToken !== undefined) {
      throw invalid("invalid_request", "metadataWrite.undoPreview accepts only operationId");
    }
    return {
      action,
      operationId: requireTokenString(raw.operationId, "metadataWrite.operationId"),
    };
  }
  if (raw.approvalToken !== undefined || raw.operationId !== undefined) {
    throw invalid("invalid_request", "metadataWrite.undoExecute accepts only undoToken");
  }
  return {
    action,
    undoToken: requireTokenString(raw.undoToken, "metadataWrite.undoToken"),
  };
}

export function defaultToken(): string {
  const cryptoApi = (globalThis as any)?.crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    const bytes = new Uint8Array(24);
    cryptoApi.getRandomValues(bytes);
    let out = "";
    for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
    return out;
  }
  const utilities = (Zotero as any)?.Utilities;
  if (utilities && typeof utilities.randomString === "function") {
    const value = utilities.randomString(48);
    if (typeof value === "string" && value.length >= 32) return value;
  }
  throw invalid("token_generation_unavailable", "A secure approval token could not be generated");
}

/** Deterministic non-cryptographic digest for internal state/plan binding. */
export function digestString(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
    b = ((b << 13) | (b >>> 19)) >>> 0;
  }
  return (
    a.toString(16).padStart(8, "0") +
    b.toString(16).padStart(8, "0") +
    ((a ^ b) >>> 0).toString(16).padStart(8, "0")
  );
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

interface TargetState {
  itemID: number;
  libraryID: number;
  itemKey: string;
  itemType: string;
  itemTypeID: number;
  version: number | null;
  dateModified: string | null;
  fields: Array<[string, string]>;
  creators: NormalizedCreator[];
  tags: unknown;
  collections: unknown;
  digest: string;
}

interface InspectedTarget {
  item: any;
  schema: MetadataSchema;
  snapshot: MetadataSnapshot;
  state: TargetState;
}

interface ApprovalRecord {
  token: string;
  request: MetadataPreviewRequest;
  target: {
    itemKey: string;
    libraryID: number;
    itemID: number;
    itemType: string;
    itemTypeID: number;
  };
  state: TargetState;
  planDigest: string;
  changedFields: string[];
  creatorsChanged: boolean;
  createdAt: number;
  expiresAt: number;
  stage:
    | "issued"
    | "executing"
    | "consumed"
    | "rejected"
    | "conflict"
    | "expired"
    | "failed"
    | "unverified"
    | "uncertain";
}

interface FieldChange {
  field: string;
  fieldID: number;
  before: string;
  after: string;
}

interface OperationRecord {
  operationId: string;
  target: {
    itemKey: string;
    libraryID: number;
    itemID: number;
    itemType: string;
    itemTypeID: number;
  };
  beforeState: TargetState;
  afterState: TargetState;
  fieldChanges: FieldChange[];
  creatorsChanged: boolean;
  beforeCreators: NormalizedCreator[];
  afterCreators: NormalizedCreator[];
  createdAt: number;
  expiresAt: number;
  undoState: "available" | "executing" | "undone" | "unverified";
}

interface UndoApprovalRecord {
  token: string;
  operationId: string;
  afterStateDigest: string;
  changedFields: string[];
  restoresCreators: boolean;
  createdAt: number;
  expiresAt: number;
  stage: "issued" | "executing" | "consumed";
}

function normalizeRequest(raw: MetadataPreviewRequest): MetadataPreviewRequest {
  return {
    fields: raw.fields === null ? null : cloneJson(raw.fields),
    creators: raw.creators === null ? null : cloneJson(raw.creators),
    onlyFillEmpty: raw.onlyFillEmpty === true,
    protectedFields: [...raw.protectedFields],
    protectedCreators: raw.protectedCreators === true,
  };
}

export function creatorCanonical(creator: NormalizedCreator): unknown[] {
  return [
    creator.creatorTypeID,
    creator.kind,
    creator.firstName || "",
    creator.lastName || "",
    creator.name || "",
  ];
}

export function creatorsCanonical(creators: NormalizedCreator[]): unknown[][] {
  return creators.map(creatorCanonical);
}

export interface CreatorResidueReconciliation {
  merged: NormalizedCreator[];
  ownResidue: boolean;
  changed: boolean;
  ambiguous: boolean;
}

interface CreatorResidueRestoreResult {
  untrusted: boolean;
  failed: boolean;
  restored: boolean;
  merged: NormalizedCreator[] | null;
  hasExternalCreators: boolean;
}

// Zotero 10.0.10 Item.prototype.setCreators truncates the tail first and then
// assigns each slot in order, so a throw can leave a partial list in the shared
// cache. Ownership is decided from the exact intermediate state captured in the
// synchronous catch right after the throw, not from whether a final value
// happens to equal the requested creator:
//   - failureState[i] !== before[i]: our setter wrote slot i (owned mutation).
//   - failureState[i] === before[i]: our setter never wrote slot i, so any
//     later value at that slot (even equal to the request) is external.
//   - failureState shorter than before: our setter truncated the tail; a later
//     re-added slot is external.
// At recovery time a slot still equal to failureState is still our residue and
// is reverted; a slot changed after the failure is an external edit to keep.
export function reconcileCreatorResidue(
  current: NormalizedCreator[],
  before: NormalizedCreator[],
  failureState: NormalizedCreator[] | null,
): CreatorResidueReconciliation {
  if (!failureState) {
    return { merged: current, ownResidue: false, changed: false, ambiguous: true };
  }
  const canon = (creator: NormalizedCreator) => JSON.stringify(creatorCanonical(creator));
  const length = Math.max(current.length, before.length, failureState.length);
  const merged: NormalizedCreator[] = [];
  let ownResidue = false;
  let changed = false;
  for (let i = 0; i < length; i += 1) {
    const cur = i < current.length ? current[i] : null;
    const pre = i < before.length ? before[i] : null;
    const fail = i < failureState.length ? failureState[i] : null;
    if (fail) {
      if (pre) {
        if (canon(fail) === canon(pre)) {
          // Slot untouched by the failed call: keep whatever is there now.
          if (cur) merged.push(cur);
        } else if (cur && canon(cur) === canon(fail)) {
          // Still the exact residue our failed call left behind: revert it.
          ownResidue = true;
          changed = true;
          merged.push(pre);
        } else if (cur) {
          // The slot our call modified was overwritten externally afterwards.
          merged.push(cur);
        }
        // cur absent: an external removal after our failure; preserve absence.
      } else if (cur && canon(cur) === canon(fail)) {
        // The failed call appended this creator; drop our own residue.
        ownResidue = true;
        changed = true;
      } else if (cur) {
        // A later entry appeared where our call had appended: external edit.
        merged.push(cur);
      }
    } else if (pre) {
      // The failed call truncated this trailing slot synchronously. Restore it
      // only when nothing has appeared there since; a later entry is external.
      ownResidue = true;
      if (cur) {
        merged.push(cur);
      } else {
        changed = true;
        merged.push(pre);
      }
    } else if (cur) {
      // External append beyond both the baseline and the failed state.
      merged.push(cur);
    }
  }
  return { merged, ownResidue, changed, ambiguous: false };
}

function cacheMatchesPlan(
  item: any,
  schema: MetadataSchema,
  state: TargetState,
  changes: Array<{ field: string; fieldID?: number; result: string }>,
  creatorsChange: boolean,
  requestedCreators: NormalizedCreator[],
): boolean {
  try {
    const snapshot = createMetadataSnapshot(item, schema, {
      requireCreators: true,
      strictFieldTypes: true,
    });
    if (
      snapshot.itemKey !== state.itemKey ||
      snapshot.libraryID !== state.libraryID ||
      snapshot.itemTypeID !== state.itemTypeID
    ) {
      return false;
    }
    const changeMap = new Map(changes.map((change) => [change.field, change.result]));
    for (const [name, beforeValue] of state.fields) {
      const expected = changeMap.has(name) ? (changeMap.get(name) as string) : beforeValue;
      if (snapshot.readField(name) !== expected) return false;
    }
    const expectedCreators = creatorsChange ? requestedCreators : state.creators;
    if (
      JSON.stringify(creatorsCanonical(snapshot.creators)) !==
      JSON.stringify(creatorsCanonical(expectedCreators))
    ) {
      return false;
    }
    const tags = requiredList(item, "getTags").sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    );
    const collections = requiredList(item, "getCollections").sort(
      (a, b) => Number(a) - Number(b),
    );
    if (
      JSON.stringify(tags) !== JSON.stringify(state.tags) ||
      JSON.stringify(collections) !== JSON.stringify(state.collections)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function stateMatchesPlan(
  state: TargetState,
  baseline: TargetState,
  changes: Array<{ field: string; result: string }>,
  creatorsChange: boolean,
  requestedCreators: NormalizedCreator[],
): boolean {
  if (
    state.itemKey !== baseline.itemKey ||
    state.libraryID !== baseline.libraryID ||
    state.itemID !== baseline.itemID ||
    state.itemTypeID !== baseline.itemTypeID
  ) {
    return false;
  }
  if (state.fields.length !== baseline.fields.length) return false;
  const changeMap = new Map(changes.map((change) => [change.field, change.result]));
  for (const [name, beforeValue] of baseline.fields) {
    const expected = changeMap.has(name) ? (changeMap.get(name) as string) : beforeValue;
    let found = false;
    for (const [stateName, stateValue] of state.fields) {
      if (stateName === name) {
        found = true;
        if (stateValue !== expected) return false;
        break;
      }
    }
    if (!found) return false;
  }
  const expectedCreators = creatorsChange ? requestedCreators : baseline.creators;
  if (
    JSON.stringify(creatorsCanonical(state.creators)) !==
    JSON.stringify(creatorsCanonical(expectedCreators))
  ) {
    return false;
  }
  if (JSON.stringify(state.tags) !== JSON.stringify(baseline.tags)) return false;
  if (JSON.stringify(state.collections) !== JSON.stringify(baseline.collections)) return false;
  return true;
}

function requiredList(item: any, method: string): unknown[] {
  if (!item || typeof item[method] !== "function") {
    throw invalid("read_back_mismatch", "Target item state could not be read");
  }
  let value: unknown;
  try {
    value = item[method]();
  } catch {
    throw invalid("read_back_mismatch", "Target item state could not be read");
  }
  if (!Array.isArray(value)) {
    throw invalid("read_back_mismatch", "Target item state could not be read");
  }
  try {
    return cloneJson(value) as unknown[];
  } catch {
    throw invalid("read_back_mismatch", "Target item state could not be read");
  }
}

export type UnsavedState = "clean" | "dirty" | "unknown";

interface FailureRecovery {
  known: boolean;
  dbDigest: string | null;
  matchesCommitted: boolean;
  untrusted: boolean;
  preservedExternal: boolean;
}

interface ExternalFieldDiff {
  name: string;
  value: string;
}

interface ExternalCacheDiff {
  fields: ExternalFieldDiff[];
  creators: NormalizedCreator[] | null;
  tags: unknown[] | null;
  collections: unknown[] | null;
}

const UNKNOWN_RECOVERY: FailureRecovery = {
  known: false,
  dbDigest: null,
  matchesCommitted: false,
  untrusted: false,
  preservedExternal: false,
};

export function readUnsavedState(item: any): UnsavedState {
  if (!item || typeof item.hasChanged !== "function") return "unknown";
  let changed: unknown;
  try {
    changed = item.hasChanged();
  } catch {
    return "unknown";
  }
  if (changed === false) return "clean";
  if (changed === true) return "dirty";
  return "unknown";
}

export function assertNoUnsavedChanges(item: any): void {
  const state = readUnsavedState(item);
  if (state === "dirty") {
    throw invalid("unsaved_changes", "Target item has unsaved changes");
  }
  if (state === "unknown") {
    throw invalid("unsaved_changes", "Target item unsaved state could not be confirmed");
  }
}

export function assertLiveRegularItem(item: any): void {
  let deleted: unknown;
  let readable = true;
  try {
    deleted = item.deleted;
  } catch {
    readable = false;
  }
  if (!readable || deleted !== false) {
    throw invalid("approval_conflict", "Target item is not live");
  }
  let regular = false;
  try {
    regular = typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    regular = false;
  }
  if (!regular) {
    throw invalid("approval_conflict", "Target item is not a regular item");
  }
}

function readTypeFieldNames(itemTypeID: number, schema: MetadataSchema): string[] {
  const api = (Zotero as any)?.ItemFields;
  if (!api || typeof api.getItemTypeFields !== "function") {
    throw invalid("read_back_mismatch", "Target item type fields could not be read");
  }
  let list: unknown;
  try {
    list = api.getItemTypeFields(itemTypeID);
  } catch {
    throw invalid("read_back_mismatch", "Target item type fields could not be read");
  }
  if (!Array.isArray(list)) {
    throw invalid("read_back_mismatch", "Target item type fields could not be read");
  }
  const names: string[] = [];
  for (const entry of list) {
    const id = positiveInteger(entry);
    if (id === null) {
      throw invalid("read_back_mismatch", "Target item type fields could not be read");
    }
    const name = schema.fieldName(id);
    if (!name || names.includes(name)) {
      throw invalid("read_back_mismatch", "Target item type fields could not be read");
    }
    names.push(name);
  }
  names.sort();
  return names;
}

function buildState(
  item: any,
  snapshot: MetadataSnapshot,
  schema: MetadataSchema,
): TargetState {
  if (
    !snapshot.itemKey ||
    snapshot.libraryID <= 0 ||
    snapshot.itemTypeID <= 0 ||
    !snapshot.itemType ||
    snapshot.itemType === "unknown"
  ) {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  let nativeID: number | null;
  try {
    nativeID = positiveInteger(item.id);
  } catch {
    nativeID = null;
  }
  if (nativeID === null) {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  const fieldNames = readTypeFieldNames(snapshot.itemTypeID, schema);
  const fields: Array<[string, string]> = [];
  for (const name of fieldNames) {
    let value: string;
    try {
      value = snapshot.readField(name);
    } catch {
      throw invalid("read_back_mismatch", "Target item fields could not be read");
    }
    fields.push([name, value]);
  }
  const tagsRaw = requiredList(item, "getTags");
  const collectionsRaw = requiredList(item, "getCollections");
  const tags = [...tagsRaw].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)),
  );
  const collections = [...collectionsRaw].sort((a, b) => Number(a) - Number(b));
  const base = {
    itemID: nativeID,
    libraryID: snapshot.libraryID,
    itemKey: snapshot.itemKey,
    itemType: snapshot.itemType,
    itemTypeID: snapshot.itemTypeID,
    version: snapshot.version,
    dateModified: snapshot.dateModified,
    fields,
    creators: snapshot.creators,
    tags,
    collections,
  };
  const digest = digestString(
    JSON.stringify({
      itemID: base.itemID,
      libraryID: base.libraryID,
      itemKey: base.itemKey,
      itemTypeID: base.itemTypeID,
      version: base.version,
      dateModified: base.dateModified,
      fields: base.fields,
      creators: creatorsCanonical(base.creators),
      tags: base.tags,
      collections: base.collections,
    }),
  );
  return { ...base, digest };
}

function inspectItem(item: any, schema: MetadataSchema): InspectedTarget {
  if (!item || typeof item !== "object") {
    throw invalid("approval_conflict", "Target item could not be resolved");
  }
  let deleted: unknown;
  let deletedReadable = true;
  try {
    deleted = item.deleted;
  } catch {
    deletedReadable = false;
  }
  if (!deletedReadable) {
    throw invalid("approval_conflict", "Target item deletion state is unknown");
  }
  if (deleted === true) {
    throw invalid("approval_conflict", "Target item is in the trash");
  }
  if (deleted !== false) {
    throw invalid("approval_conflict", "Target item deletion state could not be confirmed");
  }
  let regular = false;
  try {
    regular = typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    regular = false;
  }
  if (!regular) {
    throw invalid("approval_conflict", "Target item is not a regular item");
  }
  let nativeID: number | null = null;
  let nativeKey: unknown;
  let nativeLibrary: unknown;
  try {
    nativeID = positiveInteger(item.id);
    nativeKey = item.key;
    nativeLibrary = item.libraryID;
  } catch {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  if (nativeID === null || typeof nativeKey !== "string" || positiveInteger(nativeLibrary) === null) {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  let snapshot: MetadataSnapshot;
  try {
    snapshot = createMetadataSnapshot(item, schema, {
      requireCreators: true,
      strictFieldTypes: true,
    });
  } catch {
    throw invalid("read_back_mismatch", "Target item metadata could not be read");
  }
  if (snapshot.itemKey !== nativeKey || snapshot.libraryID !== nativeLibrary) {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  const state = buildState(item, snapshot, schema);
  return { item, schema, snapshot, state };
}

function planBindingDigest(plan: Json): string {
  const fields = Array.isArray(plan.fields)
    ? plan.fields.map((entry: Json) => ({
        field: entry.field,
        requestedName: entry.requestedName,
        baseField: entry.baseField,
        fieldID: entry.fieldID,
        current: entry.current,
        requested: entry.requested,
        result: entry.result,
        action: entry.action,
        reason: entry.reason,
        warnings: entry.warnings,
      }))
    : [];
  const creators = plan.creators
    ? {
        provided: plan.creators.provided,
        action: plan.creators.action,
        reason: plan.creators.reason,
        current: creatorsCanonical(plan.creators.current || []),
        requested: creatorsCanonical(plan.creators.requested || []),
        result: creatorsCanonical(plan.creators.result || []),
        orderChanged: plan.creators.orderChanged,
        roleChanged: plan.creators.roleChanged,
        added: plan.creators.added,
        removed: plan.creators.removed,
        count: plan.creators.count,
      }
    : null;
  return digestString(
    JSON.stringify({
      target: {
        itemKey: plan.target?.itemKey,
        libraryID: plan.target?.libraryID,
        itemType: plan.target?.itemType,
        itemTypeID: plan.target?.itemTypeID,
      },
      request: plan.request,
      fields,
      creators,
      counts: plan.counts,
      summary: plan.summary,
      status: plan.status,
    }),
  );
}

export function normalizeStableName(value: string): string | null {
  const normalized = value.trim().normalize();
  if (normalized !== value) return null;
  return normalized;
}

export function validateFieldValue(
  field: string,
  fieldID: number,
  value: string,
): string {
  if (value === "") return "";
  let normalized = value.trim().normalize();
  if (normalized.length === 0) {
    throw invalid("whitespace_only_value", "Whitespace-only metadata values cannot be written safely");
  }
  const itemFields = (Zotero as any)?.ItemFields;
  let multiline = false;
  try {
    if (itemFields && typeof itemFields.isMultiline === "function") {
      multiline = itemFields.isMultiline(fieldID) === true;
    }
  } catch {
    throw invalid("field_normalization_unverified", "Metadata field rules could not be verified");
  }
  if (!multiline) normalized = normalized.replace(/[\r\n]+/g, " ");
  if (normalized !== value) {
    throw invalid("value_not_stable", "Metadata value would be normalized by the native setter");
  }
  let isDate = false;
  try {
    if (itemFields && typeof itemFields.isDate === "function") {
      isDate = itemFields.isDate(fieldID) === true;
    }
  } catch {
    throw invalid("date_rule_unverified", "Date field rules could not be verified");
  }
  if (isDate) {
    const dateApi = (Zotero as any)?.Date;
    if (
      !dateApi ||
      typeof dateApi.strToMultipart !== "function" ||
      typeof dateApi.multipartToStr !== "function"
    ) {
      throw invalid("date_rule_unverified", "Date value could not be verified safely");
    }
    let expected: unknown;
    try {
      expected = dateApi.multipartToStr(dateApi.strToMultipart(value));
    } catch {
      throw invalid("date_rule_unverified", "Date value could not be verified safely");
    }
    if (typeof expected !== "string" || expected !== value) {
      throw invalid("value_not_stable", "Date value would be normalized by the native setter");
    }
  }
  if (field === "accessDate") {
    if (value === "CURRENT_TIMESTAMP") {
      throw invalid("value_not_stable", "Date value would be normalized by the native setter");
    }
    const dateApi = (Zotero as any)?.Date;
    let valid = false;
    if (
      dateApi &&
      typeof dateApi.isISODate === "function" &&
      typeof dateApi.isSQLDate === "function" &&
      typeof dateApi.isSQLDateTime === "function"
    ) {
      try {
        const iso = dateApi.isISODate(value);
        const sqlDate = dateApi.isSQLDate(value);
        const sqlDateTime = dateApi.isSQLDateTime(value);
        if (typeof iso === "boolean" && typeof sqlDate === "boolean" && typeof sqlDateTime === "boolean") {
          if (iso && !sqlDate) {
            throw invalid("value_not_stable", "Date value would be normalized by the native setter");
          }
          valid = sqlDate || sqlDateTime;
        }
      } catch (error) {
        if (isMetadataWriteError(error)) throw error;
        throw invalid("date_rule_unverified", "Date value could not be verified safely");
      }
    } else {
      valid = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(value);
    }
    if (!valid) {
      throw invalid("value_not_stable", "Date value would be normalized by the native setter");
    }
  }
  if (field === "ISBN") {
    const internal = (Zotero as any)?.Utilities?.Internal;
    if (!internal || typeof internal.hyphenateISBN !== "function") {
      throw invalid("field_normalization_unverified", "Field normalization rules could not be verified");
    }
    let hyphenated: unknown;
    try {
      hyphenated = internal.hyphenateISBN(value);
    } catch {
      throw invalid("field_normalization_unverified", "Field normalization rules could not be verified");
    }
    if (typeof hyphenated !== "string" || hyphenated.length === 0 || hyphenated !== value) {
      throw invalid("value_not_stable", "Metadata value would be normalized by the native setter");
    }
  }
  return value;
}

export function validateCreatorValues(creators: NormalizedCreator[]): void {
  for (const creator of creators) {
    if (creator.kind === "organization") {
      if (normalizeStableName(creator.name) === null || creator.name.length === 0) {
        throw invalid("value_not_stable", "Creator name would be normalized by the native setter");
      }
    } else {
      if (normalizeStableName(creator.firstName) === null || normalizeStableName(creator.lastName) === null) {
        throw invalid("value_not_stable", "Creator name would be normalized by the native setter");
      }
      if (creator.lastName.length === 0) {
        throw invalid("value_not_stable", "Creator name would be normalized by the native setter");
      }
    }
  }
}

function toNativeCreators(creators: NormalizedCreator[]): Json[] {
  return creators.map((creator) =>
    creator.kind === "organization"
      ? { creatorType: creator.creatorType, name: creator.name }
      : {
          creatorType: creator.creatorType,
          firstName: creator.firstName,
          lastName: creator.lastName,
        },
  );
}

function fieldChangesFromPlan(plan: Json): Array<{ field: string; fieldID: number; result: string }> {
  if (!Array.isArray(plan.fields)) return [];
  return plan.fields
    .filter((entry: Json) => entry.action === "change")
    .map((entry: Json) => ({
      field: String(entry.field),
      fieldID: Number(entry.fieldID),
      result: typeof entry.result === "string" ? entry.result : "",
    }));
}

function currentFieldMap(state: TargetState): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, value] of state.fields) map.set(name, value);
  return map;
}

export function stableResult(
  action: string,
  status: string,
  success: boolean,
  executed: boolean | null,
  extra: Json = {},
): Json {
  return {
    success,
    action,
    status,
    executed,
    ...extra,
  };
}

export function errorResult(
  action: string,
  status: string,
  code: MetadataWriteErrorCode | string,
  message: string,
  executed: boolean | null = false,
  extra: Json = {},
): Json {
  return stableResult(action, status, false, executed, {
    error: { code, message },
    ...extra,
  });
}

export function hasDetachedWriteCapability(item: any): boolean {
  try {
    const Items: any = (Zotero as any).Items;
    if (!Items) return false;
    if (
      typeof Items.unload !== "function" ||
      typeof Items.registerObject !== "function" ||
      typeof Items.getAsync !== "function"
    ) {
      return false;
    }
    return (
      !!item &&
      typeof item === "object" &&
      Number.isInteger(item.id) &&
      item.id > 0 &&
      typeof item.key === "string" &&
      item.key.length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Loads an independent native instance of the same persisted row without
 * keeping the shared cache object unloaded. The shared cached object is
 * restored to the cache before this function returns and is never mutated.
 */
export async function acquireDetachedNativeItem(
  item: any,
  requiredMethods: readonly string[],
): Promise<any | null> {
  try {
    const Items: any = (Zotero as any).Items;
    if (
      !Items ||
      typeof Items.unload !== "function" ||
      typeof Items.registerObject !== "function" ||
      typeof Items.getAsync !== "function"
    ) {
      return null;
    }
    const id = item && typeof item === "object" ? item.id : null;
    if (!Number.isInteger(id) || id <= 0) return null;
    if (typeof item.key !== "string" || item.key.length === 0) return null;
    let unloaded = false;
    let work: any = null;
    try {
      Items.unload(id);
      unloaded = true;
      work = await Items.getAsync(id, { noCache: true });
      if (work && typeof work === "object" && work !== item && !Array.isArray(work)) {
        // Native getAsync(noCache) returns an object with only primary data.
        // Secondary loaders target the registered cache entry by item ID, so
        // register the work object while loading its own itemData, creators,
        // tags, collections and relations, then restore the shared object.
        Items.registerObject(work);
        if (typeof work.loadAllData === "function") {
          await work.loadAllData();
        }
      }
    } finally {
      if (unloaded) {
        try {
          Items.unload(id);
          Items.registerObject(item);
        } catch {
          work = null;
        }
      }
    }
    if (!work || typeof work !== "object" || work === item || Array.isArray(work)) {
      return null;
    }
    for (const method of requiredMethods) {
      if (typeof work[method] !== "function") return null;
    }
    if (work.id !== id || work.key !== item.key) return null;
    return work;
  } catch {
    return null;
  }
}

/**
 * Saves a detached native work object while it is temporarily registered in
 * the native object cache for save finalization. The shared cached object is
 * restored in the same synchronous finally before control returns.
 */
export async function saveDetachedNativeItem(
  item: any,
  work: any,
  fail: (message: string) => Error,
): Promise<void> {
  const Items: any = (Zotero as any).Items;
  const id = work.id;
  let cacheSwapped = false;
  let saved: unknown;
  try {
    Items.unload(id);
    Items.registerObject(work);
    cacheSwapped = true;
    try {
      saved = await work.save();
    } catch {
      throw fail("The native write object could not be saved");
    }
    if (saved === false) {
      throw fail("The native write object did not save changes");
    }
  } finally {
    if (cacheSwapped) {
      try {
        Items.unload(id);
      } catch {
        // continue restoring the shared object
      }
      try {
        Items.registerObject(item);
      } catch {
        // The shared reference itself was not modified by this operation.
      }
    }
  }
}

export function envelopeFailureResult(error: unknown): Json {
  if (isMetadataWriteError(error)) {
    return errorResult("metadata_write", "rejected", error.code, error.message);
  }
  return errorResult("metadata_write", "rejected", "invalid_request", "Protected metadata write request is invalid");
}

export class MetadataWriteService {
  private readonly approvals = new Map<string, ApprovalRecord>();
  private readonly operations = new Map<string, OperationRecord>();
  private readonly undoApprovals = new Map<string, UndoApprovalRecord>();
  private readonly untrustedCaches = new WeakSet<object>();
  private readonly now: () => number;
  private readonly tokenGenerator: () => string;
  private readonly approvalTtlMs: number;
  private readonly undoTtlMs: number;
  private readonly undoTokenTtlMs: number;

  constructor(options: MetadataWriteServiceOptions = {}) {
    this.now = options.now || (() => Date.now());
    this.tokenGenerator = options.token || defaultToken;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.undoTtlMs = options.undoTtlMs ?? DEFAULT_UNDO_TTL_MS;
    this.undoTokenTtlMs = options.undoTokenTtlMs ?? DEFAULT_UNDO_TOKEN_TTL_MS;
  }

  private nextToken(): string {
    for (let i = 0; i < 3; i += 1) {
      const token = this.tokenGenerator();
      if (
        typeof token === "string" &&
        token.length >= 16 &&
        !this.approvals.has(token) &&
        !this.operations.has(token) &&
        !this.undoApprovals.has(token)
      ) {
        return token;
      }
    }
    throw invalid("token_generation_unavailable", "A secure approval token could not be generated");
  }

  /**
   * Issues an execute approval for an already validated preview. The strict
   * snapshot and plan are recomputed here so the approval binds the plan the
   * server can reproduce, not values reported by the client.
   */
  issueApproval(args: {
    item: any;
    request: MetadataPreviewRequest;
    plan: Json;
  }): Json {
    const cleanRequest = normalizeRequest(args.request);
    if (readUnsavedState(args.item) !== "clean") {
      throw invalid("approval_conflict", "Target item has unsaved changes");
    }
    const schema = nativeMetadataSchema();
    const inspected = inspectItem(args.item, schema);
    const permissions = libraryPermissions(inspected.state.libraryID, isWriteEnabled());
    let strictPlan: Json;
    try {
      strictPlan = buildMetadataPreviewPlan(
        inspected.snapshot,
        cleanRequest,
        schema,
        permissions as MetadataPreviewPermissions,
      );
    } catch {
      throw invalid("preview_plan_mismatch", "Preview plan could not be reproduced safely");
    }
    const planDigest = planBindingDigest(strictPlan);
    if (planDigest !== planBindingDigest(args.plan)) {
      throw invalid("preview_plan_mismatch", "Preview plan could not be bound to the target state");
    }
    const changes = fieldChangesFromPlan(strictPlan);
    const creatorsChanged =
      !!strictPlan.creators && strictPlan.creators.action === "change";
    const token = this.nextToken();
    const createdAt = this.now();
    const expiresAt = createdAt + this.approvalTtlMs;
    const record: ApprovalRecord = {
      token,
      request: cleanRequest,
      target: {
        itemKey: inspected.state.itemKey,
        libraryID: inspected.state.libraryID,
        itemID: inspected.state.itemID,
        itemType: inspected.state.itemType,
        itemTypeID: inspected.state.itemTypeID,
      },
      state: inspected.state,
      planDigest,
      changedFields: changes.map((change) => change.field),
      creatorsChanged,
      createdAt,
      expiresAt,
      stage: "issued",
    };
    this.approvals.set(token, record);
    return {
      version: METADATA_WRITE_VERSION,
      mode: "protected_metadata_write",
      action: "execute",
      approvalToken: token,
      target: {
        itemKey: record.target.itemKey,
        itemID: record.target.itemID,
        libraryID: record.target.libraryID,
        itemType: record.target.itemType,
        itemTypeID: record.target.itemTypeID,
      },
      targetStateDigest: record.state.digest,
      planDigest: record.planDigest,
      changedFields: [...record.changedFields],
      creatorsChanged: record.creatorsChanged,
      requiresConfirmation: true,
      issuedAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      sessionBound: true,
    };
  }

  private async resolveTarget(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
  }): Promise<InspectedTarget> {
    if (typeof args.itemKey !== "string" || args.itemKey.length === 0) {
      throw invalid("invalid_request", "itemKey is required");
    }
    const libraryID = positiveInteger(args.libraryID);
    if (libraryID === null) {
      throw invalid("invalid_request", "libraryID is invalid");
    }
    if (args.itemID !== undefined && positiveInteger(args.itemID) === null) {
      throw invalid("invalid_request", "itemID is invalid");
    }
    let library: any;
    try {
      const libraries = (Zotero as any)?.Libraries;
      if (libraries && typeof libraries.get === "function") {
        library = libraries.get(libraryID);
      } else {
        library = { editable: undefined };
      }
    } catch {
      throw invalid("approval_conflict", "Library permission could not be read");
    }
    if (!library) {
      throw invalid("approval_conflict", "Target library was not found");
    }
    let item: any;
    try {
      item = await (Zotero as any).Items.getByLibraryAndKeyAsync(libraryID, args.itemKey);
    } catch {
      throw invalid("approval_conflict", "Target item could not be resolved");
    }
    if (!item) {
      throw invalid("approval_conflict", "Target item was not found");
    }
    if (typeof item === "object" && this.untrustedCaches.has(item)) {
      throw invalid(
        "unsaved_changes",
        "Target item cache state is untrusted after a failed transaction",
      );
    }
    const schema = nativeMetadataSchema();
    const inspected = inspectItem(item, schema);
    if (inspected.state.libraryID !== libraryID || inspected.state.itemKey !== args.itemKey) {
      throw invalid("approval_conflict", "Target item identity could not be confirmed");
    }
    if (args.itemID !== undefined && inspected.state.itemID !== positiveInteger(args.itemID)) {
      throw invalid("approval_conflict", "Target item identity could not be confirmed");
    }
    const permissions = libraryPermissions(libraryID, isWriteEnabled());
    if (permissions.managerWriteEnabled !== true) {
      throw invalid("approval_conflict", "Manager write operations are disabled");
    }
    if (permissions.editable === null) {
      throw invalid("approval_conflict", "Library metadata permission is unknown");
    }
    if (permissions.editable !== true) {
      throw invalid("approval_conflict", "Library is read-only for metadata");
    }
    assertNoUnsavedChanges(item);
    return inspected;
  }

  private markUntrusted(item: any): void {
    try {
      if (item && typeof item === "object") this.untrustedCaches.add(item);
    } catch {
      // best effort marker
    }
  }

  /** Shared cache-isolation marker for other protected writers in this session. */
  isCacheUntrusted(item: any): boolean {
    try {
      return !!item && typeof item === "object" && this.untrustedCaches.has(item);
    } catch {
      return true;
    }
  }

  markCacheUntrusted(item: any): void {
    this.markUntrusted(item);
  }

  private clearChangedIfSafe(item: any): void {
    try {
      if (item && typeof item._clearChanged === "function") item._clearChanged();
    } catch {
      // best effort after an authoritative reload
    }
  }

  private async reloadSharedCache(item: any, schema: MetadataSchema): Promise<TargetState | null> {
    try {
      if (!item || typeof item.reload !== "function") return null;
      await item.reload(null, true);
      return inspectItem(item, schema).state;
    } catch {
      return null;
    }
  }

  private detectExternalDiffs(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    expectedChanges: Array<{ field: string; result: string }>,
    expectedCreators: NormalizedCreator[],
    creatorStateOverride?: NormalizedCreator[],
  ): ExternalCacheDiff | null {
    let snapshot: MetadataSnapshot;
    try {
      snapshot = createMetadataSnapshot(item, schema, {
        requireCreators: true,
        strictFieldTypes: true,
      });
    } catch {
      return null;
    }
    if (
      snapshot.itemKey !== baseline.itemKey ||
      snapshot.libraryID !== baseline.libraryID ||
      snapshot.itemTypeID !== baseline.itemTypeID
    ) {
      return null;
    }
    const changeMap = new Map(expectedChanges.map((change) => [change.field, change.result]));
    const fields: ExternalFieldDiff[] = [];
    for (const [name, baseValue] of baseline.fields) {
      let current: string;
      try {
        current = snapshot.readField(name);
      } catch {
        return null;
      }
      const expected = changeMap.has(name) ? (changeMap.get(name) as string) : baseValue;
      if (current !== expected) {
        fields.push({ name, value: current });
      }
    }
    const observedCreators = creatorStateOverride ?? snapshot.creators;
    const expectedCanon = JSON.stringify(creatorsCanonical(expectedCreators));
    const currentCanon = JSON.stringify(creatorsCanonical(observedCreators));
    const externalCreators = currentCanon !== expectedCanon ? observedCreators : null;
    let tags: unknown[] | null = null;
    let collections: unknown[] | null = null;
    try {
      const currentTags = requiredList(item, "getTags").sort((a, b) =>
        JSON.stringify(a).localeCompare(JSON.stringify(b)),
      );
      const currentCollections = requiredList(item, "getCollections").sort(
        (a, b) => Number(a) - Number(b),
      );
      if (JSON.stringify(currentTags) !== JSON.stringify(baseline.tags)) {
        tags = currentTags;
      }
      if (JSON.stringify(currentCollections) !== JSON.stringify(baseline.collections)) {
        collections = currentCollections;
      }
    } catch {
      return null;
    }
    return { fields, creators: externalCreators, tags, collections };
  }

  private captureCreatorState(
    item: any,
    schema: MetadataSchema,
  ): NormalizedCreator[] | null {
    try {
      return createMetadataSnapshot(item, schema, {
        requireCreators: true,
        strictFieldTypes: true,
      }).creators;
    } catch {
      return null;
    }
  }

  private restorePartialCreatorResidue(
    item: any,
    schema: MetadataSchema,
    before: NormalizedCreator[] | null,
    failureState: NormalizedCreator[] | null,
  ): CreatorResidueRestoreResult {
    if (!before || !failureState) {
      return {
        untrusted: true,
        failed: false,
        restored: false,
        merged: null,
        hasExternalCreators: false,
      };
    }
    const current = this.captureCreatorState(item, schema);
    if (!current) {
      return {
        untrusted: true,
        failed: false,
        restored: false,
        merged: null,
        hasExternalCreators: false,
      };
    }
    const plan = reconcileCreatorResidue(current, before, failureState);
    if (plan.ambiguous) {
      return {
        untrusted: true,
        failed: false,
        restored: false,
        merged: null,
        hasExternalCreators: false,
      };
    }
    const merged = plan.merged;
    const hasExternalCreators =
      JSON.stringify(creatorsCanonical(merged)) !== JSON.stringify(creatorsCanonical(before));
    if (!plan.ownResidue || !plan.changed) {
      return {
        untrusted: false,
        failed: false,
        restored: false,
        merged,
        hasExternalCreators,
      };
    }
    const expectedCanon = JSON.stringify(creatorsCanonical(merged));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        item.setCreators(toNativeCreators(merged));
        const after = this.captureCreatorState(item, schema);
        if (after && JSON.stringify(creatorsCanonical(after)) === expectedCanon) {
          return {
            untrusted: false,
            failed: false,
            restored: true,
            merged,
            hasExternalCreators,
          };
        }
      } catch {
        // The setter failed again (possibly after another partial mutation).
        // One retry re-applies the complete merged list; if that also fails,
        // fall back to an authoritative reload below.
        if (!this.captureCreatorState(item, schema)) break;
      }
    }
    return {
      untrusted: false,
      failed: true,
      restored: false,
      merged,
      hasExternalCreators,
    };
  }

  // Zotero's setCreators mutates the shared item cache before it throws. If an
  // external edit arrives after the transaction rolls back, keeping our partial
  // residue in the cache would mix our failed write with that external edit.
  // While the transaction is still active, before control returns to the
  // caller's rollback path, every partial failure (same length, truncated tail
  // or appended slot) is reconciled through the same ownership rules and the
  // complete merged baseline is actually set, never re-sending the unchanged
  // current list as evidence of recovery capability:
  //   - a successful restore leaves the complete baseline (plus any external
  //     difference already captured) in place; the captured failure state is
  //     never written back, so an interleaved ordinary save after rollback
  //     cannot persist residue or borrow a stale truncated tail;
  //   - a refused real restore is attempted once more, then replaced by
  //     reloading the authoritative baseline (no save was attempted, so the row
  //     is still the committed baseline).
  // After an isolated restore, later external edits (appends or explicit slot
  // replacements) land on the complete baseline and no longer need to be
  // replayed through a broken setter.
  private async isolateCreatorResidueBeforeUnwind(
    item: any,
    schema: MetadataSchema,
    before: NormalizedCreator[] | null,
    failureState: NormalizedCreator[] | null,
    baseline: TargetState | null,
  ): Promise<{ resolved: boolean; reloadedBaseline: boolean }> {
    if (!before || !failureState || !baseline) {
      return { resolved: false, reloadedBaseline: false };
    }
    const beforeCanon = JSON.stringify(creatorsCanonical(before));
    const residue = this.restorePartialCreatorResidue(item, schema, before, failureState);
    if (residue.untrusted) {
      return { resolved: false, reloadedBaseline: false };
    }
    if (!residue.failed) {
      const mergedCanon = residue.merged
        ? JSON.stringify(creatorsCanonical(residue.merged))
        : null;
      if (mergedCanon !== beforeCanon) {
        return { resolved: false, reloadedBaseline: false };
      }
      const current = this.captureCreatorState(item, schema);
      if (!current || JSON.stringify(creatorsCanonical(current)) !== beforeCanon) {
        return { resolved: false, reloadedBaseline: false };
      }
      return { resolved: true, reloadedBaseline: false };
    }
    // The restore setter failed too. Reload the persisted baseline before the
    // transaction unwinds; verify identity and exact baseline creators.
    const reloaded = await this.reloadSharedCache(item, schema);
    if (
      reloaded &&
      reloaded.digest === baseline.digest &&
      JSON.stringify(creatorsCanonical(reloaded.creators)) === beforeCanon
    ) {
      return { resolved: true, reloadedBaseline: true };
    }
    return { resolved: false, reloadedBaseline: false };
  }

  // Unverified field and creator mutations are first applied to a separate
  // native working copy, so a setter that rejects a value cannot leave a
  // partial residue in the shared item cache. The shared cache is only touched
  // after the working copy accepted and verified every planned change. When
  // the host does not offer an independent clone (or clone returns the same
  // cached instance), staging is unavailable and the caller keeps its existing
  // guarded in-place path.
  private stageMetadataChangesOnWorkingCopy(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    changes: Array<{ field: string; result: string }>,
    creatorsChange: boolean,
    requestedCreators: NormalizedCreator[],
  ): { available: boolean; ok: boolean } {
    if (!item || typeof item.clone !== "function") {
      return { available: false, ok: false };
    }
    let working: any;
    try {
      working = item.clone(undefined, { includeCollections: true });
    } catch {
      return { available: true, ok: false };
    }
    if (!working || typeof working !== "object" || working === item) {
      // The host advertises a clone capability but did not produce an
      // independent object. Never describe this as isolated, and never fall
      // back to shared-cache mutations claiming isolation.
      return { available: true, ok: false };
    }
    if (
      typeof working.setField !== "function" ||
      typeof working.getField !== "function" ||
      typeof working.getCreators !== "function"
    ) {
      return { available: true, ok: false };
    }
    if (creatorsChange && typeof working.setCreators !== "function") {
      return { available: true, ok: false };
    }
    const readWorking = () =>
      createMetadataSnapshot(working, schema, {
        requireCreators: true,
        strictFieldTypes: true,
      });
    try {
      const initial = readWorking();
      if (
        initial.libraryID !== baseline.libraryID ||
        initial.itemTypeID !== baseline.itemTypeID
      ) {
        return { available: true, ok: false };
      }
      for (const [name, value] of baseline.fields) {
        if (initial.readField(name) !== value) {
          return { available: true, ok: false };
        }
      }
      if (
        JSON.stringify(creatorsCanonical(initial.creators)) !==
        JSON.stringify(creatorsCanonical(baseline.creators))
      ) {
        return { available: true, ok: false };
      }
    } catch {
      return { available: true, ok: false };
    }
    for (const change of changes) {
      let changed: unknown;
      try {
        changed = working.setField(
          change.field,
          change.result === "" ? "" : change.result,
        );
      } catch {
        return { available: true, ok: false };
      }
      if (changed === false) {
        return { available: true, ok: false };
      }
    }
    if (creatorsChange) {
      let changed: unknown;
      try {
        changed = working.setCreators(toNativeCreators(requestedCreators));
      } catch {
        return { available: true, ok: false };
      }
      if (changed === false) {
        return { available: true, ok: false };
      }
    }
    try {
      const staged = readWorking();
      if (
        staged.libraryID !== baseline.libraryID ||
        staged.itemTypeID !== baseline.itemTypeID
      ) {
        return { available: true, ok: false };
      }
      const changeMap = new Map(
        changes.map((change) => [change.field, change.result]),
      );
      for (const [name, value] of baseline.fields) {
        const expected = changeMap.has(name)
          ? (changeMap.get(name) as string)
          : value;
        if (staged.readField(name) !== expected) {
          return { available: true, ok: false };
        }
      }
      const expectedCreators = creatorsChange
        ? requestedCreators
        : baseline.creators;
      if (
        JSON.stringify(creatorsCanonical(staged.creators)) !==
        JSON.stringify(creatorsCanonical(expectedCreators))
      ) {
        return { available: true, ok: false };
      }
    } catch {
      return { available: true, ok: false };
    }
    if (readUnsavedState(working) !== "dirty") {
      return { available: true, ok: false };
    }
    return { available: true, ok: true };
  }

  // Native Zotero keeps one cached object per item ID, and a detached clone is
  // an unregistered new object that cannot update an existing row. To keep the
  // possibly-failing setters and save off the shared cache, load an independent
  // native instance of the same persisted row via the public Items cache API:
  // temporarily unload the shared ID, obtain an uncached fresh instance loaded
  // from SQLite by the native loader, then immediately restore the shared
  // object to the cache. The returned work object has the same identity but its
  // own data, change tracking and failure recovery; the shared cached object is
  // never mutated by this operation.
  private hasDetachedWriteCapability(item: any): boolean {
    return hasDetachedWriteCapability(item);
  }

  // Every write requires a complete isolated-write capability before the
  // shared cache is reloaded or otherwise touched: an independent native clone
  // for rehearsal and the native object-cache APIs needed to obtain a detached
  // native instance of the same persisted row. Hosts missing any part are
  // refused before shared mutation; there is no shared-setter fallback.
  private async verifyIsolatedWriteCapability(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    creatorsChange: boolean,
  ): Promise<boolean> {
    try {
      if (!item || typeof item.clone !== "function") return false;
      let working: any;
      try {
        working = item.clone(undefined, { includeCollections: true });
      } catch {
        return false;
      }
      if (!working || typeof working !== "object" || working === item) return false;
      if (
        typeof working.setField !== "function" ||
        typeof working.getField !== "function" ||
        typeof working.getCreators !== "function" ||
        (creatorsChange && typeof working.setCreators !== "function")
      ) {
        return false;
      }
      if (!this.hasDetachedWriteCapability(item)) return false;
      const work = await this.acquireDetachedWriteItem(
        item,
        schema,
        baseline,
        creatorsChange,
      );
      return work !== null;
    } catch {
      return false;
    }
  }

  private async acquireDetachedWriteItem(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    creatorsChange: boolean,
  ): Promise<any | null> {
    const requiredMethods = [
      "getField",
      "setField",
      "getCreators",
      "getTags",
      "getCollections",
      "save",
      "hasChanged",
      "isRegularItem",
    ];
    if (creatorsChange) requiredMethods.push("setCreators");
    const work = await acquireDetachedNativeItem(item, requiredMethods);
    if (!work) return null;
    try {
      if (
        work.libraryID !== baseline.libraryID ||
        work.itemTypeID !== baseline.itemTypeID
      ) {
        return null;
      }
      const state = inspectItem(work, schema).state;
      if (state.digest !== baseline.digest) return null;
      return work;
    } catch {
      return null;
    }
  }

  // Apply and save the approved plan on an independent native instance. Every
  // setter, creator setter and save failure happens on the work object, so the
  // shared cached object is never modified by this operation and any external
  // unsaved edit already in that cache remains intact. During save() the cache
  // temporarily points at the work object, because native Item finalization and
  // save-error recovery reload by item ID from the object cache; that keeps
  // failure recovery on the work object rather than reloading over the shared
  // cache. The shared object is restored to the cache in the same synchronous
  // finally before control returns.
  private async commitIsolatedMetadataWrite(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    changes: Array<{ field: string; result: string }>,
    creatorsChange: boolean,
    requestedCreators: NormalizedCreator[],
  ): Promise<void> {
    const work = await this.acquireDetachedWriteItem(
      item,
      schema,
      baseline,
      creatorsChange,
    );
    if (!work) {
      throw invalid(
        "write_failed",
        "The host cannot provide an isolated native write object",
      );
    }
    try {
      for (const change of changes) {
        let changed: unknown;
        try {
          changed = work.setField(
            change.field,
            change.result === "" ? "" : change.result,
          );
        } catch {
          throw invalid("write_failed", "The native field setter failed");
        }
        if (changed === false) {
          throw invalid(
            "write_failed",
            "The native field setter did not record the change",
          );
        }
      }
      if (creatorsChange) {
        let changed: unknown;
        try {
          changed = work.setCreators(toNativeCreators(requestedCreators));
        } catch {
          throw invalid("write_failed", "The native creator setter failed");
        }
        if (changed === false) {
          throw invalid(
            "write_failed",
            "The native creator setter did not record the change",
          );
        }
      }
      if (readUnsavedState(work) !== "dirty") {
        throw invalid(
          "write_failed",
          "The native write object did not record any change",
        );
      }
      if (
        !cacheMatchesPlan(
          work,
          schema,
          baseline,
          changes,
          creatorsChange,
          creatorsChange ? requestedCreators : baseline.creators,
        )
      ) {
        throw invalid(
          "write_failed",
          "The native write object did not apply the planned changes",
        );
      }
    } catch (error) {
      if (isMetadataWriteError(error)) throw error;
      throw invalid("write_failed", "The native write object could not be updated");
    }
    await saveDetachedNativeItem(item, work, (message) =>
      invalid("write_failed", message),
    );
  }

  // Ordinary fields set earlier in the same failed transaction must not stay in
  // the shared cache while control returns to the caller's rollback path.
  // Restore only values still owned by this operation, verify the actual cache
  // content instead of trusting a setter return value, and fall back to the
  // authoritative persisted baseline only when save was never attempted and no
  // independent edit is present. Otherwise mark the cache untrusted so the
  // caller reports an uncertain outcome and isolates the site.
  private async settleAppliedFieldsBeforeUnwind(
    item: any,
    schema: MetadataSchema,
    appliedChanges: Array<{ field: string; result: string }>,
    baseline: TargetState,
  ): Promise<{
    remaining: Array<{ field: string; result: string }>;
    untrusted: boolean;
    reloadedBaseline: boolean;
  }> {
    const baselineValues = new Map(baseline.fields);
    const readSnapshot = (): MetadataSnapshot | null => {
      try {
        return createMetadataSnapshot(item, schema, {
          requireCreators: true,
          strictFieldTypes: true,
        });
      } catch {
        return null;
      }
    };
    const initialDiffs = this.detectExternalDiffs(
      item,
      schema,
      baseline,
      appliedChanges,
      baseline.creators,
    );
    if (!initialDiffs) {
      this.markUntrusted(item);
      return { remaining: appliedChanges, untrusted: true, reloadedBaseline: false };
    }
    const hasExternal =
      initialDiffs.fields.length > 0 ||
      initialDiffs.creators !== null ||
      initialDiffs.tags !== null ||
      initialDiffs.collections !== null;
    const externalFieldNames = new Set(initialDiffs.fields.map((entry) => entry.name));
    const firstSnapshot = readSnapshot();
    if (!firstSnapshot) {
      this.markUntrusted(item);
      return { remaining: appliedChanges, untrusted: true, reloadedBaseline: false };
    }
    for (const change of appliedChanges) {
      const before = baselineValues.get(change.field) ?? "";
      let current: string;
      try {
        current = firstSnapshot.readField(change.field);
      } catch {
        this.markUntrusted(item);
        return { remaining: appliedChanges, untrusted: true, reloadedBaseline: false };
      }
      if (current !== change.result || change.result === before) continue;
      try {
        item.setField(change.field, before === "" ? "" : before);
      } catch {
        // The actual cache is verified again below.
      }
    }
    const verified = readSnapshot();
    if (!verified) {
      this.markUntrusted(item);
      return { remaining: appliedChanges, untrusted: true, reloadedBaseline: false };
    }
    const remaining: Array<{ field: string; result: string }> = [];
    for (const change of appliedChanges) {
      const before = baselineValues.get(change.field) ?? "";
      let current: string;
      try {
        current = verified.readField(change.field);
      } catch {
        this.markUntrusted(item);
        return { remaining: appliedChanges, untrusted: true, reloadedBaseline: false };
      }
      if (current === before) continue;
      if (externalFieldNames.has(change.field)) continue;
      remaining.push({ field: change.field, result: change.result });
    }
    if (remaining.length === 0) {
      return { remaining: [], untrusted: false, reloadedBaseline: false };
    }
    if (hasExternal) {
      // Independent edits coexist with a field that could not be restored.
      // Quarantine the cache first, then restore the authoritative persisted
      // baseline (save was never attempted) and replay only the external
      // differences captured before any revert attempt. The cache remains
      // untrusted so protected writes stay blocked, but ordinary saves can no
      // longer persist this operation's failed value. If the persisted
      // baseline cannot be confirmed or the external edits cannot be replayed
      // safely, leave the shared cache untouched for the caller to isolate.
      this.markUntrusted(item);
      const restored = await this.reloadSharedCache(item, schema);
      if (restored && restored.digest === baseline.digest) {
        const reapplied = await this.reapplyExternalDiffs(item, schema, initialDiffs, restored);
        if (reapplied.ok) {
          return { remaining: [], untrusted: true, reloadedBaseline: true };
        }
      }
      return { remaining, untrusted: true, reloadedBaseline: false };
    }
    // Save was never attempted and no independent edit exists: the persisted
    // baseline is authoritative. Verify identity, digest, fields and creators
    // from an actual reload before clearing the change tracking.
    const reloaded = await this.reloadSharedCache(item, schema);
    if (
      !reloaded ||
      reloaded.digest !== baseline.digest ||
      !stateMatchesPlan(reloaded, baseline, [], false, baseline.creators)
    ) {
      this.markUntrusted(item);
      return { remaining, untrusted: true, reloadedBaseline: false };
    }
    const afterReload = readSnapshot();
    if (
      !afterReload ||
      JSON.stringify(creatorsCanonical(afterReload.creators)) !==
        JSON.stringify(creatorsCanonical(baseline.creators))
    ) {
      this.markUntrusted(item);
      return { remaining, untrusted: true, reloadedBaseline: false };
    }
    for (const [name, value] of baseline.fields) {
      let actual: string;
      try {
        actual = afterReload.readField(name);
      } catch {
        this.markUntrusted(item);
        return { remaining, untrusted: true, reloadedBaseline: false };
      }
      if (actual !== value) {
        this.markUntrusted(item);
        return { remaining, untrusted: true, reloadedBaseline: false };
      }
    }
    return { remaining: [], untrusted: false, reloadedBaseline: true };
  }

  // The creator setter failed again during recovery. With no external edits,
  // the persisted baseline is authoritative: reload restores creators and all
  // fields set earlier in the failed transaction in one verified step. External
  // field/tag/collection edits are captured first and re-applied after reload.
  private async recoverCreatorsFromAuthoritativeState(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    changes: Array<{ field: string; result: string }>,
    creatorsChange: boolean,
    requestedCreators: NormalizedCreator[],
    appliedChanges: Array<{ field: string; result: string }>,
    merged: NormalizedCreator[] | null,
    hasExternalCreators: boolean,
  ): Promise<FailureRecovery> {
    if (!merged) {
      this.markUntrusted(item);
      return { ...UNKNOWN_RECOVERY, untrusted: true };
    }
    const diffs = this.detectExternalDiffs(
      item,
      schema,
      baseline,
      appliedChanges,
      baseline.creators,
      merged,
    );
    if (!diffs) {
      this.markUntrusted(item);
      return { ...UNKNOWN_RECOVERY, untrusted: true, preservedExternal: hasExternalCreators };
    }
    const hasExternal =
      diffs.fields.length > 0 ||
      diffs.creators !== null ||
      diffs.tags !== null ||
      diffs.collections !== null;
    const reloaded = await this.reloadSharedCache(item, schema);
    if (reloaded) {
      let untrusted = false;
      if (diffs.fields.length || diffs.tags || diffs.collections || diffs.creators) {
        const applied = await this.reapplyExternalDiffs(item, schema, diffs, reloaded);
        untrusted = applied.untrusted;
      } else {
        this.clearChangedIfSafe(item);
      }
      if (untrusted) this.markUntrusted(item);
      return {
        known: true,
        dbDigest: reloaded.digest,
        matchesCommitted: stateMatchesPlan(
          reloaded,
          baseline,
          changes,
          creatorsChange,
          requestedCreators,
        ),
        untrusted,
        preservedExternal: hasExternal,
      };
    }
    // Reload also failed. Restore our own fields independently of the broken
    // creator setter, but never report the shared cache as safe to save.
    this.revertOwnCacheChanges(
      item,
      schema,
      appliedChanges,
      false,
      requestedCreators,
      baseline,
      true,
    );
    this.markUntrusted(item);
    return { ...UNKNOWN_RECOVERY, untrusted: true, preservedExternal: hasExternal };
  }

  private revertOwnCacheChanges(
    item: any,
    schema: MetadataSchema,
    changes: Array<{ field: string; result: string }>,
    creatorsChange: boolean,
    requestedCreators: NormalizedCreator[],
    baseline: TargetState,
    _onlyOwned: boolean,
  ): boolean {
    let ok = true;
    let snapshot: MetadataSnapshot;
    try {
      snapshot = createMetadataSnapshot(item, schema, {
        requireCreators: true,
        strictFieldTypes: true,
      });
    } catch {
      return false;
    }
    const baselineValues = new Map(baseline.fields);
    for (const change of changes) {
      const beforeValue = baselineValues.get(change.field) ?? "";
      if (change.result === beforeValue) continue;
      let current: string;
      try {
        current = snapshot.readField(change.field);
      } catch {
        ok = false;
        continue;
      }
      const isOwned = current === change.result;
      if (!isOwned) {
        // Either already at the baseline or an external edit overwrote our value.
        continue;
      }
      try {
        const changed = item.setField(change.field, beforeValue === "" ? "" : beforeValue);
        if (changed === false) ok = false;
      } catch {
        ok = false;
      }
    }
    if (creatorsChange) {
      let currentCreators: NormalizedCreator[] | null = null;
      try {
        currentCreators = snapshot.creators;
      } catch {
        currentCreators = null;
      }
      const plannedCanon = JSON.stringify(creatorsCanonical(requestedCreators));
      const currentCanon =
        currentCreators === null ? null : JSON.stringify(creatorsCanonical(currentCreators));
      if (currentCanon === plannedCanon) {
        try {
          const changed = item.setCreators(toNativeCreators(baseline.creators));
          if (changed === false) ok = false;
        } catch {
          ok = false;
        }
      }
    }
    return ok;
  }

  private restoreExternalCacheList(
    item: any,
    getterName: string,
    setterName: string,
    propName: string,
    value: unknown[],
    numeric: boolean,
  ): boolean {
    try {
      const setter = item[setterName];
      if (typeof setter === "function") {
        setter.call(item, cloneJson(value));
      } else if (Array.isArray(item[propName])) {
        // Lightweight host/item doubles may not expose the native tag or
        // collection setter used by Zotero; restore only their list cache.
        item[propName] = cloneJson(value);
      } else {
        return false;
      }
      const sort = (list: unknown[]) =>
        [...list].sort((a, b) =>
          numeric
            ? Number(a) - Number(b)
            : JSON.stringify(a).localeCompare(JSON.stringify(b)),
        );
      const current = sort(requiredList(item, getterName));
      return JSON.stringify(current) === JSON.stringify(sort(value));
    } catch {
      return false;
    }
  }

  private ensureDirtyMarker(item: any): boolean {
    if (readUnsavedState(item) === "dirty") return true;
    try {
      if (typeof item._markChanged === "function") item._markChanged();
    } catch {
      // fall through
    }
    if (readUnsavedState(item) === "dirty") return true;
    try {
      if (
        Object.prototype.hasOwnProperty.call(item, "_dirty") &&
        typeof item._dirty === "boolean"
      ) {
        item._dirty = true;
      }
    } catch {
      // fall through to state check
    }
    return readUnsavedState(item) === "dirty";
  }

  private async reapplyExternalDiffs(
    item: any,
    schema: MetadataSchema,
    diffs: ExternalCacheDiff,
    dbState: TargetState,
  ): Promise<{ ok: boolean; untrusted: boolean }> {
    let ok = true;
    try {
      for (const field of diffs.fields) {
        const changed = item.setField(field.name, field.value === "" ? "" : field.value);
        if (changed === false) {
          // A false return is acceptable only when the cache already equals
          // the external value (e.g. the committed row had the same value).
          try {
            const snapshot = createMetadataSnapshot(item, schema, {
              requireCreators: true,
              strictFieldTypes: true,
            });
            if (snapshot.readField(field.name) !== field.value) ok = false;
          } catch {
            ok = false;
          }
        }
      }
      if (diffs.creators) {
        const changed = item.setCreators(toNativeCreators(diffs.creators));
        if (changed === false) ok = false;
      }
      if (diffs.tags && !this.restoreExternalCacheList(item, "getTags", "setTags", "_tags", diffs.tags, false)) {
        ok = false;
      }
      if (
        diffs.collections &&
        !this.restoreExternalCacheList(
          item,
          "getCollections",
          "setCollections",
          "_collections",
          diffs.collections,
          true,
        )
      ) {
        ok = false;
      }
    } catch {
      ok = false;
    }
    let untrusted = !ok;
    if (ok) {
      const hasExternal =
        diffs.fields.length > 0 ||
        diffs.creators !== null ||
        diffs.tags !== null ||
        diffs.collections !== null;
      const dirtyAfter = readUnsavedState(item);
      if (dirtyAfter === "unknown") {
        untrusted = true;
      } else if (dirtyAfter === "clean" && hasExternal) {
        // Preserve the dirty marker when a re-applied external value happens
        // to equal the committed row; otherwise rely on the cache equality
        // check below to prove the object is not falsely clean.
        if (!this.ensureDirtyMarker(item)) {
          const matchesDb = cacheMatchesPlan(
            item,
            schema,
            dbState,
            [],
            false,
            dbState.creators,
          );
          if (!matchesDb) untrusted = true;
        }
      }
    }
    return { ok, untrusted };
  }

  private async recoverAfterMutationFailure(
    item: any,
    schema: MetadataSchema,
    baseline: TargetState,
    changes: Array<{ field: string; result: string }>,
    creatorsChange: boolean,
    requestedCreators: NormalizedCreator[],
    appliedChanges: Array<{ field: string; result: string }>,
    creatorsApplied: boolean,
    creatorsAttempted: boolean,
    creatorsSnapshot: NormalizedCreator[] | null,
    creatorsFailureState: NormalizedCreator[] | null,
    saveNotAttempted: boolean,
    creatorsResolvedBeforeUnwind: boolean,
    creatorsReloadedBeforeUnwind: boolean,
  ): Promise<FailureRecovery> {
    // A cache already quarantined while the transaction unwound (with any
    // preserved external edits replayed) must not be cleaned or reloaded a
    // second time by the outer recovery path.
    if (this.untrustedCaches.has(item)) {
      return { ...UNKNOWN_RECOVERY, untrusted: true };
    }
    const effectiveAppliedChanges = creatorsReloadedBeforeUnwind ? [] : appliedChanges;
    const dirty = readUnsavedState(item);
    if (dirty === "unknown") {
      // Cannot separate our failed mutation from unknown unsaved state; do not
      // reload, clear or otherwise touch the shared cache.
      return { ...UNKNOWN_RECOVERY };
    }
    if (saveNotAttempted) {
      if (!creatorsResolvedBeforeUnwind && !creatorsApplied && creatorsAttempted && creatorsChange) {
        // The native creator setter may have mutated part of the list before it
        // threw. Revert only the residue attributable to this call while
        // preserving any external edit that arrived in the same window.
        const residue = this.restorePartialCreatorResidue(
          item,
          schema,
          creatorsSnapshot,
          creatorsFailureState,
        );
        if (residue.untrusted) {
          this.markUntrusted(item);
          return { ...UNKNOWN_RECOVERY, untrusted: true };
        }
        if (residue.failed) {
          return this.recoverCreatorsFromAuthoritativeState(
            item,
            schema,
            baseline,
            changes,
            creatorsChange,
            requestedCreators,
            appliedChanges,
            residue.merged,
            residue.hasExternalCreators,
          );
        }
      }
      // A setter failed before save() was called, so the transaction could not
      // have persisted anything. Only the setters that actually succeeded are
      // ours; every other difference belongs to an external edit and must not
      // be reloaded away. No save await means an external edit may still have
      // arrived while the transaction promise settled.
      const ownCreators = creatorsApplied ? requestedCreators : baseline.creators;
      const diffs = this.detectExternalDiffs(
        item,
        schema,
        baseline,
        effectiveAppliedChanges,
        ownCreators,
      );
      if (!diffs) {
        this.markUntrusted(item);
        return { ...UNKNOWN_RECOVERY, untrusted: true };
      }
      const hasExternal =
        diffs.fields.length > 0 ||
        diffs.creators !== null ||
        diffs.tags !== null ||
        diffs.collections !== null;
      if (!hasExternal) {
        const reloaded = await this.reloadSharedCache(item, schema);
        if (reloaded) {
          this.clearChangedIfSafe(item);
          return {
            known: true,
            dbDigest: reloaded.digest,
            matchesCommitted: stateMatchesPlan(
              reloaded,
              baseline,
              changes,
              creatorsChange,
              requestedCreators,
            ),
            untrusted: false,
            preservedExternal: false,
          };
        }
        const reverted = this.revertOwnCacheChanges(
          item,
          schema,
          effectiveAppliedChanges,
          creatorsApplied,
          requestedCreators,
          baseline,
          true,
        );
        const untrusted = !reverted || readUnsavedState(item) === "clean";
        if (untrusted) this.markUntrusted(item);
        return { ...UNKNOWN_RECOVERY, untrusted };
      }
      const reverted = this.revertOwnCacheChanges(
        item,
        schema,
        effectiveAppliedChanges,
        creatorsApplied,
        requestedCreators,
        baseline,
        true,
      );
      if (!reverted) {
        this.markUntrusted(item);
        return { ...UNKNOWN_RECOVERY, untrusted: true, preservedExternal: true };
      }
      // When the creator residue was isolated before the transaction unwound,
      // any remaining difference is external; keep its dirty marker even if an
      // own field revert happened to leave the object clean.
      if (creatorsResolvedBeforeUnwind) {
        const dirtyAfterRevert = readUnsavedState(item);
        if (dirtyAfterRevert === "unknown") {
          this.markUntrusted(item);
          return { ...UNKNOWN_RECOVERY, untrusted: true, preservedExternal: true };
        }
        if (dirtyAfterRevert === "clean" && !this.ensureDirtyMarker(item)) {
          this.markUntrusted(item);
          return { ...UNKNOWN_RECOVERY, untrusted: true, preservedExternal: true };
        }
      }
      return {
        known: true,
        dbDigest: baseline.digest,
        matchesCommitted: false,
        untrusted: false,
        preservedExternal: true,
      };
    }
    let matchesPost = false;
    let matchesBefore = false;
    try {
      matchesPost = cacheMatchesPlan(
        item,
        schema,
        baseline,
        changes,
        creatorsChange,
        requestedCreators,
      );
      matchesBefore = cacheMatchesPlan(item, schema, baseline, [], false, baseline.creators);
    } catch {
      matchesPost = false;
      matchesBefore = false;
    }
    if (matchesPost || matchesBefore) {
      const reloaded = await this.reloadSharedCache(item, schema);
      if (reloaded) {
        this.clearChangedIfSafe(item);
        return {
          known: true,
          dbDigest: reloaded.digest,
          matchesCommitted: stateMatchesPlan(
            reloaded,
            baseline,
            changes,
            creatorsChange,
            requestedCreators,
          ),
          untrusted: false,
          preservedExternal: false,
        };
      }
      // Reload failed: never clear the changed flag unconditionally. Restore
      // our own values through native setters when possible, leaving the
      // object conservatively dirty; otherwise block further writes.
      if (matchesPost) {
        const reverted = this.revertOwnCacheChanges(
          item,
          schema,
          changes,
          creatorsChange,
          requestedCreators,
          baseline,
          true,
        );
        const stillDirty = readUnsavedState(item) === "dirty";
        const untrusted = !reverted || !stillDirty;
        if (untrusted) this.markUntrusted(item);
        return { ...UNKNOWN_RECOVERY, untrusted };
      }
      const dirtyNow = readUnsavedState(item);
      const untrusted = dirtyNow !== "dirty";
      if (untrusted) this.markUntrusted(item);
      return { ...UNKNOWN_RECOVERY, untrusted };
    }
    // External unsaved differences are present together with our mutations.
    // Read persisted state only after capturing every external difference
    // (fields, creators, tags and collections) so it can be re-applied safely.
    const diffs = this.detectExternalDiffs(
      item,
      schema,
      baseline,
      changes,
      creatorsChange ? requestedCreators : baseline.creators,
    );
    if (!diffs) {
      this.markUntrusted(item);
      return { ...UNKNOWN_RECOVERY, untrusted: true };
    }
    const reloaded = await this.reloadSharedCache(item, schema);
    if (reloaded) {
      const applied = await this.reapplyExternalDiffs(item, schema, diffs, reloaded);
      if (applied.untrusted) this.markUntrusted(item);
      return {
        known: true,
        dbDigest: reloaded.digest,
        matchesCommitted: stateMatchesPlan(
          reloaded,
          baseline,
          changes,
          creatorsChange,
          requestedCreators,
        ),
        untrusted: applied.untrusted,
        preservedExternal: true,
      };
    }
    // Reload failed while external edits exist: commit versus rollback is not
    // knowable. Never revert our values here (they may be committed); preserve
    // the external edit, isolate the cache and report uncertainty.
    this.markUntrusted(item);
    return { ...UNKNOWN_RECOVERY, untrusted: true, preservedExternal: true };
  }

  private async inspectUnmutatedFailure(
    item: any,
    schema: MetadataSchema,
  ): Promise<FailureRecovery> {
    if (readUnsavedState(item) !== "clean") return { ...UNKNOWN_RECOVERY };
    const reloaded = await this.reloadSharedCache(item, schema);
    if (!reloaded) return { ...UNKNOWN_RECOVERY };
    this.clearChangedIfSafe(item);
    return {
      known: true,
      dbDigest: reloaded.digest,
      matchesCommitted: false,
      untrusted: false,
      preservedExternal: false,
    };
  }

  private classifyFailure(
    record: ApprovalRecord,
    baselineDigest: string,
    recovery: FailureRecovery,
  ): Json {
    // Database rollback is only a plain failure when the shared cache is also
    // proven safe. An untrusted cache must be reported as uncertain.
    if (recovery.known && recovery.dbDigest === baselineDigest && !recovery.untrusted) {
      record.stage = "failed";
      return errorResult(
        "metadata_write_execute",
        "failed",
        "write_failed",
        "The metadata write failed and the transaction was rolled back",
      );
    }
    if (recovery.known && recovery.matchesCommitted) {
      record.stage = "unverified";
      return errorResult(
        "metadata_write_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The metadata write was committed but could not be verified by read-back; do not blindly retry",
        true,
        { readBackVerified: false, operation: null },
      );
    }
    record.stage = "uncertain";
    return errorResult(
      "metadata_write_execute",
      "uncertain",
      "write_state_uncertain",
      "The metadata write outcome could not be confirmed; do not blindly retry",
      null,
    );
  }

  async execute(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
    approvalToken: string;
  }): Promise<Json> {
    const record = this.approvals.get(args.approvalToken);
    if (!record) {
      return errorResult(
        "metadata_write_execute",
        "rejected",
        "unknown_approval",
        "Unknown metadata write approval",
      );
    }
    if (record.stage !== "issued") {
      return errorResult(
        "metadata_write_execute",
        "rejected",
        record.stage === "expired" ? "approval_expired" : "approval_already_used",
        record.stage === "expired"
          ? "The metadata write approval has expired"
          : "The metadata write approval has already been used",
      );
    }
    const now = this.now();
    if (now > record.expiresAt) {
      record.stage = "expired";
      return errorResult(
        "metadata_write_execute",
        "expired",
        "approval_expired",
        "The metadata write approval has expired",
      );
    }
    if (
      args.itemKey !== record.target.itemKey ||
      positiveInteger(args.libraryID) !== record.target.libraryID ||
      (args.itemID !== undefined && positiveInteger(args.itemID) !== record.target.itemID)
    ) {
      return errorResult(
        "metadata_write_execute",
        "conflict",
        "approval_conflict",
        "Target locator does not match the approval",
      );
    }
    record.stage = "executing";
    const schema = nativeMetadataSchema();
    let inspected: InspectedTarget;
    try {
      inspected = await this.resolveTarget(args);
    } catch (error) {
      if (isMetadataWriteError(error)) {
        record.stage = "conflict";
        return errorResult("metadata_write_execute", "conflict", error.code, error.message);
      }
      record.stage = "conflict";
      return errorResult(
        "metadata_write_execute",
        "conflict",
        "approval_conflict",
        "Target item could not be confirmed",
      );
    }
    const item = inspected.item;
    if (
      inspected.state.itemKey !== record.target.itemKey ||
      inspected.state.libraryID !== record.target.libraryID ||
      inspected.state.itemID !== record.target.itemID
    ) {
      record.stage = "conflict";
      return errorResult(
        "metadata_write_execute",
        "conflict",
        "approval_conflict",
        "Target item identity does not match the approval",
      );
    }
    if (inspected.state.itemTypeID !== record.target.itemTypeID) {
      record.stage = "conflict";
      return errorResult(
        "metadata_write_execute",
        "conflict",
        "approval_conflict",
        "Target item type does not match the approval",
      );
    }

    // Decide isolated-write capability before the transaction can reload or
    // touch the shared cache. A host without an independent native write
    // object is refused here with zero shared writes, reloads or saves.
    if (
      !(await this.verifyIsolatedWriteCapability(
        item,
        schema,
        inspected.state,
        Array.isArray(record.request.creators),
      ))
    ) {
      record.stage = "failed";
      return errorResult(
        "metadata_write_execute",
        "failed",
        "write_failed",
        "The host cannot provide an isolated native write object",
      );
    }

    let plan: Json = {};
    let fieldChanges: Array<{ field: string; fieldID: number; result: string }> = [];
    let creatorsChange = false;
    let noChanges = false;
    let mutated = false;
    let isolatedWrite = false;
    const mutation: {
      baseline: TargetState | null;
      awaitBoundaryCrossed: boolean;
      appliedChanges: Array<{ field: string; result: string }>;
      creatorsApplied: boolean;
      creatorsAttempted: boolean;
      creatorsSnapshot: NormalizedCreator[] | null;
      creatorsFailureState: NormalizedCreator[] | null;
      creatorsResolvedBeforeUnwind: boolean;
      creatorsReloadedBeforeUnwind: boolean;
    } = {
      baseline: null,
      awaitBoundaryCrossed: false,
      appliedChanges: [],
      creatorsApplied: false,
      creatorsAttempted: false,
      creatorsSnapshot: null,
      creatorsFailureState: null,
      creatorsResolvedBeforeUnwind: false,
      creatorsReloadedBeforeUnwind: false,
    };
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        // Re-authorize inside the transaction: gate, library permission and
        // approval lifetime can all change while a queued transaction waits.
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        if (this.now() > record.expiresAt) {
          throw invalid("approval_expired", "The metadata write approval has expired");
        }
        const transactionPermissions = libraryPermissions(
          record.target.libraryID,
          isWriteEnabled(),
        );
        if (
          transactionPermissions.managerWriteEnabled !== true ||
          transactionPermissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        if (typeof item.reload !== "function") {
          throw invalid("approval_conflict", "Target item cannot be reloaded for verification");
        }
        // Never reload before confirming there are no unsaved local edits.
        assertNoUnsavedChanges(item);
        await item.reload(null, true);
        // Re-authorize with a fresh clock after the reload await. The earlier
        // check only covered the time before the transaction started waiting.
        if (record.stage !== "executing") {
          throw invalid("approval_conflict", "The metadata write approval is no longer active");
        }
        if (this.now() > record.expiresAt) {
          throw invalid("approval_expired", "The metadata write approval has expired");
        }
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        assertLiveRegularItem(item);
        const current = inspectItem(item, schema);
        if (
          current.state.itemKey !== record.target.itemKey ||
          current.state.libraryID !== record.target.libraryID ||
          current.state.itemID !== record.target.itemID ||
          current.state.itemTypeID !== record.target.itemTypeID
        ) {
          throw invalid("approval_conflict", "Target item identity does not match the approval");
        }
        if (current.state.digest !== record.state.digest) {
          throw invalid("item_changed", "Target item changed after the preview");
        }
        assertNoUnsavedChanges(item);
        const permissions = libraryPermissions(current.state.libraryID, isWriteEnabled());
        if (
          permissions.managerWriteEnabled !== true ||
          permissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        plan = buildMetadataPreviewPlan(
          current.snapshot,
          record.request,
          schema,
          permissions as MetadataPreviewPermissions,
        );
        if (planBindingDigest(plan) !== record.planDigest) {
          throw invalid("approval_conflict", "Target state no longer matches the approved plan");
        }
        fieldChanges = fieldChangesFromPlan(plan);
        creatorsChange = !!plan.creators && plan.creators.action === "change";
        if (fieldChanges.length === 0 && !creatorsChange) {
          noChanges = true;
          return;
        }
        const beforeFields = currentFieldMap(current.state);
        for (const change of fieldChanges) {
          validateFieldValue(change.field, change.fieldID, change.result);
          // The pre-write value must also be safely restorable before any
          // setter runs, otherwise a later undo could not be offered safely.
          validateFieldValue(change.field, change.fieldID, beforeFields.get(change.field) ?? "");
        }
        if (creatorsChange) {
          validateCreatorValues(plan.creators.requested || []);
          validateCreatorValues(current.state.creators);
        }
        const staged = this.stageMetadataChangesOnWorkingCopy(
          item,
          schema,
          current.state,
          fieldChanges.map((change) => ({ field: change.field, result: change.result })),
          creatorsChange,
          creatorsChange ? plan.creators.requested || [] : current.state.creators,
        );
        if (!staged.available || !staged.ok) {
          throw invalid(
            "write_failed",
            staged.available
              ? "The native working copy did not accept the planned changes"
              : "The host cannot provide an independent native working copy",
          );
        }
        await this.commitIsolatedMetadataWrite(
          item,
          schema,
          current.state,
          fieldChanges,
          creatorsChange,
          creatorsChange ? plan.creators.requested || [] : current.state.creators,
        );
        isolatedWrite = true;
      });
    } catch (error) {
      let recovery: FailureRecovery | null = null;
      const baselineDigest = record.state.digest;
      if (isMetadataWriteError(error)) {
        if (error.code === "approval_expired") {
          record.stage = "expired";
          return errorResult(
            "metadata_write_execute",
            "expired",
            "approval_expired",
            "The metadata write approval has expired",
          );
        }
        if (
          error.code === "approval_conflict" ||
          error.code === "item_changed" ||
          error.code === "unsaved_changes" ||
          error.code === "read_back_mismatch"
        ) {
          record.stage = "conflict";
          return errorResult("metadata_write_execute", "conflict", error.code, error.message);
        }
        if (error.code === "write_failed") {
          if (!recovery) recovery = await this.inspectUnmutatedFailure(item, schema);
          return this.classifyFailure(record, baselineDigest, recovery);
        }
        record.stage = "rejected";
        return errorResult("metadata_write_execute", "rejected", error.code, error.message);
      }
      if (!recovery) recovery = await this.inspectUnmutatedFailure(item, schema);
      return this.classifyFailure(record, baselineDigest, recovery);
    }

    // Independent read-back after commit (or after no-op verification).
    // Never overwrite an external unsaved edit that arrived after commit:
    // only reload the shared object when its cache is clean and still shows
    // exactly our committed plan. Otherwise keep the edit and report the
    // accurate committed-but-unverified outcome.
    const expectedPostCreators: NormalizedCreator[] = creatorsChange
      ? plan.creators.requested || []
      : record.state.creators;
    const sharedCacheSafe =
      readUnsavedState(item) === "clean" &&
      (isolatedWrite ||
        cacheMatchesPlan(
          item,
          schema,
          record.state,
          fieldChanges,
          creatorsChange,
          expectedPostCreators,
        ));
    if (!sharedCacheSafe) {
      record.stage = "unverified";
      return errorResult(
        "metadata_write_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The metadata write was committed but the shared cache has external changes; read-back was skipped",
        !noChanges,
        { readBackVerified: false, operation: null },
      );
    }
    let afterState: TargetState;
    try {
      if (typeof item.reload !== "function") {
        throw new Error("reload unavailable");
      }
      await item.reload(null, true);
      const after = inspectItem(item, schema);
      if (
        after.state.itemKey !== record.target.itemKey ||
        after.state.libraryID !== record.target.libraryID ||
        after.state.itemID !== record.target.itemID ||
        after.state.itemTypeID !== record.target.itemTypeID
      ) {
        throw new Error("identity changed");
      }
      afterState = after.state;
    } catch {
      record.stage = "unverified";
      return errorResult(
        "metadata_write_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The metadata write was committed but could not be verified by read-back",
        !noChanges,
        { readBackVerified: false, operation: null },
      );
    }

    if (noChanges) {
      record.stage = "consumed";
      if (afterState.digest !== record.state.digest) {
        return errorResult(
          "metadata_write_execute",
          "conflict",
          "approval_conflict",
          "Target item changed during the no-op verification",
          false,
          { readBackVerified: false, operation: null },
        );
      }
      return stableResult("metadata_write_execute", "no_changes", true, false, {
        readBackVerified: true,
        data: {
          itemKey: record.target.itemKey,
          libraryID: record.target.libraryID,
          itemID: record.target.itemID,
          itemType: record.target.itemType,
          itemTypeID: record.target.itemTypeID,
          version: afterState.version,
          dateModified: afterState.dateModified,
          appliedFields: [],
          appliedCreators: false,
          beforeStateDigest: record.state.digest,
          afterStateDigest: afterState.digest,
        },
        operation: { operationId: null, undoAvailable: false, sessionBound: true },
      });
    }

    const beforeFields = currentFieldMap(record.state);
    const afterFields = currentFieldMap(afterState);
    let verified = afterFields.size === record.state.fields.length;
    if (verified) {
      for (const [name, beforeValue] of beforeFields) {
        const change = fieldChanges.find((entry) => entry.field === name);
        const expected = change ? change.result : beforeValue;
        if (afterFields.get(name) !== expected) {
          verified = false;
          break;
        }
      }
    }
    if (verified) {
      const requestedCreators: NormalizedCreator[] = creatorsChange
        ? plan.creators.requested || []
        : record.state.creators;
      if (
        JSON.stringify(creatorsCanonical(afterState.creators)) !==
        JSON.stringify(creatorsCanonical(requestedCreators))
      ) {
        verified = false;
      }
    }
    if (verified) {
      if (
        JSON.stringify(afterState.tags) !== JSON.stringify(record.state.tags) ||
        JSON.stringify(afterState.collections) !== JSON.stringify(record.state.collections)
      ) {
        verified = false;
      }
    }
    if (!verified) {
      record.stage = "unverified";
      return errorResult(
        "metadata_write_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The metadata write was committed but read-back did not match the approved plan",
        true,
        { readBackVerified: false, operation: null },
      );
    }

    const createdAt = this.now();
    const operationId = this.nextToken();
    const fieldChangesApplied: FieldChange[] = fieldChanges.map((change) => ({
      field: change.field,
      fieldID: change.fieldID,
      before: currentFieldMap(record.state).get(change.field) ?? "",
      after: change.result,
    }));
    const operation: OperationRecord = {
      operationId,
      target: { ...record.target },
      beforeState: record.state,
      afterState,
      fieldChanges: fieldChangesApplied,
      creatorsChanged: creatorsChange,
      beforeCreators: record.state.creators,
      afterCreators: afterState.creators,
      createdAt,
      expiresAt: createdAt + this.undoTtlMs,
      undoState: "available",
    };
    this.operations.set(operationId, operation);
    record.stage = "consumed";
    return stableResult("metadata_write_execute", "applied", true, true, {
      readBackVerified: true,
      data: {
        itemKey: record.target.itemKey,
        libraryID: record.target.libraryID,
        itemID: record.target.itemID,
        itemType: record.target.itemType,
        itemTypeID: record.target.itemTypeID,
        version: afterState.version,
        dateModified: afterState.dateModified,
        appliedFields: fieldChanges.map((change) => change.field),
        appliedCreators: creatorsChange,
        beforeStateDigest: record.state.digest,
        afterStateDigest: afterState.digest,
      },
      operation: {
        operationId,
        undoAvailable: true,
        undoExpiresAt: new Date(operation.expiresAt).toISOString(),
        sessionBound: true,
      },
    });
  }

  private undoFailure(
    status: string,
    undoStatus: string,
    code: MetadataWriteErrorCode | string,
    message: string,
    extra: Json = {},
  ): Json {
    return {
      success: false,
      action: "metadata_undo_preview",
      status,
      executed: false,
      error: { code, message },
      undoPreview: {
        version: METADATA_WRITE_VERSION,
        mode: "protected_metadata_undo_preview",
        status: undoStatus,
        executable: false,
        ...extra,
      },
    };
  }

  async undoPreview(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
    operationId: string;
  }): Promise<Json> {
    const operation = this.operations.get(args.operationId);
    if (!operation) {
      return this.undoFailure(
        "rejected",
        "undo_unavailable",
        "unknown_operation",
        "Unknown metadata write operation",
      );
    }
    if (operation.undoState === "undone") {
      return this.undoFailure(
        "rejected",
        "already_undone",
        "undo_already_used",
        "This metadata write operation has already been undone",
        { operationId: operation.operationId },
      );
    }
    const now = this.now();
    if (now > operation.expiresAt) {
      return this.undoFailure(
        "expired",
        "undo_expired",
        "undo_expired",
        "The undo window for this operation has expired",
        { operationId: operation.operationId },
      );
    }
    if (
      args.itemKey !== operation.target.itemKey ||
      positiveInteger(args.libraryID) !== operation.target.libraryID ||
      (args.itemID !== undefined && positiveInteger(args.itemID) !== operation.target.itemID)
    ) {
      return this.undoFailure(
        "rejected",
        "undo_unavailable",
        "approval_conflict",
        "Target locator does not match the recorded operation",
        { operationId: operation.operationId },
      );
    }
    let inspected: InspectedTarget;
    try {
      inspected = await this.resolveTarget(args);
    } catch (error) {
      const code = isMetadataWriteError(error) ? error.code : "approval_conflict";
      const message = isMetadataWriteError(error) ? error.message : "Target item could not be confirmed";
      return this.undoFailure("conflict", "undo_conflict", code, message, {
        operationId: operation.operationId,
      });
    }
    if (
      inspected.state.itemKey !== operation.target.itemKey ||
      inspected.state.libraryID !== operation.target.libraryID ||
      inspected.state.itemID !== operation.target.itemID
    ) {
      return this.undoFailure(
        "rejected",
        "undo_unavailable",
        "approval_conflict",
        "Target item does not match the recorded operation",
        { operationId: operation.operationId },
      );
    }
    if (inspected.state.itemTypeID !== operation.target.itemTypeID) {
      return this.undoFailure("conflict", "undo_conflict", "approval_conflict", "Target item type changed after the write", {
        operationId: operation.operationId,
      });
    }
    try {
      if (typeof inspected.item.reload !== "function") throw new Error("reload unavailable");
      if (readUnsavedState(inspected.item) !== "clean") {
        throw invalid("unsaved_changes", "Target item has unsaved changes");
      }
      await inspected.item.reload(null, true);
      inspected = inspectItem(inspected.item, nativeMetadataSchema());
    } catch {
      return this.undoFailure(
        "conflict",
        "undo_conflict",
        "read_back_mismatch",
        "Target item state could not be read for undo preview",
        { operationId: operation.operationId },
      );
    }
    if (inspected.state.digest !== operation.afterState.digest) {
      return this.undoFailure(
        "conflict",
        "undo_conflict",
        "undo_conflict",
        "The item changed after the verified write; undo would overwrite a later edit",
        { operationId: operation.operationId },
      );
    }
    // Validate that every recorded pre-write value can still be restored stably.
    try {
      for (const change of operation.fieldChanges) {
        validateFieldValue(change.field, change.fieldID, change.before);
      }
      if (operation.creatorsChanged) {
        validateCreatorValues(operation.beforeCreators);
      }
    } catch (error) {
      const code = isMetadataWriteError(error) ? error.code : "value_not_stable";
      return this.undoFailure(
        "conflict",
        "undo_conflict",
        code,
        "The recorded pre-write values cannot be restored safely",
        { operationId: operation.operationId },
      );
    }
    const token = this.nextToken();
    const createdAt = this.now();
    const expiresAt = createdAt + this.undoTokenTtlMs;
    const record: UndoApprovalRecord = {
      token,
      operationId: operation.operationId,
      afterStateDigest: operation.afterState.digest,
      changedFields: operation.fieldChanges.map((change) => change.field),
      restoresCreators: operation.creatorsChanged,
      createdAt,
      expiresAt,
      stage: "issued",
    };
    this.undoApprovals.set(token, record);
    return {
      success: true,
      action: "metadata_undo_preview",
      status: "undo_ready",
      executed: false,
      readOnly: true,
      undoPreview: {
        version: METADATA_WRITE_VERSION,
        mode: "protected_metadata_undo_preview",
        status: "undo_ready",
        executable: true,
        operationId: operation.operationId,
        target: {
          itemKey: operation.target.itemKey,
          itemID: operation.target.itemID,
          libraryID: operation.target.libraryID,
          itemType: operation.target.itemType,
          itemTypeID: operation.target.itemTypeID,
        },
        restoreFields: operation.fieldChanges.map((change) => change.field),
        restoreCreators: operation.creatorsChanged,
        requiresConfirmation: true,
        undoToken: token,
        issuedAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        sessionBound: true,
      },
    };
  }

  private classifyUndoFailure(
    operation: OperationRecord,
    tokenRecord: UndoApprovalRecord,
    baselineDigest: string,
    recovery: FailureRecovery,
  ): Json {
    tokenRecord.stage = "consumed";
    if (recovery.known && recovery.dbDigest === baselineDigest && !recovery.untrusted) {
      operation.undoState = "available";
      return errorResult(
        "metadata_undo_execute",
        "failed",
        "write_failed",
        "The undo write failed and the transaction was rolled back",
      );
    }
    if (recovery.known && recovery.matchesCommitted) {
      operation.undoState = "unverified";
      return errorResult(
        "metadata_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The undo was committed but could not be verified by read-back; do not blindly retry",
        true,
        { readBackVerified: false },
      );
    }
    operation.undoState = "unverified";
    return errorResult(
      "metadata_undo_execute",
      "uncertain",
      "write_state_uncertain",
      "The undo write outcome could not be confirmed; do not blindly retry",
      null,
    );
  }

  async undoExecute(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
    undoToken: string;
  }): Promise<Json> {
    const tokenRecord = this.undoApprovals.get(args.undoToken);
    if (!tokenRecord) {
      return errorResult(
        "metadata_undo_execute",
        "rejected",
        "unknown_approval",
        "Unknown undo approval",
      );
    }
    if (tokenRecord.stage !== "issued") {
      return errorResult(
        "metadata_undo_execute",
        "rejected",
        "undo_already_used",
        "This undo approval has already been used",
      );
    }
    const now = this.now();
    if (now > tokenRecord.expiresAt) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "metadata_undo_execute",
        "expired",
        "undo_expired",
        "The undo approval has expired",
      );
    }
    const operation = this.operations.get(tokenRecord.operationId);
    if (!operation) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "metadata_undo_execute",
        "rejected",
        "unknown_operation",
        "Unknown metadata write operation",
      );
    }
    if (operation.undoState === "undone") {
      tokenRecord.stage = "consumed";
      return errorResult(
        "metadata_undo_execute",
        "rejected",
        "undo_already_used",
        "This metadata write operation has already been undone",
      );
    }
    if (now > operation.expiresAt) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "metadata_undo_execute",
        "expired",
        "undo_expired",
        "The undo window for this operation has expired",
      );
    }
    if (
      args.itemKey !== operation.target.itemKey ||
      positiveInteger(args.libraryID) !== operation.target.libraryID ||
      (args.itemID !== undefined && positiveInteger(args.itemID) !== operation.target.itemID)
    ) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "metadata_undo_execute",
        "rejected",
        "approval_conflict",
        "Target locator does not match the recorded operation",
      );
    }
    tokenRecord.stage = "executing";
    operation.undoState = "executing";
    let inspected: InspectedTarget;
    try {
      inspected = await this.resolveTarget(args);
    } catch (error) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      const code = isMetadataWriteError(error) ? error.code : "approval_conflict";
      const message = isMetadataWriteError(error) ? error.message : "Target item could not be confirmed";
      return errorResult("metadata_undo_execute", "conflict", code, message);
    }
    if (
      inspected.state.itemKey !== operation.target.itemKey ||
      inspected.state.libraryID !== operation.target.libraryID ||
      inspected.state.itemID !== operation.target.itemID
    ) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      return errorResult(
        "metadata_undo_execute",
        "rejected",
        "approval_conflict",
        "Target item does not match the recorded operation",
      );
    }
    const item = inspected.item;
    const schema = nativeMetadataSchema();
    if (
      !(await this.verifyIsolatedWriteCapability(
        item,
        schema,
        inspected.state,
        operation.creatorsChanged,
      ))
    ) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      return errorResult(
        "metadata_undo_execute",
        "failed",
        "write_failed",
        "The host cannot provide an isolated native write object",
      );
    }
    let mutated = false;
    let isolatedWrite = false;
    const mutation: {
      baseline: TargetState | null;
      awaitBoundaryCrossed: boolean;
      appliedChanges: Array<{ field: string; result: string }>;
      creatorsApplied: boolean;
      creatorsAttempted: boolean;
      creatorsSnapshot: NormalizedCreator[] | null;
      creatorsFailureState: NormalizedCreator[] | null;
      creatorsResolvedBeforeUnwind: boolean;
      creatorsReloadedBeforeUnwind: boolean;
    } = {
      baseline: null,
      awaitBoundaryCrossed: false,
      appliedChanges: [],
      creatorsApplied: false,
      creatorsAttempted: false,
      creatorsSnapshot: null,
      creatorsFailureState: null,
      creatorsResolvedBeforeUnwind: false,
      creatorsReloadedBeforeUnwind: false,
    };
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        // Re-authorize inside the restore transaction as well.
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        const txNow = this.now();
        if (txNow > tokenRecord.expiresAt) {
          throw invalid("undo_expired", "The undo approval has expired");
        }
        if (txNow > operation.expiresAt) {
          throw invalid("undo_expired", "The undo window for this operation has expired");
        }
        const txPermissions = libraryPermissions(
          operation.target.libraryID,
          isWriteEnabled(),
        );
        if (
          txPermissions.managerWriteEnabled !== true ||
          txPermissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        if (typeof item.reload !== "function") {
          throw invalid("approval_conflict", "Target item cannot be reloaded for verification");
        }
        assertNoUnsavedChanges(item);
        await item.reload(null, true);
        // Fresh re-authorization after the reload await: token and operation
        // lifetime, binding, gate, library permission, liveness, identity,
        // digest and unsaved state are all checked again before any setter.
        if (tokenRecord.stage !== "executing") {
          throw invalid("approval_conflict", "The undo approval is no longer active");
        }
        if (operation.undoState !== "executing") {
          throw invalid("approval_conflict", "The metadata write operation is no longer active");
        }
        if (
          tokenRecord.operationId !== operation.operationId ||
          tokenRecord.afterStateDigest !== operation.afterState.digest
        ) {
          throw invalid("approval_conflict", "The undo approval does not match the recorded operation");
        }
        const afterReloadNow = this.now();
        if (afterReloadNow > tokenRecord.expiresAt) {
          throw invalid("undo_expired", "The undo approval has expired");
        }
        if (afterReloadNow > operation.expiresAt) {
          throw invalid("undo_expired", "The undo window for this operation has expired");
        }
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        assertLiveRegularItem(item);
        const current = inspectItem(item, schema);
        if (
          current.state.itemKey !== operation.target.itemKey ||
          current.state.libraryID !== operation.target.libraryID ||
          current.state.itemID !== operation.target.itemID ||
          current.state.itemTypeID !== operation.target.itemTypeID
        ) {
          throw invalid("approval_conflict", "Target item identity does not match the recorded operation");
        }
        if (current.state.digest !== tokenRecord.afterStateDigest) {
          throw invalid("undo_conflict", "The item changed after the verified write; undo refused");
        }
        assertNoUnsavedChanges(item);
        const afterPermissions = libraryPermissions(current.state.libraryID, isWriteEnabled());
        if (
          afterPermissions.managerWriteEnabled !== true ||
          afterPermissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        for (const change of operation.fieldChanges) {
          validateFieldValue(change.field, change.fieldID, change.before);
        }
        if (operation.creatorsChanged) {
          validateCreatorValues(operation.beforeCreators);
        }
        const staged = this.stageMetadataChangesOnWorkingCopy(
          item,
          schema,
          current.state,
          operation.fieldChanges.map((change) => ({
            field: change.field,
            result: change.before,
          })),
          operation.creatorsChanged,
          operation.creatorsChanged
            ? operation.beforeCreators
            : current.state.creators,
        );
        if (!staged.available || !staged.ok) {
          throw invalid(
            "write_failed",
            staged.available
              ? "The native working copy did not accept the planned restore changes"
              : "The host cannot provide an independent native working copy",
          );
        }
        await this.commitIsolatedMetadataWrite(
          item,
          schema,
          current.state,
          operation.fieldChanges.map((change) => ({
            field: change.field,
            result: change.before,
          })),
          operation.creatorsChanged,
          operation.creatorsChanged
            ? operation.beforeCreators
            : current.state.creators,
        );
        isolatedWrite = true;
      });
    } catch (error) {
      let recovery: FailureRecovery | null = null;
      const baselineDigest = operation.afterState.digest;
      tokenRecord.stage = "consumed";
      if (isMetadataWriteError(error)) {
        if (error.code === "undo_expired") {
          operation.undoState = "available";
          return errorResult(
            "metadata_undo_execute",
            "expired",
            "undo_expired",
            "The undo approval has expired",
          );
        }
        if (error.code === "undo_conflict" || error.code === "approval_conflict") {
          operation.undoState = "available";
          return errorResult("metadata_undo_execute", "conflict", "undo_conflict", error.message);
        }
        if (error.code === "unsaved_changes" || error.code === "read_back_mismatch") {
          operation.undoState = "available";
          return errorResult("metadata_undo_execute", "conflict", error.code, error.message);
        }
        if (error.code === "write_failed") {
          if (!recovery) recovery = await this.inspectUnmutatedFailure(item, schema);
          return this.classifyUndoFailure(operation, tokenRecord, baselineDigest, recovery);
        }
        operation.undoState = "available";
        return errorResult("metadata_undo_execute", "rejected", error.code, error.message);
      }
      if (!recovery) recovery = await this.inspectUnmutatedFailure(item, schema);
      return this.classifyUndoFailure(operation, tokenRecord, baselineDigest, recovery);
    }

    // Independent read-back after undo commit. Preserve any external
    // unsaved edit added after commit instead of reloading over it.
    const restoredChanges = operation.fieldChanges.map((change) => ({
      field: change.field,
      fieldID: change.fieldID,
      result: change.before,
    }));
    const expectedRestoredCreators: NormalizedCreator[] = operation.creatorsChanged
      ? operation.beforeCreators
      : operation.afterState.creators;
    const sharedCacheSafe =
      readUnsavedState(item) === "clean" &&
      (isolatedWrite ||
        cacheMatchesPlan(
          item,
          schema,
          operation.beforeState,
          restoredChanges,
          operation.creatorsChanged,
          expectedRestoredCreators,
        ));
    if (!sharedCacheSafe) {
      operation.undoState = "unverified";
      return errorResult(
        "metadata_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The undo was committed but the shared cache has external changes; read-back was skipped",
        true,
        { readBackVerified: false },
      );
    }
    let afterState: TargetState;
    try {
      if (typeof item.reload !== "function") throw new Error("reload unavailable");
      await item.reload(null, true);
      const after = inspectItem(item, schema);
      if (
        after.state.itemKey !== operation.target.itemKey ||
        after.state.libraryID !== operation.target.libraryID ||
        after.state.itemID !== operation.target.itemID ||
        after.state.itemTypeID !== operation.target.itemTypeID
      ) {
        throw new Error("identity changed");
      }
      afterState = after.state;
    } catch {
      operation.undoState = "unverified";
      return errorResult(
        "metadata_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The undo was committed but could not be verified by read-back",
        true,
        { readBackVerified: false },
      );
    }
    const beforeFields = currentFieldMap(operation.beforeState);
    const afterFields = currentFieldMap(afterState);
    let verified = afterFields.size === operation.beforeState.fields.length;
    if (verified) {
      for (const [name, value] of beforeFields) {
        if (afterFields.get(name) !== value) {
          verified = false;
          break;
        }
      }
    }
    if (verified) {
      const expectedCreators = operation.creatorsChanged
        ? operation.beforeCreators
        : operation.afterCreators;
      if (
        JSON.stringify(creatorsCanonical(afterState.creators)) !==
        JSON.stringify(creatorsCanonical(expectedCreators))
      ) {
        verified = false;
      }
    }
    if (verified) {
      if (
        JSON.stringify(afterState.tags) !== JSON.stringify(operation.afterState.tags) ||
        JSON.stringify(afterState.collections) !== JSON.stringify(operation.afterState.collections)
      ) {
        verified = false;
      }
    }
    if (!verified) {
      operation.undoState = "unverified";
      return errorResult(
        "metadata_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The undo was committed but read-back did not match the recorded pre-write state",
        true,
        { readBackVerified: false },
      );
    }
    tokenRecord.stage = "consumed";
    operation.undoState = "undone";
    return stableResult("metadata_undo_execute", "restored", true, true, {
      readBackVerified: true,
      data: {
        operationId: operation.operationId,
        itemKey: operation.target.itemKey,
        libraryID: operation.target.libraryID,
        itemID: operation.target.itemID,
        itemType: operation.target.itemType,
        itemTypeID: operation.target.itemTypeID,
        version: afterState.version,
        dateModified: afterState.dateModified,
        restoredFields: operation.fieldChanges.map((change) => change.field),
        restoredCreators: operation.creatorsChanged,
        beforeStateDigest: operation.afterState.digest,
        afterStateDigest: afterState.digest,
      },
      operation: { operationId: operation.operationId, undoAvailable: false },
    });
  }
}
