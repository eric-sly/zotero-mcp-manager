/**
 * M03c2 · protected lossless single-item type conversion and same-session undo.
 *
 * Protocol (all server-side state lives in memory for this Zotero session):
 *  1. get_item_details { typeChangePreview, issueTypeChangeApproval:true }
 *     returns the unchanged read-only preview plus typeChangeWriteApproval for a
 *     supported, provably lossless and reversible pair and a clean, writable
 *     target. The client never sends a plan back.
 *  2. write_metadata.typeChangeWrite { action:"execute", approvalToken } checks
 *     the gate, library permission, identity, unsaved cache state and state
 *     digest, recomputes the complete plan, rehearses on an independent clone,
 *     then applies native setType() and save() on a detached native working
 *     object inside one transaction, verifies the work object, and re-reads the
 *     shared cache for an independent read-back before recording an operation.
 *  3. write_metadata.typeChangeWrite { action:"undoPreview", operationId }
 *     returns a read-only undo plan and an undo token only while the item still
 *     matches the verified post-conversion state.
 *  4. write_metadata.typeChangeWrite { action:"undoExecute", undoToken } applies
 *     the reverse native setType() on a detached working object inside one
 *     transaction after re-checking the post-conversion state, then independently
 *     read-backs and verifies the restored source type, fields and creators.
 *
 * Raw field values and creator names never appear in responses, errors or logs.
 * Only schema field names, counts, hashes, booleans and stable codes do.
 */

import {
  buildTypeChangePreviewPlan,
  createTypeChangeSnapshot,
  nativeTypeChangeSchema,
  parseTypeChangePreviewRequest,
  resolveTypeChangeTarget,
} from "./typeChangePreview";
import type {
  ResolvedTypeChangeTarget,
  TypeChangePreviewRequest,
  TypeChangeSchema,
  TypeChangeSnapshot,
} from "./typeChangePreview";
import { createMetadataSnapshot, nativeMetadataSchema } from "./metadataPreview";
import type {
  MetadataPreviewPermissions,
  MetadataSchema,
  MetadataSnapshot,
  NormalizedCreator,
} from "./metadataPreview";
import {
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_UNDO_TOKEN_TTL_MS,
  DEFAULT_UNDO_TTL_MS,
  MetadataWriteError,
  acquireDetachedNativeItem,
  assertLiveRegularItem,
  assertNoUnsavedChanges,
  cloneJson,
  creatorsCanonical,
  defaultToken,
  digestString,
  errorResult,
  hasDetachedWriteCapability,
  isMetadataWriteError,
  isPlainObject,
  positiveInteger,
  readUnsavedState,
  saveDetachedNativeItem,
  stableResult,
  validateCreatorValues,
  validateFieldValue,
} from "./metadataWrite";
import { libraryPermissions } from "./objectLocator";
import { isWriteEnabled } from "./toolAccess";

type Json = Record<string, any>;

export const TYPE_CHANGE_WRITE_VERSION = 1;

/** Explicit first-round allowlist of provably lossless, reversible pairs. */
export const SUPPORTED_LOSSLESS_TYPE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["journalArticle", "conferencePaper"],
];

export type TypeChangeWriteAction = "execute" | "undoPreview" | "undoExecute";

export type TypeChangeWriteErrorCode =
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
  | "unsupported_type_conversion"
  | "conversion_not_lossless"
  | "conversion_not_reversible"
  | "whitespace_only_value"
  | "value_not_stable"
  | "date_rule_unverified"
  | "field_normalization_unverified"
  | "write_failed"
  | "write_state_uncertain"
  | "read_back_mismatch"
  | "token_generation_unavailable"
  | "preview_plan_mismatch"
  | "internal_error";

export class TypeChangeWriteError extends Error {
  readonly code: TypeChangeWriteErrorCode;
  readonly safe = true;

  constructor(code: TypeChangeWriteErrorCode, message: string) {
    super(message);
    this.name = "TypeChangeWriteError";
    this.code = code;
  }
}

export function isTypeChangeWriteError(error: unknown): error is TypeChangeWriteError {
  return error instanceof TypeChangeWriteError;
}

function invalid(code: TypeChangeWriteErrorCode, message: string): TypeChangeWriteError {
  return new TypeChangeWriteError(code, message);
}

export interface ParsedTypeChangeWriteRequest {
  action: TypeChangeWriteAction;
  approvalToken?: string;
  operationId?: string;
  undoToken?: string;
}

export interface TypeChangeWriteServiceOptions {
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

const TOP_LEVEL_KEYS = new Set([
  "itemKey",
  "itemID",
  "libraryID",
  "libraryRef",
  "typeChangeWrite",
]);
const WRITE_REQUEST_KEYS = new Set([
  "action",
  "approvalToken",
  "operationId",
  "undoToken",
]);

function requireTokenString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw invalid("invalid_request", label + " is required and must be a non-empty string");
  }
  return value;
}

/**
 * Validates the protected type change envelope. Never falls back to legacy
 * write parameters and rejects metadataWrite or fields/creators mixing.
 */
export function parseTypeChangeWriteEnvelope(input: unknown): ParsedTypeChangeWriteRequest {
  if (!isPlainObject(input)) {
    throw invalid("invalid_request", "Protected type change write request is invalid");
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      if (key === "fields" || key === "creators") {
        throw invalid(
          "legacy_fields_not_allowed",
          "Protected type change write cannot include legacy fields or creators",
        );
      }
      if (key === "metadataWrite") {
        throw invalid(
          "invalid_request",
          "typeChangeWrite cannot be combined with metadataWrite",
        );
      }
      throw invalid("invalid_request", "Protected type change write has unsupported properties");
    }
  }
  return parseTypeChangeWriteRequest(input.typeChangeWrite);
}

export function parseTypeChangeWriteRequest(raw: unknown): ParsedTypeChangeWriteRequest {
  if (!isPlainObject(raw)) {
    throw invalid("invalid_request", "typeChangeWrite must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!WRITE_REQUEST_KEYS.has(key)) {
      throw invalid("invalid_request", "typeChangeWrite has unsupported properties");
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
      "typeChangeWrite.action must be execute, undoPreview or undoExecute",
    );
  }
  if (action === "execute") {
    if (raw.operationId !== undefined || raw.undoToken !== undefined) {
      throw invalid("invalid_request", "typeChangeWrite.execute accepts only approvalToken");
    }
    return {
      action,
      approvalToken: requireTokenString(raw.approvalToken, "typeChangeWrite.approvalToken"),
    };
  }
  if (action === "undoPreview") {
    if (raw.approvalToken !== undefined || raw.undoToken !== undefined) {
      throw invalid("invalid_request", "typeChangeWrite.undoPreview accepts only operationId");
    }
    return {
      action,
      operationId: requireTokenString(raw.operationId, "typeChangeWrite.operationId"),
    };
  }
  if (raw.approvalToken !== undefined || raw.operationId !== undefined) {
    throw invalid("invalid_request", "typeChangeWrite.undoExecute accepts only undoToken");
  }
  return {
    action,
    undoToken: requireTokenString(raw.undoToken, "typeChangeWrite.undoToken"),
  };
}

export function typeChangeEnvelopeFailureResult(error: unknown): Json {
  if (isTypeChangeWriteError(error)) {
    return errorResult("type_change_write", "rejected", error.code, error.message);
  }
  return errorResult(
    "type_change_write",
    "rejected",
    "invalid_request",
    "Protected type change write request is invalid",
  );
}

