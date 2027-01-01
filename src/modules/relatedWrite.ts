/**
 * M03d · protected bidirectional Related relation management and same-session undo.
 *
 * Protocol (all server-side state lives in memory for this Zotero session):
 *  1. get_item_details { relatedPreview: { action, relatedItemKey|relatedItemID } }
 *     returns the unchanged legacy item details plus relatedPreview with both
 *     native directions (A->B and B->A) read independently and the planned change
 *     per direction. Top-level issueRelatedApproval:true additionally returns an
 *     opaque, single-use, expiring approval bound to both item identities, the
 *     original pair snapshot and the server-recomputed plan.
 *  2. write_metadata { itemKey, relatedWrite: { action:"execute", approvalToken } }
 *     mutates both ends inside one native transaction using detached native
 *     working objects only (never setter/save on shared cached items), revalidates
 *     live conditions after every async wait and before the final save of each
 *     end, rolls both ends back on any second-end failure, then independently
 *     reads both persisted ends back before refreshing the native cache and
 *     recording an undoable operation.
 *  3. write_metadata.relatedWrite { action:"undoPreview", operationId } returns a
 *     read-only inverse plan and an undo token only while both ends still match
 *     the verified post-operation state.
 *  4. write_metadata.relatedWrite { action:"undoExecute", undoToken } applies the
 *     exact inverse per-direction changes in one native transaction, verifies
 *     the restored directions and unrelated data, and marks the operation undone.
 *
 * Responses only contain keys/IDs, booleans, counts, hashes, stable codes and
 * timestamps; raw field values, creator names, notes, attachments and relation
 * URIs are never echoed.
 */

import { libraryPermissions } from "./objectLocator";
import { isWriteEnabled } from "./toolAccess";
import {
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_UNDO_TOKEN_TTL_MS,
  DEFAULT_UNDO_TTL_MS,
  acquireDetachedNativeItem,
  cloneJson,
  defaultToken,
  digestString,
  errorResult,
  isPlainObject,
  positiveInteger,
  readUnsavedState,
  saveDetachedNativeItem,
  stableResult,
} from "./metadataWrite";

type Json = Record<string, any>;

export const RELATED_WRITE_VERSION = 1;

export type RelatedWriteAction = "execute" | "undoPreview" | "undoExecute";
export type RelatedRelationAction = "establish" | "remove";

export type RelatedWriteErrorCode =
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
  | "undo_unavailable"
  | "self_relation_not_allowed"
  | "target_not_found"
  | "target_not_regular"
  | "target_deleted"
  | "wrong_library"
  | "identity_conflict"
  | "permission_denied"
  | "permission_unknown"
  | "write_disabled"
  | "relation_api_unavailable"
  | "write_failed"
  | "write_state_uncertain"
  | "read_back_mismatch"
  | "cache_conflict"
  | "token_generation_unavailable"
  | "preview_plan_mismatch"
  | "internal_error";

export class RelatedWriteError extends Error {
  readonly code: RelatedWriteErrorCode;
  readonly safe = true;

  constructor(code: RelatedWriteErrorCode, message: string) {
    super(message);
    this.name = "RelatedWriteError";
    this.code = code;
  }
}

export function isRelatedWriteError(error: unknown): error is RelatedWriteError {
  return error instanceof RelatedWriteError;
}

function invalid(code: RelatedWriteErrorCode, message: string): RelatedWriteError {
  return new RelatedWriteError(code, message);
}

export interface ParsedRelatedPreviewRequest {
  action: RelatedRelationAction;
  relatedItemKey: string | null;
  relatedItemID: number | null;
}

export interface ParsedRelatedWriteRequest {
  action: RelatedWriteAction;
  approvalToken?: string;
  operationId?: string;
  undoToken?: string;
}

export interface RelatedWriteServiceOptions {
  now?: () => number;
  token?: () => string;
  approvalTtlMs?: number;
  undoTtlMs?: number;
  undoTokenTtlMs?: number;
  cacheGuard?: {
    isUntrusted: (item: any) => boolean;
    markUntrusted: (item: any) => void;
  };
}

export interface RelatedTargetRef {
  itemKey: string;
  itemID: number;
  libraryID: number;
}

export interface RelatedItemState {
  itemID: number;
  libraryID: number;
  itemKey: string;
  itemTypeID: number;
  itemType: string;
  version: number | null;
  dateModified: string | null;
  relations: Record<string, string[]>;
  selfUri: string;
  contentDigest: string;
  relationsDigest: string;
  stateDigest: string;
}

export interface RelatedDirectionChange {
  direction: "a_to_b" | "b_to_a";
  itemKey: string;
  peerItemKey: string;
  from: boolean;
  to: boolean;
  operation: "add" | "remove" | "no_op";
  changed: boolean;
}

export interface RelatedPairPlan {
  action: RelatedRelationAction;
  state: {
    aToB: boolean;
    bToA: boolean;
    classification: "none" | "a_to_b" | "b_to_a" | "bidirectional";
    unidirectional: boolean;
  };
  changes: {
    aToB: RelatedDirectionChange;
    bToA: RelatedDirectionChange;
  };
  expectedSourceRelations: Record<string, string[]>;
  expectedRelatedRelations: Record<string, string[]>;
  endsChanged: number;
  status: "planned" | "no_changes";
  planDigest: string;
}

const PREVIEW_KEYS = new Set(["action", "relatedItemKey", "relatedItemID"]);
const TOP_LEVEL_KEYS = new Set([
  "itemKey",
  "itemID",
  "libraryID",
  "libraryRef",
  "relatedWrite",
]);
const WRITE_REQUEST_KEYS = new Set([
  "action",
  "approvalToken",
  "operationId",
  "undoToken",
]);

const REQUIRED_RELATED_METHODS = [
  "getRelations",
  "addRelatedItem",
  "removeRelatedItem",
  "hasChanged",
  "isRegularItem",
  "save",
  "getField",
  "getUsedFields",
  "getCreators",
  "getTags",
  "getCollections",
  "getNotes",
  "getAttachments",
];

function requireTokenString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw invalid("invalid_request", label + " is required and must be a non-empty string");
  }
  return value;
}

function validKeyString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    !/\s/.test(value)
  );
}

export function parseRelatedPreviewRequest(raw: unknown): ParsedRelatedPreviewRequest {
  if (!isPlainObject(raw)) {
    throw invalid("invalid_request", "relatedPreview must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!PREVIEW_KEYS.has(key)) {
      throw invalid("invalid_request", "relatedPreview has unsupported properties");
    }
  }
  const action = raw.action;
  if (action !== "establish" && action !== "remove") {
    throw invalid("invalid_request", "relatedPreview.action must be establish or remove");
  }
  let relatedItemKey: string | null = null;
  if (raw.relatedItemKey !== undefined) {
    if (!validKeyString(raw.relatedItemKey)) {
      throw invalid("invalid_request", "Invalid relatedItemKey");
    }
    relatedItemKey = raw.relatedItemKey;
  }
  let relatedItemID: number | null = null;
  if (raw.relatedItemID !== undefined) {
    const parsed = positiveInteger(raw.relatedItemID);
    if (parsed === null) {
      throw invalid("invalid_request", "Invalid relatedItemID");
    }
    relatedItemID = parsed;
  }
  if (relatedItemKey === null && relatedItemID === null) {
    throw invalid("invalid_request", "relatedPreview requires relatedItemKey or relatedItemID");
  }
  return { action, relatedItemKey, relatedItemID };
}

/**
 * Validates the protected related-write envelope. Never falls back to legacy
 * fields/creators or another protected write kind.
 */
export function parseRelatedWriteEnvelope(input: unknown): ParsedRelatedWriteRequest {
  if (!isPlainObject(input)) {
    throw invalid("invalid_request", "Protected related write request is invalid");
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      if (key === "fields" || key === "creators") {
        throw invalid(
          "legacy_fields_not_allowed",
          "Protected related write cannot include legacy fields or creators",
        );
      }
      if (key === "metadataWrite") {
        throw invalid("invalid_request", "relatedWrite cannot be combined with metadataWrite");
      }
      if (key === "typeChangeWrite") {
        throw invalid("invalid_request", "relatedWrite cannot be combined with typeChangeWrite");
      }
      throw invalid("invalid_request", "Protected related write has unsupported properties");
    }
  }
  return parseRelatedWriteRequest(input.relatedWrite);
}

export function parseRelatedWriteRequest(raw: unknown): ParsedRelatedWriteRequest {
  if (!isPlainObject(raw)) {
    throw invalid("invalid_request", "relatedWrite must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!WRITE_REQUEST_KEYS.has(key)) {
      throw invalid("invalid_request", "relatedWrite has unsupported properties");
    }
  }
  const action = raw.action;
  if (action !== "execute" && action !== "undoPreview" && action !== "undoExecute") {
    throw invalid(
      "invalid_request",
      "relatedWrite.action must be execute, undoPreview or undoExecute",
    );
  }
  if (action === "execute") {
    if (raw.operationId !== undefined || raw.undoToken !== undefined) {
      throw invalid("invalid_request", "relatedWrite.execute accepts only approvalToken");
    }
    return {
      action,
      approvalToken: requireTokenString(raw.approvalToken, "relatedWrite.approvalToken"),
    };
  }
  if (action === "undoPreview") {
    if (raw.approvalToken !== undefined || raw.undoToken !== undefined) {
      throw invalid("invalid_request", "relatedWrite.undoPreview accepts only operationId");
    }
    return {
      action,
      operationId: requireTokenString(raw.operationId, "relatedWrite.operationId"),
    };
  }
  if (raw.approvalToken !== undefined || raw.operationId !== undefined) {
    throw invalid("invalid_request", "relatedWrite.undoExecute accepts only undoToken");
  }
  return {
    action,
    undoToken: requireTokenString(raw.undoToken, "relatedWrite.undoToken"),
  };
}

export function relatedEnvelopeFailureResult(error: unknown): Json {
  if (isRelatedWriteError(error)) {
    return errorResult("related_write", "rejected", error.code, error.message);
  }
  return errorResult(
    "related_write",
    "rejected",
    "invalid_request",
    "Protected related write request is invalid",
  );
}

function canonicalize(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value: any): string {
  const encoded = JSON.stringify(canonicalize(value));
  return encoded === undefined ? "undefined" : encoded;
}

function relationPredicate(): string {
  let predicate: unknown;
  try {
    predicate = (Zotero as any)?.Relations?.relatedItemPredicate;
  } catch {
    predicate = undefined;
  }
  if (typeof predicate !== "string" || predicate.length === 0) {
    throw invalid("relation_api_unavailable", "Native related-item relation API is unavailable");
  }
  return predicate;
}

function itemURI(item: any): string {
  const api = (Zotero as any)?.URI;
  if (!api || typeof api.getItemURI !== "function") {
    throw invalid("relation_api_unavailable", "Native item URI API is unavailable");
  }
  let uri: unknown;
  try {
    uri = api.getItemURI(item);
  } catch {
    throw invalid("relation_api_unavailable", "Native item URI could not be resolved");
  }
  if (typeof uri !== "string" || uri.length === 0) {
    throw invalid("relation_api_unavailable", "Native item URI could not be resolved");
  }
  return uri;
}

function safeItemTypeName(id: number): string {
  try {
    const api = (Zotero as any)?.ItemTypes;
    if (api && typeof api.getName === "function") {
      const name = api.getName(id);
      if (typeof name === "string") return name;
    }
  } catch {
    // identity is confirmed by itemTypeID; the display name is optional
  }
  return "";
}

function canonicalRelations(raw: unknown): Record<string, string[]> {
  if (!isPlainObject(raw)) {
    throw invalid("read_back_mismatch", "Item relations could not be read");
  }
  const output: Record<string, string[]> = {};
  for (const predicate of Object.keys(raw).sort()) {
    const list = raw[predicate];
    if (!Array.isArray(list)) {
      throw invalid("read_back_mismatch", "Item relations could not be read");
    }
    const uris: string[] = [];
    for (const uri of list) {
      if (typeof uri !== "string" || uri.length === 0) {
        throw invalid("read_back_mismatch", "Item relations could not be read");
      }
      uris.push(uri);
    }
    if (uris.length > 0) output[predicate] = uris.sort();
  }
  return output;
}