function canonicalValue(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalValue(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value: any): string {
  const encoded = JSON.stringify(canonicalValue(value));
  return encoded === undefined ? "undefined" : encoded;
}

function translateMetaError(
  error: unknown,
  fallbackCode: TypeChangeWriteErrorCode = "approval_conflict",
  fallbackMessage = "Target item could not be confirmed",
): TypeChangeWriteError {
  if (error instanceof TypeChangeWriteError) return error;
  if (isMetadataWriteError(error)) {
    const allowed: TypeChangeWriteErrorCode[] = [
      "approval_conflict",
      "unsaved_changes",
      "read_back_mismatch",
      "value_not_stable",
      "whitespace_only_value",
      "date_rule_unverified",
      "field_normalization_unverified",
    ];
    const code = allowed.includes(error.code as TypeChangeWriteErrorCode)
      ? (error.code as TypeChangeWriteErrorCode)
      : fallbackCode;
    return new TypeChangeWriteError(code, error.message);
  }
  return invalid(fallbackCode, fallbackMessage);
}

function assertSafeNoUnsaved(item: any): void {
  try {
    assertNoUnsavedChanges(item);
  } catch (error) {
    throw translateMetaError(error, "unsaved_changes", "Target item unsaved state could not be confirmed");
  }
}

function assertSafeLiveRegular(item: any): void {
  try {
    assertLiveRegularItem(item);
  } catch (error) {
    throw translateMetaError(error, "approval_conflict", "Target item is not live");
  }
}

function validateFieldSafe(field: string, fieldID: number, value: string): void {
  try {
    validateFieldValue(field, fieldID, value);
  } catch (error) {
    if (isMetadataWriteError(error)) {
      const allowed: TypeChangeWriteErrorCode[] = [
        "value_not_stable",
        "whitespace_only_value",
        "date_rule_unverified",
        "field_normalization_unverified",
      ];
      const code = allowed.includes(error.code as TypeChangeWriteErrorCode)
        ? (error.code as TypeChangeWriteErrorCode)
        : "field_normalization_unverified";
      throw new TypeChangeWriteError(code, error.message);
    }
    throw invalid("field_normalization_unverified", "Field normalization rules could not be verified");
  }
}

function validateCreatorsSafe(creators: NormalizedCreator[]): void {
  try {
    validateCreatorValues(creators);
  } catch (error) {
    if (isMetadataWriteError(error)) {
      throw new TypeChangeWriteError("value_not_stable", error.message);
    }
    throw invalid("value_not_stable", "Creator names would be normalized by the native setter");
  }
}

function readList(item: any, method: string, message: string): unknown[] {
  if (!item || typeof item[method] !== "function") throw invalid("read_back_mismatch", message);
  let value: unknown;
  try {
    value = item[method]();
  } catch {
    throw invalid("read_back_mismatch", message);
  }
  if (!Array.isArray(value)) throw invalid("read_back_mismatch", message);
  try {
    return cloneJson(value) as unknown[];
  } catch {
    throw invalid("read_back_mismatch", message);
  }
}

function safeTypeName(schema: TypeChangeSchema, id: number): string {
  let name: any;
  try {
    name = schema.itemTypeName(id);
  } catch {
    throw invalid("preview_plan_mismatch", "Item type name could not be verified");
  }
  if (typeof name !== "string" || name.length === 0) {
    throw invalid("preview_plan_mismatch", "Item type name could not be verified");
  }
  return name;
}

function requireTypeFieldList(
  schema: TypeChangeSchema,
  typeID: number,
): Array<{ fieldID: number; name: string }> {
  let list: any;
  try {
    list = schema.itemTypeFields(typeID);
  } catch {
    throw invalid("preview_plan_mismatch", "Item type fields could not be verified");
  }
  if (!Array.isArray(list)) {
    throw invalid("preview_plan_mismatch", "Item type fields could not be verified");
  }
  const seen = new Set<number>();
  const out: Array<{ fieldID: number; name: string }> = [];
  for (const raw of list) {
    const id = positiveInteger(raw);
    if (id === null || seen.has(id)) {
      throw invalid("preview_plan_mismatch", "Item type fields could not be verified");
    }
    let name: any;
    try {
      name = schema.fieldName(id);
    } catch {
      throw invalid("preview_plan_mismatch", "Item field name could not be verified");
    }
    if (typeof name !== "string" || name.length === 0) {
      throw invalid("preview_plan_mismatch", "Item field name could not be verified");
    }
    seen.add(id);
    out.push({ fieldID: id, name });
  }
  if (out.length === 0) {
    throw invalid("preview_plan_mismatch", "Item type fields could not be verified");
  }
  out.sort((a, b) => a.fieldID - b.fieldID);
  return out;
}

function buildFieldLayout(
  schema: TypeChangeSchema,
  sourceTypeID: number,
  targetTypeID: number,
): Array<{ fieldID: number; name: string }> {
  const map = new Map<number, string>();
  for (const entry of requireTypeFieldList(schema, sourceTypeID)) {
    map.set(entry.fieldID, entry.name);
  }
  for (const entry of requireTypeFieldList(schema, targetTypeID)) {
    if (map.has(entry.fieldID) && map.get(entry.fieldID) !== entry.name) {
      throw invalid("preview_plan_mismatch", "Item type fields could not be verified");
    }
    map.set(entry.fieldID, entry.name);
  }
  return [...map.entries()]
    .map(([fieldID, name]) => ({ fieldID, name }))
    .sort((a, b) => a.fieldID - b.fieldID);
}

function layoutDigest(layout: Array<{ fieldID: number; name: string }>): string {
  return digestString(JSON.stringify(layout));
}

function layoutMatches(
  expected: Array<{ fieldID: number; name: string }>,
  actual: Array<{ fieldID: number; name: string }>,
): boolean {
  return JSON.stringify(expected) === JSON.stringify(actual);
}

function fieldIDMap(layout: Array<{ fieldID: number; name: string }>): Map<string, number> {
  return new Map(layout.map((entry) => [entry.name, entry.fieldID]));
}

interface TypeChangeState {
  itemID: number;
  libraryID: number;
  itemKey: string;
  itemType: string;
  itemTypeID: number;
  version: number | null;
  dateModified: string | null;
  fields: Array<[string, string]>;
  legacyUsedFields: Array<[string, string]>;
  creators: NormalizedCreator[];
  tags: unknown[];
  collections: number[];
  notes: number[];
  attachments: number[];
  relations: unknown;
  parentID: number | null;
  digest: string;
}

interface InspectedTypeItem {
  item: any;
  snapshot: MetadataSnapshot;
  state: TypeChangeState;
}

function buildStateFromSnapshot(
  item: any,
  snapshot: MetadataSnapshot,
  layout: Array<{ fieldID: number; name: string }>,
): TypeChangeState {
  let nativeID: number | null = null;
  let nativeKey: unknown;
  let nativeLibrary: unknown;
  let nativeTypeID: number | null = null;
  try {
    nativeID = positiveInteger(item.id);
    nativeKey = item.key;
    nativeLibrary = item.libraryID;
    nativeTypeID = positiveInteger(item.itemTypeID);
  } catch {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  if (
    nativeID === null ||
    nativeTypeID === null ||
    typeof nativeKey !== "string" ||
    nativeKey.length === 0 ||
    positiveInteger(nativeLibrary) === null
  ) {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  if (
    snapshot.itemKey !== nativeKey ||
    snapshot.libraryID !== nativeLibrary ||
    snapshot.itemTypeID !== nativeTypeID ||
    !snapshot.itemType ||
    snapshot.itemType === "unknown"
  ) {
    throw invalid("approval_conflict", "Target item identity could not be confirmed");
  }
  const fields: Array<[string, string]> = [];
  for (const entry of layout) {
    let value: string;
    try {
      value = snapshot.readField(entry.name);
    } catch {
      throw invalid("read_back_mismatch", "Target item fields could not be read");
    }
    fields.push([entry.name, value]);
  }
  const layoutNames = new Set(layout.map((entry) => entry.name));
  const legacyUsedFields: Array<[string, string]> = [];
  let usedNames: any;
  try {
    if (typeof item.getUsedFields !== "function") throw new Error("missing");
    usedNames = item.getUsedFields(true);
  } catch {
    throw invalid("read_back_mismatch", "Target item used fields could not be read");
  }
  if (!Array.isArray(usedNames)) {
    throw invalid("read_back_mismatch", "Target item used fields could not be read");
  }
  const seenUsed = new Set<string>();
  for (const name of usedNames) {
    if (typeof name !== "string" || name.length === 0 || seenUsed.has(name)) {
      throw invalid("read_back_mismatch", "Target item used fields could not be read");
    }
    seenUsed.add(name);
    if (layoutNames.has(name)) continue;
    let value: string;
    try {
      value = snapshot.readField(name);
    } catch {
      throw invalid("read_back_mismatch", "Target item fields could not be read");
    }
    legacyUsedFields.push([name, value]);
  }
  legacyUsedFields.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const tagsRaw = readList(item, "getTags", "Target item tags could not be read");
  const tags = [...tagsRaw].sort((a, b) =>
    canonicalJson(a).localeCompare(canonicalJson(b)),
  );
  const collectionsRaw = readList(item, "getCollections", "Target item collections could not be read");
  const collections: number[] = [];
  for (const value of collectionsRaw) {
    const id = positiveInteger(value);
    if (id === null) throw invalid("read_back_mismatch", "Target item collections could not be read");
    collections.push(id);
  }
  collections.sort((a, b) => a - b);
  const notesRaw = readList(item, "getNotes", "Target item notes could not be read");
  const notes: number[] = [];
  for (const value of notesRaw) {
    const id = positiveInteger(value);
    if (id === null) throw invalid("read_back_mismatch", "Target item notes could not be read");
    notes.push(id);
  }
  notes.sort((a, b) => a - b);
  const attachmentsRaw = readList(item, "getAttachments", "Target item attachments could not be read");
  const attachments: number[] = [];
  for (const value of attachmentsRaw) {
    const id = positiveInteger(value);
    if (id === null) throw invalid("read_back_mismatch", "Target item attachments could not be read");
    attachments.push(id);
  }
  attachments.sort((a, b) => a - b);
  let relationsRaw: unknown;
  try {
    if (typeof item.getRelations !== "function") throw new Error("missing");
    relationsRaw = item.getRelations();
  } catch {
    throw invalid("read_back_mismatch", "Target item relations could not be read");
  }
  if (
    relationsRaw === null ||
    relationsRaw === undefined ||
    typeof relationsRaw !== "object" ||
    Array.isArray(relationsRaw)
  ) {
    throw invalid("read_back_mismatch", "Target item relations could not be read");
  }
  let relations: unknown;
  try {
    relations = canonicalValue(cloneJson(relationsRaw));
  } catch {
    throw invalid("read_back_mismatch", "Target item relations could not be read");
  }
  let parentID: number | null = null;
  try {
    const rawParent = item.parentID;
    if (rawParent !== null && rawParent !== undefined && rawParent !== false && rawParent !== 0) {
      parentID = positiveInteger(rawParent);
      if (parentID === null) throw new Error("invalid parent");
    }
  } catch {
    throw invalid("read_back_mismatch", "Target item parent could not be read");
  }
  const base = {
    itemID: nativeID,
    libraryID: snapshot.libraryID,
    itemKey: snapshot.itemKey,
    itemType: snapshot.itemType,
    itemTypeID: snapshot.itemTypeID,
    version: snapshot.version,
    dateModified: snapshot.dateModified,
    fields,
    legacyUsedFields,
    creators: snapshot.creators,
    tags,
    collections,
    notes,
    attachments,
    relations,
    parentID,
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
      legacyUsedFields: base.legacyUsedFields,
      creators: creatorsCanonical(base.creators),
      tags: base.tags,
      collections: base.collections,
      notes: base.notes,
      attachments: base.attachments,
      relations: base.relations,
      parentID: base.parentID,
    }),
  );
  return { ...base, digest };
}

function inspectTypeItem(
  item: any,
  metaSchema: MetadataSchema,
  typeSchema: TypeChangeSchema,
  layout: Array<{ fieldID: number; name: string }>,
): InspectedTypeItem {
  if (!item || typeof item !== "object") {
    throw invalid("approval_conflict", "Target item could not be resolved");
  }
  let deleted: unknown;
  try {
    deleted = item.deleted;
  } catch {
    throw invalid("approval_conflict", "Target item deletion state is unknown");
  }
  if (deleted === true) throw invalid("approval_conflict", "Target item is in the trash");
  if (deleted !== false) {
    throw invalid("approval_conflict", "Target item deletion state could not be confirmed");
  }
  let regular = false;
  try {
    regular = typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    regular = false;
  }
  if (!regular) throw invalid("approval_conflict", "Target item is not a regular item");
  let snapshot: MetadataSnapshot;
  try {
    snapshot = createMetadataSnapshot(item, metaSchema, {
      requireCreators: true,
      strictFieldTypes: true,
    });
  } catch {
    throw invalid("read_back_mismatch", "Target item metadata could not be read");
  }
  const expectedTypeName = safeTypeName(typeSchema, snapshot.itemTypeID);
  if (snapshot.itemType !== expectedTypeName) {
    throw invalid("approval_conflict", "Target item type could not be confirmed");
  }
  const state = buildStateFromSnapshot(item, snapshot, layout);
  return { item, snapshot, state };
}

function stateFieldsMatch(
  state: TypeChangeState,
  expectedStateFields: Array<[string, string]>,
): boolean {
  if (state.legacyUsedFields.length !== 0) return false;
  if (state.fields.length !== expectedStateFields.length) return false;
  const map = new Map(state.fields);
  for (const [name, value] of expectedStateFields) {
    if (!map.has(name) || map.get(name) !== value) return false;
  }
  return true;
}

function creatorsMatch(
  actual: NormalizedCreator[],
  expected: NormalizedCreator[],
): boolean {
  return JSON.stringify(creatorsCanonical(actual)) === JSON.stringify(creatorsCanonical(expected));
}

function nonTargetMatch(a: TypeChangeState, b: TypeChangeState): boolean {
  return (
    JSON.stringify(a.tags) === JSON.stringify(b.tags) &&
    JSON.stringify(a.collections) === JSON.stringify(b.collections) &&
    JSON.stringify(a.notes) === JSON.stringify(b.notes) &&
    JSON.stringify(a.attachments) === JSON.stringify(b.attachments) &&
    canonicalJson(a.relations) === canonicalJson(b.relations) &&
    a.parentID === b.parentID
  );
}

interface FieldMapping {
  sourceField: string;
  sourceFieldID: number;
  targetField: string;
  targetFieldID: number;
}

interface LosslessVerification {
  sameItemType: boolean;
  sourceItemType: string;
  sourceItemTypeID: number;
  targetItemType: string;
  targetItemTypeID: number;
  fieldLayout: Array<{ fieldID: number; name: string }>;
  mappings: FieldMapping[];
  expectedStateFields: Array<[string, string]>;
  targetCreators: NormalizedCreator[];
  reversePlanDigest: string | null;
  fieldsTracked: number;
  fieldsPreserved: number;
  fieldsMapped: number;
  creatorsCount: number;
}

interface DirectionAnalysis {
  ok: boolean;
  code?: TypeChangeWriteErrorCode;
  message?: string;
  expected: Map<string, string>;
  mappings: FieldMapping[];
  preserved: number;
  mapped: number;
}

function isSupportedPair(sourceName: string, targetName: string): boolean {
  return SUPPORTED_LOSSLESS_TYPE_PAIRS.some(
    ([a, b]) =>
      (a === sourceName && b === targetName) || (a === targetName && b === sourceName),
  );
}

function previewPlanCore(plan: Json): Json {
  const fields = Array.isArray(plan.fields)
    ? plan.fields.map((entry: Json) => ({
        sourceField: entry.sourceField,
        sourceFieldID: entry.sourceFieldID,
        baseField: entry.baseField,
        baseFieldID: entry.baseFieldID,
        targetField: entry.targetField,
        targetFieldID: entry.targetFieldID,
        outcome: entry.outcome,
        reason: entry.reason,
        isDate: entry.isDate,
        sourceValueKind: entry.sourceValueKind,
        mergedSameValue: entry.mergedSameValue,
        warnings: entry.warnings,
      }))
    : null;
  const creatorEntries =
    plan.creators && Array.isArray(plan.creators.entries)
      ? plan.creators.entries.map((entry: Json) => ({
          position: entry.position,
          orderIndex: entry.orderIndex,
          kind: entry.kind,
          firstName: entry.firstName,
          lastName: entry.lastName,
          name: entry.name,
          creatorType: entry.creatorType,
          creatorTypeID: entry.creatorTypeID,
          sourcePrimary: entry.sourcePrimary,
          targetCreatorType: entry.targetCreatorType,
          targetCreatorTypeID: entry.targetCreatorTypeID,
          targetPrimary: entry.targetPrimary,
          outcome: entry.outcome,
          reason: entry.reason,
          roleChanged: entry.roleChanged,
        }))
      : null;
  return {
    version: plan.version,
    ruleSet: plan.ruleSet,
    mode: plan.mode,
    status: plan.status,
    sameItemType: plan.sameItemType,
    target: {
      itemKey: plan.target?.itemKey,
      libraryID: plan.target?.libraryID,
      itemType: plan.target?.itemType,
      itemTypeID: plan.target?.itemTypeID,
      targetItemType: plan.target?.targetItemType,
      targetItemTypeID: plan.target?.targetItemTypeID,
      version: plan.target?.version,
      dateModified: plan.target?.dateModified,
    },
    request: plan.request,
    fields,
    fieldCounts: plan.fieldCounts,
    creators: plan.creators
      ? {
          provided: plan.creators.provided,
          orderPreserved: plan.creators.orderPreserved,
          entries: creatorEntries,
          duplicateNames: plan.creators.duplicateNames,
          primaryCreatorTypeSourceID: plan.creators.primaryCreatorTypeSourceID,
          primaryCreatorTypeTargetID: plan.creators.primaryCreatorTypeTargetID,
        }
      : null,
    creatorCounts: plan.creatorCounts,
    losses: plan.losses,
    conflicts: plan.conflicts,
    merges: plan.merges,
    unknown: plan.unknown,
    summary: plan.summary,
  };
}

function previewPlanDigest(plan: Json): string {
  return digestString(JSON.stringify(previewPlanCore(plan)));
}

function verificationCore(verification: LosslessVerification): Json {
  return {
    sameItemType: verification.sameItemType,
    sourceItemType: verification.sourceItemType,
    sourceItemTypeID: verification.sourceItemTypeID,
    targetItemType: verification.targetItemType,
    targetItemTypeID: verification.targetItemTypeID,
    fieldLayout: verification.fieldLayout,
    mappings: verification.mappings,
    expectedStateFields: verification.expectedStateFields,
    targetCreators: creatorsCanonical(verification.targetCreators),
    reversePlanDigest: verification.reversePlanDigest,
    fieldsTracked: verification.fieldsTracked,
    fieldsPreserved: verification.fieldsPreserved,
    fieldsMapped: verification.fieldsMapped,
    creatorsCount: verification.creatorsCount,
  };
}

function verificationDigest(verification: LosslessVerification): string {
  return digestString(JSON.stringify(verificationCore(verification)));
}

function boundPlanDigest(plan: Json, verification: LosslessVerification): string {
  return digestString(
    JSON.stringify({
      preview: previewPlanCore(plan),
      verification: verificationCore(verification),
    }),
  );
}

function snapshotFieldMap(snapshot: TypeChangeSnapshot): Map<number, { name: string; value: string }> {
  if (!snapshot || !Array.isArray(snapshot.fields)) {
    throw invalid("preview_plan_mismatch", "Type change snapshot is inconsistent");
  }
  const map = new Map<number, { name: string; value: string }>();
  const names = new Set<string>();
  for (const entry of snapshot.fields) {
    if (!entry || typeof entry !== "object") {
      throw invalid("preview_plan_mismatch", "Type change snapshot is inconsistent");
    }
    const id = positiveInteger(entry.fieldID);
    if (
      id === null ||
      typeof entry.name !== "string" ||
      entry.name.length === 0 ||
      typeof entry.value !== "string"
    ) {
      throw invalid("preview_plan_mismatch", "Type change snapshot is inconsistent");
    }
    if (map.has(id) || names.has(entry.name)) {
      throw invalid("preview_plan_mismatch", "Type change snapshot is inconsistent");
    }
    names.add(entry.name);
    map.set(id, { name: entry.name, value: entry.value });
  }
  return map;
}

function safeSchemaCall<T>(fn: () => T, fallbackMessage: string): T {
  try {
    return fn();
  } catch {
    throw invalid("preview_plan_mismatch", fallbackMessage);
  }
}

function analyzeDirection(
  schema: TypeChangeSchema,
  snapshot: TypeChangeSnapshot,
  plan: Json,
  sourceName: string,
  sourceTypeID: number,
  targetName: string,
  targetTypeID: number,
): DirectionAnalysis {
  const fail = (
    code: TypeChangeWriteErrorCode,
    message: string,
  ): DirectionAnalysis => ({
    ok: false,
    code,
    message,
    expected: new Map(),
    mappings: [],
    preserved: 0,
    mapped: 0,
  });
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw invalid("preview_plan_mismatch", "Type change plan could not be verified");
  }
  const sourceFields = requireTypeFieldList(schema, sourceTypeID);
  const targetFields = requireTypeFieldList(schema, targetTypeID);
  const sourceFieldByID = new Map(sourceFields.map((entry) => [entry.fieldID, entry.name]));
  const targetFieldByID = new Map(targetFields.map((entry) => [entry.fieldID, entry.name]));
  const targetFieldNames = new Set(targetFields.map((entry) => entry.name));
  const snapshotMap = snapshotFieldMap(snapshot);

  // Every layout field must be present in the complete snapshot.
  for (const entry of [...sourceFields, ...targetFields]) {
    if (!snapshotMap.has(entry.fieldID) || snapshotMap.get(entry.fieldID)!.name !== entry.name) {
      throw invalid("preview_plan_mismatch", "Type change snapshot is incomplete");
    }
  }
  for (const [id, entry] of snapshotMap) {
    const canonical = safeSchemaCall(
      () => schema.fieldName(id),
      "Item field name could not be verified",
    );
    if (canonical !== entry.name) {
      throw invalid("preview_plan_mismatch", "Type change snapshot is inconsistent");
    }
  }
  if (
    snapshot.itemType !== sourceName ||
    snapshot.itemTypeID !== sourceTypeID ||
    snapshot.creators == null ||
    !Array.isArray(snapshot.creators)
  ) {
    throw invalid("preview_plan_mismatch", "Type change snapshot identity is inconsistent");
  }
  const planFields = Array.isArray(plan.fields) ? plan.fields : null;
  const losses = Array.isArray(plan.losses) ? plan.losses : null;
  const conflicts = Array.isArray(plan.conflicts) ? plan.conflicts : null;
  const merges = Array.isArray(plan.merges) ? plan.merges : null;
  const unknownEntries = Array.isArray(plan.unknown) ? plan.unknown : null;
  if (!planFields || !losses || !conflicts || !merges || !unknownEntries) {
    throw invalid("preview_plan_mismatch", "Type change plan could not be verified");
  }
  if (losses.length > 0 || conflicts.length > 0 || merges.length > 0 || unknownEntries.length > 0) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }
  if (!plan.summary || typeof plan.summary !== "object") {
    throw invalid("preview_plan_mismatch", "Type change plan could not be verified");
  }
  if (
    plan.summary.fieldsLost !== 0 ||
    plan.summary.fieldsConflicted !== 0 ||
    plan.summary.fieldsUnknown !== 0 ||
    plan.summary.creatorsReassigned !== 0 ||
    plan.summary.creatorsLost !== 0 ||
    plan.summary.creatorsPending !== 0
  ) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }

  let nonEmptySnapshotFields = 0;
  for (const entry of snapshotMap.values()) {
    if (entry.value === "") continue;
    nonEmptySnapshotFields += 1;
    if (entry.value.trim().length === 0) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
  }
  if (planFields.length !== nonEmptySnapshotFields) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }

  const expected = new Map<string, string>();
  const mappings: FieldMapping[] = [];
  const seenSource = new Set<number>();
  let preserved = 0;
  let mapped = 0;
  for (const entry of planFields) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid("preview_plan_mismatch", "Type change plan could not be verified");
    }
    const sourceID = positiveInteger(entry.sourceFieldID);
    const targetID = positiveInteger(entry.targetFieldID);
    if (
      sourceID === null ||
      targetID === null ||
      typeof entry.sourceField !== "string" ||
      typeof entry.targetField !== "string"
    ) {
      throw invalid("preview_plan_mismatch", "Type change plan could not be verified");
    }
    if (seenSource.has(sourceID)) {
      throw invalid("preview_plan_mismatch", "Type change plan could not be verified");
    }
    seenSource.add(sourceID);
    const snapshotEntry = snapshotMap.get(sourceID);
    if (!snapshotEntry || snapshotEntry.name !== entry.sourceField || snapshotEntry.value === "") {
      throw invalid("preview_plan_mismatch", "Type change plan is inconsistent");
    }
    const sourceRaw = snapshotEntry.value;
    if (entry.sourceValueKind !== "text" || sourceRaw.trim().length === 0) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (entry.mergedSameValue === true) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (!Array.isArray(entry.warnings) || entry.warnings.length !== 0) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (entry.outcome !== "preserved" && entry.outcome !== "mapped") {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (!targetFieldByID.has(targetID) || targetFieldByID.get(targetID) !== entry.targetField) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (entry.outcome === "preserved" && targetID !== sourceID) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (entry.outcome === "mapped") {
      if (targetID === sourceID) {
        return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
      }
      const baseRaw = safeSchemaCall(
        () => schema.getBaseIDFromTypeAndField(sourceTypeID, sourceID),
        "Base field mapping could not be verified",
      );
      const baseID =
        baseRaw === null || baseRaw === undefined || (baseRaw as any) === false
          ? null
          : positiveInteger(baseRaw);
      if (baseID === null) {
        return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
      }
      const mappedTo = safeSchemaCall(
        () => schema.getFieldIDFromTypeAndBase(targetTypeID, baseID),
        "Base field mapping could not be verified",
      );
      if (mappedTo !== targetID) {
        return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
      }
    }
    const validTarget = safeSchemaCall(
      () => schema.isValidForType(targetID, targetTypeID),
      "Field validity could not be verified",
    );
    if (validTarget !== true) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    if (expected.has(entry.targetField)) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    // Values must survive native setField normalization in both directions.
    validateFieldSafe(entry.sourceField, sourceID, sourceRaw);
    validateFieldSafe(entry.targetField, targetID, sourceRaw);
    expected.set(entry.targetField, sourceRaw);
    if (entry.outcome === "preserved") preserved += 1;
    else {
      mapped += 1;
      mappings.push({
        sourceField: entry.sourceField,
        sourceFieldID: sourceID,
        targetField: entry.targetField,
        targetFieldID: targetID,
      });
    }
  }
  if (seenSource.size !== nonEmptySnapshotFields) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }
  // Every non-empty field in the source snapshot must be accounted for.
  for (const [id, entry] of snapshotMap) {
    if (entry.value === "") continue;
    if (!seenSource.has(id)) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
  }
  // mapped values must equal target snapshot values only when target already has them? No:
  // predicted target snapshot is constructed from source; verify no unexplained values later.

  // Creators: every ordered entry must be preserved exactly, including role and kind.
  const creatorEntries =
    plan.creators && Array.isArray(plan.creators.entries) ? plan.creators.entries : null;
  const counts = plan.creatorCounts;
  if (
    !plan.creators ||
    !creatorEntries ||
    !counts ||
    plan.creators.orderPreserved !== true ||
    plan.creators.provided !== true
  ) {
    throw invalid("preview_plan_mismatch", "Type change creator plan could not be verified");
  }
  const sourceCreators = snapshot.creators as NormalizedCreator[];
  if (creatorEntries.length !== sourceCreators.length) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }
  if (
    counts.tracked !== sourceCreators.length ||
    counts.preserved !== sourceCreators.length ||
    counts.reassigned !== 0 ||
    counts.lost !== 0 ||
    counts.pending !== 0
  ) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }
  const personCount = sourceCreators.filter((c) => c.kind === "person").length;
  const orgCount = sourceCreators.filter((c) => c.kind === "organization").length;
  if (counts.person !== personCount || counts.organization !== orgCount) {
    return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
  }
  for (let index = 0; index < sourceCreators.length; index += 1) {
    const creator = sourceCreators[index];
    const entry = creatorEntries[index];
    if (!entry || typeof entry !== "object") {
      throw invalid("preview_plan_mismatch", "Type change creator plan could not be verified");
    }
    if (
      entry.position !== index + 1 ||
      entry.orderIndex !== index ||
      entry.kind !== creator.kind ||
      entry.firstName !== creator.firstName ||
      entry.lastName !== creator.lastName ||
      entry.name !== creator.name ||
      entry.creatorType !== creator.creatorType ||
      entry.creatorTypeID !== creator.creatorTypeID ||
      entry.targetCreatorType !== creator.creatorType ||
      entry.targetCreatorTypeID !== creator.creatorTypeID ||
      entry.roleChanged !== false ||
      entry.outcome !== "preserved" ||
      entry.reason !== "creator_type_valid_for_target"
    ) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
    const validSource = safeSchemaCall(
      () => schema.isValidCreatorTypeForItemType(creator.creatorTypeID, sourceTypeID),
      "Creator role rules could not be verified",
    );
    const validTarget = safeSchemaCall(
      () => schema.isValidCreatorTypeForItemType(creator.creatorTypeID, targetTypeID),
      "Creator role rules could not be verified",
    );
    if (validSource !== true || validTarget !== true) {
      return fail("conversion_not_lossless", "The requested type conversion is not provably lossless");
    }
  }
  validateCreatorsSafe(sourceCreators);
  return { ok: true, expected, mappings, preserved, mapped };
}

function verifySameTypeConversion(
  schema: TypeChangeSchema,
  snapshot: TypeChangeSnapshot,
  layout: Array<{ fieldID: number; name: string }>,
  sourceName: string,
  sourceTypeID: number,
): LosslessVerification {
  const snapshotMap = snapshotFieldMap(snapshot);
  const sourceFields = requireTypeFieldList(schema, sourceTypeID);
  if (snapshot.itemType !== sourceName || snapshot.itemTypeID !== sourceTypeID) {
    throw invalid("preview_plan_mismatch", "Type change snapshot identity is inconsistent");
  }
  if (!Array.isArray(snapshot.creators)) {
    throw invalid("preview_plan_mismatch", "Type change snapshot creators are inconsistent");
  }
  const expectedStateFields: Array<[string, string]> = [];
  let tracked = 0;
  for (const entry of layout) {
    const snapshotEntry = snapshotMap.get(entry.fieldID);
    if (!snapshotEntry || snapshotEntry.name !== entry.name) {
      throw invalid("preview_plan_mismatch", "Type change snapshot is incomplete");
    }
    expectedStateFields.push([entry.name, snapshotEntry.value]);
    if (snapshotEntry.value !== "") tracked += 1;
  }
  for (const field of sourceFields) {
    if (!layout.some((entry) => entry.fieldID === field.fieldID)) {
      throw invalid("preview_plan_mismatch", "Type change layout is inconsistent");
    }
  }
  return {
    sameItemType: true,
    sourceItemType: sourceName,
    sourceItemTypeID: sourceTypeID,
    targetItemType: sourceName,
    targetItemTypeID: sourceTypeID,
    fieldLayout: layout,
    mappings: [],
    expectedStateFields,
    targetCreators: snapshot.creators,
    reversePlanDigest: null,
    fieldsTracked: tracked,
    fieldsPreserved: tracked,
    fieldsMapped: 0,
    creatorsCount: snapshot.creators.length,
  };
}