function cloneRelations(relations: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const predicate of Object.keys(relations).sort()) {
    out[predicate] = [...relations[predicate]];
  }
  return out;
}

function relationsEqual(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function hasRelated(
  relations: Record<string, string[]>,
  predicate: string,
  peerUri: string,
): boolean {
  const list = relations[predicate];
  return Array.isArray(list) && list.includes(peerUri);
}

function applyDirection(
  relations: Record<string, string[]>,
  predicate: string,
  peerUri: string,
  present: boolean,
): Record<string, string[]> {
  const out = cloneRelations(relations);
  let list = out[predicate] ? [...out[predicate]] : [];
  if (present) {
    if (!list.includes(peerUri)) list.push(peerUri);
    out[predicate] = [...new Set(list)].sort();
  } else {
    list = list.filter((uri) => uri !== peerUri);
    if (list.length > 0) out[predicate] = list.sort();
    else delete out[predicate];
  }
  return out;
}

function sortedCanonicalList(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw invalid("read_back_mismatch", "Item state could not be read");
  }
  let copy: unknown;
  try {
    copy = cloneJson(value);
  } catch {
    throw invalid("read_back_mismatch", "Item state could not be read");
  }
  if (!Array.isArray(copy)) {
    throw invalid("read_back_mismatch", "Item state could not be read");
  }
  return copy
    .map((entry) => canonicalize(entry))
    .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
}

function readRequiredList(item: any, method: string): unknown[] {
  if (!item || typeof item[method] !== "function") {
    throw invalid("read_back_mismatch", "Item state could not be read");
  }
  let value: unknown;
  try {
    value = item[method]();
  } catch {
    throw invalid("read_back_mismatch", "Item state could not be read");
  }
  return sortedCanonicalList(value);
}

function inspectState(item: any): RelatedItemState {
  if (!item || typeof item !== "object") {
    throw invalid("identity_conflict", "Target item could not be resolved");
  }
  let nativeID: number | null = null;
  try {
    nativeID = positiveInteger(item.id);
  } catch {
    nativeID = null;
  }
  if (nativeID === null) {
    throw invalid("identity_conflict", "Target item identity could not be confirmed");
  }
  let deleted: unknown;
  let deletedReadable = true;
  try {
    deleted = item.deleted;
  } catch {
    deletedReadable = false;
  }
  if (!deletedReadable) {
    throw invalid("target_deleted", "Target item deletion state could not be read");
  }
  if (deleted === true) throw invalid("target_deleted", "Target item is in the trash");
  if (deleted !== false) {
    throw invalid("target_deleted", "Target item deletion state could not be confirmed");
  }
  let regular = false;
  try {
    regular = typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    regular = false;
  }
  if (!regular) throw invalid("target_not_regular", "Target item is not a regular item");
  let key: unknown;
  let library: unknown;
  let typeID: unknown;
  try {
    key = item.key;
    library = item.libraryID;
    typeID = item.itemTypeID;
  } catch {
    throw invalid("identity_conflict", "Target item identity could not be confirmed");
  }
  const libraryID = positiveInteger(library);
  const itemTypeID = positiveInteger(typeID);
  if (!validKeyString(key) || libraryID === null || itemTypeID === null) {
    throw invalid("identity_conflict", "Target item identity could not be confirmed");
  }
  let version: number | null = null;
  try {
    if (typeof item.version === "number" && Number.isFinite(item.version)) {
      version = item.version;
    }
  } catch {
    version = null;
  }
  let dateModified: string | null = null;
  try {
    if (typeof item.dateModified === "string") dateModified = item.dateModified;
  } catch {
    dateModified = null;
  }
  if (typeof item.getRelations !== "function") {
    throw invalid("relation_api_unavailable", "Native item relations API is unavailable");
  }
  let rawRelations: unknown;
  try {
    rawRelations = item.getRelations();
  } catch {
    throw invalid("read_back_mismatch", "Item relations could not be read");
  }
  const relations = canonicalRelations(rawRelations);
  const selfUri = itemURI(item);
  if (typeof item.getUsedFields !== "function" || typeof item.getField !== "function") {
    throw invalid("read_back_mismatch", "Item fields could not be read");
  }
  let usedRaw: unknown;
  try {
    usedRaw = item.getUsedFields(true);
  } catch {
    throw invalid("read_back_mismatch", "Item fields could not be read");
  }
  if (!Array.isArray(usedRaw)) {
    throw invalid("read_back_mismatch", "Item fields could not be read");
  }
  const fieldNames: string[] = [];
  for (const name of usedRaw) {
    if (typeof name !== "string" || name.length === 0) {
      throw invalid("read_back_mismatch", "Item fields could not be read");
    }
    fieldNames.push(name);
  }
  fieldNames.sort();
  const fields: Array<[string, string]> = [];
  for (const name of fieldNames) {
    let value: unknown;
    try {
      value = item.getField(name);
    } catch {
      throw invalid("read_back_mismatch", "Item fields could not be read");
    }
    if (typeof value !== "string") {
      throw invalid("read_back_mismatch", "Item fields could not be read");
    }
    fields.push([name, value]);
  }
  let creators: unknown;
  try {
    if (typeof item.getCreators !== "function") {
      throw new Error("missing");
    }
    const raw = item.getCreators();
    if (!Array.isArray(raw)) throw new Error("not array");
    creators = cloneJson(raw).map((entry: unknown) => canonicalize(entry));
  } catch {
    throw invalid("read_back_mismatch", "Item creators could not be read");
  }
  const tags = readRequiredList(item, "getTags");
  const collections = readRequiredList(item, "getCollections");
  const notes = readRequiredList(item, "getNotes");
  const attachments = readRequiredList(item, "getAttachments");

  const contentDigest = digestString(
    canonicalJson({
      itemTypeID,
      fields,
      creators,
      tags,
      collections,
      notes,
      attachments,
    }),
  );
  const relationsDigest = digestString(canonicalJson(relations));
  const stateDigest = digestString(
    canonicalJson({
      itemID: nativeID,
      libraryID,
      itemKey: key,
      itemTypeID,
      version,
      dateModified,
      relationsDigest,
      contentDigest,
    }),
  );
  return {
    itemID: nativeID,
    libraryID,
    itemKey: key,
    itemTypeID,
    itemType: safeItemTypeName(itemTypeID),
    version,
    dateModified,
    relations,
    selfUri,
    contentDigest,
    relationsDigest,
    stateDigest,
  };
}

function computePairPlan(
  sourceState: RelatedItemState,
  relatedState: RelatedItemState,
  action: RelatedRelationAction,
  predicate: string,
): RelatedPairPlan {
  if (sourceState.selfUri === relatedState.selfUri) {
    throw invalid("self_relation_not_allowed", "An item cannot be related to itself");
  }
  const aFrom = hasRelated(sourceState.relations, predicate, relatedState.selfUri);
  const bFrom = hasRelated(relatedState.relations, predicate, sourceState.selfUri);
  const target = action === "establish";
  const aChanged = aFrom !== target;
  const bChanged = bFrom !== target;
  const changes = {
    aToB: {
      direction: "a_to_b" as const,
      itemKey: sourceState.itemKey,
      peerItemKey: relatedState.itemKey,
      from: aFrom,
      to: target,
      operation: (aChanged ? (target ? "add" : "remove") : "no_op") as
        | "add"
        | "remove"
        | "no_op",
      changed: aChanged,
    },
    bToA: {
      direction: "b_to_a" as const,
      itemKey: relatedState.itemKey,
      peerItemKey: sourceState.itemKey,
      from: bFrom,
      to: target,
      operation: (bChanged ? (target ? "add" : "remove") : "no_op") as
        | "add"
        | "remove"
        | "no_op",
      changed: bChanged,
    },
  };
  const expectedSourceRelations = aChanged
    ? applyDirection(sourceState.relations, predicate, relatedState.selfUri, target)
    : cloneRelations(sourceState.relations);
  const expectedRelatedRelations = bChanged
    ? applyDirection(relatedState.relations, predicate, sourceState.selfUri, target)
    : cloneRelations(relatedState.relations);
  const endsChanged = Number(aChanged) + Number(bChanged);
  const classification = aFrom && bFrom
    ? "bidirectional"
    : aFrom
      ? "a_to_b"
      : bFrom
        ? "b_to_a"
        : "none";
  const planDigest = digestString(
    canonicalJson({
      action,
      source: {
        itemID: sourceState.itemID,
        itemKey: sourceState.itemKey,
        libraryID: sourceState.libraryID,
        stateDigest: sourceState.stateDigest,
      },
      related: {
        itemID: relatedState.itemID,
        itemKey: relatedState.itemKey,
        libraryID: relatedState.libraryID,
        stateDigest: relatedState.stateDigest,
      },
      changes,
      expectedSourceRelations,
      expectedRelatedRelations,
    }),
  );
  return {
    action,
    state: {
      aToB: aFrom,
      bToA: bFrom,
      classification,
      unidirectional: aFrom !== bFrom,
    },
    changes,
    expectedSourceRelations,
    expectedRelatedRelations,
    endsChanged,
    status: endsChanged > 0 ? "planned" : "no_changes",
    planDigest,
  };
}

function describeTarget(state: RelatedItemState) {
  return {
    itemKey: state.itemKey,
    itemID: state.itemID,
    libraryID: state.libraryID,
    itemType: state.itemType,
    itemTypeID: state.itemTypeID,
    version: state.version,
    dateModified: state.dateModified,
  };
}

function describeDirectionState(
  sourceState: RelatedItemState,
  relatedState: RelatedItemState,
  predicate: string,
) {
  const aToB = hasRelated(sourceState.relations, predicate, relatedState.selfUri);
  const bToA = hasRelated(relatedState.relations, predicate, sourceState.selfUri);
  const classification = aToB && bToA
    ? "bidirectional"
    : aToB
      ? "a_to_b"
      : bToA
        ? "b_to_a"
        : "none";
  return { aToB, bToA, classification, unidirectional: aToB !== bToA };
}

function describeChanges(plan: RelatedPairPlan) {
  return {
    aToB: { ...plan.changes.aToB },
    bToA: { ...plan.changes.bToA },
  };
}

function summarizeChanges(plan: RelatedPairPlan) {
  const list = [plan.changes.aToB, plan.changes.bToA];
  return {
    targets: 2,
    endsChanged: plan.endsChanged,
    savesPlanned: plan.endsChanged,
    modifiesItems: plan.endsChanged > 0,
    modifiesDateModified: plan.endsChanged > 0,
    preservesOtherRelations: true,
    preservesMetadata: true,
    adds: list.filter((c) => c.operation === "add").length,
    removes: list.filter((c) => c.operation === "remove").length,
    noOps: list.filter((c) => c.operation === "no_op").length,
  };
}

function previewWarnings(
  permissions: Json,
  sourceUnsaved: string,
  relatedUnsaved: string,
  sourceUntrusted: boolean,
  relatedUntrusted: boolean,
): string[] {
  const warnings: string[] = [];
  if (permissions.managerWriteEnabled !== true) warnings.push("write_gate_disabled");
  if (permissions.editable === null) warnings.push("library_permission_unknown");
  else if (permissions.editable !== true) warnings.push("library_not_editable");
  if (
    sourceUnsaved !== "clean" ||
    relatedUnsaved !== "clean" ||
    sourceUntrusted ||
    relatedUntrusted
  ) {
    warnings.push("unsaved_changes");
  }
  return warnings;
}

export interface RelatedPreviewContext {
  preview: Json;
  request: ParsedRelatedPreviewRequest;
  sourceItem: any;
  relatedItem: any;
  sourceState: RelatedItemState;
  relatedState: RelatedItemState;
  plan: RelatedPairPlan;
  permissions: Json;
}