function verifyLosslessPlan(
  schema: TypeChangeSchema,
  snapshot: TypeChangeSnapshot,
  plan: Json,
  sourceName: string,
  sourceTypeID: number,
  targetName: string,
  targetTypeID: number,
): LosslessVerification {
  if (sourceName === targetName && sourceTypeID === targetTypeID) {
    const layout = requireTypeFieldList(schema, sourceTypeID);
    return verifySameTypeConversion(schema, snapshot, layout, sourceName, sourceTypeID);
  }
  if (!isSupportedPair(sourceName, targetName)) {
    throw invalid(
      "unsupported_type_conversion",
      "This item type conversion is not supported for lossless conversion",
    );
  }
  const sourceFields = requireTypeFieldList(schema, sourceTypeID);
  const targetFields = requireTypeFieldList(schema, targetTypeID);
  const layout = buildFieldLayout(schema, sourceTypeID, targetTypeID);
  const forward = analyzeDirection(
    schema,
    snapshot,
    plan,
    sourceName,
    sourceTypeID,
    targetName,
    targetTypeID,
  );
  if (!forward.ok) {
    throw invalid(
      forward.code || "conversion_not_lossless",
      forward.message || "The requested type conversion is not provably lossless",
    );
  }
  const snapshotMap = snapshotFieldMap(snapshot);
  const targetFieldNames = new Set(targetFields.map((entry) => entry.name));
  const expectedStateFields: Array<[string, string]> = layout.map((entry) => [
    entry.name,
    targetFieldNames.has(entry.name) ? (forward.expected.get(entry.name) ?? "") : "",
  ]);
  const expectedMap = new Map(expectedStateFields);
  // Predicted target snapshot for the reverse check (source-only fields cleared).
  const predictedFields = layout.map((entry) => ({
    fieldID: entry.fieldID,
    name: entry.name,
    value: expectedMap.get(entry.name) ?? "",
  }));
  const predictedCreators: NormalizedCreator[] = snapshot.creators.map((creator) => ({
    creatorType: creator.creatorType,
    creatorTypeID: creator.creatorTypeID,
    kind: creator.kind,
    firstName: creator.firstName,
    lastName: creator.lastName,
    name: creator.name,
  }));
  const predicted: TypeChangeSnapshot = {
    itemKey: snapshot.itemKey,
    libraryID: snapshot.libraryID,
    itemType: targetName,
    itemTypeID: targetTypeID,
    version: snapshot.version,
    dateModified: snapshot.dateModified,
    fields: predictedFields,
    creators: predictedCreators,
  };
  let reversePlan: Json;
  try {
    reversePlan = buildTypeChangePreviewPlan(
      predicted,
      { targetItemType: sourceName, targetItemTypeID: sourceTypeID },
      schema,
      {
        editable: true,
        filesEditable: true,
        managerWriteEnabled: true,
        canEditItems: true,
        canEditFiles: true,
      },
    );
  } catch {
    throw invalid(
      "conversion_not_reversible",
      "The requested type conversion is not provably reversible",
    );
  }
  let reverse: DirectionAnalysis;
  try {
    reverse = analyzeDirection(
      schema,
      predicted,
      reversePlan,
      targetName,
      targetTypeID,
      sourceName,
      sourceTypeID,
    );
  } catch {
    throw invalid(
      "conversion_not_reversible",
      "The requested type conversion is not provably reversible",
    );
  }
  if (!reverse.ok) {
    throw invalid(
      "conversion_not_reversible",
      "The requested type conversion is not provably reversible",
    );
  }
  const sourceFieldNames = new Set(sourceFields.map((entry) => entry.name));
  const reverseStateMap = new Map<string, string>();
  for (const entry of layout) {
    reverseStateMap.set(
      entry.name,
      sourceFieldNames.has(entry.name) ? (reverse.expected.get(entry.name) ?? "") : "",
    );
  }
  for (const entry of layout) {
    const original = snapshotMap.get(entry.fieldID);
    if (!original || original.name !== entry.name) {
      throw invalid("preview_plan_mismatch", "Type change snapshot is incomplete");
    }
    if (reverseStateMap.get(entry.name) !== original.value) {
      throw invalid(
        "conversion_not_reversible",
        "The requested type conversion is not provably reversible",
      );
    }
  }
  // Reverse creators must reproduce the original ordered creator list exactly.
  if (!creatorsMatch(predictedCreators, snapshot.creators)) {
    throw invalid(
      "conversion_not_reversible",
      "The requested type conversion is not provably reversible",
    );
  }
  if (reverse.mappings.length !== forward.mappings.length) {
    throw invalid(
      "conversion_not_reversible",
      "The requested type conversion is not provably reversible",
    );
  }
  // Every non-empty original source field must be restored with its original id.
  const sourceLayoutByName = new Map(layout.map((entry) => [entry.name, entry.fieldID]));
  for (const entry of snapshotMap.values()) {
    if (entry.value === "") continue;
    const expectedBack = reverseStateMap.get(entry.name) ?? "";
    if (expectedBack !== entry.value) {
      throw invalid(
        "conversion_not_reversible",
        "The requested type conversion is not provably reversible",
      );
    }
    const restoredID = sourceLayoutByName.get(entry.name);
    if (restoredID === undefined) {
      throw invalid(
        "conversion_not_reversible",
        "The requested type conversion is not provably reversible",
      );
    }
  }
  return {
    sameItemType: false,
    sourceItemType: sourceName,
    sourceItemTypeID: sourceTypeID,
    targetItemType: targetName,
    targetItemTypeID: targetTypeID,
    fieldLayout: layout,
    mappings: forward.mappings,
    expectedStateFields,
    targetCreators: snapshot.creators,
    reversePlanDigest: previewPlanDigest(reversePlan),
    fieldsTracked: forward.preserved + forward.mapped,
    fieldsPreserved: forward.preserved,
    fieldsMapped: forward.mapped,
    creatorsCount: snapshot.creators.length,
  };
}

function readObjectBasics(
  object: any,
  metaSchema: MetadataSchema,
  typeSchema: TypeChangeSchema,
  layout: Array<{ fieldID: number; name: string }>,
): { itemTypeID: number; itemType: string; fields: Map<string, string>; creators: NormalizedCreator[] } {
  let snapshot: MetadataSnapshot;
  try {
    snapshot = createMetadataSnapshot(object, metaSchema, {
      requireCreators: true,
      strictFieldTypes: true,
    });
  } catch {
    throw new Error("object metadata unavailable");
  }
  const typeName = safeTypeName(typeSchema, snapshot.itemTypeID);
  if (snapshot.itemType !== typeName) throw new Error("object type unverified");
  const fields = new Map<string, string>();
  for (const entry of layout) {
    fields.set(entry.name, snapshot.readField(entry.name));
  }
  if (!Array.isArray(snapshot.creators)) throw new Error("object creators unavailable");
  return {
    itemTypeID: snapshot.itemTypeID,
    itemType: snapshot.itemType,
    fields,
    creators: snapshot.creators,
  };
}

function objectFieldsMatchExpected(
  basics: { itemTypeID: number; fields: Map<string, string>; creators: NormalizedCreator[] },
  targetTypeID: number,
  expectedStateFields: Array<[string, string]>,
  expectedCreators: NormalizedCreator[],
): boolean {
  if (basics.itemTypeID !== targetTypeID) return false;
  if (basics.fields.size !== expectedStateFields.length) return false;
  for (const [name, value] of expectedStateFields) {
    if (!basics.fields.has(name) || basics.fields.get(name) !== value) return false;
  }
  return creatorsMatch(basics.creators, expectedCreators);
}

function failureRecoveryUnknown() {
  return {
    known: false as const,
    dbDigest: null as string | null,
    matchesCommitted: false,
    untrusted: false,
    preservedExternal: false,
  };
}

interface FailureRecovery {
  known: boolean;
  dbDigest: string | null;
  matchesCommitted: boolean;
  untrusted: boolean;
  preservedExternal: boolean;
}

interface ExpectedCommitted {
  itemTypeID: number;
  stateFields: Array<[string, string]>;
  creators: NormalizedCreator[];
  nonTargetFrom: TypeChangeState;
}

interface TypeChangeApprovalRecord {
  token: string;
  request: { targetItemType: string; targetItemTypeID: number };
  target: {
    itemKey: string;
    libraryID: number;
    itemID: number;
    itemType: string;
    itemTypeID: number;
    targetItemType: string;
    targetItemTypeID: number;
  };
  fieldLayout: Array<{ fieldID: number; name: string }>;
  layoutDigest: string;
  state: TypeChangeState;
  planDigest: string;
  previewDigest: string;
  verificationDigest: string;
  verification: LosslessVerification;
  sameItemType: boolean;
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

interface TypeChangeOperationRecord {
  operationId: string;
  target: {
    itemKey: string;
    libraryID: number;
    itemID: number;
    beforeItemType: string;
    beforeItemTypeID: number;
    afterItemType: string;
    afterItemTypeID: number;
  };
  fieldLayout: Array<{ fieldID: number; name: string }>;
  layoutDigest: string;
  mappings: FieldMapping[];
  beforeState: TypeChangeState;
  afterState: TypeChangeState;
  createdAt: number;
  expiresAt: number;
  undoState: "available" | "executing" | "undone" | "unverified";
}

interface TypeChangeUndoRecord {
  token: string;
  operationId: string;
  afterStateDigest: string;
  layoutDigest: string;
  createdAt: number;
  expiresAt: number;
  stage: "issued" | "executing" | "consumed";
}

function verificationSummary(v: LosslessVerification): Json {
  return {
    sameItemType: v.sameItemType,
    sourceItemType: v.sourceItemType,
    sourceItemTypeID: v.sourceItemTypeID,
    targetItemType: v.targetItemType,
    targetItemTypeID: v.targetItemTypeID,
    fieldsTracked: v.fieldsTracked,
    fieldsPreserved: v.fieldsPreserved,
    fieldsMapped: v.fieldsMapped,
    mappings: v.mappings.map((m) => ({
      sourceField: m.sourceField,
      targetField: m.targetField,
    })),
    creatorsCount: v.creatorsCount,
    creatorsPreserved: v.creatorsCount,
    creatorsReassigned: 0,
    creatorsLost: 0,
    reversePlanDigest: v.reversePlanDigest,
  };
}

function fieldNamesInState(
  state: TypeChangeState,
  layout: Array<{ fieldID: number; name: string }>,
  typeSchema: TypeChangeSchema,
  itemTypeID: number,
): string[] {
  const valid = new Set(requireTypeFieldList(typeSchema, itemTypeID).map((entry) => entry.name));
  return layout
    .map((entry) => entry.name)
    .filter((name) => valid.has(name) && (new Map(state.fields).get(name) ?? "") !== "");
}

const FRESH_READ_METHODS = [
  "getField", "getCreators", "getTags", "getCollections", "getNotes",
  "getAttachments", "getRelations", "getUsedFields", "setType", "setField",
  "save", "hasChanged", "isRegularItem",
];

// Replaces the cached native object with a freshly loaded, verified instance of
// the persisted row. No setter, setType or save is ever called on the shared
// cache object; this only refreshes the cache after an isolated commit.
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

export class TypeChangeWriteService {
  private readonly approvals = new Map<string, TypeChangeApprovalRecord>();
  private readonly operations = new Map<string, TypeChangeOperationRecord>();
  private readonly undoApprovals = new Map<string, TypeChangeUndoRecord>();
  private readonly now: () => number;
  private readonly tokenGenerator: () => string;
  private readonly approvalTtlMs: number;
  private readonly undoTtlMs: number;
  private readonly undoTokenTtlMs: number;
  private readonly cacheGuard?: {
    isUntrusted: (item: any) => boolean;
    markUntrusted: (item: any) => void;
  };

  constructor(options: TypeChangeWriteServiceOptions = {}) {
    this.now = options.now || (() => Date.now());
    this.tokenGenerator = options.token || defaultToken;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.undoTtlMs = options.undoTtlMs ?? DEFAULT_UNDO_TTL_MS;
    this.undoTokenTtlMs = options.undoTokenTtlMs ?? DEFAULT_UNDO_TOKEN_TTL_MS;
    this.cacheGuard = options.cacheGuard;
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
    throw invalid("token_generation_unavailable", "A secure type change token could not be generated");
  }

  private isUntrusted(item: any): boolean {
    try {
      return this.cacheGuard ? this.cacheGuard.isUntrusted(item) : false;
    } catch {
      return true;
    }
  }

  private async reloadSharedCache(
    item: any,
    metaSchema: MetadataSchema,
    typeSchema: TypeChangeSchema,
    layout: Array<{ fieldID: number; name: string }>,
  ): Promise<TypeChangeState | null> {
    try {
      if (!item || typeof item.reload !== "function") return null;
      await item.reload(null, true);
      const inspected = inspectTypeItem(item, metaSchema, typeSchema, layout);
      return inspected.state;
    } catch {
      return null;
    }
  }

  private async inspectUnmutatedFailure(
    item: any,
    metaSchema: MetadataSchema,
    typeSchema: TypeChangeSchema,
    layout: Array<{ fieldID: number; name: string }>,
    baselineDigest: string,
    expectedCommitted: ExpectedCommitted | null,
  ): Promise<FailureRecovery> {
    if (readUnsavedState(item) !== "clean") return failureRecoveryUnknown();
    const reloaded = await this.reloadSharedCache(item, metaSchema, typeSchema, layout);
    if (!reloaded) return failureRecoveryUnknown();
    try {
      if (typeof item._clearChanged === "function") item._clearChanged();
    } catch {
      // best effort after an authoritative reload
    }
    let matchesCommitted = false;
    if (expectedCommitted) {
      matchesCommitted =
        reloaded.itemTypeID === expectedCommitted.itemTypeID &&
        stateFieldsMatch(reloaded, expectedCommitted.stateFields) &&
        creatorsMatch(reloaded.creators, expectedCommitted.creators) &&
        nonTargetMatch(reloaded, expectedCommitted.nonTargetFrom);
    }
    return {
      known: true,
      dbDigest: reloaded.digest,
      matchesCommitted,
      untrusted: false,
      preservedExternal: false,
    };
  }

  private classifyFailure(
    record: TypeChangeApprovalRecord,
    baselineDigest: string,
    recovery: FailureRecovery,
  ): Json {
    if (recovery.known && recovery.dbDigest === baselineDigest && !recovery.untrusted) {
      record.stage = "failed";
      return errorResult(
        "type_change_execute",
        "failed",
        "write_failed",
        "The type change failed and the transaction was rolled back",
      );
    }
    if (recovery.known && recovery.matchesCommitted) {
      record.stage = "unverified";
      return errorResult(
        "type_change_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change was committed but could not be verified by read-back; do not blindly retry",
        true,
        { readBackVerified: false, operation: null },
      );
    }
    record.stage = "uncertain";
    return errorResult(
      "type_change_execute",
      "uncertain",
      "write_state_uncertain",
      "The type change outcome could not be confirmed; do not blindly retry",
      null,
    );
  }

  /**
   * Issues an execute approval for a validated read-only type change preview.
   * The complete preview plan and the full field/creator/round-trip proof are
   * recomputed server-side and bound to the target state.
   */
  issueApproval(args: { item: any; request: TypeChangePreviewRequest; plan: Json }): Json {
    const item = args.item;
    if (!item || typeof item !== "object") {
      throw invalid("approval_conflict", "Target item could not be resolved");
    }
    if (this.isUntrusted(item)) {
      throw invalid("unsaved_changes", "Target item cache state is untrusted after a failed transaction");
    }
    if (readUnsavedState(item) !== "clean") {
      throw invalid("approval_conflict", "Target item has unsaved changes");
    }
    const metaSchema = nativeMetadataSchema();
    const typeSchema = nativeTypeChangeSchema();
    let parsed: TypeChangePreviewRequest;
    try {
      parsed = parseTypeChangePreviewRequest(args.request);
    } catch {
      throw invalid("preview_plan_mismatch", "Type change target could not be verified");
    }
    let resolved: ResolvedTypeChangeTarget;
    try {
      resolved = resolveTypeChangeTarget(parsed, typeSchema);
    } catch {
      throw invalid("preview_plan_mismatch", "Type change target could not be verified");
    }
    // Read the current snapshot and validate the target identity.
    let current: InspectedTypeItem;
    let layout: Array<{ fieldID: number; name: string }>;
    try {
      let basic: MetadataSnapshot;
      try {
        basic = createMetadataSnapshot(item, metaSchema, {
          requireCreators: true,
          strictFieldTypes: true,
        });
      } catch {
        throw invalid("read_back_mismatch", "Target item metadata could not be read");
      }
      const sourceName = safeTypeName(typeSchema, basic.itemTypeID);
      if (basic.itemType !== sourceName || !basic.itemKey || basic.libraryID <= 0) {
        throw invalid("approval_conflict", "Target item identity could not be confirmed");
      }
      if (["attachment", "note", "annotation"].includes(sourceName)) {
        throw invalid("approval_conflict", "Target item is not a regular item");
      }
      layout = buildFieldLayout(typeSchema, basic.itemTypeID, resolved.targetItemTypeID);
      current = inspectTypeItem(item, metaSchema, typeSchema, layout);
      if (
        current.state.itemTypeID !== basic.itemTypeID ||
        current.state.itemKey !== basic.itemKey ||
        current.state.libraryID !== basic.libraryID
      ) {
        throw invalid("approval_conflict", "Target item identity could not be confirmed");
      }
    } catch (error) {
      throw translateMetaError(error);
    }
    const sourceName = current.state.itemType;
    const sourceTypeID = current.state.itemTypeID;
    const targetName = resolved.targetItemType;
    const targetTypeID = resolved.targetItemTypeID;
    const permissions = libraryPermissions(current.state.libraryID, isWriteEnabled());
    const requestForPlan = {
      targetItemType: targetName,
      targetItemTypeID: targetTypeID,
    };
    let typeSnapshot: TypeChangeSnapshot;
    let strictPlan: Json;
    try {
      typeSnapshot = createTypeChangeSnapshot(
        item,
        typeSchema,
        current.snapshot,
        targetTypeID,
      );
      strictPlan = buildTypeChangePreviewPlan(
        typeSnapshot,
        requestForPlan,
        typeSchema,
        permissions as MetadataPreviewPermissions,
      );
    } catch {
      throw invalid("preview_plan_mismatch", "Type change preview plan could not be reproduced safely");
    }
    if (previewPlanDigest(strictPlan) !== previewPlanDigest(args.plan)) {
      throw invalid("preview_plan_mismatch", "Type change preview plan could not be bound to the target state");
    }
    // Recompute the complete lossless/reversible proof from the fresh state.
    const verification = verifyLosslessPlan(
      typeSchema,
      typeSnapshot,
      strictPlan,
      sourceName,
      sourceTypeID,
      targetName,
      targetTypeID,
    );
    const previewDigest = previewPlanDigest(strictPlan);
    const verifyDigest = verificationDigest(verification);
    const planDigest = boundPlanDigest(strictPlan, verification);
    const token = this.nextToken();
    const createdAt = this.now();
    const expiresAt = createdAt + this.approvalTtlMs;
    const record: TypeChangeApprovalRecord = {
      token,
      request: requestForPlan,
      target: {
        itemKey: current.state.itemKey,
        libraryID: current.state.libraryID,
        itemID: current.state.itemID,
        itemType: sourceName,
        itemTypeID: sourceTypeID,
        targetItemType: targetName,
        targetItemTypeID: targetTypeID,
      },
      fieldLayout: layout,
      layoutDigest: layoutDigest(layout),
      state: current.state,
      planDigest,
      previewDigest,
      verificationDigest: verifyDigest,
      verification,
      sameItemType: verification.sameItemType,
      createdAt,
      expiresAt,
      stage: "issued",
    };
    this.approvals.set(token, record);
    return {
      version: TYPE_CHANGE_WRITE_VERSION,
      mode: "protected_type_change",
      action: "execute",
      approvalToken: token,
      target: {
        itemKey: record.target.itemKey,
        itemID: record.target.itemID,
        libraryID: record.target.libraryID,
        itemType: record.target.itemType,
        itemTypeID: record.target.itemTypeID,
        targetItemType: record.target.targetItemType,
        targetItemTypeID: record.target.targetItemTypeID,
      },
      sourceStateDigest: record.state.digest,
      planDigest,
      sameItemType: verification.sameItemType,
      lossless: true,
      reversible: true,
      expected: verificationSummary(verification),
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
    expectedItemTypeID: number;
    fieldLayout: Array<{ fieldID: number; name: string }>;
    metaSchema: MetadataSchema;
    typeSchema: TypeChangeSchema;
  }): Promise<InspectedTypeItem> {
    if (typeof args.itemKey !== "string" || args.itemKey.length === 0) {
      throw invalid("invalid_request", "itemKey is required");
    }
    const libraryID = positiveInteger(args.libraryID);
    if (libraryID === null) throw invalid("invalid_request", "libraryID is invalid");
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
    if (!library) throw invalid("approval_conflict", "Target library was not found");
    let item: any;
    try {
      item = await (Zotero as any).Items.getByLibraryAndKeyAsync(libraryID, args.itemKey);
    } catch {
      throw invalid("approval_conflict", "Target item could not be resolved");
    }
    if (!item) throw invalid("approval_conflict", "Target item was not found");
    if (this.isUntrusted(item)) {
      throw invalid(
        "unsaved_changes",
        "Target item cache state is untrusted after a failed transaction",
      );
    }
    let inspected: InspectedTypeItem;
    try {
      inspected = inspectTypeItem(item, args.metaSchema, args.typeSchema, args.fieldLayout);
    } catch (error) {
      throw translateMetaError(error);
    }
    if (
      inspected.state.libraryID !== libraryID ||
      inspected.state.itemKey !== args.itemKey
    ) {
      throw invalid("approval_conflict", "Target item identity could not be confirmed");
    }
    if (
      args.itemID !== undefined &&
      inspected.state.itemID !== positiveInteger(args.itemID)
    ) {
      throw invalid("approval_conflict", "Target item identity could not be confirmed");
    }
    if (inspected.state.itemTypeID !== args.expectedItemTypeID) {
      throw invalid("approval_conflict", "Target item type does not match the approval");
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
    assertSafeNoUnsaved(item);
    return inspected;
  }

  private verifyLayoutCurrent(
    typeSchema: TypeChangeSchema,
    sourceTypeID: number,
    targetTypeID: number,
    expectedLayout: Array<{ fieldID: number; name: string }>,
    expectedLayoutDigest: string,
  ): void {
    const layout = buildFieldLayout(typeSchema, sourceTypeID, targetTypeID);
    if (!layoutMatches(expectedLayout, layout) || layoutDigest(layout) !== expectedLayoutDigest) {
      throw invalid("approval_conflict", "Type change rules changed after the approval");
    }
  }

  private async verifyIsolatedCapability(args: {
    item: any;
    metaSchema: MetadataSchema;
    typeSchema: TypeChangeSchema;
    baseline: TypeChangeState;
    layout: Array<{ fieldID: number; name: string }>;
    targetTypeID: number;
    expectedStateFields: Array<[string, string]>;
    expectedCreators: NormalizedCreator[];
    requireSetTypeOnClone: boolean;
  }): Promise<boolean> {
    const { item, metaSchema, typeSchema, baseline, layout, targetTypeID } = args;
    try {
      if (!item || typeof item.clone !== "function") return false;
      if (!hasDetachedWriteCapability(item)) return false;
      let working: any;
      try {
        working = item.clone(undefined, { includeCollections: true });
      } catch {
        return false;
      }
      if (!working || typeof working !== "object" || working === item) return false;
      for (const method of ["getField", "getCreators", "isRegularItem", "hasChanged"]) {
        if (typeof working[method] !== "function") return false;
      }
      if (args.requireSetTypeOnClone && typeof working.setType !== "function") return false;
      // Rehearse on the independent clone; the shared cache is never touched.
      const initial = readObjectBasics(working, metaSchema, typeSchema, layout);
      if (
        initial.itemTypeID !== baseline.itemTypeID ||
        !objectFieldsMatchExpected(initial, baseline.itemTypeID, baseline.fields, baseline.creators)
      ) {
        return false;
      }
      if (args.requireSetTypeOnClone) {
        let changed: unknown;
        try {
          changed = working.setType(targetTypeID);
        } catch {
          return false;
        }
        if (changed === false) return false;
        const staged = readObjectBasics(working, metaSchema, typeSchema, layout);
        if (
          !objectFieldsMatchExpected(
            staged,
            targetTypeID,
            args.expectedStateFields,
            args.expectedCreators,
          )
        ) {
          return false;
        }
      }
      const required = [
        "getField",
        "getCreators",
        "getTags",
        "getCollections",
        "getNotes",
        "getAttachments",
        "getRelations",
        "getUsedFields",
        "setType",
        "setField",
        "save",
        "hasChanged",
        "isRegularItem",
      ];
      const work = await acquireDetachedNativeItem(item, required);
      if (!work) return false;
      if (
        work.libraryID !== baseline.libraryID ||
        work.itemTypeID !== baseline.itemTypeID ||
        work.id !== baseline.itemID ||
        work.key !== baseline.itemKey
      ) {
        return false;
      }
      const workState = inspectTypeItem(work, metaSchema, typeSchema, layout).state;
      if (workState.digest !== baseline.digest) return false;
      return true;
    } catch {
      return false;
    }
  }

  private rehearseTypeChangeOnClone(
    item: any,
    metaSchema: MetadataSchema,
    typeSchema: TypeChangeSchema,
    baseline: TypeChangeState,
    layout: Array<{ fieldID: number; name: string }>,
    targetTypeID: number,
    expectedStateFields: Array<[string, string]>,
    expectedCreators: NormalizedCreator[],
  ): void {
    if (!item || typeof item.clone !== "function") {
      throw invalid("write_failed", "The host cannot provide an independent native working copy");
    }
    let working: any;
    try {
      working = item.clone(undefined, { includeCollections: true });
    } catch {
      throw invalid("write_failed", "The host cannot provide an independent native working copy");
    }
    if (!working || typeof working !== "object" || working === item) {
      throw invalid("write_failed", "The host cannot provide an independent native working copy");
    }
    if (
      typeof working.getField !== "function" ||
      typeof working.setType !== "function" ||
      typeof working.getCreators !== "function"
    ) {
      throw invalid("write_failed", "The host cannot provide an independent native working copy");
    }
    let initial: ReturnType<typeof readObjectBasics>;
    try {
      initial = readObjectBasics(working, metaSchema, typeSchema, layout);
    } catch {
      throw invalid("write_failed", "The native working copy could not be verified");
    }
    if (
      !objectFieldsMatchExpected(initial, baseline.itemTypeID, baseline.fields, baseline.creators)
    ) {
      throw invalid("write_failed", "The native working copy does not match the target state");
    }
    let changed: unknown;
    try {
      changed = working.setType(targetTypeID);
    } catch {
      throw invalid("write_failed", "The native type change failed on the working copy");
    }
    if (changed === false) {
      throw invalid("write_failed", "The native type change did not record the change");
    }
    let staged: ReturnType<typeof readObjectBasics>;
    try {
      staged = readObjectBasics(working, metaSchema, typeSchema, layout);
    } catch {
      throw invalid("write_failed", "The native working copy could not be verified after the type change");
    }
    if (
      !objectFieldsMatchExpected(
        staged,
        targetTypeID,
        expectedStateFields,
        expectedCreators,
      )
    ) {
      throw invalid("write_failed", "The native working copy did not produce the planned type change");
    }
    if (typeof working.hasChanged === "function") {
      let dirty: unknown;
      try {
        dirty = working.hasChanged();
      } catch {
        throw invalid("write_failed", "The native working copy change state could not be confirmed");
      }
      if (dirty !== true) {
        throw invalid("write_failed", "The native working copy did not record any change");
      }
    }
  }

  /**
   * Re-verifies the shared cached target and its live write conditions
   * synchronously after the final asynchronous work-object acquisition. Never
   * reloads or mutates the shared object, so late external edits are preserved.
   */
  private verifySharedStateBeforeWrite(args: {
    item: any;
    metaSchema: MetadataSchema;
    typeSchema: TypeChangeSchema;
    layout: Array<{ fieldID: number; name: string }>;
    baseline: TypeChangeState;
    expectedItemTypeID: number;
    itemKey: string;
    libraryID: number;
    itemID: number;
    conflictCode: TypeChangeWriteErrorCode;
    conflictMessage: string;
  }): void {
    const { item, metaSchema, typeSchema, layout, baseline } = args;
    if (this.isUntrusted(item)) {
      throw invalid(
        "unsaved_changes",
        "Target item cache state is untrusted after a failed transaction",
      );
    }
    assertSafeLiveRegular(item);
    assertSafeNoUnsaved(item);
    let shared: InspectedTypeItem;
    try {
      shared = inspectTypeItem(item, metaSchema, typeSchema, layout);
    } catch (error) {
      throw translateMetaError(error, "approval_conflict", "Target item could not be confirmed");
    }
    if (
      shared.state.itemKey !== args.itemKey ||
      shared.state.libraryID !== args.libraryID ||
      shared.state.itemID !== args.itemID ||
      shared.state.itemTypeID !== args.expectedItemTypeID
    ) {
      throw invalid("approval_conflict", "Target item identity does not match the approved target");
    }
    if (shared.state.digest !== baseline.digest) {
      throw invalid(args.conflictCode, args.conflictMessage);
    }
  }

  private async commitIsolatedTypeChange(args: {
    item: any;
    metaSchema: MetadataSchema;
    typeSchema: TypeChangeSchema;
    baseline: TypeChangeState;
    layout: Array<{ fieldID: number; name: string }>;
    targetTypeID: number;
    expectedStateFields: Array<[string, string]>;
    expectedCreators: NormalizedCreator[];
    nonTargetFrom: TypeChangeState;
    revalidateBeforeWrite: () => void;
  }): Promise<void> {
    const { item, metaSchema, typeSchema, baseline, layout, targetTypeID } = args;
    const required = [
      "getField",
      "getCreators",
      "getTags",
      "getCollections",
      "getNotes",
      "getAttachments",
      "getRelations",
      "getUsedFields",
      "setType",
      "setField",
      "save",
      "hasChanged",
      "isRegularItem",
    ];
    const work = await acquireDetachedNativeItem(item, required);
    if (!work) {
      throw invalid("write_failed", "The host cannot provide an isolated native write object");
    }
    try {
      if (
        work.id !== baseline.itemID ||
        work.key !== baseline.itemKey ||
        work.libraryID !== baseline.libraryID ||
        work.itemTypeID !== baseline.itemTypeID
      ) {
        throw invalid("write_failed", "The isolated native write object does not match the target identity");
      }
      const workBefore = inspectTypeItem(work, metaSchema, typeSchema, layout);
      if (workBefore.state.digest !== baseline.digest) {
        throw invalid("write_failed", "The isolated native write object does not match the target state");
      }
      // The acquisition above is the last asynchronous wait before mutation.
      // Re-check every live condition synchronously right before setType so no
      // unverified async gap remains between validation and save.
      args.revalidateBeforeWrite();
      let changed: unknown;
      try {
        changed = work.setType(targetTypeID);
      } catch {
        throw invalid("write_failed", "The native type change failed on the isolated write object");
      }
      if (changed === false) {
        throw invalid("write_failed", "The native type change did not record the change");
      }
      const after = inspectTypeItem(work, metaSchema, typeSchema, layout);
      if (after.state.itemTypeID !== targetTypeID) {
        throw invalid("write_failed", "The native write object did not switch item type");
      }
      if (!stateFieldsMatch(after.state, args.expectedStateFields)) {
        throw invalid("write_failed", "The native write object did not apply the planned field values");
      }
      if (!creatorsMatch(after.state.creators, args.expectedCreators)) {
        throw invalid("write_failed", "The native write object did not preserve ordered creators");
      }
      if (!nonTargetMatch(after.state, args.nonTargetFrom)) {
        throw invalid("write_failed", "The native write object changed non-target item data");
      }
      if (readUnsavedState(work) !== "dirty") {
        throw invalid("write_failed", "The native write object did not record any change");
      }
    } catch (error) {
      if (isTypeChangeWriteError(error)) throw error;
      throw invalid("write_failed", "The native write object could not be verified");
    }
    await saveDetachedNativeItem(item, work, (message) =>
      invalid("write_failed", message),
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
        "type_change_execute",
        "rejected",
        "unknown_approval",
        "Unknown type change approval",
      );
    }
    if (record.stage !== "issued") {
      return errorResult(
        "type_change_execute",
        "rejected",
        record.stage === "expired" ? "approval_expired" : "approval_already_used",
        record.stage === "expired"
          ? "The type change approval has expired"
          : "The type change approval has already been used",
      );
    }
    if (this.now() > record.expiresAt) {
      record.stage = "expired";
      return errorResult(
        "type_change_execute",
        "expired",
        "approval_expired",
        "The type change approval has expired",
      );
    }
    if (
      args.itemKey !== record.target.itemKey ||
      positiveInteger(args.libraryID) !== record.target.libraryID ||
      (args.itemID !== undefined && positiveInteger(args.itemID) !== record.target.itemID)
    ) {
      return errorResult(
        "type_change_execute",
        "conflict",
        "approval_conflict",
        "Target locator does not match the approval",
      );
    }
    record.stage = "executing";
    const metaSchema = nativeMetadataSchema();
    const typeSchema = nativeTypeChangeSchema();
    let inspected: InspectedTypeItem;
    try {
      this.verifyLayoutCurrent(
        typeSchema,
        record.target.itemTypeID,
        record.target.targetItemTypeID,
        record.fieldLayout,
        record.layoutDigest,
      );
      inspected = await this.resolveTarget({
        itemKey: args.itemKey,
        itemID: args.itemID,
        libraryID: args.libraryID,
        expectedItemTypeID: record.target.itemTypeID,
        fieldLayout: record.fieldLayout,
        metaSchema,
        typeSchema,
      });
    } catch (error) {
      record.stage = "conflict";
      const mapped = translateMetaError(error, "approval_conflict", "Target item could not be confirmed");
      return errorResult("type_change_execute", "conflict", mapped.code, mapped.message);
    }
    if (
      inspected.state.itemKey !== record.target.itemKey ||
      inspected.state.libraryID !== record.target.libraryID ||
      inspected.state.itemID !== record.target.itemID
    ) {
      record.stage = "conflict";
      return errorResult(
        "type_change_execute",
        "conflict",
        "approval_conflict",
        "Target item identity does not match the approval",
      );
    }
    const item = inspected.item;
    if (inspected.state.digest !== record.state.digest) {
      record.stage = "conflict";
      return errorResult(
        "type_change_execute",
        "conflict",
        "item_changed",
        "Target item changed after the preview",
      );
    }
    if (!record.sameItemType) {
      const capable = await this.verifyIsolatedCapability({
        item,
        metaSchema,
        typeSchema,
        baseline: inspected.state,
        layout: record.fieldLayout,
        targetTypeID: record.target.targetItemTypeID,
        expectedStateFields: record.verification.expectedStateFields,
        expectedCreators: record.verification.targetCreators,
        requireSetTypeOnClone: true,
      });
      if (!capable) {
        record.stage = "failed";
        return errorResult(
          "type_change_execute",
          "failed",
          "write_failed",
          "The host cannot provide an isolated native write object",
        );
      }
    }
    let noChanges = false;
    let isolatedWrite = false;
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        if (this.now() > record.expiresAt) {
          throw invalid("approval_expired", "The type change approval has expired");
        }
        const txPermissions = libraryPermissions(record.target.libraryID, isWriteEnabled());
        if (
          txPermissions.managerWriteEnabled !== true ||
          txPermissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        if (typeof item.reload !== "function") {
          throw invalid("approval_conflict", "Target item cannot be reloaded for verification");
        }
        assertSafeNoUnsaved(item);
        await item.reload(null, true);
        if (record.stage !== "executing") {
          throw invalid("approval_conflict", "The type change approval is no longer active");
        }
        if (this.now() > record.expiresAt) {
          throw invalid("approval_expired", "The type change approval has expired");
        }
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        if (this.isUntrusted(item)) {
          throw invalid("unsaved_changes", "Target item cache state is untrusted after a failed transaction");
        }
        assertSafeLiveRegular(item);
        let current: InspectedTypeItem;
        try {
          current = inspectTypeItem(item, metaSchema, typeSchema, record.fieldLayout);
        } catch (error) {
          throw translateMetaError(error, "approval_conflict", "Target item could not be confirmed");
        }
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
        assertSafeNoUnsaved(item);
        const permissions = libraryPermissions(current.state.libraryID, isWriteEnabled());
        if (
          permissions.managerWriteEnabled !== true ||
          permissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        this.verifyLayoutCurrent(
          typeSchema,
          record.target.itemTypeID,
          record.target.targetItemTypeID,
          record.fieldLayout,
          record.layoutDigest,
        );
        let recomputedPlan: Json;
        let recomputedVerification: LosslessVerification;
        try {
          const typeSnapshot = createTypeChangeSnapshot(
            item,
            typeSchema,
            current.snapshot,
            record.target.targetItemTypeID,
          );
          recomputedPlan = buildTypeChangePreviewPlan(
            typeSnapshot,
            record.request,
            typeSchema,
            permissions as MetadataPreviewPermissions,
          );
          recomputedVerification = verifyLosslessPlan(
            typeSchema,
            typeSnapshot,
            recomputedPlan,
            record.target.itemType,
            record.target.itemTypeID,
            record.target.targetItemType,
            record.target.targetItemTypeID,
          );
        } catch {
          throw invalid("approval_conflict", "Target state no longer matches the approved plan");
        }
        if (
          previewPlanDigest(recomputedPlan) !== record.previewDigest ||
          verificationDigest(recomputedVerification) !== record.verificationDigest ||
          boundPlanDigest(recomputedPlan, recomputedVerification) !== record.planDigest
        ) {
          throw invalid("approval_conflict", "Target state no longer matches the approved plan");
        }
        if (record.sameItemType) {
          noChanges = true;
          return;
        }
        const ids = fieldIDMap(record.fieldLayout);
        for (const [name, value] of recomputedVerification.expectedStateFields) {
          if (value === "") continue;
          const fieldID = ids.get(name);
          if (fieldID === undefined) {
            throw invalid("approval_conflict", "Target state no longer matches the approved plan");
          }
          validateFieldSafe(name, fieldID, value);
        }
        for (const [name, value] of record.state.fields) {
          if (value === "") continue;
          const fieldID = ids.get(name);
          if (fieldID === undefined) continue;
          validateFieldSafe(name, fieldID, value);
        }
        validateCreatorsSafe(recomputedVerification.targetCreators);
        validateCreatorsSafe(record.state.creators);
        this.rehearseTypeChangeOnClone(
          item,
          metaSchema,
          typeSchema,
          current.state,
          record.fieldLayout,
          record.target.targetItemTypeID,
          recomputedVerification.expectedStateFields,
          recomputedVerification.targetCreators,
        );
        await this.commitIsolatedTypeChange({
          item,
          metaSchema,
          typeSchema,
          baseline: current.state,
          layout: record.fieldLayout,
          targetTypeID: record.target.targetItemTypeID,
          expectedStateFields: recomputedVerification.expectedStateFields,
          expectedCreators: recomputedVerification.targetCreators,
          nonTargetFrom: current.state,
          revalidateBeforeWrite: () => {
            if (record.stage !== "executing") {
              throw invalid("approval_conflict", "The type change approval is no longer active");
            }
            if (this.now() > record.expiresAt) {
              throw invalid("approval_expired", "The type change approval has expired");
            }
            if (isWriteEnabled() !== true) {
              throw invalid("approval_conflict", "Manager write operations are disabled");
            }
            const latestPermissions = libraryPermissions(
              record.target.libraryID,
              isWriteEnabled(),
            );
            if (
              latestPermissions.managerWriteEnabled !== true ||
              latestPermissions.editable !== true
            ) {
              throw invalid("approval_conflict", "Library metadata permission is not writable");
            }
            this.verifySharedStateBeforeWrite({
              item,
              metaSchema,
              typeSchema,
              layout: record.fieldLayout,
              baseline: current.state,
              expectedItemTypeID: record.target.itemTypeID,
              itemKey: record.target.itemKey,
              libraryID: record.target.libraryID,
              itemID: record.target.itemID,
              conflictCode: "item_changed",
              conflictMessage: "Target item changed after the preview",
            });
          },
        });
        isolatedWrite = true;
      });
    } catch (error) {
      let recovery: FailureRecovery | null = null;
      const baselineDigest = record.state.digest;
      if (isTypeChangeWriteError(error)) {
        if (error.code === "approval_expired") {
          record.stage = "expired";
          return errorResult(
            "type_change_execute",
            "expired",
            "approval_expired",
            "The type change approval has expired",
          );
        }
        if (
          error.code === "approval_conflict" ||
          error.code === "item_changed" ||
          error.code === "unsaved_changes" ||
          error.code === "read_back_mismatch"
        ) {
          record.stage = "conflict";
          return errorResult("type_change_execute", "conflict", error.code, error.message);
        }
        if (error.code === "write_failed") {
          if (!recovery) {
            recovery = await this.inspectUnmutatedFailure(
              item,
              metaSchema,
              typeSchema,
              record.fieldLayout,
              baselineDigest,
              {
                itemTypeID: record.target.targetItemTypeID,
                stateFields: record.verification.expectedStateFields,
                creators: record.verification.targetCreators,
                nonTargetFrom: record.state,
              },
            );
          }
          return this.classifyFailure(record, baselineDigest, recovery);
        }
        record.stage = "rejected";
        return errorResult("type_change_execute", "rejected", error.code, error.message);
      }
      if (isMetadataWriteError(error)) {
        const mapped = translateMetaError(error);
        if (
          mapped.code === "approval_conflict" ||
          mapped.code === "unsaved_changes" ||
          mapped.code === "read_back_mismatch"
        ) {
          record.stage = "conflict";
          return errorResult("type_change_execute", "conflict", mapped.code, mapped.message);
        }
        record.stage = "rejected";
        return errorResult("type_change_execute", "rejected", mapped.code, mapped.message);
      }
      if (!recovery) {
        recovery = await this.inspectUnmutatedFailure(
          item,
          metaSchema,
          typeSchema,
          record.fieldLayout,
          baselineDigest,
          {
            itemTypeID: record.target.targetItemTypeID,
            stateFields: record.verification.expectedStateFields,
            creators: record.verification.targetCreators,
            nonTargetFrom: record.state,
          },
        );
      }
      return this.classifyFailure(record, baselineDigest, recovery);
    }