export async function buildRelatedPreviewContext(args: {
  itemKey: unknown;
  itemID?: unknown;
  libraryID?: unknown;
  relatedPreview: unknown;
  isUntrusted?: (item: any) => boolean;
}): Promise<RelatedPreviewContext> {
  const request = parseRelatedPreviewRequest(args.relatedPreview);
  if (typeof args.itemKey !== "string" || args.itemKey.length === 0) {
    throw invalid("invalid_request", "Invalid itemKey");
  }
  if (!validKeyString(args.itemKey)) {
    throw invalid("invalid_request", "Invalid itemKey");
  }
  let libraryID: number | null;
  if (args.libraryID === undefined) {
    libraryID = positiveInteger((Zotero as any)?.Libraries?.userLibraryID);
  } else {
    libraryID = positiveInteger(args.libraryID);
  }
  if (libraryID === null) throw invalid("invalid_request", "Invalid libraryID");
  let requestedItemID: number | undefined;
  if (args.itemID !== undefined) {
    const parsed = positiveInteger(args.itemID);
    if (parsed === null) throw invalid("invalid_request", "Invalid itemID");
    requestedItemID = parsed;
  }
  const libraries = (Zotero as any)?.Libraries;
  if (typeof libraries?.get === "function") {
    let library: any;
    try {
      library = libraries.get(libraryID);
    } catch {
      throw invalid("identity_conflict", "Library could not be resolved");
    }
    if (!library) throw invalid("identity_conflict", "Unknown library: " + libraryID);
  }
  const Items = (Zotero as any)?.Items;
  if (!Items || typeof Items.getByLibraryAndKeyAsync !== "function") {
    throw invalid("relation_api_unavailable", "Native item lookup is unavailable");
  }
  let sourceItem: any;
  try {
    sourceItem = await Items.getByLibraryAndKeyAsync(libraryID, args.itemKey);
  } catch {
    throw invalid("identity_conflict", "Related preview target could not be resolved");
  }
  if (!sourceItem || positiveInteger(sourceItem.libraryID) !== libraryID) {
    throw invalid("target_not_found", "Related preview target not found in the selected library");
  }
  let sourceDeleted: unknown;
  let sourceDeletedReadable = true;
  try {
    sourceDeleted = sourceItem.deleted;
  } catch {
    sourceDeletedReadable = false;
  }
  if (!sourceDeletedReadable) {
    throw invalid("target_deleted", "Related preview target deletion state could not be read");
  }
  if (sourceDeleted === true) throw invalid("target_deleted", "Related preview target is in the trash");
  if (sourceDeleted !== false) {
    throw invalid("target_deleted", "Related preview target deletion state could not be confirmed");
  }
  let sourceRegular = false;
  try {
    sourceRegular =
      typeof sourceItem.isRegularItem === "function" && sourceItem.isRegularItem() === true;
  } catch {
    sourceRegular = false;
  }
  if (!sourceRegular) throw invalid("target_not_regular", "Related preview requires a regular item");
  if (requestedItemID !== undefined) {
    let nativeID: number | null = null;
    try {
      nativeID = positiveInteger(sourceItem.id);
    } catch {
      nativeID = null;
    }
    if (nativeID !== requestedItemID) {
      throw invalid("identity_conflict", "Related preview target identity could not be confirmed");
    }
  }

  let relatedItem: any;
  if (request.relatedItemID !== null) {
    if (typeof Items.getAsync !== "function") {
      throw invalid("relation_api_unavailable", "Native item lookup is unavailable");
    }
    try {
      relatedItem = await Items.getAsync(request.relatedItemID);
    } catch {
      throw invalid("identity_conflict", "Related preview related item could not be resolved");
    }
    if (!relatedItem) throw invalid("target_not_found", "Related preview related item not found");
    let nativeID: number | null = null;
    try {
      nativeID = positiveInteger(relatedItem.id);
    } catch {
      nativeID = null;
    }
    if (nativeID !== request.relatedItemID) {
      throw invalid("identity_conflict", "Related preview related item identity could not be confirmed");
    }
    if (positiveInteger(relatedItem.libraryID) !== libraryID) {
      throw invalid("wrong_library", "Related preview related item is in a different library");
    }
    if (request.relatedItemKey !== null && relatedItem.key !== request.relatedItemKey) {
      throw invalid("invalid_request", "Conflicting relatedItemKey and relatedItemID");
    }
  } else {
    try {
      relatedItem = await Items.getByLibraryAndKeyAsync(libraryID, request.relatedItemKey);
    } catch {
      throw invalid("identity_conflict", "Related preview related item could not be resolved");
    }
    if (!relatedItem) {
      throw invalid("target_not_found", "Related preview related item not found in the selected library");
    }
    if (positiveInteger(relatedItem.libraryID) !== libraryID) {
      throw invalid("wrong_library", "Related preview related item is in a different library");
    }
    if (relatedItem.key !== request.relatedItemKey) {
      throw invalid("identity_conflict", "Related preview related item identity could not be confirmed");
    }
  }
  let relatedDeleted: unknown;
  let relatedDeletedReadable = true;
  try {
    relatedDeleted = relatedItem.deleted;
  } catch {
    relatedDeletedReadable = false;
  }
  if (!relatedDeletedReadable) {
    throw invalid("target_deleted", "Related preview related item deletion state could not be read");
  }
  if (relatedDeleted === true) throw invalid("target_deleted", "Related preview related item is in the trash");
  if (relatedDeleted !== false) {
    throw invalid("target_deleted", "Related preview related item deletion state could not be confirmed");
  }
  let relatedRegular = false;
  try {
    relatedRegular =
      typeof relatedItem.isRegularItem === "function" && relatedItem.isRegularItem() === true;
  } catch {
    relatedRegular = false;
  }
  if (!relatedRegular) {
    throw invalid("target_not_regular", "Related preview related item is not a regular item");
  }
  let relatedID: number | null = null;
  try {
    relatedID = positiveInteger(relatedItem.id);
  } catch {
    relatedID = null;
  }
  if (relatedID === null || relatedID !== positiveInteger(relatedItem.id)) {
    throw invalid("identity_conflict", "Related preview related item identity could not be confirmed");
  }
  if (
    relatedItem === sourceItem ||
    relatedItem.id === sourceItem.id ||
    relatedItem.key === sourceItem.key
  ) {
    throw invalid("self_relation_not_allowed", "An item cannot be related to itself");
  }
  if (
    requestedItemID === undefined &&
    positiveInteger(sourceItem.id) !== null &&
    relatedID === positiveInteger(sourceItem.id)
  ) {
    throw invalid("self_relation_not_allowed", "An item cannot be related to itself");
  }

  let sourceState: RelatedItemState;
  let relatedState: RelatedItemState;
  try {
    sourceState = inspectState(sourceItem);
    relatedState = inspectState(relatedItem);
  } catch (error) {
    throw error;
  }
  if (
    sourceState.itemKey !== args.itemKey ||
    sourceState.libraryID !== libraryID ||
    (requestedItemID !== undefined && sourceState.itemID !== requestedItemID) ||
    relatedState.libraryID !== libraryID ||
    relatedState.itemID === sourceState.itemID ||
    relatedState.itemKey === sourceState.itemKey
  ) {
    throw invalid("identity_conflict", "Related preview target identity could not be confirmed");
  }
  const predicate = relationPredicate();
  const plan = computePairPlan(sourceState, relatedState, request.action, predicate);
  const permissions = libraryPermissions(libraryID, isWriteEnabled()) as Json;
  const sourceUnsaved = readUnsavedState(sourceItem);
  const relatedUnsaved = readUnsavedState(relatedItem);
  const sourceUntrusted = args.isUntrusted ? args.isUntrusted(sourceItem) === true : false;
  const relatedUntrusted = args.isUntrusted ? args.isUntrusted(relatedItem) === true : false;
  const warnings = previewWarnings(
    permissions,
    sourceUnsaved,
    relatedUnsaved,
    sourceUntrusted,
    relatedUntrusted,
  );
  const executable =
    permissions.managerWriteEnabled === true &&
    permissions.editable === true &&
    sourceUnsaved === "clean" &&
    relatedUnsaved === "clean" &&
    !sourceUntrusted &&
    !relatedUntrusted;
  const preview: Json = {
    version: RELATED_WRITE_VERSION,
    mode: "related_preview",
    readOnly: true,
    executed: false,
    computed: true,
    executable,
    status: plan.status,
    action: request.action,
    targets: {
      source: describeTarget(sourceState),
      related: describeTarget(relatedState),
    },
    state: { ...plan.state },
    changes: describeChanges(plan),
    summary: summarizeChanges(plan),
    permissions: { ...permissions },
    warnings,
  };
  return {
    preview,
    request,
    sourceItem,
    relatedItem,
    sourceState,
    relatedState,
    plan,
    permissions,
  };
}

interface RelatedApprovalRecord {
  token: string;
  action: RelatedRelationAction;
  targets: {
    source: RelatedTargetRef;
    related: RelatedTargetRef;
  };
  sourceState: RelatedItemState;
  relatedState: RelatedItemState;
  planDigest: string;
  pairStateDigest: string;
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

interface RelatedOperationRecord {
  operationId: string;
  action: RelatedRelationAction;
  targets: {
    source: RelatedTargetRef;
    related: RelatedTargetRef;
  };
  beforeSourceState: RelatedItemState;
  beforeRelatedState: RelatedItemState;
  afterSourceState: RelatedItemState;
  afterRelatedState: RelatedItemState;
  createdAt: number;
  expiresAt: number;
  undoState: "available" | "executing" | "undone" | "unverified";
}

interface RelatedUndoPlan {
  changes: {
    aToB: RelatedDirectionChange;
    bToA: RelatedDirectionChange;
  };
  expectedSourceRelations: Record<string, string[]>;
  expectedRelatedRelations: Record<string, string[]>;
  sourceChanged: boolean;
  relatedChanged: boolean;
  finalDirections: { aToB: boolean; bToA: boolean };
  endsChanged: number;
  planDigest: string;
}

interface RelatedUndoRecord {
  token: string;
  operationId: string;
  afterSourceDigest: string;
  afterRelatedDigest: string;
  planDigest: string;
  changes: RelatedUndoPlan["changes"];
  expectedSourceRelations: Record<string, string[]>;
  expectedRelatedRelations: Record<string, string[]>;
  sourceChanged: boolean;
  relatedChanged: boolean;
  finalDirections: { aToB: boolean; bToA: boolean };
  createdAt: number;
  expiresAt: number;
  stage: "issued" | "executing" | "consumed" | "expired" | "failed" | "uncertain";
}

function targetRefOf(state: RelatedItemState): RelatedTargetRef {
  return {
    itemKey: state.itemKey,
    itemID: state.itemID,
    libraryID: state.libraryID,
  };
}

function targetsOfStates(sourceState: RelatedItemState, relatedState: RelatedItemState) {
  return {
    source: targetRefOf(sourceState),
    related: targetRefOf(relatedState),
  };
}

function checkLocator(
  expected: RelatedTargetRef,
  args: { itemKey?: unknown; itemID?: unknown; libraryID?: unknown },
  conflictCode: RelatedWriteErrorCode,
): RelatedWriteError | null {
  if (typeof args.itemKey !== "string" || args.itemKey.length === 0) {
    return invalid("invalid_request", "itemKey is required");
  }
  const libraryID = positiveInteger(args.libraryID);
  if (libraryID === null) return invalid("invalid_request", "libraryID is invalid");
  if (args.itemID !== undefined && positiveInteger(args.itemID) === null) {
    return invalid("invalid_request", "itemID is invalid");
  }
  if (args.itemKey !== expected.itemKey || libraryID !== expected.libraryID) {
    return invalid(conflictCode, "Target locator does not match the approved operation");
  }
  if (args.itemID !== undefined && positiveInteger(args.itemID) !== expected.itemID) {
    return invalid(conflictCode, "Target locator does not match the approved operation");
  }
  return null;
}

function statusForFailure(code: string): string {
  if (code === "approval_expired") return "expired";
  if (code === "write_failed") return "failed";
  if (code === "write_state_uncertain") return "uncertain";
  if (
    code === "item_changed" ||
    code === "approval_conflict" ||
    code === "unsaved_changes" ||
    code === "permission_denied" ||
    code === "permission_unknown" ||
    code === "write_disabled" ||
    code === "self_relation_not_allowed"
  ) {
    return "conflict";
  }
  return "rejected";
}

function stageForFailure(code: string): RelatedApprovalRecord["stage"] {
  if (code === "approval_expired") return "expired";
  if (code === "write_failed") return "failed";
  if (
    code === "item_changed" ||
    code === "approval_conflict" ||
    code === "unsaved_changes" ||
    code === "permission_denied" ||
    code === "permission_unknown" ||
    code === "write_disabled" ||
    code === "relation_api_unavailable"
  ) {
    return "conflict";
  }
  return "rejected";
}

function statusForUndoFailure(code: string): string {
  if (code === "undo_expired" || code === "approval_expired") return "expired";
  if (code === "write_failed") return "failed";
  if (code === "write_state_uncertain") return "uncertain";
  if (
    code === "undo_conflict" ||
    code === "unsaved_changes" ||
    code === "permission_denied" ||
    code === "permission_unknown" ||
    code === "write_disabled"
  ) {
    return "conflict";
  }
  return "rejected";
}

function replaceCachedNativeItem(oldItem: any, freshItem: any): boolean {
  try {
    const Items: any = (Zotero as any).Items;
    if (
      !Items ||
      typeof Items.unload !== "function" ||
      typeof Items.registerObject !== "function"
    ) {
      return false;
    }
    if (
      !oldItem ||
      !freshItem ||
      oldItem === freshItem ||
      freshItem.id !== oldItem.id ||
      freshItem.key !== oldItem.key
    ) {
      return false;
    }
    Items.unload(oldItem.id);
    Items.registerObject(freshItem);
    return true;
  } catch {
    try {
      const Items: any = (Zotero as any).Items;
      Items.unload(oldItem.id);
      Items.registerObject(oldItem);
    } catch {
      // best effort restore only
    }
    return false;
  }
}

export class RelatedWriteService {
  private readonly approvals = new Map<string, RelatedApprovalRecord>();
  private readonly operations = new Map<string, RelatedOperationRecord>();
  private readonly undoApprovals = new Map<string, RelatedUndoRecord>();
  private readonly now: () => number;
  private readonly tokenGenerator: () => string;
  private readonly approvalTtlMs: number;
  private readonly undoTtlMs: number;
  private readonly undoTokenTtlMs: number;
  private readonly cacheGuard?: {
    isUntrusted: (item: any) => boolean;
    markUntrusted: (item: any) => void;
  };