    // Independent read-back after commit (or no-op verification).
    if (readUnsavedState(item) !== "clean") {
      record.stage = "unverified";
      return errorResult(
        "type_change_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change was committed but the shared cache has external changes; read-back was skipped",
        !noChanges,
        { readBackVerified: false, operation: null },
      );
    }
    let afterState: TypeChangeState;
    try {
      // Native Item.reload() refuses to change the cached item type in loadIn
      // mode, so the independent read-back uses a fresh native instance loaded
      // from the persisted row through the same public cache APIs.
      const fresh = await acquireDetachedNativeItem(item, FRESH_READ_METHODS);
      if (!fresh) throw new Error("fresh read-back unavailable");
      const after = inspectTypeItem(fresh, metaSchema, typeSchema, record.fieldLayout);
      if (
        after.state.itemKey !== record.target.itemKey ||
        after.state.libraryID !== record.target.libraryID ||
        after.state.itemID !== record.target.itemID
      ) {
        throw new Error("identity changed");
      }
      if (readUnsavedState(item) !== "clean") {
        record.stage = "unverified";
        return errorResult(
          "type_change_execute",
          "committed_unverified",
          "read_back_mismatch",
          "The type change was committed but the shared cache has external changes; read-back was skipped",
          !noChanges,
          { readBackVerified: false, operation: null },
        );
      }
      if (!replaceCachedNativeItem(item, fresh)) {
        throw new Error("cache refresh failed");
      }
      afterState = after.state;
    } catch {
      record.stage = "unverified";
      return errorResult(
        "type_change_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change was committed but could not be verified by read-back",
        !noChanges,
        { readBackVerified: false, operation: null },
      );
    }
    if (noChanges) {
      record.stage = "consumed";
      if (afterState.digest !== record.state.digest || afterState.itemTypeID !== record.target.itemTypeID) {
        return errorResult(
          "type_change_execute",
          "conflict",
          "approval_conflict",
          "Target item changed during the no-op verification",
          false,
          { readBackVerified: false, operation: null },
        );
      }
      return stableResult("type_change_execute", "no_changes", true, false, {
        readBackVerified: true,
        data: {
          itemKey: record.target.itemKey,
          libraryID: record.target.libraryID,
          itemID: record.target.itemID,
          itemType: afterState.itemType,
          itemTypeID: afterState.itemTypeID,
          version: afterState.version,
          dateModified: afterState.dateModified,
          typeChanged: false,
          appliedFields: [],
          appliedCreators: false,
          beforeStateDigest: record.state.digest,
          afterStateDigest: afterState.digest,
        },
        operation: { operationId: null, undoAvailable: false, sessionBound: true },
      });
    }
    let verified =
      afterState.itemTypeID === record.target.targetItemTypeID &&
      stateFieldsMatch(afterState, record.verification.expectedStateFields) &&
      creatorsMatch(afterState.creators, record.verification.targetCreators) &&
      nonTargetMatch(afterState, record.state);
    if (!verified) {
      record.stage = "unverified";
      return errorResult(
        "type_change_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change was committed but read-back did not match the approved plan",
        true,
        { readBackVerified: false, operation: null },
      );
    }
    const createdAt = this.now();
    const operationId = this.nextToken();
    const operation: TypeChangeOperationRecord = {
      operationId,
      target: {
        itemKey: record.target.itemKey,
        libraryID: record.target.libraryID,
        itemID: record.target.itemID,
        beforeItemType: record.target.itemType,
        beforeItemTypeID: record.target.itemTypeID,
        afterItemType: afterState.itemType,
        afterItemTypeID: afterState.itemTypeID,
      },
      fieldLayout: record.fieldLayout,
      layoutDigest: record.layoutDigest,
      mappings: record.verification.mappings,
      beforeState: record.state,
      afterState,
      createdAt,
      expiresAt: createdAt + this.undoTtlMs,
      undoState: "available",
    };
    this.operations.set(operationId, operation);
    record.stage = "consumed";
    const appliedFields = record.verification.mappings.map((m) => m.sourceField);
    return stableResult("type_change_execute", "applied", true, true, {
      readBackVerified: true,
      data: {
        itemKey: record.target.itemKey,
        libraryID: record.target.libraryID,
        itemID: record.target.itemID,
        itemType: afterState.itemType,
        itemTypeID: afterState.itemTypeID,
        previousItemType: record.target.itemType,
        previousItemTypeID: record.target.itemTypeID,
        version: afterState.version,
        dateModified: afterState.dateModified,
        typeChanged: true,
        appliedFields,
        mappedFields: record.verification.mappings.map((m) => ({
          sourceField: m.sourceField,
          targetField: m.targetField,
        })),
        appliedCreators: false,
        creatorsPreserved: true,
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
    code: TypeChangeWriteErrorCode | string,
    message: string,
    extra: Json = {},
  ): Json {
    return {
      success: false,
      action: "type_change_undo_preview",
      status,
      executed: false,
      error: { code, message },
      undoPreview: {
        version: TYPE_CHANGE_WRITE_VERSION,
        mode: "protected_type_change_undo_preview",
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
        "Unknown type change operation",
      );
    }
    if (operation.undoState === "undone") {
      return this.undoFailure(
        "rejected",
        "already_undone",
        "undo_already_used",
        "This type change operation has already been undone",
        { operationId: operation.operationId },
      );
    }
    if (this.now() > operation.expiresAt) {
      return this.undoFailure(
        "expired",
        "undo_expired",
        "undo_expired",
        "The undo window for this type change has expired",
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
    const metaSchema = nativeMetadataSchema();
    const typeSchema = nativeTypeChangeSchema();
    let inspected: InspectedTypeItem;
    try {
      this.verifyLayoutCurrent(
        typeSchema,
        operation.target.beforeItemTypeID,
        operation.target.afterItemTypeID,
        operation.fieldLayout,
        operation.layoutDigest,
      );
      inspected = await this.resolveTarget({
        itemKey: args.itemKey,
        itemID: args.itemID,
        libraryID: args.libraryID,
        expectedItemTypeID: operation.target.afterItemTypeID,
        fieldLayout: operation.fieldLayout,
        metaSchema,
        typeSchema,
      });
    } catch (error) {
      const mapped = translateMetaError(error, "approval_conflict", "Target item could not be confirmed");
      return this.undoFailure("conflict", "undo_conflict", mapped.code, mapped.message, {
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
    if (inspected.state.itemTypeID !== operation.target.afterItemTypeID) {
      return this.undoFailure(
        "conflict",
        "undo_conflict",
        "approval_conflict",
        "Target item type changed after the conversion",
        { operationId: operation.operationId },
      );
    }
    try {
      if (typeof inspected.item.reload !== "function") throw new Error("reload unavailable");
      if (readUnsavedState(inspected.item) !== "clean") {
        throw invalid("unsaved_changes", "Target item has unsaved changes");
      }
      await inspected.item.reload(null, true);
      inspected = inspectTypeItem(inspected.item, metaSchema, typeSchema, operation.fieldLayout);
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
        "The item changed after the verified conversion; undo would overwrite a later edit",
        { operationId: operation.operationId },
      );
    }
    if (!nonTargetMatch(inspected.state, operation.beforeState)) {
      return this.undoFailure(
        "conflict",
        "undo_conflict",
        "undo_conflict",
        "The item's non-target data changed after the verified conversion; undo refused",
        { operationId: operation.operationId },
      );
    }
    try {
      const ids = fieldIDMap(operation.fieldLayout);
      for (const [name, value] of operation.beforeState.fields) {
        if (value === "") continue;
        const fieldID = ids.get(name);
        if (fieldID === undefined) throw invalid("value_not_stable", "The recorded pre-conversion values cannot be restored safely");
        validateFieldSafe(name, fieldID, value);
      }
      validateCreatorsSafe(operation.beforeState.creators);
    } catch {
      return this.undoFailure(
        "conflict",
        "undo_conflict",
        "value_not_stable",
        "The recorded pre-conversion values cannot be restored safely",
        { operationId: operation.operationId },
      );
    }
    const token = this.nextToken();
    const createdAt = this.now();
    const expiresAt = createdAt + this.undoTokenTtlMs;
    const record: TypeChangeUndoRecord = {
      token,
      operationId: operation.operationId,
      afterStateDigest: operation.afterState.digest,
      layoutDigest: operation.layoutDigest,
      createdAt,
      expiresAt,
      stage: "issued",
    };
    this.undoApprovals.set(token, record);
    const restoreFields = fieldNamesInState(
      operation.beforeState,
      operation.fieldLayout,
      typeSchema,
      operation.target.beforeItemTypeID,
    );
    const clearedFields = fieldNamesInState(
      operation.afterState,
      operation.fieldLayout,
      typeSchema,
      operation.target.afterItemTypeID,
    ).filter((name) => {
      const beforeNames = new Set(
        requireTypeFieldList(typeSchema, operation.target.beforeItemTypeID).map((e) => e.name),
      );
      return !beforeNames.has(name);
    });
    return {
      success: true,
      action: "type_change_undo_preview",
      status: "undo_ready",
      executed: false,
      readOnly: true,
      undoPreview: {
        version: TYPE_CHANGE_WRITE_VERSION,
        mode: "protected_type_change_undo_preview",
        status: "undo_ready",
        executable: true,
        operationId: operation.operationId,
        target: {
          itemKey: operation.target.itemKey,
          itemID: operation.target.itemID,
          libraryID: operation.target.libraryID,
          currentItemType: operation.target.afterItemType,
          currentItemTypeID: operation.target.afterItemTypeID,
          restoreItemType: operation.target.beforeItemType,
          restoreItemTypeID: operation.target.beforeItemTypeID,
        },
        restoreItemType: operation.target.beforeItemType,
        restoreItemTypeID: operation.target.beforeItemTypeID,
        restoreFields,
        clearFields: clearedFields,
        restoresCreators: false,
        creatorsUnchanged: true,
        creatorCount: operation.beforeState.creators.length,
        requiresConfirmation: true,
        undoToken: token,
        issuedAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        sessionBound: true,
      },
    };
  }

  private classifyUndoFailure(
    operation: TypeChangeOperationRecord,
    tokenRecord: TypeChangeUndoRecord,
    baselineDigest: string,
    recovery: FailureRecovery,
  ): Json {
    tokenRecord.stage = "consumed";
    if (recovery.known && recovery.dbDigest === baselineDigest && !recovery.untrusted) {
      operation.undoState = "available";
      return errorResult(
        "type_change_undo_execute",
        "failed",
        "write_failed",
        "The type change undo failed and the transaction was rolled back",
      );
    }
    if (recovery.known && recovery.matchesCommitted) {
      operation.undoState = "unverified";
      return errorResult(
        "type_change_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change undo was committed but could not be verified by read-back; do not blindly retry",
        true,
        { readBackVerified: false },
      );
    }
    operation.undoState = "unverified";
    return errorResult(
      "type_change_undo_execute",
      "uncertain",
      "write_state_uncertain",
      "The type change undo outcome could not be confirmed; do not blindly retry",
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
        "type_change_undo_execute",
        "rejected",
        "unknown_approval",
        "Unknown type change undo approval",
      );
    }
    if (tokenRecord.stage !== "issued") {
      return errorResult(
        "type_change_undo_execute",
        "rejected",
        "undo_already_used",
        "This type change undo approval has already been used",
      );
    }
    if (this.now() > tokenRecord.expiresAt) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "type_change_undo_execute",
        "expired",
        "undo_expired",
        "The type change undo approval has expired",
      );
    }
    const operation = this.operations.get(tokenRecord.operationId);
    if (!operation) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "type_change_undo_execute",
        "rejected",
        "unknown_operation",
        "Unknown type change operation",
      );
    }
    if (operation.undoState === "undone") {
      tokenRecord.stage = "consumed";
      return errorResult(
        "type_change_undo_execute",
        "rejected",
        "undo_already_used",
        "This type change operation has already been undone",
      );
    }
    if (this.now() > operation.expiresAt) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "type_change_undo_execute",
        "expired",
        "undo_expired",
        "The undo window for this type change has expired",
      );
    }
    if (
      args.itemKey !== operation.target.itemKey ||
      positiveInteger(args.libraryID) !== operation.target.libraryID ||
      (args.itemID !== undefined && positiveInteger(args.itemID) !== operation.target.itemID)
    ) {
      tokenRecord.stage = "consumed";
      return errorResult(
        "type_change_undo_execute",
        "rejected",
        "approval_conflict",
        "Target locator does not match the recorded operation",
      );
    }
    tokenRecord.stage = "executing";
    operation.undoState = "executing";
    const metaSchema = nativeMetadataSchema();
    const typeSchema = nativeTypeChangeSchema();
    let inspected: InspectedTypeItem;
    try {
      this.verifyLayoutCurrent(
        typeSchema,
        operation.target.beforeItemTypeID,
        operation.target.afterItemTypeID,
        operation.fieldLayout,
        operation.layoutDigest,
      );
      inspected = await this.resolveTarget({
        itemKey: args.itemKey,
        itemID: args.itemID,
        libraryID: args.libraryID,
        expectedItemTypeID: operation.target.afterItemTypeID,
        fieldLayout: operation.fieldLayout,
        metaSchema,
        typeSchema,
      });
    } catch (error) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      const mapped = translateMetaError(error, "approval_conflict", "Target item could not be confirmed");
      return errorResult("type_change_undo_execute", "conflict", mapped.code, mapped.message);
    }
    if (
      inspected.state.itemKey !== operation.target.itemKey ||
      inspected.state.libraryID !== operation.target.libraryID ||
      inspected.state.itemID !== operation.target.itemID
    ) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      return errorResult(
        "type_change_undo_execute",
        "rejected",
        "approval_conflict",
        "Target item does not match the recorded operation",
      );
    }
    const item = inspected.item;
    // Refresh the shared cache from the persisted row and confirm the item still
    // matches the verified post-conversion state before rehearsing capability or
    // mutating anything. A later edit, type change or non-target change must be
    // reported as an undo conflict instead of being overwritten.
    try {
      if (typeof item.reload !== "function") throw new Error("reload unavailable");
      await item.reload(null, true);
      inspected = inspectTypeItem(item, metaSchema, typeSchema, operation.fieldLayout);
    } catch {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      return errorResult(
        "type_change_undo_execute",
        "conflict",
        "read_back_mismatch",
        "Target item state could not be read for undo",
      );
    }
    if (
      inspected.state.itemKey !== operation.target.itemKey ||
      inspected.state.libraryID !== operation.target.libraryID ||
      inspected.state.itemID !== operation.target.itemID ||
      inspected.state.itemTypeID !== operation.target.afterItemTypeID ||
      inspected.state.digest !== operation.afterState.digest ||
      !nonTargetMatch(inspected.state, operation.beforeState)
    ) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      return errorResult(
        "type_change_undo_execute",
        "conflict",
        "undo_conflict",
        "The item changed after the verified conversion; undo refused",
      );
    }
    if (
      !(await this.verifyIsolatedCapability({
        item,
        metaSchema,
        typeSchema,
        baseline: inspected.state,
        layout: operation.fieldLayout,
        targetTypeID: operation.target.beforeItemTypeID,
        expectedStateFields: operation.beforeState.fields,
        expectedCreators: operation.beforeState.creators,
        requireSetTypeOnClone: true,
      }))
    ) {
      tokenRecord.stage = "consumed";
      operation.undoState = "available";
      return errorResult(
        "type_change_undo_execute",
        "failed",
        "write_failed",
        "The host cannot provide an isolated native write object",
      );
    }
    let isolatedWrite = false;
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        const txNow = this.now();
        if (txNow > tokenRecord.expiresAt) {
          throw invalid("undo_expired", "The type change undo approval has expired");
        }
        if (txNow > operation.expiresAt) {
          throw invalid("undo_expired", "The undo window for this type change has expired");
        }
        const txPermissions = libraryPermissions(operation.target.libraryID, isWriteEnabled());
        if (
          txPermissions.managerWriteEnabled !== true ||
          txPermissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        if (typeof item.reload !== "function") {
          throw invalid("approval_conflict", "Target item cannot be reloaded for verification");
        }
        assertSafeNoUnsaved(item);
        await item.reload(null, true);
        if (tokenRecord.stage !== "executing" || operation.undoState !== "executing") {
          throw invalid("approval_conflict", "The type change undo approval is no longer active");
        }
        if (
          tokenRecord.operationId !== operation.operationId ||
          tokenRecord.afterStateDigest !== operation.afterState.digest ||
          tokenRecord.layoutDigest !== operation.layoutDigest
        ) {
          throw invalid("approval_conflict", "The type change undo approval does not match the recorded operation");
        }
        const afterReloadNow = this.now();
        if (afterReloadNow > tokenRecord.expiresAt) {
          throw invalid("undo_expired", "The type change undo approval has expired");
        }
        if (afterReloadNow > operation.expiresAt) {
          throw invalid("undo_expired", "The undo window for this type change has expired");
        }
        if (isWriteEnabled() !== true) {
          throw invalid("approval_conflict", "Manager write operations are disabled");
        }
        if (this.isUntrusted(item)) {
          throw invalid("unsaved_changes", "Target item cache state is untrusted after a failed transaction");
        }
        assertSafeLiveRegular(item);
        let current: InspectedTypeItem;
        try {
          current = inspectTypeItem(item, metaSchema, typeSchema, operation.fieldLayout);
        } catch (error) {
          throw translateMetaError(error, "approval_conflict", "Target item could not be confirmed");
        }
        if (
          current.state.itemKey !== operation.target.itemKey ||
          current.state.libraryID !== operation.target.libraryID ||
          current.state.itemID !== operation.target.itemID ||
          current.state.itemTypeID !== operation.target.afterItemTypeID
        ) {
          throw invalid("approval_conflict", "Target item identity does not match the recorded operation");
        }
        if (current.state.digest !== tokenRecord.afterStateDigest) {
          throw invalid("undo_conflict", "The item changed after the verified conversion; undo refused");
        }
        assertSafeNoUnsaved(item);
        const permissions = libraryPermissions(current.state.libraryID, isWriteEnabled());
        if (
          permissions.managerWriteEnabled !== true ||
          permissions.editable !== true
        ) {
          throw invalid("approval_conflict", "Library metadata permission is not writable");
        }
        if (!nonTargetMatch(current.state, operation.beforeState)) {
          throw invalid("undo_conflict", "The item's non-target data changed after the verified conversion; undo refused");
        }
        const ids = fieldIDMap(operation.fieldLayout);
        for (const [name, value] of operation.beforeState.fields) {
          if (value === "") continue;
          const fieldID = ids.get(name);
          if (fieldID === undefined) {
            throw invalid("value_not_stable", "The recorded pre-conversion values cannot be restored safely");
          }
          validateFieldSafe(name, fieldID, value);
        }
        validateCreatorsSafe(operation.beforeState.creators);
        let reverseVerification: LosslessVerification;
        try {
          const typeSnapshot = createTypeChangeSnapshot(
            item,
            typeSchema,
            current.snapshot,
            operation.target.beforeItemTypeID,
          );
          const reversePlan = buildTypeChangePreviewPlan(
            typeSnapshot,
            {
              targetItemType: operation.target.beforeItemType,
              targetItemTypeID: operation.target.beforeItemTypeID,
            },
            typeSchema,
            permissions as MetadataPreviewPermissions,
          );
          reverseVerification = verifyLosslessPlan(
            typeSchema,
            typeSnapshot,
            reversePlan,
            operation.target.afterItemType,
            operation.target.afterItemTypeID,
            operation.target.beforeItemType,
            operation.target.beforeItemTypeID,
          );
        } catch {
          throw invalid("undo_conflict", "The item can no longer be restored to the recorded source state");
        }
        if (
          !stateFieldsMatch(
            { ...current.state, fields: operation.beforeState.fields, legacyUsedFields: [] },
            reverseVerification.expectedStateFields,
          ) ||
          !creatorsMatch(reverseVerification.targetCreators, operation.beforeState.creators)
        ) {
          throw invalid("undo_conflict", "The item can no longer be restored to the recorded source state");
        }
        this.rehearseTypeChangeOnClone(
          item,
          metaSchema,
          typeSchema,
          current.state,
          operation.fieldLayout,
          operation.target.beforeItemTypeID,
          reverseVerification.expectedStateFields,
          reverseVerification.targetCreators,
        );
        await this.commitIsolatedTypeChange({
          item,
          metaSchema,
          typeSchema,
          baseline: current.state,
          layout: operation.fieldLayout,
          targetTypeID: operation.target.beforeItemTypeID,
          expectedStateFields: reverseVerification.expectedStateFields,
          expectedCreators: reverseVerification.targetCreators,
          nonTargetFrom: operation.beforeState,
          revalidateBeforeWrite: () => {
            if (tokenRecord.stage !== "executing" || operation.undoState !== "executing") {
              throw invalid("approval_conflict", "The type change undo approval is no longer active");
            }
            if (
              tokenRecord.operationId !== operation.operationId ||
              tokenRecord.afterStateDigest !== operation.afterState.digest ||
              tokenRecord.layoutDigest !== operation.layoutDigest
            ) {
              throw invalid(
                "approval_conflict",
                "The type change undo approval does not match the recorded operation",
              );
            }
            const latestNow = this.now();
            if (latestNow > tokenRecord.expiresAt) {
              throw invalid("undo_expired", "The type change undo approval has expired");
            }
            if (latestNow > operation.expiresAt) {
              throw invalid("undo_expired", "The undo window for this type change has expired");
            }
            if (isWriteEnabled() !== true) {
              throw invalid("approval_conflict", "Manager write operations are disabled");
            }
            const latestPermissions = libraryPermissions(
              operation.target.libraryID,
              isWriteEnabled(),
            );
            if (
              latestPermissions.managerWriteEnabled !== true ||
              latestPermissions.editable !== true
            ) {
              throw invalid("approval_conflict", "Library metadata permission is not writable");
            }
            this.verifySharedStateBeforeWrite({
              item,
              metaSchema,
              typeSchema,
              layout: operation.fieldLayout,
              baseline: current.state,
              expectedItemTypeID: operation.target.afterItemTypeID,
              itemKey: operation.target.itemKey,
              libraryID: operation.target.libraryID,
              itemID: operation.target.itemID,
              conflictCode: "undo_conflict",
              conflictMessage: "The item changed after the verified conversion; undo refused",
            });
          },
        });
        isolatedWrite = true;
      });
    } catch (error) {
      let recovery: FailureRecovery | null = null;
      const baselineDigest = operation.afterState.digest;
      tokenRecord.stage = "consumed";
      if (isTypeChangeWriteError(error)) {
        if (error.code === "undo_expired") {
          operation.undoState = "available";
          return errorResult(
            "type_change_undo_execute",
            "expired",
            "undo_expired",
            "The type change undo approval has expired",
          );
        }
        if (error.code === "undo_conflict" || error.code === "approval_conflict") {
          operation.undoState = "available";
          return errorResult("type_change_undo_execute", "conflict", "undo_conflict", error.message);
        }
        if (error.code === "unsaved_changes" || error.code === "read_back_mismatch") {
          operation.undoState = "available";
          return errorResult("type_change_undo_execute", "conflict", error.code, error.message);
        }
        if (error.code === "write_failed") {
          if (!recovery) {
            recovery = await this.inspectUnmutatedFailure(
              item,
              metaSchema,
              typeSchema,
              operation.fieldLayout,
              baselineDigest,
              {
                itemTypeID: operation.target.beforeItemTypeID,
                stateFields: operation.beforeState.fields,
                creators: operation.beforeState.creators,
                nonTargetFrom: operation.beforeState,
              },
            );
          }
          return this.classifyUndoFailure(operation, tokenRecord, baselineDigest, recovery);
        }
        operation.undoState = "available";
        return errorResult("type_change_undo_execute", "rejected", error.code, error.message);
      }
      if (isMetadataWriteError(error)) {
        const mapped = translateMetaError(error);
        operation.undoState = "available";
        if (
          mapped.code === "unsaved_changes" ||
          mapped.code === "read_back_mismatch" ||
          mapped.code === "approval_conflict"
        ) {
          return errorResult("type_change_undo_execute", "conflict", mapped.code, mapped.message);
        }
        return errorResult("type_change_undo_execute", "rejected", mapped.code, mapped.message);
      }
      if (!recovery) {
        recovery = await this.inspectUnmutatedFailure(
          item,
          metaSchema,
          typeSchema,
          operation.fieldLayout,
          baselineDigest,
          {
            itemTypeID: operation.target.beforeItemTypeID,
            stateFields: operation.beforeState.fields,
            creators: operation.beforeState.creators,
            nonTargetFrom: operation.beforeState,
          },
        );
      }
      return this.classifyUndoFailure(operation, tokenRecord, baselineDigest, recovery);
    }

    if (readUnsavedState(item) !== "clean") {
      operation.undoState = "unverified";
      return errorResult(
        "type_change_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change undo was committed but the shared cache has external changes; read-back was skipped",
        true,
        { readBackVerified: false },
      );
    }
    let afterState: TypeChangeState;
    try {
      const fresh = await acquireDetachedNativeItem(item, FRESH_READ_METHODS);
      if (!fresh) throw new Error("fresh read-back unavailable");
      const after = inspectTypeItem(fresh, metaSchema, typeSchema, operation.fieldLayout);
      if (
        after.state.itemKey !== operation.target.itemKey ||
        after.state.libraryID !== operation.target.libraryID ||
        after.state.itemID !== operation.target.itemID
      ) {
        throw new Error("identity changed");
      }
      if (readUnsavedState(item) !== "clean") {
        operation.undoState = "unverified";
        return errorResult(
          "type_change_undo_execute",
          "committed_unverified",
          "read_back_mismatch",
          "The type change undo was committed but the shared cache has external changes; read-back was skipped",
          true,
          { readBackVerified: false },
        );
      }
      if (!replaceCachedNativeItem(item, fresh)) {
        throw new Error("cache refresh failed");
      }
      afterState = after.state;
    } catch {
      operation.undoState = "unverified";
      return errorResult(
        "type_change_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change undo was committed but could not be verified by read-back",
        true,
        { readBackVerified: false },
      );
    }
    const verified =
      afterState.itemTypeID === operation.target.beforeItemTypeID &&
      stateFieldsMatch(afterState, operation.beforeState.fields) &&
      creatorsMatch(afterState.creators, operation.beforeState.creators) &&
      nonTargetMatch(afterState, operation.beforeState);
    if (!verified) {
      operation.undoState = "unverified";
      return errorResult(
        "type_change_undo_execute",
        "committed_unverified",
        "read_back_mismatch",
        "The type change undo was committed but read-back did not match the restored source state",
        true,
        { readBackVerified: false },
      );
    }
    operation.undoState = "undone";
    const restoredFields = fieldNamesInState(
      operation.beforeState,
      operation.fieldLayout,
      typeSchema,
      operation.target.beforeItemTypeID,
    );
    return stableResult("type_change_undo_execute", "restored", true, true, {
      readBackVerified: true,
      data: {
        itemKey: operation.target.itemKey,
        libraryID: operation.target.libraryID,
        itemID: operation.target.itemID,
        itemType: afterState.itemType,
        itemTypeID: afterState.itemTypeID,
        restoredFromItemType: operation.target.afterItemType,
        restoredFromItemTypeID: operation.target.afterItemTypeID,
        version: afterState.version,
        dateModified: afterState.dateModified,
        restoredFields,
        restoredCreators: false,
        creatorsVerifiedUnchanged: true,
        beforeStateDigest: operation.beforeState.digest,
        afterStateDigest: afterState.digest,
      },
    });
  }
}