  constructor(options: RelatedWriteServiceOptions = {}) {
    this.now = options.now || (() => Date.now());
    this.tokenGenerator = options.token || defaultToken;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.undoTtlMs = options.undoTtlMs ?? DEFAULT_UNDO_TTL_MS;
    this.undoTokenTtlMs = options.undoTokenTtlMs ?? DEFAULT_UNDO_TOKEN_TTL_MS;
    this.cacheGuard = options.cacheGuard;
  }

  isCacheUntrusted(item: any): boolean {
    try {
      return this.cacheGuard ? this.cacheGuard.isUntrusted(item) === true : false;
    } catch {
      return true;
    }
  }

  private markUntrusted(item: any): void {
    try {
      if (this.cacheGuard) this.cacheGuard.markUntrusted(item);
    } catch {
      // best effort only
    }
  }

  private nextToken(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let token: unknown;
      try {
        token = this.tokenGenerator();
      } catch {
        throw invalid("token_generation_unavailable", "A secure approval token could not be generated");
      }
      if (typeof token !== "string" || token.length === 0 || token.length > 256) {
        throw invalid("token_generation_unavailable", "A secure approval token could not be generated");
      }
      if (
        !this.approvals.has(token) &&
        !this.operations.has(token) &&
        !this.undoApprovals.has(token)
      ) {
        return token;
      }
    }
    throw invalid("token_generation_unavailable", "A unique approval token could not be generated");
  }

  issueApproval(args: {
    sourceItem: any;
    relatedItem: any;
    request: ParsedRelatedPreviewRequest;
    plan: RelatedPairPlan;
  }): Json {
    const { sourceItem, relatedItem, request, plan } = args;
    if (!sourceItem || !relatedItem) {
      throw invalid("approval_conflict", "Target items could not be resolved");
    }
    if (this.isCacheUntrusted(sourceItem) || this.isCacheUntrusted(relatedItem)) {
      throw invalid("unsaved_changes", "Target item cache state is untrusted after a failed transaction");
    }
    if (readUnsavedState(sourceItem) !== "clean" || readUnsavedState(relatedItem) !== "clean") {
      throw invalid("unsaved_changes", "Target items must be clean before approval");
    }
    let sourceState: RelatedItemState;
    let relatedState: RelatedItemState;
    try {
      sourceState = inspectState(sourceItem);
      relatedState = inspectState(relatedItem);
    } catch (error) {
      if (isRelatedWriteError(error)) throw error;
      throw invalid("approval_conflict", "Target items could not be confirmed");
    }
    if (
      sourceState.itemID === relatedState.itemID ||
      sourceState.itemKey === relatedState.itemKey ||
      sourceState.libraryID !== relatedState.libraryID
    ) {
      throw invalid("self_relation_not_allowed", "An item cannot be related to itself");
    }
    const predicate = relationPredicate();
    let freshPlan: RelatedPairPlan;
    try {
      freshPlan = computePairPlan(sourceState, relatedState, request.action, predicate);
    } catch (error) {
      if (isRelatedWriteError(error)) throw error;
      throw invalid("preview_plan_mismatch", "Related preview plan could not be reproduced safely");
    }
    if (freshPlan.planDigest !== plan.planDigest) {
      throw invalid("preview_plan_mismatch", "Related preview plan could not be bound to the target state");
    }
    const permissions = libraryPermissions(sourceState.libraryID, isWriteEnabled()) as Json;
    if (permissions.managerWriteEnabled !== true) {
      throw invalid("write_disabled", "Manager write operations are disabled");
    }
    if (permissions.editable === null) {
      throw invalid("permission_unknown", "Library metadata permission is unknown");
    }
    if (permissions.editable !== true) {
      throw invalid("permission_denied", "Library is read-only for metadata");
    }
    const token = this.nextToken();
    const createdAt = this.now();
    const expiresAt = createdAt + this.approvalTtlMs;
    const targets = targetsOfStates(sourceState, relatedState);
    const pairStateDigest = digestString(
      canonicalJson({
        source: sourceState.stateDigest,
        related: relatedState.stateDigest,
        action: request.action,
        planDigest: freshPlan.planDigest,
      }),
    );
    const record: RelatedApprovalRecord = {
      token,
      action: request.action,
      targets,
      sourceState,
      relatedState,
      planDigest: freshPlan.planDigest,
      pairStateDigest,
      createdAt,
      expiresAt,
      stage: "issued",
    };
    this.approvals.set(token, record);
    return {
      version: RELATED_WRITE_VERSION,
      mode: "protected_related_write",
      action: "execute",
      relationAction: request.action,
      approvalToken: token,
      targets: {
        source: describeTarget(sourceState),
        related: describeTarget(relatedState),
      },
      state: { ...freshPlan.state },
      changes: describeChanges(freshPlan),
      summary: summarizeChanges(freshPlan),
      sourceStateDigest: sourceState.stateDigest,
      relatedStateDigest: relatedState.stateDigest,
      pairStateDigest,
      planDigest: freshPlan.planDigest,
      requiresConfirmation: true,
      issuedAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      sessionBound: true,
    };
  }

  private assertWriteEnvironment(libraryID: number): void {
    if (isWriteEnabled() !== true) {
      throw invalid("write_disabled", "Manager write operations are disabled");
    }
    const permissions = libraryPermissions(libraryID, isWriteEnabled()) as Json;
    if (permissions.managerWriteEnabled !== true) {
      throw invalid("write_disabled", "Manager write operations are disabled");
    }
    if (permissions.editable === null) {
      throw invalid("permission_unknown", "Library metadata permission is unknown");
    }
    if (permissions.editable !== true) {
      throw invalid("permission_denied", "Library is read-only for metadata");
    }
  }

  private assertExecuteActive(record: RelatedApprovalRecord): void {
    if (record.stage !== "executing") {
      throw invalid("approval_conflict", "The related write approval is no longer active");
    }
    if (this.now() > record.expiresAt) {
      throw invalid("approval_expired", "The related write approval has expired");
    }
    this.assertWriteEnvironment(record.targets.source.libraryID);
  }

  private assertUndoActive(
    operation: RelatedOperationRecord,
    undoRecord: RelatedUndoRecord,
  ): void {
    if (undoRecord.stage !== "executing" || operation.undoState !== "executing") {
      throw invalid("undo_conflict", "The undo operation is no longer active");
    }
    if (this.now() > undoRecord.expiresAt || this.now() > operation.expiresAt) {
      throw invalid("undo_expired", "The undo operation has expired");
    }
    this.assertWriteEnvironment(operation.targets.source.libraryID);
  }

  private ensureCleanUsable(item: any, code: RelatedWriteErrorCode): void {
    if (!item || typeof item !== "object") {
      throw invalid(code, "Target item could not be resolved");
    }
    if (this.isCacheUntrusted(item)) {
      throw invalid(code, "Target item cache state is untrusted after a failed transaction");
    }
    const state = readUnsavedState(item);
    if (state === "dirty") throw invalid(code, "Target item has unsaved changes");
    if (state !== "clean") throw invalid(code, "Target item unsaved state could not be confirmed");
  }

  private async resolvePairByRecord(
    targets: RelatedApprovalRecord["targets"],
    conflictCode: RelatedWriteErrorCode,
  ): Promise<{ sourceItem: any; relatedItem: any }> {
    const Items = (Zotero as any)?.Items;
    if (!Items || typeof Items.getByLibraryAndKeyAsync !== "function") {
      throw invalid("relation_api_unavailable", "Native item lookup is unavailable");
    }
    let sourceItem: any;
    let relatedItem: any;
    try {
      sourceItem = await Items.getByLibraryAndKeyAsync(
        targets.source.libraryID,
        targets.source.itemKey,
      );
      relatedItem = await Items.getByLibraryAndKeyAsync(
        targets.related.libraryID,
        targets.related.itemKey,
      );
    } catch {
      throw invalid(conflictCode, "Target items could not be resolved");
    }
    if (!sourceItem || !relatedItem) {
      throw invalid(conflictCode, "Target items could not be resolved");
    }
    return { sourceItem, relatedItem };
  }

  private readSharedBaselinePair(args: {
    sourceItem: any;
    relatedItem: any;
    baselineSource: RelatedItemState;
    baselineRelated: RelatedItemState;
    identityCode: RelatedWriteErrorCode;
    conflictCode: RelatedWriteErrorCode;
    conflictMessage: string;
    unsavedCode: RelatedWriteErrorCode;
  }): { sourceState: RelatedItemState; relatedState: RelatedItemState } {
    this.ensureCleanUsable(args.sourceItem, args.unsavedCode);
    this.ensureCleanUsable(args.relatedItem, args.unsavedCode);
    let sourceState: RelatedItemState;
    let relatedState: RelatedItemState;
    try {
      sourceState = inspectState(args.sourceItem);
      relatedState = inspectState(args.relatedItem);
    } catch (error) {
      if (isRelatedWriteError(error) && error.code === "relation_api_unavailable") {
        throw error;
      }
      throw invalid(args.conflictCode, "Target item state could not be confirmed");
    }
    const baselineSource = args.baselineSource;
    const baselineRelated = args.baselineRelated;
    if (
      sourceState.itemID !== baselineSource.itemID ||
      sourceState.itemKey !== baselineSource.itemKey ||
      sourceState.libraryID !== baselineSource.libraryID ||
      relatedState.itemID !== baselineRelated.itemID ||
      relatedState.itemKey !== baselineRelated.itemKey ||
      relatedState.libraryID !== baselineRelated.libraryID
    ) {
      throw invalid(args.identityCode, "Target item identity does not match the approved operation");
    }
    if (
      sourceState.stateDigest !== baselineSource.stateDigest ||
      relatedState.stateDigest !== baselineRelated.stateDigest
    ) {
      throw invalid(args.conflictCode, args.conflictMessage);
    }
    return { sourceState, relatedState };
  }

  private verifyIdleWork(
    work: any,
    baseline: RelatedItemState,
    ref: RelatedTargetRef,
  ): void {
    if (!work || typeof work !== "object") {
      throw invalid("write_failed", "The host cannot provide an isolated native write object");
    }
    let id: number | null = null;
    let key: unknown;
    let library: unknown;
    let typeID: unknown;
    try {
      id = positiveInteger(work.id);
      key = work.key;
      library = work.libraryID;
      typeID = work.itemTypeID;
    } catch {
      throw invalid("write_failed", "The isolated native write object identity could not be confirmed");
    }
    if (
      id !== baseline.itemID ||
      id !== ref.itemID ||
      key !== baseline.itemKey ||
      key !== ref.itemKey ||
      library !== baseline.libraryID ||
      library !== ref.libraryID ||
      typeID !== baseline.itemTypeID
    ) {
      throw invalid("write_failed", "The isolated native write object does not match the target identity");
    }
    let state: RelatedItemState;
    try {
      state = inspectState(work);
    } catch {
      throw invalid("write_failed", "The isolated native write object state could not be read");
    }
    if (state.stateDigest !== baseline.stateDigest || state.selfUri !== baseline.selfUri) {
      throw invalid("write_failed", "The isolated native write object does not match the target state");
    }
    if (readUnsavedState(work) !== "clean") {
      throw invalid("write_failed", "The isolated native write object is not clean");
    }
  }

  private verifyWorkAfterChange(
    work: any,
    baseline: RelatedItemState,
    expectedRelations: Record<string, string[]>,
  ): void {
    let state: RelatedItemState;
    try {
      state = inspectState(work);
    } catch {
      throw invalid("write_failed", "The isolated native write object state could not be read");
    }
    if (
      state.itemID !== baseline.itemID ||
      state.itemKey !== baseline.itemKey ||
      state.libraryID !== baseline.libraryID ||
      state.itemTypeID !== baseline.itemTypeID
    ) {
      throw invalid("write_failed", "The isolated native write object changed identity");
    }
    if (!relationsEqual(state.relations, expectedRelations)) {
      throw invalid("write_failed", "The native relation change did not produce the planned relation state");
    }
    if (state.contentDigest !== baseline.contentDigest) {
      throw invalid("write_failed", "The native relation change modified unrelated item data");
    }
    if (readUnsavedState(work) !== "dirty") {
      throw invalid("write_failed", "The native relation change did not record any change");
    }
  }

  private async applyNativeChange(
    work: any,
    peerWork: any,
    operation: "add" | "remove",
  ): Promise<void> {
    if (operation === "add") {
      let changed: unknown;
      try {
        changed = work.addRelatedItem(peerWork);
      } catch {
        throw invalid("write_failed", "The native related relation could not be added");
      }
      if (changed !== true) {
        throw invalid("write_failed", "The native related relation did not record the addition");
      }
      return;
    }
    let changed: unknown;
    try {
      changed = await work.removeRelatedItem(peerWork);
    } catch {
      throw invalid("write_failed", "The native related relation could not be removed");
    }
    if (changed !== true) {
      throw invalid("write_failed", "The native related relation did not record the removal");
    }
  }

  private async readPersistedPairSafe(
    sourceItem: any,
    relatedItem: any,
    targets: { source: RelatedTargetRef; related: RelatedTargetRef },
  ): Promise<{ sourceState: RelatedItemState; relatedState: RelatedItemState } | null> {
    if (!sourceItem || !relatedItem) return null;
    try {
      const sourceWork = await acquireDetachedNativeItem(sourceItem, REQUIRED_RELATED_METHODS);
      if (!sourceWork) return null;
      const relatedWork = await acquireDetachedNativeItem(relatedItem, REQUIRED_RELATED_METHODS);
      if (!relatedWork) return null;
      const sourceState = inspectState(sourceWork);
      const relatedState = inspectState(relatedWork);
      if (
        sourceState.itemID !== targets.source.itemID ||
        sourceState.itemKey !== targets.source.itemKey ||
        sourceState.libraryID !== targets.source.libraryID ||
        relatedState.itemID !== targets.related.itemID ||
        relatedState.itemKey !== targets.related.itemKey ||
        relatedState.libraryID !== targets.related.libraryID
      ) {
        return null;
      }
      return { sourceState, relatedState };
    } catch {
      return null;
    }
  }

  private matchesCompleteExpected(args: {
    persisted: { sourceState: RelatedItemState; relatedState: RelatedItemState };
    baselineSource: RelatedItemState;
    baselineRelated: RelatedItemState;
    expectedSourceRelations: Record<string, string[]>;
    expectedRelatedRelations: Record<string, string[]>;
  }): boolean {
    const { persisted, baselineSource, baselineRelated } = args;
    if (
      persisted.sourceState.itemID !== baselineSource.itemID ||
      persisted.sourceState.itemKey !== baselineSource.itemKey ||
      persisted.sourceState.libraryID !== baselineSource.libraryID ||
      persisted.relatedState.itemID !== baselineRelated.itemID ||
      persisted.relatedState.itemKey !== baselineRelated.itemKey ||
      persisted.relatedState.libraryID !== baselineRelated.libraryID
    ) {
      return false;
    }
    if (
      !relationsEqual(persisted.sourceState.relations, args.expectedSourceRelations) ||
      !relationsEqual(persisted.relatedState.relations, args.expectedRelatedRelations)
    ) {
      return false;
    }
    if (
      persisted.sourceState.contentDigest !== baselineSource.contentDigest ||
      persisted.relatedState.contentDigest !== baselineRelated.contentDigest
    ) {
      return false;
    }
    return true;
  }

  private async verifyCommittedAndRefresh(args: {
    sharedSource: any;
    sharedRelated: any;
    targets: { source: RelatedTargetRef; related: RelatedTargetRef };
    baselineSource: RelatedItemState;
    baselineRelated: RelatedItemState;
    expectedSourceRelations: Record<string, string[]>;
    expectedRelatedRelations: Record<string, string[]>;
    sourceChanged: boolean;
    relatedChanged: boolean;
    expectedFinalDirections: { aToB: boolean; bToA: boolean };
    predicate: string;
    refreshCache: boolean;
  }): Promise<
    | {
        ok: true;
        sourceState: RelatedItemState;
        relatedState: RelatedItemState;
        cacheRefreshed: boolean;
      }
    | {
        ok: false;
        code: RelatedWriteErrorCode;
        message: string;
        readBackVerified: boolean;
        cacheConflict: boolean;
      }
  > {
    let sourceWork: any;
    let relatedWork: any;
    try {
      sourceWork = await acquireDetachedNativeItem(args.sharedSource, REQUIRED_RELATED_METHODS);
      if (!sourceWork) throw new Error("unavailable");
      relatedWork = await acquireDetachedNativeItem(args.sharedRelated, REQUIRED_RELATED_METHODS);
      if (!relatedWork) throw new Error("unavailable");
    } catch {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "The persisted relation state could not be read back",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    let sourceState: RelatedItemState;
    let relatedState: RelatedItemState;
    try {
      sourceState = inspectState(sourceWork);
      relatedState = inspectState(relatedWork);
    } catch {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "The persisted relation state could not be verified",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    if (
      sourceState.itemID !== args.targets.source.itemID ||
      sourceState.itemKey !== args.targets.source.itemKey ||
      sourceState.libraryID !== args.targets.source.libraryID ||
      relatedState.itemID !== args.targets.related.itemID ||
      relatedState.itemKey !== args.targets.related.itemKey ||
      relatedState.libraryID !== args.targets.related.libraryID
    ) {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "Read-back item identity did not match the approved targets",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    if (
      !relationsEqual(sourceState.relations, args.expectedSourceRelations) ||
      !relationsEqual(relatedState.relations, args.expectedRelatedRelations) ||
      sourceState.contentDigest !== args.baselineSource.contentDigest ||
      relatedState.contentDigest !== args.baselineRelated.contentDigest
    ) {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "Read-back relations did not match the approved plan",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    if (!args.sourceChanged && sourceState.stateDigest !== args.baselineSource.stateDigest) {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "An unchanged item was modified during the operation",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    if (!args.relatedChanged && relatedState.stateDigest !== args.baselineRelated.stateDigest) {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "An unchanged item was modified during the operation",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    const aToB = hasRelated(sourceState.relations, args.predicate, relatedState.selfUri);
    const bToA = hasRelated(relatedState.relations, args.predicate, sourceState.selfUri);
    if (
      aToB !== args.expectedFinalDirections.aToB ||
      bToA !== args.expectedFinalDirections.bToA
    ) {
      return {
        ok: false,
        code: "read_back_mismatch",
        message: "Read-back relation directions did not match the approved plan",
        readBackVerified: false,
        cacheConflict: false,
      };
    }
    if (!args.refreshCache) {
      return { ok: true, sourceState, relatedState, cacheRefreshed: false };
    }
    // Never overwrite external unsaved edits made while the read-back was pending.
    try {
      this.ensureCleanUsable(args.sharedSource, "cache_conflict");
      this.ensureCleanUsable(args.sharedRelated, "cache_conflict");
      const existingSource = inspectState(args.sharedSource);
      const existingRelated = inspectState(args.sharedRelated);
      if (
        existingSource.stateDigest !== args.baselineSource.stateDigest ||
        existingRelated.stateDigest !== args.baselineRelated.stateDigest
      ) {
        return {
          ok: false,
          code: "cache_conflict",
          message: "Cached items changed before the committed relation state could be refreshed",
          readBackVerified: true,
          cacheConflict: true,
        };
      }
    } catch {
      return {
        ok: false,
        code: "cache_conflict",
        message: "Cached items changed before the committed relation state could be refreshed",
        readBackVerified: true,
        cacheConflict: true,
      };
    }
    const replacedSource = replaceCachedNativeItem(args.sharedSource, sourceWork);
    const replacedRelated = replaceCachedNativeItem(args.sharedRelated, relatedWork);
    if (!replacedSource || !replacedRelated) {
      if (replacedSource) {
        replaceCachedNativeItem(sourceWork, args.sharedSource);
      }
      if (replacedRelated) {
        replaceCachedNativeItem(relatedWork, args.sharedRelated);
      }
      return {
        ok: false,
        code: "cache_conflict",
        message: "The native cache could not be refreshed after the committed change",
        readBackVerified: true,
        cacheConflict: true,
      };
    }
    return { ok: true, sourceState, relatedState, cacheRefreshed: true };
  }

  async execute(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
    approvalToken: string;
  }): Promise<Json> {
    const record = this.approvals.get(String(args.approvalToken));
    if (!record) {
      return errorResult(
        "related_execute",
        "rejected",
        "unknown_approval",
        "Unknown related write approval",
        false,
        { operation: null, readBackVerified: false },
      );
    }
    if (record.stage !== "issued") {
      if (record.stage === "expired") {
        return errorResult(
          "related_execute",
          "expired",
          "approval_expired",
          "The related write approval has expired",
          false,
          { operation: null, readBackVerified: false },
        );
      }
      return errorResult(
        "related_execute",
        "rejected",
        "approval_already_used",
        "The related write approval has already been used",
        false,
        { operation: null, readBackVerified: false },
      );
    }
    if (this.now() > record.expiresAt) {
      record.stage = "expired";
      return errorResult(
        "related_execute",
        "expired",
        "approval_expired",
        "The related write approval has expired",
        false,
        { operation: null, readBackVerified: false },
      );
    }
    const locatorError = checkLocator(record.targets.source, args, "approval_conflict");
    if (locatorError) {
      return errorResult(
        "related_execute",
        "conflict",
        locatorError.code,
        locatorError.message,
        false,
        { operation: null, readBackVerified: false },
      );
    }
    record.stage = "executing";
    let saveAttempted = 0;
    let noChanges = false;
    let txSourceItem: any = null;
    let txRelatedItem: any = null;
    let planned: any = null;
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        this.assertExecuteActive(record);
        const resolved = await this.resolvePairByRecord(record.targets, "approval_conflict");
        txSourceItem = resolved.sourceItem;
        txRelatedItem = resolved.relatedItem;
        const current = this.readSharedBaselinePair({
          sourceItem: resolved.sourceItem,
          relatedItem: resolved.relatedItem,
          baselineSource: record.sourceState,
          baselineRelated: record.relatedState,
          identityCode: "approval_conflict",
          conflictCode: "item_changed",
          conflictMessage: "Target items changed after the preview",
          unsavedCode: "unsaved_changes",
        });
        const predicate = relationPredicate();
        const plan = computePairPlan(current.sourceState, current.relatedState, record.action, predicate);
        if (plan.planDigest !== record.planDigest) {
          throw invalid("approval_conflict", "Target state no longer matches the approved plan");
        }
        planned = plan;
        if (plan.endsChanged === 0) {
          noChanges = true;
          return;
        }
        const workSource = await acquireDetachedNativeItem(
          resolved.sourceItem,
          REQUIRED_RELATED_METHODS,
        );
        if (!workSource) {
          throw invalid("write_failed", "The host cannot provide an isolated native write object");
        }
        const workRelated = await acquireDetachedNativeItem(
          resolved.relatedItem,
          REQUIRED_RELATED_METHODS,
        );
        if (!workRelated) {
          throw invalid("write_failed", "The host cannot provide an isolated native write object");
        }
        this.verifyIdleWork(workSource, record.sourceState, record.targets.source);
        this.verifyIdleWork(workRelated, record.relatedState, record.targets.related);
        this.assertExecuteActive(record);
        this.readSharedBaselinePair({
          sourceItem: resolved.sourceItem,
          relatedItem: resolved.relatedItem,
          baselineSource: record.sourceState,
          baselineRelated: record.relatedState,
          identityCode: "approval_conflict",
          conflictCode: "item_changed",
          conflictMessage: "Target items changed after the preview",
          unsavedCode: "unsaved_changes",
        });
        const ends = [
          {
            role: "source",
            sharedItem: resolved.sourceItem,
            work: workSource,
            peerWork: workRelated,
            change: plan.changes.aToB,
            baseline: record.sourceState,
            expectedRelations: plan.expectedSourceRelations,
          },
          {
            role: "related",
            sharedItem: resolved.relatedItem,
            work: workRelated,
            peerWork: workSource,
            change: plan.changes.bToA,
            baseline: record.relatedState,
            expectedRelations: plan.expectedRelatedRelations,
          },
        ];
        for (const end of ends) {
          if (end.change.operation === "no_op") continue;
          this.assertExecuteActive(record);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: record.sourceState,
            baselineRelated: record.relatedState,
            identityCode: "approval_conflict",
            conflictCode: "item_changed",
            conflictMessage: "Target items changed after the preview",
            unsavedCode: "unsaved_changes",
          });
          await this.applyNativeChange(
            end.work,
            end.peerWork,
            end.change.operation as "add" | "remove",
          );
          // removeRelatedItem is async: immediately re-check before proceeding.
          this.assertExecuteActive(record);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: record.sourceState,
            baselineRelated: record.relatedState,
            identityCode: "approval_conflict",
            conflictCode: "item_changed",
            conflictMessage: "Target items changed after the preview",
            unsavedCode: "unsaved_changes",
          });
          this.verifyWorkAfterChange(end.work, end.baseline, end.expectedRelations);
          this.assertExecuteActive(record);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: record.sourceState,
            baselineRelated: record.relatedState,
            identityCode: "approval_conflict",
            conflictCode: "item_changed",
            conflictMessage: "Target items changed after the preview",
            unsavedCode: "unsaved_changes",
          });
          saveAttempted += 1;
          await saveDetachedNativeItem(end.sharedItem, end.work, (message) =>
            invalid("write_failed", message),
          );
          // After the first end has been saved inside the transaction, re-check
          // every live condition before continuing to the next end.
          this.assertExecuteActive(record);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: record.sourceState,
            baselineRelated: record.relatedState,
            identityCode: "approval_conflict",
            conflictCode: "item_changed",
            conflictMessage: "Target items changed after the preview",
            unsavedCode: "unsaved_changes",
          });
        }
      });
    } catch (error) {
      return await this.handleExecuteFailure(record, error, saveAttempted, {
        sourceItem: txSourceItem,
        relatedItem: txRelatedItem,
        planned,
      });
    }
    if (!txSourceItem || !txRelatedItem || !planned) {
      record.stage = "uncertain";
      return errorResult(
        "related_execute",
        "uncertain",
        "write_state_uncertain",
        "The related write outcome could not be confirmed",
        null,
        { operation: null, readBackVerified: false, rollbackVerified: false },
      );
    }
    const predicate = relationPredicate();
    if (noChanges) {
      const rb = await this.verifyCommittedAndRefresh({
        sharedSource: txSourceItem,
        sharedRelated: txRelatedItem,
        targets: record.targets,
        baselineSource: record.sourceState,
        baselineRelated: record.relatedState,
        expectedSourceRelations: record.sourceState.relations,
        expectedRelatedRelations: record.relatedState.relations,
        sourceChanged: false,
        relatedChanged: false,
        expectedFinalDirections: {
          aToB: planned.state.aToB,
          bToA: planned.state.bToA,
        },
        predicate,
        refreshCache: false,
      });
      if (!rb.ok) {
        record.stage = "conflict";
        return errorResult(
          "related_execute",
          "conflict",
          "approval_conflict",
          "Target items changed during the no-op verification",
          false,
          {
            readBackVerified: false,
            operation: null,
            rollbackVerified: true,
          },
        );
      }
      record.stage = "consumed";
      return stableResult("related_execute", "no_changes", true, false, {
        readBackVerified: true,
        data: {
          relationAction: record.action,
          targets: {
            source: describeTarget(record.sourceState),
            related: describeTarget(record.relatedState),
          },
          stateBefore: { ...planned.state },
          stateAfter: { ...planned.state },
          changes: describeChanges(planned),
          endsChanged: 0,
          applied: [],
          unchangedEnds: ["source", "related"],
          beforeStateDigests: {
            source: record.sourceState.stateDigest,
            related: record.relatedState.stateDigest,
          },
          afterStateDigests: {
            source: rb.sourceState.stateDigest,
            related: rb.relatedState.stateDigest,
          },
          dateModified: {
            source: rb.sourceState.dateModified,
            related: rb.relatedState.dateModified,
          },
          versions: { source: rb.sourceState.version, related: rb.relatedState.version },
        },
        operation: { operationId: null, undoAvailable: false, sessionBound: true },
      });
    }
    const finalAtoB = planned.changes.aToB.to;
    const finalBtoA = planned.changes.bToA.to;
    const rb = await this.verifyCommittedAndRefresh({
      sharedSource: txSourceItem,
      sharedRelated: txRelatedItem,
      targets: record.targets,
      baselineSource: record.sourceState,
      baselineRelated: record.relatedState,
      expectedSourceRelations: planned.expectedSourceRelations,
      expectedRelatedRelations: planned.expectedRelatedRelations,
      sourceChanged: planned.changes.aToB.changed,
      relatedChanged: planned.changes.bToA.changed,
      expectedFinalDirections: { aToB: finalAtoB, bToA: finalBtoA },
      predicate,
      refreshCache: true,
    });
    if (!rb.ok) {
      record.stage = "unverified";
      if (!rb.readBackVerified && !rb.cacheConflict) {
        this.markUntrusted(txSourceItem);
        this.markUntrusted(txRelatedItem);
      }
      return errorResult(
        "related_execute",
        "committed_unverified",
        rb.code,
        rb.message,
        true,
        {
          readBackVerified: rb.readBackVerified,
          operation: null,
          rollbackVerified: false,
          cacheRefreshed: false,
        },
      );
    }
    const createdAt = this.now();
    const operationId = this.nextToken();
    const expiresAt = createdAt + this.undoTtlMs;
    const operation: RelatedOperationRecord = {
      operationId,
      action: record.action,
      targets: record.targets,
      beforeSourceState: record.sourceState,
      beforeRelatedState: record.relatedState,
      afterSourceState: rb.sourceState,
      afterRelatedState: rb.relatedState,
      createdAt,
      expiresAt,
      undoState: "available",
    };
    this.operations.set(operationId, operation);
    record.stage = "consumed";
    const applied: Json[] = [];
    const unchangedEnds: string[] = [];
    for (const [role, change] of [
      ["source", planned.changes.aToB],
      ["related", planned.changes.bToA],
    ] as const) {
      if (change.changed) {
        applied.push({
          end: role,
          direction: change.direction,
          operation: change.operation,
          itemKey: change.itemKey,
          peerItemKey: change.peerItemKey,
        });
      } else {
        unchangedEnds.push(role);
      }
    }
    const finalState = describeDirectionState(
      rb.sourceState,
      rb.relatedState,
      predicate,
    );
    return stableResult("related_execute", "applied", true, true, {
      readBackVerified: true,
      data: {
        relationAction: record.action,
        targets: {
          source: describeTarget(rb.sourceState),
          related: describeTarget(rb.relatedState),
        },
        stateBefore: { ...planned.state },
        stateAfter: finalState,
        changes: describeChanges(planned),
        endsChanged: planned.endsChanged,
        applied,
        unchangedEnds,
        beforeStateDigests: {
          source: record.sourceState.stateDigest,
          related: record.relatedState.stateDigest,
        },
        afterStateDigests: {
          source: rb.sourceState.stateDigest,
          related: rb.relatedState.stateDigest,
        },
        dateModified: {
          source: rb.sourceState.dateModified,
          related: rb.relatedState.dateModified,
        },
        versions: { source: rb.sourceState.version, related: rb.relatedState.version },
        cacheRefreshed: rb.cacheRefreshed,
      },
      operation: {
        operationId,
        undoAvailable: true,
        undoExpiresAt: new Date(expiresAt).toISOString(),
        sessionBound: true,
      },
    });
  }

  private async handleExecuteFailure(
    record: RelatedApprovalRecord,
    error: unknown,
    saveAttempted: number,
    context: {
      sourceItem: any;
      relatedItem: any;
      planned: RelatedPairPlan | null;
    },
  ): Promise<Json> {
    const mapped: RelatedWriteError = isRelatedWriteError(error)
      ? error
      : invalid("write_failed", "The related relation write could not be completed");
    if (saveAttempted === 0) {
      record.stage = stageForFailure(mapped.code);
      return errorResult(
        "related_execute",
        statusForFailure(mapped.code),
        mapped.code,
        mapped.message,
        false,
        { operation: null, readBackVerified: false, rollbackVerified: true },
      );
    }
    const persisted = await this.readPersistedPairSafe(
      context.sourceItem,
      context.relatedItem,
      record.targets,
    );
    const baselineMatches =
      persisted &&
      persisted.sourceState.stateDigest === record.sourceState.stateDigest &&
      persisted.relatedState.stateDigest === record.relatedState.stateDigest &&
      persisted.sourceState.itemID === record.sourceState.itemID &&
      persisted.sourceState.itemKey === record.sourceState.itemKey &&
      persisted.relatedState.itemID === record.relatedState.itemID &&
      persisted.relatedState.itemKey === record.relatedState.itemKey;
    if (baselineMatches) {
      record.stage = stageForFailure(mapped.code);
      return errorResult(
        "related_execute",
        statusForFailure(mapped.code),
        mapped.code,
        mapped.message,
        false,
        { operation: null, readBackVerified: false, rollbackVerified: true },
      );
    }
    if (
      persisted &&
      context.planned &&
      this.matchesCompleteExpected({
        persisted,
        baselineSource: record.sourceState,
        baselineRelated: record.relatedState,
        expectedSourceRelations: context.planned.expectedSourceRelations,
        expectedRelatedRelations: context.planned.expectedRelatedRelations,
      })
    ) {
      record.stage = "unverified";
      this.markUntrusted(context.sourceItem);
      this.markUntrusted(context.relatedItem);
      return errorResult(
        "related_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The related write was committed but could not be confirmed after an error",
        true,
        { operation: null, readBackVerified: false, rollbackVerified: false },
      );
    }
    record.stage = "uncertain";
    this.markUntrusted(context.sourceItem);
    this.markUntrusted(context.relatedItem);
    return errorResult(
      "related_execute",
      "uncertain",
      "write_state_uncertain",
      "The related write outcome could not be confirmed",
      null,
      { operation: null, readBackVerified: false, rollbackVerified: false },
    );
  }

  private undoFailure(
    action: string,
    status: string,
    undoStatus: string,
    code: string,
    message: string,
    extra: Json = {},
  ): Json {
    return {
      success: false,
      action,
      status,
      executed: false,
      readBackVerified: false,
      undoStatus,
      error: { code, message },
      ...extra,
    };
  }

  private computeUndoPlan(
    operation: RelatedOperationRecord,
    currentSource: RelatedItemState,
    currentRelated: RelatedItemState,
    predicate: string,
  ): RelatedUndoPlan | null {
    if (
      currentSource.itemID !== operation.afterSourceState.itemID ||
      currentSource.itemKey !== operation.afterSourceState.itemKey ||
      currentSource.stateDigest !== operation.afterSourceState.stateDigest ||
      currentRelated.itemID !== operation.afterRelatedState.itemID ||
      currentRelated.itemKey !== operation.afterRelatedState.itemKey ||
      currentRelated.stateDigest !== operation.afterRelatedState.stateDigest
    ) {
      return null;
    }
    if (
      operation.beforeSourceState.contentDigest !== operation.afterSourceState.contentDigest ||
      operation.beforeRelatedState.contentDigest !== operation.afterRelatedState.contentDigest
    ) {
      return null;
    }
    const beforeA = hasRelated(
      operation.beforeSourceState.relations,
      predicate,
      operation.beforeRelatedState.selfUri,
    );
    const beforeB = hasRelated(
      operation.beforeRelatedState.relations,
      predicate,
      operation.beforeSourceState.selfUri,
    );
    const afterA = hasRelated(
      operation.afterSourceState.relations,
      predicate,
      operation.afterRelatedState.selfUri,
    );
    const afterB = hasRelated(
      operation.afterRelatedState.relations,
      predicate,
      operation.afterSourceState.selfUri,
    );
    const aChanged = beforeA !== afterA;
    const bChanged = beforeB !== afterB;
    const expectedSourceRelations = aChanged
      ? applyDirection(currentSource.relations, predicate, currentRelated.selfUri, beforeA)
      : cloneRelations(currentSource.relations);
    const expectedRelatedRelations = bChanged
      ? applyDirection(currentRelated.relations, predicate, currentSource.selfUri, beforeB)
      : cloneRelations(currentRelated.relations);
    if (
      !relationsEqual(expectedSourceRelations, operation.beforeSourceState.relations) ||
      !relationsEqual(expectedRelatedRelations, operation.beforeRelatedState.relations)
    ) {
      return null;
    }
    const changes = {
      aToB: {
        direction: "a_to_b" as const,
        itemKey: operation.afterSourceState.itemKey,
        peerItemKey: operation.afterRelatedState.itemKey,
        from: afterA,
        to: beforeA,
        operation: (aChanged ? (beforeA ? "add" : "remove") : "no_op") as
          | "add"
          | "remove"
          | "no_op",
        changed: aChanged,
      },
      bToA: {
        direction: "b_to_a" as const,
        itemKey: operation.afterRelatedState.itemKey,
        peerItemKey: operation.afterSourceState.itemKey,
        from: afterB,
        to: beforeB,
        operation: (bChanged ? (beforeB ? "add" : "remove") : "no_op") as
          | "add"
          | "remove"
          | "no_op",
        changed: bChanged,
      },
    };
    const endsChanged = Number(aChanged) + Number(bChanged);
    if (endsChanged === 0) return null;
    const planDigest = digestString(
      canonicalJson({
        operationId: operation.operationId,
        afterSourceDigest: operation.afterSourceState.stateDigest,
        afterRelatedDigest: operation.afterRelatedState.stateDigest,
        changes,
        expectedSourceRelations,
        expectedRelatedRelations,
      }),
    );
    return {
      changes,
      expectedSourceRelations,
      expectedRelatedRelations,
      sourceChanged: aChanged,
      relatedChanged: bChanged,
      finalDirections: { aToB: beforeA, bToA: beforeB },
      endsChanged,
      planDigest,
    };
  }

  async undoPreview(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
    operationId: string;
  }): Promise<Json> {
    const operation = this.operations.get(String(args.operationId));
    if (!operation) {
      return this.undoFailure(
        "related_undo_preview",
        "rejected",
        "undo_unavailable",
        "unknown_operation",
        "Unknown related write operation",
      );
    }
    if (operation.undoState === "undone") {
      return this.undoFailure(
        "related_undo_preview",
        "rejected",
        "already_undone",
        "undo_already_used",
        "The related write operation has already been undone",
        { operationId: operation.operationId },
      );
    }
    if (operation.undoState !== "available") {
      return this.undoFailure(
        "related_undo_preview",
        "rejected",
        "undo_unavailable",
        "undo_unavailable",
        "Undo is not available for this related write operation",
        { operationId: operation.operationId },
      );
    }
    if (this.now() > operation.expiresAt) {
      return this.undoFailure(
        "related_undo_preview",
        "expired",
        "undo_expired",
        "undo_expired",
        "The undo window for this related write operation has expired",
        { operationId: operation.operationId },
      );
    }
    const locatorError = checkLocator(operation.targets.source, args, "undo_conflict");
    if (locatorError) {
      return this.undoFailure(
        "related_undo_preview",
        "conflict",
        "undo_unavailable",
        locatorError.code,
        locatorError.message,
        { operationId: operation.operationId },
      );
    }
    try {
      this.assertWriteEnvironment(operation.targets.source.libraryID);
      const resolved = await this.resolvePairByRecord(operation.targets, "undo_conflict");
      const current = this.readSharedBaselinePair({
        sourceItem: resolved.sourceItem,
        relatedItem: resolved.relatedItem,
        baselineSource: operation.afterSourceState,
        baselineRelated: operation.afterRelatedState,
        identityCode: "undo_conflict",
        conflictCode: "undo_conflict",
        conflictMessage: "Target items changed after the related write operation",
        unsavedCode: "undo_conflict",
      });
      const predicate = relationPredicate();
      const undoPlan = this.computeUndoPlan(
        operation,
        current.sourceState,
        current.relatedState,
        predicate,
      );
      if (!undoPlan) {
        return this.undoFailure(
          "related_undo_preview",
          "conflict",
          "undo_conflict",
          "undo_unavailable",
          "The original relation directions could not be restored losslessly",
          { operationId: operation.operationId },
        );
      }
      const token = this.nextToken();
      const createdAt = this.now();
      const expiresAt = Math.min(
        createdAt + this.undoTokenTtlMs,
        operation.expiresAt,
      );
      const record: RelatedUndoRecord = {
        token,
        operationId: operation.operationId,
        afterSourceDigest: operation.afterSourceState.stateDigest,
        afterRelatedDigest: operation.afterRelatedState.stateDigest,
        planDigest: undoPlan.planDigest,
        changes: undoPlan.changes,
        expectedSourceRelations: undoPlan.expectedSourceRelations,
        expectedRelatedRelations: undoPlan.expectedRelatedRelations,
        sourceChanged: undoPlan.sourceChanged,
        relatedChanged: undoPlan.relatedChanged,
        finalDirections: undoPlan.finalDirections,
        createdAt,
        expiresAt,
        stage: "issued",
      };
      this.undoApprovals.set(token, record);
      const syntheticPlan: RelatedPairPlan = {
        action: operation.action,
        state: describeDirectionState(
          current.sourceState,
          current.relatedState,
          predicate,
        ) as RelatedPairPlan["state"],
        changes: undoPlan.changes,
        expectedSourceRelations: undoPlan.expectedSourceRelations,
        expectedRelatedRelations: undoPlan.expectedRelatedRelations,
        endsChanged: undoPlan.endsChanged,
        status: "planned",
        planDigest: undoPlan.planDigest,
      };
      return {
        success: true,
        action: "related_undo_preview",
        status: "undo_ready",
        executed: false,
        readOnly: true,
        undoStatus: "undo_ready",
        undoPreview: {
          version: RELATED_WRITE_VERSION,
          mode: "protected_related_undo_preview",
          status: "undo_ready",
          executable: true,
          operationId: operation.operationId,
          relationAction: operation.action,
          targets: {
            source: describeTarget(current.sourceState),
            related: describeTarget(current.relatedState),
          },
          currentState: describeDirectionState(
            current.sourceState,
            current.relatedState,
            predicate,
          ),
          changes: describeChanges(syntheticPlan),
          summary: summarizeChanges(syntheticPlan),
          requiresConfirmation: true,
          undoToken: token,
          issuedAt: new Date(createdAt).toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
          sessionBound: true,
        },
      };
    } catch (error) {
      const mapped: RelatedWriteError = isRelatedWriteError(error)
        ? error
        : invalid("undo_conflict", "Target items could not be confirmed");
      const code = mapped.code === "unsaved_changes" ? "undo_conflict" : mapped.code;
      return this.undoFailure(
        "related_undo_preview",
        statusForUndoFailure(code),
        code === "undo_conflict" ? "undo_conflict" : "undo_unavailable",
        code,
        mapped.message,
        { operationId: operation.operationId },
      );
    }
  }

  async undoExecute(args: {
    itemKey: unknown;
    itemID?: unknown;
    libraryID: unknown;
    undoToken: string;
  }): Promise<Json> {
    const undoRecord = this.undoApprovals.get(String(args.undoToken));
    if (!undoRecord) {
      return this.undoFailure(
        "related_undo_execute",
        "rejected",
        "undo_unavailable",
        "unknown_operation",
        "Unknown related undo token",
        { operation: null },
      );
    }
    const operation = this.operations.get(undoRecord.operationId);
    if (!operation) {
      return this.undoFailure(
        "related_undo_execute",
        "rejected",
        "undo_unavailable",
        "unknown_operation",
        "Unknown related write operation",
        { operation: null },
      );
    }
    if (undoRecord.stage !== "issued") {
      return this.undoFailure(
        "related_undo_execute",
        "rejected",
        operation.undoState === "undone" ? "already_undone" : "undo_unavailable",
        "undo_already_used",
        "The related undo token has already been used",
        { operation: { operationId: operation.operationId, undoAvailable: false } },
      );
    }
    if (operation.undoState === "undone") {
      return this.undoFailure(
        "related_undo_execute",
        "rejected",
        "already_undone",
        "undo_already_used",
        "The related write operation has already been undone",
        { operation: { operationId: operation.operationId, undoAvailable: false } },
      );
    }
    if (operation.undoState !== "available") {
      return this.undoFailure(
        "related_undo_execute",
        "rejected",
        "undo_unavailable",
        "undo_unavailable",
        "Undo is not available for this related write operation",
        { operation: { operationId: operation.operationId, undoAvailable: false } },
      );
    }
    if (this.now() > undoRecord.expiresAt || this.now() > operation.expiresAt) {
      undoRecord.stage = "expired";
      return this.undoFailure(
        "related_undo_execute",
        "expired",
        "undo_expired",
        "undo_expired",
        "The undo operation has expired",
        { operation: { operationId: operation.operationId, undoAvailable: false } },
      );
    }
    const locatorError = checkLocator(operation.targets.source, args, "undo_conflict");
    if (locatorError) {
      return this.undoFailure(
        "related_undo_execute",
        "conflict",
        "undo_unavailable",
        locatorError.code,
        locatorError.message,
        { operation: { operationId: operation.operationId, undoAvailable: true } },
      );
    }
    undoRecord.stage = "executing";
    operation.undoState = "executing";
    let saveAttempted = 0;
    let txSourceItem: any = null;
    let txRelatedItem: any = null;
    let activeUndoPlan: any = null;
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        this.assertUndoActive(operation, undoRecord);
        const resolved = await this.resolvePairByRecord(operation.targets, "undo_conflict");
        txSourceItem = resolved.sourceItem;
        txRelatedItem = resolved.relatedItem;
        const current = this.readSharedBaselinePair({
          sourceItem: resolved.sourceItem,
          relatedItem: resolved.relatedItem,
          baselineSource: operation.afterSourceState,
          baselineRelated: operation.afterRelatedState,
          identityCode: "undo_conflict",
          conflictCode: "undo_conflict",
          conflictMessage: "Target items changed after the related write operation",
          unsavedCode: "undo_conflict",
        });
        const predicate = relationPredicate();
        const undoPlan = this.computeUndoPlan(
          operation,
          current.sourceState,
          current.relatedState,
          predicate,
        );
        if (!undoPlan || undoPlan.planDigest !== undoRecord.planDigest) {
          throw invalid("undo_conflict", "Target state no longer matches the undo plan");
        }
        activeUndoPlan = undoPlan;
        const workSource = await acquireDetachedNativeItem(
          resolved.sourceItem,
          REQUIRED_RELATED_METHODS,
        );
        if (!workSource) {
          throw invalid("write_failed", "The host cannot provide an isolated native write object");
        }
        const workRelated = await acquireDetachedNativeItem(
          resolved.relatedItem,
          REQUIRED_RELATED_METHODS,
        );
        if (!workRelated) {
          throw invalid("write_failed", "The host cannot provide an isolated native write object");
        }
        this.verifyIdleWork(workSource, operation.afterSourceState, operation.targets.source);
        this.verifyIdleWork(workRelated, operation.afterRelatedState, operation.targets.related);
        this.assertUndoActive(operation, undoRecord);
        this.readSharedBaselinePair({
          sourceItem: resolved.sourceItem,
          relatedItem: resolved.relatedItem,
          baselineSource: operation.afterSourceState,
          baselineRelated: operation.afterRelatedState,
          identityCode: "undo_conflict",
          conflictCode: "undo_conflict",
          conflictMessage: "Target items changed after the related write operation",
          unsavedCode: "undo_conflict",
        });
        const ends = [
          {
            role: "source",
            sharedItem: resolved.sourceItem,
            work: workSource,
            peerWork: workRelated,
            change: undoPlan.changes.aToB,
            baseline: operation.afterSourceState,
            expectedRelations: undoPlan.expectedSourceRelations,
          },
          {
            role: "related",
            sharedItem: resolved.relatedItem,
            work: workRelated,
            peerWork: workSource,
            change: undoPlan.changes.bToA,
            baseline: operation.afterRelatedState,
            expectedRelations: undoPlan.expectedRelatedRelations,
          },
        ];
        for (const end of ends) {
          if (end.change.operation === "no_op") continue;
          this.assertUndoActive(operation, undoRecord);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: operation.afterSourceState,
            baselineRelated: operation.afterRelatedState,
            identityCode: "undo_conflict",
            conflictCode: "undo_conflict",
            conflictMessage: "Target items changed after the related write operation",
            unsavedCode: "undo_conflict",
          });
          await this.applyNativeChange(
            end.work,
            end.peerWork,
            end.change.operation as "add" | "remove",
          );
          this.assertUndoActive(operation, undoRecord);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: operation.afterSourceState,
            baselineRelated: operation.afterRelatedState,
            identityCode: "undo_conflict",
            conflictCode: "undo_conflict",
            conflictMessage: "Target items changed after the related write operation",
            unsavedCode: "undo_conflict",
          });
          this.verifyWorkAfterChange(end.work, end.baseline, end.expectedRelations);
          this.assertUndoActive(operation, undoRecord);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: operation.afterSourceState,
            baselineRelated: operation.afterRelatedState,
            identityCode: "undo_conflict",
            conflictCode: "undo_conflict",
            conflictMessage: "Target items changed after the related write operation",
            unsavedCode: "undo_conflict",
          });
          saveAttempted += 1;
          await saveDetachedNativeItem(end.sharedItem, end.work, (message) =>
            invalid("write_failed", message),
          );
          this.assertUndoActive(operation, undoRecord);
          this.readSharedBaselinePair({
            sourceItem: resolved.sourceItem,
            relatedItem: resolved.relatedItem,
            baselineSource: operation.afterSourceState,
            baselineRelated: operation.afterRelatedState,
            identityCode: "undo_conflict",
            conflictCode: "undo_conflict",
            conflictMessage: "Target items changed after the related write operation",
            unsavedCode: "undo_conflict",
          });
        }
      });
    } catch (error) {
      return await this.handleUndoFailure(
        operation,
        undoRecord,
        error,
        saveAttempted,
        txSourceItem,
        txRelatedItem,
        activeUndoPlan,
      );
    }
    if (!txSourceItem || !txRelatedItem || !activeUndoPlan) {
      undoRecord.stage = "uncertain";
      operation.undoState = "unverified";
      return {
        success: false,
        action: "related_undo_execute",
        status: "uncertain",
        executed: null,
        readBackVerified: false,
        undoStatus: "undo_unverified",
        error: {
          code: "write_state_uncertain",
          message: "The undo outcome could not be confirmed",
        },
        operation: null,
      };
    }
    const predicate = relationPredicate();
    const rb = await this.verifyCommittedAndRefresh({
      sharedSource: txSourceItem,
      sharedRelated: txRelatedItem,
      targets: operation.targets,
      baselineSource: operation.afterSourceState,
      baselineRelated: operation.afterRelatedState,
      expectedSourceRelations: activeUndoPlan.expectedSourceRelations,
      expectedRelatedRelations: activeUndoPlan.expectedRelatedRelations,
      sourceChanged: activeUndoPlan.sourceChanged,
      relatedChanged: activeUndoPlan.relatedChanged,
      expectedFinalDirections: activeUndoPlan.finalDirections,
      predicate,
      refreshCache: true,
    });
    if (!rb.ok) {
      undoRecord.stage = "consumed";
      operation.undoState = "unverified";
      if (!rb.readBackVerified && !rb.cacheConflict) {
        this.markUntrusted(txSourceItem);
        this.markUntrusted(txRelatedItem);
      }
      return {
        success: false,
        action: "related_undo_execute",
        status: "committed_unverified",
        executed: true,
        readBackVerified: rb.readBackVerified,
        undoStatus: "undo_unverified",
        error: { code: rb.code, message: rb.message },
        operation: { operationId: operation.operationId, undoAvailable: false },
        cacheRefreshed: false,
      };
    }
    undoRecord.stage = "consumed";
    operation.undoState = "undone";
    const applied: Json[] = [];
    const unchangedEnds: string[] = [];
    for (const [role, change] of [
      ["source", activeUndoPlan.changes.aToB],
      ["related", activeUndoPlan.changes.bToA],
    ] as const) {
      if (change.changed) {
        applied.push({
          end: role,
          direction: change.direction,
          operation: change.operation,
          itemKey: change.itemKey,
          peerItemKey: change.peerItemKey,
        });
      } else {
        unchangedEnds.push(role);
      }
    }
    const beforeUndoState = describeDirectionState(
      operation.afterSourceState,
      operation.afterRelatedState,
      predicate,
    );
    const restoredState = describeDirectionState(
      rb.sourceState,
      rb.relatedState,
      predicate,
    );
    return stableResult("related_undo_execute", "restored", true, true, {
      readBackVerified: true,
      undoStatus: "undone",
      data: {
        operationId: operation.operationId,
        relationAction: operation.action,
        targets: {
          source: describeTarget(rb.sourceState),
          related: describeTarget(rb.relatedState),
        },
        stateBefore: beforeUndoState,
        stateAfter: restoredState,
        changes: {
          aToB: { ...activeUndoPlan.changes.aToB },
          bToA: { ...activeUndoPlan.changes.bToA },
        },
        endsChanged: activeUndoPlan.endsChanged,
        applied,
        unchangedEnds,
        beforeStateDigests: {
          source: operation.afterSourceState.stateDigest,
          related: operation.afterRelatedState.stateDigest,
        },
        afterStateDigests: {
          source: rb.sourceState.stateDigest,
          related: rb.relatedState.stateDigest,
        },
        restoredToOriginalDirections:
          restoredState.aToB ===
            hasRelated(
              operation.beforeSourceState.relations,
              predicate,
              operation.beforeRelatedState.selfUri,
            ) &&
          restoredState.bToA ===
            hasRelated(
              operation.beforeRelatedState.relations,
              predicate,
              operation.beforeSourceState.selfUri,
            ),
        dateModified: {
          source: rb.sourceState.dateModified,
          related: rb.relatedState.dateModified,
        },
        versions: { source: rb.sourceState.version, related: rb.relatedState.version },
        cacheRefreshed: rb.cacheRefreshed,
      },
      operation: {
        operationId: operation.operationId,
        undoAvailable: false,
        undone: true,
        sessionBound: true,
      },
    });
  }

  private async handleUndoFailure(
    operation: RelatedOperationRecord,
    undoRecord: RelatedUndoRecord,
    error: unknown,
    saveAttempted: number,
    sourceItem: any,
    relatedItem: any,
    planned: RelatedUndoPlan | null,
  ): Promise<Json> {
    const mapped: RelatedWriteError = isRelatedWriteError(error)
      ? error
      : invalid("undo_conflict", "The undo operation could not be completed");
    if (saveAttempted === 0) {
      undoRecord.stage = "failed";
      operation.undoState = "available";
      const code = mapped.code === "unsaved_changes" ? "undo_conflict" : mapped.code;
      return this.undoFailure(
        "related_undo_execute",
        statusForUndoFailure(code),
        code === "undo_expired"
          ? "undo_expired"
          : code === "undo_conflict"
            ? "undo_conflict"
            : "undo_unavailable",
        code,
        mapped.message,
        {
          operation: { operationId: operation.operationId, undoAvailable: true },
          rollbackVerified: true,
        },
      );
    }
    const persisted = await this.readPersistedPairSafe(
      sourceItem,
      relatedItem,
      operation.targets,
    );
    const baselineMatches =
      persisted &&
      persisted.sourceState.stateDigest === operation.afterSourceState.stateDigest &&
      persisted.relatedState.stateDigest === operation.afterRelatedState.stateDigest &&
      persisted.sourceState.itemID === operation.afterSourceState.itemID &&
      persisted.sourceState.itemKey === operation.afterSourceState.itemKey &&
      persisted.relatedState.itemID === operation.afterRelatedState.itemID &&
      persisted.relatedState.itemKey === operation.afterRelatedState.itemKey;
    if (baselineMatches) {
      undoRecord.stage = "failed";
      operation.undoState = "available";
      const code = mapped.code === "unsaved_changes" ? "undo_conflict" : mapped.code;
      return this.undoFailure(
        "related_undo_execute",
        statusForUndoFailure(code),
        code === "undo_expired"
          ? "undo_expired"
          : code === "write_failed"
            ? "undo_unavailable"
            : "undo_conflict",
        code,
        mapped.message,
        {
          operation: { operationId: operation.operationId, undoAvailable: true },
          rollbackVerified: true,
        },
      );
    }
    if (
      persisted &&
      planned &&
      this.matchesCompleteExpected({
        persisted,
        baselineSource: operation.afterSourceState,
        baselineRelated: operation.afterRelatedState,
        expectedSourceRelations: planned.expectedSourceRelations,
        expectedRelatedRelations: planned.expectedRelatedRelations,
      })
    ) {
      undoRecord.stage = "consumed";
      operation.undoState = "unverified";
      this.markUntrusted(sourceItem);
      this.markUntrusted(relatedItem);
      return {
        success: false,
        action: "related_undo_execute",
        status: "committed_unverified",
        executed: true,
        readBackVerified: false,
        undoStatus: "undo_unverified",
        error: {
          code: "read_back_mismatch",
          message: "The undo was committed but could not be confirmed after an error",
        },
        operation: { operationId: operation.operationId, undoAvailable: false },
        rollbackVerified: false,
      };
    }
    undoRecord.stage = "uncertain";
    operation.undoState = "unverified";
    this.markUntrusted(sourceItem);
    this.markUntrusted(relatedItem);
    return {
      success: false,
      action: "related_undo_execute",
      status: "uncertain",
      executed: null,
      readBackVerified: false,
      undoStatus: "undo_unverified",
      error: {
        code: "write_state_uncertain",
        message: "The undo outcome could not be confirmed",
      },
      operation: null,
      rollbackVerified: false,
    };
  }
}
