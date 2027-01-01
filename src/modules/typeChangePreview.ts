/**
 * M03b · read-only item type-change preview for a single regular item.
 *
 * The planner is a pure function over a complete snapshot, the request, the
 * native schema and permissions. It mirrors the verified Zotero 10.0.10
 * Zotero.Item.prototype.setType rules without ever calling setType, setField,
 * setCreators, save, erase or any database write. Raw field values are
 * compared in memory only and never echoed back; creators keep their original
 * order, person/organization form and duplicates.
 */

import { createMetadataSnapshot, nativeMetadataSchema } from "./metadataPreview";
import type { MetadataSnapshot, NormalizedCreator } from "./metadataPreview";
import { libraryPermissions } from "./objectLocator";
import { isWriteEnabled } from "./toolAccess";
import {
  PreviewSafeError,
  previewError,
  previewSafeIdentifier,
  previewSafeIdentifierList,
} from "./previewSafety";

type Json = Record<string, any>;

export const TYPE_CHANGE_PREVIEW_VERSION = 1;
export const TYPE_CHANGE_RULESET = 1;

const RULE_PREFIX = "Type change rules could not be verified";

class RuleVerificationError extends PreviewSafeError {
  constructor(detail: string) {
    super(RULE_PREFIX + ": " + detail, "preview_rule_verification");
    this.name = "RuleVerificationError";
  }
}

function ruleError(detail: string): Error {
  return new RuleVerificationError(detail);
}

function asRuleError(error: unknown, detail: string): Error {
  // Only errors constructed by this module are safe to pass through. A native
  // message that merely starts with the rule prefix is never trusted.
  if (error instanceof RuleVerificationError) return error;
  return new RuleVerificationError(detail);
}

function positiveInteger(value: any): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function isPlainObject(value: unknown): value is Json {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

export interface TypeChangePreviewRequest {
  targetItemType: string | null;
  targetItemTypeID: number | null;
}

export interface ResolvedTypeChangeTarget {
  targetItemType: string;
  targetItemTypeID: number;
}

export interface TypeChangeSchema {
  itemTypes(): Array<{ id: number; name: string }> | null;
  itemTypeName(id: number): string | null;
  itemTypeID(name: string): number | null;
  fieldID(name: string): number | null;
  fieldName(id: number): string | null;
  itemTypeFields(typeID: number): number[] | null;
  isValidForType(fieldID: number, typeID: number): boolean | null;
  getFieldIDFromTypeAndBase(typeID: number, baseFieldID: number): number | null;
  getBaseIDFromTypeAndField(typeID: number, fieldID: number): number | null;
  isDateField(fieldID: number): boolean | null;
  creatorTypeName(id: number): string | null;
  creatorTypeIDsForItemType(typeID: number): number[] | null;
  isValidCreatorTypeForItemType(creatorTypeID: number, typeID: number): boolean | null;
  primaryCreatorTypeID(typeID: number): number | null;
  itemTypeHasCreators(typeID: number): boolean | null;
}

export interface TypeChangeFieldSnapshotEntry {
  fieldID: number;
  name: string;
  value: string;
}

export interface TypeChangeSnapshot {
  itemKey: string;
  libraryID: number;
  itemType: string;
  itemTypeID: number;
  version: number | null;
  dateModified: string | null;
  fields: TypeChangeFieldSnapshotEntry[];
  creators: NormalizedCreator[];
}

export interface TypeChangePermissions {
  editable: boolean | null;
  filesEditable: boolean | null;
  managerWriteEnabled: boolean;
  canEditItems: boolean;
  canEditFiles: boolean;
}

/**
 * Structural validation only. Type lookup happens in resolveTypeChangeTarget
 * so structural errors can still be rejected before any item lookup.
 */
export function parseTypeChangePreviewRequest(raw: unknown): TypeChangePreviewRequest {
  if (!isPlainObject(raw)) {
    throw previewError("typeChangePreview must be an object");
  }
  const unknownKeys = Object.keys(raw).filter(
    (key) => key !== "targetItemType" && key !== "targetItemTypeID",
  );
  if (unknownKeys.length) {
    throw previewError(
      "typeChangePreview has unsupported properties: " +
        previewSafeIdentifierList(unknownKeys),
      "preview_unsupported_properties",
    );
  }
  let targetItemType: string | null = null;
  if (raw.targetItemType !== undefined) {
    if (typeof raw.targetItemType !== "string" || raw.targetItemType.length === 0) {
      throw previewError("Invalid targetItemType");
    }
    targetItemType = raw.targetItemType;
  }
  let targetItemTypeID: number | null = null;
  if (raw.targetItemTypeID !== undefined) {
    const parsed = positiveInteger(raw.targetItemTypeID);
    if (parsed === null) throw previewError("Invalid targetItemTypeID");
    targetItemTypeID = parsed;
  }
  if (targetItemType === null && targetItemTypeID === null) {
    throw previewError("typeChangePreview requires targetItemType or targetItemTypeID");
  }
  return { targetItemType, targetItemTypeID };
}

function readRegistry(schema: TypeChangeSchema): Array<{ id: number; name: string }> {
  let list: any;
  try {
    list = schema.itemTypes();
  } catch (error) {
    throw asRuleError(error, "item type registry unavailable");
  }
  if (!Array.isArray(list) || !list.length) {
    throw ruleError("item type registry unavailable");
  }
  const result: Array<{ id: number; name: string }> = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") {
      throw ruleError("item type registry is malformed");
    }
    const id = positiveInteger(entry.id);
    const name = entry.name;
    if (id === null || typeof name !== "string" || !name.length) {
      throw ruleError("item type registry is malformed");
    }
    result.push({ id, name });
  }
  return result;
}

function requireFieldList(schema: TypeChangeSchema, typeID: number): number[] {
  let list: any;
  try {
    list = schema.itemTypeFields(typeID);
  } catch (error) {
    throw asRuleError(error, "item type fields unavailable for item type " + typeID);
  }
  if (!Array.isArray(list)) {
    throw ruleError("item type fields unavailable for item type " + typeID);
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const raw of list) {
    const id = positiveInteger(raw);
    if (id === null || seen.has(id)) {
      throw ruleError("item type fields are inconsistent for item type " + typeID);
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function requireCreatorList(schema: TypeChangeSchema, typeID: number): number[] {
  let list: any;
  try {
    list = schema.creatorTypeIDsForItemType(typeID);
  } catch (error) {
    throw asRuleError(error, "creator type registry unavailable for item type " + typeID);
  }
  if (!Array.isArray(list)) {
    throw ruleError("creator type registry unavailable for item type " + typeID);
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const raw of list) {
    const id = positiveInteger(raw);
    if (id === null || seen.has(id)) {
      throw ruleError("creator type registry is inconsistent for item type " + typeID);
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function requireTypeName(schema: TypeChangeSchema, ID: number, label: string): string {
  let name: any;
  try {
    name = schema.itemTypeName(ID);
  } catch (error) {
    throw asRuleError(error, "item type name unavailable for " + ID);
  }
  if (typeof name !== "string" || !name.length) {
    throw ruleError(label + " item type name could not be verified for " + ID);
  }
  return name;
}

function requireFieldName(schema: TypeChangeSchema, id: number): string {
  let name: any;
  try {
    name = schema.fieldName(id);
  } catch (error) {
    throw asRuleError(error, "field name unavailable for field " + id);
  }
  if (typeof name !== "string" || !name.length) {
    throw ruleError("field name unavailable for field " + id);
  }
  return name;
}

function requireFieldIDByName(schema: TypeChangeSchema, name: string): number {
  let id: any;
  try {
    id = schema.fieldID(name);
  } catch (error) {
    throw asRuleError(error, "field id unavailable for " + name);
  }
  const parsed = positiveInteger(id);
  if (parsed === null) {
    throw ruleError("field id unavailable for " + name);
  }
  return parsed;
}

function requireCreatorName(schema: TypeChangeSchema, id: number): string {
  let name: any;
  try {
    name = schema.creatorTypeName(id);
  } catch (error) {
    throw asRuleError(error, "creator type name unavailable for " + id);
  }
  if (typeof name !== "string" || !name.length) {
    throw ruleError("creator type name unavailable for " + id);
  }
  return name;
}

function requireBoolean(value: any, detail: string): boolean {
  if (typeof value !== "boolean") throw ruleError(detail);
  return value;
}

/**
 * Resolves a canonical programmatic target item type and verifies that basic
 * conversion rules for it are available. Unknown names, localized names and
 * numeric strings are never accepted as names.
 */
export function resolveTypeChangeTarget(
  request: TypeChangePreviewRequest,
  schema: TypeChangeSchema,
): ResolvedTypeChangeTarget {
  const types = readRegistry(schema);
  const byID = new Map<number, string>();
  const byName = new Map<string, number>();
  for (const entry of types) {
    if (byID.has(entry.id) || byName.has(entry.name)) {
      throw ruleError("item type registry is inconsistent");
    }
    byID.set(entry.id, entry.name);
    byName.set(entry.name, entry.id);
  }
  let fromName: number | null = null;
  if (request.targetItemType !== null) {
    const found = byName.get(request.targetItemType);
    if (found === undefined) {
      throw previewError(
        "Unknown targetItemType: " + previewSafeIdentifier(request.targetItemType),
        "preview_unknown_target_type",
      );
    }
    fromName = found;
  }
  let fromID: number | null = null;
  if (request.targetItemTypeID !== null) {
    const found = byID.get(request.targetItemTypeID);
    if (found === undefined) {
      throw previewError("Unknown targetItemTypeID: " + request.targetItemTypeID);
    }
    fromID = request.targetItemTypeID;
  }
  if (fromName !== null && fromID !== null && fromName !== fromID) {
    throw previewError("Conflicting targetItemType and targetItemTypeID");
  }
  const targetItemTypeID = (fromName ?? fromID) as number;
  const targetItemType = byID.get(targetItemTypeID) as string;
  if (["attachment", "note", "annotation"].includes(targetItemType)) {
    throw previewError("Target item type is not convertible: " + targetItemType);
  }
  // Verify the target rules are inspectable; never treat a missing registry as
  // an empty field/creator set.
  requireFieldList(schema, targetItemTypeID);
  let hasCreators: any;
  try {
    hasCreators = schema.itemTypeHasCreators(targetItemTypeID);
  } catch (error) {
    throw asRuleError(error, "creator type rules unavailable for " + targetItemType);
  }
  requireBoolean(hasCreators, "creator type rules unavailable for " + targetItemType);
  if (hasCreators !== true) {
    throw previewError(
      "Target item type has no creator types and cannot be a conversion target: " +
        targetItemType,
    );
  }
  const creatorIDs = requireCreatorList(schema, targetItemTypeID);
  let primary: any;
  try {
    primary = schema.primaryCreatorTypeID(targetItemTypeID);
  } catch (error) {
    throw asRuleError(error, "primary creator type unavailable for " + targetItemType);
  }
  if (primary === null || primary === undefined) {
    throw ruleError("primary creator type unavailable for " + targetItemType);
  }
  const primaryID = positiveInteger(primary);
  if (primaryID === null || !creatorIDs.includes(primaryID)) {
    throw ruleError("primary creator type unavailable for " + targetItemType);
  }
  return { targetItemType, targetItemTypeID };
}

interface TrackedField {
  id: number;
  name: string;
  raw: string;
  whitespaceOnly: boolean;
  isDate: boolean;
  baseID: number | null;
  baseName: string | null;
}

interface CopyEntry {
  sourceID: number;
  targetID: number;
  value: string;
  normalized: string;
  special: string | null;
}

function normalizeFieldValue(value: string): string {
  return value.trim().normalize();
}

const ISO_DATE_PATTERN =
  /^([0-9]{4})(-([0-9]{2})(-([0-9]{2})(T([0-9]{2}):([0-9]{2})(:([0-9]{2})(\.([0-9]+))?)?(Z|(([-+])([0-9]{2}):([0-9]{2})))?)?)?)?$/;
const SQL_DATE_PATTERN = /^-?[0-9]{4}-(0[1-9]|10|11|12)-(0[1-9]|[1-2][0-9]|30|31)$/;
const SQL_DATETIME_PATTERN =
  /^-?[0-9]{4}-(0[1-9]|10|11|12)-(0[1-9]|[1-2][0-9]|30|31) ([0-1][0-9]|[2][0-3]):([0-5][0-9]):([0-5][0-9])$/;

type AccessDateVerdict = "valid" | "invalid" | "unverified";

function padNumber(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function dateToSqlUtcExact(date: Date): string {
  const year = padNumber(date.getUTCFullYear(), 4);
  const month = padNumber(date.getUTCMonth() + 1, 2);
  const day = padNumber(date.getUTCDate(), 2);
  const hours = padNumber(date.getUTCHours(), 2);
  const minutes = padNumber(date.getUTCMinutes(), 2);
  const seconds = padNumber(date.getUTCSeconds(), 2);
  return year + "-" + month + "-" + day + " " + hours + ":" + minutes + ":" + seconds;
}

/**
 * Mirrors the native setField accessDate validation using only read-only date
 * helpers when available and the verified 10.0.10 regex rules otherwise.
 */
function verifyAccessDateValue(raw: string): AccessDateVerdict {
  const value = raw.trim().normalize().replace(/[\r\n]+/g, " ");
  if (!value) return "invalid";
  if (value === "CURRENT_TIMESTAMP") return "valid";
  try {
    const dateApi = (Zotero as any)?.Date;
    const nativeValidators =
      dateApi &&
      typeof dateApi.isISODate === "function" &&
      typeof dateApi.isSQLDate === "function" &&
      typeof dateApi.isSQLDateTime === "function";
    let isIso: boolean;
    let isSql: boolean;
    let isSqlDateTime: boolean;
    if (nativeValidators) {
      const iso = dateApi.isISODate(value);
      const sql = dateApi.isSQLDate(value);
      const sqlDateTime = dateApi.isSQLDateTime(value);
      if (
        typeof iso !== "boolean" ||
        typeof sql !== "boolean" ||
        typeof sqlDateTime !== "boolean"
      ) {
        return "unverified";
      }
      isIso = iso;
      isSql = sql;
      isSqlDateTime = sqlDateTime;
    } else {
      isIso = ISO_DATE_PATTERN.test(value);
      isSql = SQL_DATE_PATTERN.test(value);
      isSqlDateTime = SQL_DATETIME_PATTERN.test(value);
    }
    let candidate = value;
    if (isIso && !isSql) {
      let converted: unknown;
      if (nativeValidators) {
        if (
          typeof dateApi.isoToDate !== "function" ||
          typeof dateApi.dateToSQL !== "function"
        ) {
          return "unverified";
        }
        const parsed = dateApi.isoToDate(candidate);
        if (parsed === false) return "invalid";
        converted = dateApi.dateToSQL(parsed, true);
      } else {
        const parsed = new Date(candidate);
        if (Number.isNaN(parsed.getTime())) return "invalid";
        converted = dateToSqlUtcExact(parsed);
      }
      if (typeof converted !== "string" || !converted.length) {
        return "unverified";
      }
      candidate = converted;
    }
    let finalSql: boolean;
    let finalSqlDateTime: boolean;
    if (nativeValidators) {
      const sql = dateApi.isSQLDate(candidate);
      const sqlDateTime = dateApi.isSQLDateTime(candidate);
      if (typeof sql !== "boolean" || typeof sqlDateTime !== "boolean") {
        return "unverified";
      }
      finalSql = sql;
      finalSqlDateTime = sqlDateTime;
    } else {
      finalSql = SQL_DATE_PATTERN.test(candidate);
      finalSqlDateTime = SQL_DATETIME_PATTERN.test(candidate);
    }
    if (finalSql || finalSqlDateTime) return "valid";
    return "invalid";
  } catch {
    return "unverified";
  }
}

function displayName(creator: NormalizedCreator): string {
  if (creator.kind === "organization") return creator.name;
  return [creator.firstName, creator.lastName].filter(Boolean).join(" ");
}

/**
 * Pure conversion preview planner. Mirrors the native setType ordering for
 * obsolete fields, base-field mapping and the book/bookSection special cases.
 */
export function buildTypeChangePreviewPlan(
  snapshot: TypeChangeSnapshot,
  rawRequest: unknown,
  schema: TypeChangeSchema,
  permissions: TypeChangePermissions,
): Json {
  const parsed = parseTypeChangePreviewRequest(rawRequest);
  const target = resolveTypeChangeTarget(parsed, schema);
  if (!snapshot || typeof snapshot !== "object") {
    throw previewError("Type change preview snapshot is inconsistent");
  }
  const sourceTypeID = positiveInteger(snapshot.itemTypeID);
  if (sourceTypeID === null) {
    throw previewError("Type change preview source item type could not be confirmed");
  }
  const sourceName = requireTypeName(schema, sourceTypeID, "source");
  if (snapshot.itemType !== sourceName) {
    throw previewError("Type change preview source item type could not be confirmed");
  }
  if (["attachment", "note", "annotation"].includes(sourceName)) {
    throw previewError("Type change preview requires a regular item");
  }
  const targetTypeID = target.targetItemTypeID;
  const targetName = target.targetItemType;
  const sameItemType = sourceTypeID === targetTypeID;

  const sourceFieldIDs = requireFieldList(schema, sourceTypeID);
  const targetFieldIDs = requireFieldList(schema, targetTypeID);
  const sourceFieldSet = new Set(sourceFieldIDs);
  const targetFieldSet = new Set(targetFieldIDs);

  if (!Array.isArray(snapshot.fields)) {
    throw previewError("Type change preview snapshot is inconsistent");
  }
  const fieldValues = new Map<number, TypeChangeFieldSnapshotEntry>();
  const fieldNamesSeen = new Set<string>();
  for (const entry of snapshot.fields) {
    if (!entry || typeof entry !== "object") {
      throw previewError("Type change preview snapshot is inconsistent");
    }
    const id = positiveInteger(entry.fieldID);
    if (id === null || typeof entry.name !== "string" || typeof entry.value !== "string") {
      throw previewError("Type change preview snapshot is inconsistent");
    }
    const canonical = requireFieldName(schema, id);
    if (entry.name !== canonical) {
      throw previewError("Type change preview snapshot is inconsistent");
    }
    if (fieldValues.has(id) || fieldNamesSeen.has(canonical)) {
      throw previewError("Type change preview snapshot is inconsistent");
    }
    fieldNamesSeen.add(canonical);
    fieldValues.set(id, { fieldID: id, name: canonical, value: entry.value });
  }

  if (!Array.isArray(snapshot.creators)) {
    throw previewError("Type change preview creators could not be confirmed");
  }
  const sourceCreators: NormalizedCreator[] = [];
  for (const creator of snapshot.creators) {
    if (!creator || typeof creator !== "object") {
      throw previewError("Type change preview creators could not be confirmed");
    }
    const roleID = positiveInteger(creator.creatorTypeID);
    if (roleID === null) {
      throw previewError("Type change preview creators could not be confirmed");
    }
    let roleName: any;
    try {
      roleName = schema.creatorTypeName(roleID);
    } catch (error) {
      throw asRuleError(error, "creator type name unavailable for " + roleID);
    }
    if (
      typeof roleName !== "string" ||
      !roleName.length ||
      creator.creatorType !== roleName
    ) {
      throw previewError("Type change preview creators could not be confirmed");
    }
    if (creator.kind !== "person" && creator.kind !== "organization") {
      throw previewError("Type change preview creators could not be confirmed");
    }
    if (
      typeof creator.firstName !== "string" ||
      typeof creator.lastName !== "string" ||
      typeof creator.name !== "string"
    ) {
      throw previewError("Type change preview creators could not be confirmed");
    }
    sourceCreators.push({
      creatorType: roleName,
      creatorTypeID: roleID,
      kind: creator.kind,
      firstName: creator.firstName,
      lastName: creator.lastName,
      name: creator.name,
    });
  }

  const warnings: Json[] = [];
  if (permissions.editable === false) {
    warnings.push({
      code: "library_not_editable",
      message: "The selected library is read-only for metadata.",
    });
  } else if (permissions.editable === null) {
    warnings.push({
      code: "library_permission_unknown",
      message: "The library metadata permission could not be read.",
    });
  }
  if (!permissions.managerWriteEnabled) {
    warnings.push({
      code: "write_gate_disabled",
      message:
        "Manager write operations are currently disabled; the preview is unaffected.",
    });
  }

  // Verify field validity, base mappings and date classification before any
  // outcome is computed. Any failed lookup blocks the whole preview.
  const trackedFields: TrackedField[] = [];
  for (const entry of fieldValues.values()) {
    if (entry.value === "") continue;
    let isDate: any;
    try {
      isDate = schema.isDateField(entry.fieldID);
    } catch (error) {
      throw asRuleError(error, "date rules unavailable for " + entry.name);
    }
    const isDateBool = requireBoolean(isDate, "date rules unavailable for " + entry.name);
    let baseRaw: any;
    try {
      baseRaw = schema.getBaseIDFromTypeAndField(sourceTypeID, entry.fieldID);
    } catch (error) {
      throw asRuleError(error, "base field mapping unavailable for " + entry.name);
    }
    let baseID: number | null = null;
    if (baseRaw !== null && baseRaw !== undefined && baseRaw !== false) {
      baseID = positiveInteger(baseRaw);
      if (baseID === null) {
        throw ruleError("base field mapping is invalid for " + entry.name);
      }
    }
    const baseName = baseID === null ? null : requireFieldName(schema, baseID);
    trackedFields.push({
      id: entry.fieldID,
      name: entry.name,
      raw: entry.value,
      whitespaceOnly: entry.value.trim().length === 0,
      isDate: isDateBool,
      baseID,
      baseName,
    });
  }
  trackedFields.sort((a, b) => a.id - b.id);

  let fields: Json[] = [];
  let losses: Json[] = [];
  let conflicts: Json[] = [];
  let merges: Json[] = [];
  let unknownEntries: Json[] = [];

  if (sameItemType) {
    // Native setType returns immediately for the same type: existing values
    // stay exactly as they are, including whitespace-only and legacy roles.
    for (const field of trackedFields) {
      fields.push({
        sourceField: field.name,
        sourceFieldID: field.id,
        baseField: field.baseName,
        baseFieldID: field.baseID,
        targetField: field.name,
        targetFieldID: field.id,
        outcome: "preserved",
        reason: "same_item_type",
        isDate: field.isDate,
        sourceValueKind: field.whitespaceOnly ? "whitespace_only" : "text",
        mergedSameValue: false,
        warnings: [],
      });
    }
  } else {

  const validateTargetField = (fieldID: number, detail: string): string => {
    let valid: any;
    try {
      valid = schema.isValidForType(fieldID, targetTypeID);
    } catch (error) {
      throw asRuleError(error, detail);
    }
    requireBoolean(valid, detail);
    if (valid !== true || !targetFieldSet.has(fieldID)) {
      throw ruleError(detail);
    }
    return requireFieldName(schema, fieldID);
  };

  const obsoleteFields: number[] = [];
  for (const field of trackedFields) {
    let valid: any;
    try {
      valid = schema.isValidForType(field.id, targetTypeID);
    } catch (error) {
      throw asRuleError(error, "field validity unavailable for " + field.name);
    }
    requireBoolean(valid, "field validity unavailable for " + field.name);
    if (valid !== true) obsoleteFields.push(field.id);
  }
  obsoleteFields.sort((a, b) => a - b);

  let specialTitleID: number | null = null;
  let specialBookTitleID: number | null = null;
  let specialShortTitleID: number | null = null;
  if (
    (sourceName === "bookSection" && targetName === "book") ||
    (sourceName === "book" && targetName === "bookSection")
  ) {
    specialTitleID = requireFieldIDByName(schema, "title");
    specialBookTitleID = requireFieldIDByName(schema, "bookTitle");
    specialShortTitleID = requireFieldIDByName(schema, "shortTitle");
  }

  const state = new Map<number, string>();
  for (const field of trackedFields) state.set(field.id, field.raw);
  const copied: Array<{
    sourceID: number;
    targetID: number;
    value: string;
    special: string | null;
  }> = [];
  const clearedReasons = new Map<number, string>();

  // Native bookSection -> book special case runs before obsolete clearing.
  if (sourceName === "bookSection" && targetName === "book") {
    const bookTitleValue = state.get(specialBookTitleID as number);
    const titleValue = state.get(specialTitleID as number);
    if (bookTitleValue && !titleValue) {
      copied.push({
        sourceID: specialBookTitleID as number,
        targetID: specialTitleID as number,
        value: bookTitleValue,
        special: "book_section_book_title_to_title",
      });
      const shortTitleValue = state.get(specialShortTitleID as number);
      if (shortTitleValue) {
        state.delete(specialShortTitleID as number);
        clearedReasons.set(
          specialShortTitleID as number,
          "book_section_to_book_clears_short_title",
        );
      }
    }
  }

  // Native obsolete-field loop: base-map or clear every obsolete field.
  for (const oldID of obsoleteFields) {
    if (!state.has(oldID)) continue;
    const oldValue = state.get(oldID) as string;
    const tracked = trackedFields.find((field) => field.id === oldID);
    const baseID = tracked ? tracked.baseID : null;
    if (baseID !== null) {
      let newIDRaw: any;
      try {
        newIDRaw = schema.getFieldIDFromTypeAndBase(targetTypeID, baseID);
      } catch (error) {
        throw asRuleError(
          error,
          "base field mapping unavailable for " + (tracked ? tracked.name : oldID),
        );
      }
      if (newIDRaw !== null && newIDRaw !== undefined && newIDRaw !== false) {
        const newID = positiveInteger(newIDRaw);
        if (newID === null) {
          throw ruleError("base field mapping is invalid for " + (tracked ? tracked.name : oldID));
        }
        validateTargetField(
          newID,
          "mapped target field is not valid for item type " + targetName,
        );
        copied.push({ sourceID: oldID, targetID: newID, value: oldValue, special: null });
      }
    }
    state.delete(oldID);
  }

  // Native book -> bookSection special case runs after obsolete clearing.
  if (sourceName === "book" && targetName === "bookSection") {
    const titleValue = state.get(specialTitleID as number);
    if (titleValue) {
      copied.push({
        sourceID: specialTitleID as number,
        targetID: specialBookTitleID as number,
        value: titleValue,
        special: "book_to_book_section_title_to_book_title",
      });
      state.delete(specialTitleID as number);
    }
    const shortTitleValue = state.get(specialShortTitleID as number);
    if (shortTitleValue) {
      state.delete(specialShortTitleID as number);
      clearedReasons.set(
        specialShortTitleID as number,
        "book_to_book_section_clears_short_title",
      );
    }
  }

  // Remaining non-obsolete fields are copied to the same field ID.
  const remainingIDs = [...state.keys()].sort((a, b) => a - b);
  for (const fieldID of remainingIDs) {
    const value = state.get(fieldID) as string;
    if (!value) continue;
    if (obsoleteFields.includes(fieldID)) continue;
    copied.push({ sourceID: fieldID, targetID: fieldID, value, special: null });
  }

  // Normalize copies the way native setField normalizes strings on write.
  const copiesBySource = new Map<number, CopyEntry[]>();
  for (const copy of copied) {
    const normalized = normalizeFieldValue(copy.value);
    const entry: CopyEntry = {
      sourceID: copy.sourceID,
      targetID: copy.targetID,
      value: copy.value,
      normalized,
      special: copy.special,
    };
    const list = copiesBySource.get(copy.sourceID);
    if (list) list.push(entry);
    else copiesBySource.set(copy.sourceID, [entry]);
  }

  interface Outcome {
    targetField: string | null;
    targetFieldID: number | null;
    outcome: string;
    reason: string;
    mergedSameValue: boolean;
    warnings: string[];
  }
  const outcomes = new Map<number, Outcome>();
  conflicts = [];
  merges = [];
  unknownEntries = [];

  // Group copies by target field; conflicting distinct values are never
  // silently resolved and equal values are merged into one target group.
  interface TargetGroupEntry extends CopyEntry {
    sourceField: string;
    sourceBaseField: string | null;
    sourceBaseFieldID: number | null;
    targetField: string;
  }
  const groups = new Map<number, TargetGroupEntry[]>();
  for (const copyList of copiesBySource.values()) {
    for (const copy of copyList) {
      if (copy.normalized === "") continue;
      validateTargetField(
        copy.targetID,
        "copied target field is not valid for item type " + targetName,
      );
      const tracked = trackedFields.find((field) => field.id === copy.sourceID);
      const sourceField = tracked ? tracked.name : requireFieldName(schema, copy.sourceID);
      const targetField = requireFieldName(schema, copy.targetID);
      if (targetField === "accessDate") {
        const verdict = verifyAccessDateValue(copy.normalized);
        if (verdict !== "valid") {
          outcomes.set(copy.sourceID, {
            targetField: null,
            targetFieldID: null,
            outcome: verdict === "invalid" ? "lost" : "unknown",
            reason:
              verdict === "invalid"
                ? "invalid_access_date"
                : "access_date_rule_unverified",
            mergedSameValue: false,
            warnings:
              verdict === "invalid"
                ? ["potential_data_loss", "invalid_access_date"]
                : ["rule_unverified"],
          });
          continue;
        }
      }
      const enriched: TargetGroupEntry = {
        ...copy,
        sourceField,
        sourceBaseField: tracked ? tracked.baseName : null,
        sourceBaseFieldID: tracked ? tracked.baseID : null,
        targetField,
      };
      const group = groups.get(copy.targetID);
      if (group) group.push(enriched);
      else groups.set(copy.targetID, [enriched]);
    }
  }

  // Detect a source field that would feed two distinct targets; conservative
  // unknown rather than picking one.
  for (const [sourceID, list] of copiesBySource) {
    const targets = new Set(
      list.filter((entry) => entry.normalized !== "").map((entry) => entry.targetID),
    );
    if (targets.size > 1) {
      outcomes.set(sourceID, {
        targetField: null,
        targetFieldID: null,
        outcome: "unknown",
        reason: "multiple_targets_for_source_field",
        mergedSameValue: false,
        warnings: ["rule_unverified"],
      });
    }
  }

  for (const [targetID, entries] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    // Deduplicate copies from the same source to the same target.
    const bySource = new Map<number, TargetGroupEntry>();
    for (const entry of entries) {
      const existing = bySource.get(entry.sourceID);
      if (existing && existing.normalized !== entry.normalized) {
        outcomes.set(entry.sourceID, {
          targetField: null,
          targetFieldID: null,
          outcome: "unknown",
          reason: "multiple_values_for_source_field",
          mergedSameValue: false,
          warnings: ["rule_unverified"],
        });
      } else if (!existing) {
        bySource.set(entry.sourceID, entry);
      }
    }
    const unique = [...bySource.values()].sort((a, b) => a.sourceID - b.sourceID);
    if (!unique.length) continue;
    const targetNameForField = requireFieldName(schema, targetID);
    const distinctValues = new Set(unique.map((entry) => entry.normalized));
    if (distinctValues.size > 1) {
      conflicts.push({
        targetField: targetNameForField,
        targetFieldID: targetID,
        reason: "conflicting_values_for_target_field",
        sources: unique.map((entry) => ({
          sourceField: entry.sourceField,
          sourceFieldID: entry.sourceID,
          baseField: entry.sourceBaseField,
          baseFieldID: entry.sourceBaseFieldID,
        })),
      });
      for (const entry of unique) {
        outcomes.set(entry.sourceID, {
          targetField: targetNameForField,
          targetFieldID: targetID,
          outcome: "conflict",
          reason: "conflicting_values_for_target_field",
          mergedSameValue: false,
          warnings: ["conflicting_values"],
        });
      }
      continue;
    }
    const merged = unique.length > 1;
    if (merged) {
      merges.push({
        targetField: targetNameForField,
        targetFieldID: targetID,
        reason: "multiple_sources_same_value",
        sources: unique.map((entry) => ({
          sourceField: entry.sourceField,
          sourceFieldID: entry.sourceID,
        })),
      });
    }
    for (const entry of unique) {
      if (outcomes.has(entry.sourceID)) continue;
      const preserved = entry.targetID === entry.sourceID;
      let reason: string;
      if (!preserved) {
        reason = entry.special || "base_field_mapping";
      } else if (!sourceFieldSet.has(entry.sourceID)) {
        reason = "existing_target_field_value";
      } else {
        reason = "field_valid_for_target";
      }
      outcomes.set(entry.sourceID, {
        targetField: targetNameForField,
        targetFieldID: targetID,
        outcome: preserved ? "preserved" : "mapped",
        reason,
        mergedSameValue: merged,
        warnings: merged ? ["same_value_merged"] : [],
      });
    }
  }

  fields = [];
  losses = [];
  for (const field of trackedFields) {
    if (field.raw.trim().length === 0) {
      const reason =
        clearedReasons.get(field.id) || "whitespace_only_value";
      const entry = {
        sourceField: field.name,
        sourceFieldID: field.id,
        baseField: field.baseName,
        baseFieldID: field.baseID,
        targetField: null,
        targetFieldID: null,
        outcome: "lost",
        reason,
        isDate: field.isDate,
        sourceValueKind: "whitespace_only",
        mergedSameValue: false,
        warnings: ["potential_data_loss", "whitespace_only_value"],
      };
      fields.push(entry);
      losses.push({
        field: field.name,
        fieldID: field.id,
        baseField: field.baseName,
        baseFieldID: field.baseID,
        reason,
        whitespaceOnly: true,
      });
      continue;
    }
    let outcome = outcomes.get(field.id);
    if (!outcome) {
      if (!sourceFieldSet.has(field.id) && !targetFieldSet.has(field.id)) {
        outcome = {
          targetField: null,
          targetFieldID: null,
          outcome: "unknown",
          reason: "field_missing_from_type_registries",
          mergedSameValue: false,
          warnings: ["rule_unverified"],
        };
      } else {
        let reason: string;
        if (clearedReasons.has(field.id)) {
          reason = clearedReasons.get(field.id) as string;
        } else if (
          sourceName === "bookSection" &&
          targetName === "book" &&
          field.id === specialBookTitleID
        ) {
          reason = "book_section_to_book_book_title_dropped";
        } else {
          reason = "no_target_field_mapping";
        }
        outcome = {
          targetField: null,
          targetFieldID: null,
          outcome: "lost",
          reason,
          mergedSameValue: false,
          warnings: ["potential_data_loss"],
        };
      }
    }
    const entry = {
      sourceField: field.name,
      sourceFieldID: field.id,
      baseField: field.baseName,
      baseFieldID: field.baseID,
      targetField: outcome.targetField,
      targetFieldID: outcome.targetFieldID,
      outcome: outcome.outcome,
      reason: outcome.reason,
      isDate: field.isDate,
      sourceValueKind: "text",
      mergedSameValue: outcome.mergedSameValue,
      warnings: outcome.warnings,
    };
    fields.push(entry);
    if (outcome.outcome === "lost") {
      losses.push({
        field: field.name,
        fieldID: field.id,
        baseField: field.baseName,
        baseFieldID: field.baseID,
        reason: outcome.reason,
        whitespaceOnly: false,
      });
    } else if (outcome.outcome === "unknown") {
      unknownEntries.push({
        field: field.name,
        fieldID: field.id,
        reason: outcome.reason,
      });
    }
  }
  }

  const fieldCount = (name: string) =>
    fields.filter((entry) => entry.outcome === name).length;
  const fieldOutcomes = {
    tracked: fields.length,
    preserved: fieldCount("preserved"),
    mapped: fieldCount("mapped"),
    lost: fieldCount("lost"),
    conflict: fieldCount("conflict"),
    unknown: fieldCount("unknown"),
  };
  if (
    fieldOutcomes.preserved +
      fieldOutcomes.mapped +
      fieldOutcomes.lost +
      fieldOutcomes.conflict +
      fieldOutcomes.unknown !==
    fieldOutcomes.tracked
  ) {
    throw previewError("Type change preview field counts are inconsistent");
  }
  const distinctTargetFields = new Set(
    fields
      .filter(
        (entry) =>
          ["preserved", "mapped", "conflict"].includes(entry.outcome) &&
          entry.targetFieldID !== null,
      )
      .map((entry) => entry.targetFieldID),
  ).size;

  // Creator conversion mirrors native setType: valid roles stay, an invalid
  // old primary becomes the target primary, other invalid roles become
  // contributor (ID 2), with native setCreator's primary fallback if needed.
  let sourceHasCreators: any;
  try {
    sourceHasCreators = schema.itemTypeHasCreators(sourceTypeID);
  } catch (error) {
    throw asRuleError(error, "creator type rules unavailable for " + sourceName);
  }
  requireBoolean(sourceHasCreators, "creator type rules unavailable for " + sourceName);
  if (sourceHasCreators !== true) {
    throw ruleError("source item type has no creator types: " + sourceName);
  }
  const sourceCreatorIDs = requireCreatorList(schema, sourceTypeID);
  const targetCreatorIDs = requireCreatorList(schema, targetTypeID);
  if (!targetCreatorIDs.length) {
    throw ruleError("target item type has no creator types: " + targetName);
  }
  let oldPrimaryRaw: any;
  try {
    oldPrimaryRaw = schema.primaryCreatorTypeID(sourceTypeID);
  } catch (error) {
    throw asRuleError(error, "primary creator type unavailable for " + sourceName);
  }
  const oldPrimaryID = positiveInteger(oldPrimaryRaw);
  if (oldPrimaryID === null || !sourceCreatorIDs.includes(oldPrimaryID)) {
    throw ruleError("primary creator type unavailable for " + sourceName);
  }
  let newPrimaryRaw: any;
  try {
    newPrimaryRaw = schema.primaryCreatorTypeID(targetTypeID);
  } catch (error) {
    throw asRuleError(error, "primary creator type unavailable for " + targetName);
  }
  const newPrimaryID = positiveInteger(newPrimaryRaw);
  if (newPrimaryID === null || !targetCreatorIDs.includes(newPrimaryID)) {
    throw ruleError("primary creator type unavailable for " + targetName);
  }
  const contributorName = requireCreatorName(schema, 2);
  void contributorName;
  let targetHasContributorRaw: any;
  try {
    targetHasContributorRaw = schema.isValidCreatorTypeForItemType(2, targetTypeID);
  } catch (error) {
    throw asRuleError(error, "creator type validity unavailable for " + targetName);
  }
  const targetHasContributor = requireBoolean(
    targetHasContributorRaw,
    "creator type validity unavailable for " + targetName,
  );

  const creatorEntries: Json[] = [];
  for (let index = 0; index < sourceCreators.length; index += 1) {
    const creator = sourceCreators[index];
    let validForTargetRaw: any;
    try {
      validForTargetRaw = schema.isValidCreatorTypeForItemType(
        creator.creatorTypeID,
        targetTypeID,
      );
    } catch (error) {
      throw asRuleError(error, "creator type validity unavailable for " + creator.creatorType);
    }
    const validForTarget = requireBoolean(
      validForTargetRaw,
      "creator type validity unavailable for " + creator.creatorType,
    );
    const sourcePrimary = creator.creatorTypeID === oldPrimaryID;
    let targetRoleID: number;
    let outcome: string;
    let reason: string;
    if (validForTarget) {
      targetRoleID = creator.creatorTypeID;
      outcome = "preserved";
      reason = "creator_type_valid_for_target";
    } else if (sameItemType) {
      targetRoleID = creator.creatorTypeID;
      outcome = "preserved";
      reason = "same_item_type";
    } else if (sourcePrimary) {
      targetRoleID = newPrimaryID;
      outcome = "reassigned";
      reason = "primary_creator_mapped_to_target_primary";
    } else if (targetHasContributor) {
      targetRoleID = 2;
      outcome = "reassigned";
      reason = "non_primary_creator_mapped_to_contributor";
    } else {
      targetRoleID = newPrimaryID;
      outcome = "reassigned";
      reason = "contributor_not_allowed_fallback_to_target_primary";
    }
    if (!sameItemType && !targetCreatorIDs.includes(targetRoleID)) {
      throw ruleError("target creator type could not be verified: " + targetRoleID);
    }
    const targetRoleName = requireCreatorName(schema, targetRoleID);
    creatorEntries.push({
      position: index + 1,
      orderIndex: index,
      kind: creator.kind,
      firstName: creator.firstName,
      lastName: creator.lastName,
      name: creator.name,
      creatorType: creator.creatorType,
      creatorTypeID: creator.creatorTypeID,
      sourcePrimary,
      targetCreatorType: targetRoleName,
      targetCreatorTypeID: targetRoleID,
      targetPrimary: targetRoleID === newPrimaryID,
      outcome,
      reason,
      roleChanged: targetRoleID !== creator.creatorTypeID,
    });
  }
  const creatorCount = (name: string) =>
    creatorEntries.filter((entry) => entry.outcome === name).length;
  const creatorOutcomes = {
    tracked: creatorEntries.length,
    preserved: creatorCount("preserved"),
    reassigned: creatorCount("reassigned"),
    lost: 0,
    pending: 0,
    person: creatorEntries.filter((entry) => entry.kind === "person").length,
    organization: creatorEntries.filter((entry) => entry.kind === "organization").length,
  };
  if (
    creatorOutcomes.preserved +
      creatorOutcomes.reassigned +
      creatorOutcomes.lost +
      creatorOutcomes.pending !==
      creatorOutcomes.tracked ||
    creatorOutcomes.person + creatorOutcomes.organization !== creatorOutcomes.tracked
  ) {
    throw previewError("Type change preview creator counts are inconsistent");
  }
  const nameCounts = new Map<string, number>();
  for (const creator of sourceCreators) {
    const label = displayName(creator);
    nameCounts.set(label, (nameCounts.get(label) || 0) + 1);
  }
  const duplicateNames = [...nameCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const sourcePrimaryName = requireCreatorName(schema, oldPrimaryID);
  const targetPrimaryName = requireCreatorName(schema, newPrimaryID);

  const risks =
    fieldOutcomes.lost +
    fieldOutcomes.conflict +
    fieldOutcomes.unknown +
    creatorOutcomes.reassigned +
    creatorOutcomes.lost +
    creatorOutcomes.pending;
  const requiresConfirmation = risks > 0 || fieldOutcomes.mapped > 0;
  const status = sameItemType
    ? "no_changes"
    : requiresConfirmation
      ? "review_required"
      : "preview_ready";

  const fieldCounts = {
    ...fieldOutcomes,
    distinctTargetFields,
  };
  const lossesSorted = losses.slice().sort((a, b) => a.fieldID - b.fieldID);
  const conflictsSorted = conflicts
    .slice()
    .sort((a, b) => a.targetFieldID - b.targetFieldID);
  const mergesSorted = merges.slice().sort((a, b) => a.targetFieldID - b.targetFieldID);

  return {
    version: TYPE_CHANGE_PREVIEW_VERSION,
    ruleSet: TYPE_CHANGE_RULESET,
    mode: "type_change_preview",
    readOnly: true,
    executed: false,
    computed: true,
    executionAvailable: false,
    status,
    sameItemType,
    requiresConfirmation,
    target: {
      itemKey: snapshot.itemKey,
      libraryID: snapshot.libraryID,
      itemType: sourceName,
      itemTypeID: sourceTypeID,
      targetItemType: targetName,
      targetItemTypeID: targetTypeID,
      version: snapshot.version ?? null,
      dateModified: snapshot.dateModified ?? null,
    },
    request: {
      targetItemType: targetName,
      targetItemTypeID: targetTypeID,
    },
    fields,
    fieldCounts,
    creators: {
      provided: true,
      orderPreserved: true,
      entries: creatorEntries,
      duplicateNames,
      primaryCreatorTypeSource: sourcePrimaryName,
      primaryCreatorTypeSourceID: oldPrimaryID,
      primaryCreatorTypeTarget: targetPrimaryName,
      primaryCreatorTypeTargetID: newPrimaryID,
      contributorCreatorTypeID: 2,
    },
    creatorCounts: creatorOutcomes,
    losses: lossesSorted,
    conflicts: conflictsSorted,
    merges: mergesSorted,
    unknown: unknownEntries.slice().sort((a, b) => a.fieldID - b.fieldID),
    summary: {
      targets: 1,
      affectedItems: 1,
      fieldsTracked: fieldOutcomes.tracked,
      fieldsPreserved: fieldOutcomes.preserved,
      fieldsMapped: fieldOutcomes.mapped,
      fieldsLost: fieldOutcomes.lost,
      fieldsConflicted: fieldOutcomes.conflict,
      fieldsUnknown: fieldOutcomes.unknown,
      creatorsTracked: creatorOutcomes.tracked,
      creatorsPreserved: creatorOutcomes.preserved,
      creatorsReassigned: creatorOutcomes.reassigned,
      creatorsLost: creatorOutcomes.lost,
      creatorsPending: creatorOutcomes.pending,
      losses: lossesSorted.map((entry) => entry.field),
      conflicts: conflictsSorted.map((entry) => entry.targetField),
      unknown: unknownEntries.map((entry) => entry.field),
      requiresConfirmation,
    },
    permissions,
    warnings,
  };
}

/**
 * Native schema adapter. Every lookup throws a stable rule error when the
 * native registry or method is unavailable or returns an unexpected shape, so
 * an unverified rule can never be reported as a lossless conversion.
 */
export function nativeTypeChangeSchema(): TypeChangeSchema {
  const itemTypesApi = () => (Zotero as any)?.ItemTypes;
  const fieldsApi = () => (Zotero as any)?.ItemFields;
  const creatorsApi = () => (Zotero as any)?.CreatorTypes;
  return {
    itemTypes(): Array<{ id: number; name: string }> | null {
      const api = itemTypesApi();
      if (!api || typeof api.getTypes !== "function") {
        throw ruleError("item type registry unavailable");
      }
      let list: any;
      try {
        list = api.getTypes();
      } catch (error) {
        throw asRuleError(error, "item type registry unavailable");
      }
      if (!Array.isArray(list)) throw ruleError("item type registry unavailable");
      return list.map((entry: any) => ({
        id: entry?.id,
        name: entry?.name,
      }));
    },
    itemTypeName(id: number): string | null {
      const api = itemTypesApi();
      if (!api || typeof api.getName !== "function") {
        throw ruleError("item type registry unavailable");
      }
      try {
        const name = api.getName(id);
        return typeof name === "string" && name.length ? name : null;
      } catch (error) {
        throw asRuleError(error, "item type name unavailable for " + id);
      }
    },
    itemTypeID(name: string): number | null {
      const api = itemTypesApi();
      if (!api || typeof api.getID !== "function") {
        throw ruleError("item type registry unavailable");
      }
      try {
        const id = api.getID(name);
        const parsed = positiveInteger(id);
        return parsed === null ? null : parsed;
      } catch (error) {
        throw asRuleError(error, "item type id unavailable for " + name);
      }
    },
    fieldID(name: string): number | null {
      const api = fieldsApi();
      if (!api || typeof api.getID !== "function") {
        throw ruleError("item field registry unavailable");
      }
      try {
        const id = api.getID(name);
        if (id === false || id === null || id === undefined || id === "" || id === 0) {
          return null;
        }
        const parsed = positiveInteger(id);
        if (parsed === null) throw ruleError("item field registry is malformed");
        return parsed;
      } catch (error) {
        throw asRuleError(error, "item field id unavailable for " + name);
      }
    },
    fieldName(id: number): string | null {
      const api = fieldsApi();
      if (!api || typeof api.getName !== "function") {
        throw ruleError("item field registry unavailable");
      }
      try {
        const name = api.getName(id);
        return typeof name === "string" && name.length ? name : null;
      } catch (error) {
        throw asRuleError(error, "item field name unavailable for " + id);
      }
    },
    itemTypeFields(typeID: number): number[] | null {
      const api = fieldsApi();
      if (!api || typeof api.getItemTypeFields !== "function") {
        throw ruleError("item field registry unavailable");
      }
      let list: any;
      try {
        list = api.getItemTypeFields(typeID);
      } catch (error) {
        throw asRuleError(error, "item type fields unavailable for item type " + typeID);
      }
      if (!Array.isArray(list)) throw ruleError("item type fields unavailable for item type " + typeID);
      return list.slice();
    },
    isValidForType(fieldID: number, typeID: number): boolean | null {
      const api = fieldsApi();
      if (!api || typeof api.isValidForType !== "function") {
        throw ruleError("field validity rules unavailable");
      }
      try {
        const value = api.isValidForType(fieldID, typeID);
        if (typeof value !== "boolean") throw ruleError("field validity rules unavailable");
        return value;
      } catch (error) {
        throw asRuleError(error, "field validity unavailable for field " + fieldID);
      }
    },
    getFieldIDFromTypeAndBase(typeID: number, baseFieldID: number): number | null {
      const api = fieldsApi();
      if (!api || typeof api.getFieldIDFromTypeAndBase !== "function") {
        throw ruleError("base field mapping rules unavailable");
      }
      try {
        const value = api.getFieldIDFromTypeAndBase(typeID, baseFieldID);
        if (value === false || value === null || value === undefined || value === 0) {
          return null;
        }
        const parsed = positiveInteger(value);
        if (parsed === null) throw ruleError("base field mapping rules unavailable");
        return parsed;
      } catch (error) {
        throw asRuleError(error, "base field mapping unavailable for field " + baseFieldID);
      }
    },
    getBaseIDFromTypeAndField(typeID: number, fieldID: number): number | null {
      const api = fieldsApi();
      if (!api || typeof api.getBaseIDFromTypeAndField !== "function") {
        throw ruleError("base field mapping rules unavailable");
      }
      try {
        const value = api.getBaseIDFromTypeAndField(typeID, fieldID);
        if (value === false || value === null || value === undefined || value === 0) {
          return null;
        }
        const parsed = positiveInteger(value);
        if (parsed === null) throw ruleError("base field mapping rules unavailable");
        return parsed;
      } catch (error) {
        throw asRuleError(error, "base field mapping unavailable for field " + fieldID);
      }
    },
    isDateField(fieldID: number): boolean | null {
      const api = fieldsApi();
      if (!api || typeof api.isDate !== "function") {
        throw ruleError("date field rules unavailable");
      }
      try {
        const value = api.isDate(fieldID);
        if (typeof value !== "boolean") throw ruleError("date field rules unavailable");
        return value;
      } catch (error) {
        throw asRuleError(error, "date rules unavailable for field " + fieldID);
      }
    },
    creatorTypeName(id: number): string | null {
      const api = creatorsApi();
      if (!api || typeof api.getName !== "function") {
        throw ruleError("creator type registry unavailable");
      }
      try {
        const name = api.getName(id);
        return typeof name === "string" && name.length ? name : null;
      } catch (error) {
        throw asRuleError(error, "creator type name unavailable for " + id);
      }
    },
    creatorTypeIDsForItemType(typeID: number): number[] | null {
      const api = creatorsApi();
      if (!api || typeof api.getTypesForItemType !== "function") {
        throw ruleError("creator type registry unavailable");
      }
      let list: any;
      try {
        list = api.getTypesForItemType(typeID);
      } catch (error) {
        throw asRuleError(error, "creator type registry unavailable for item type " + typeID);
      }
      if (!Array.isArray(list)) {
        throw ruleError("creator type registry unavailable for item type " + typeID);
      }
      return list.map((entry: any) => (entry && typeof entry === "object" ? entry.id : null));
    },
    isValidCreatorTypeForItemType(creatorTypeID: number, typeID: number): boolean | null {
      const api = creatorsApi();
      if (!api) throw ruleError("creator type registry unavailable");
      try {
        if (typeof api.isValidForItemType === "function") {
          const value = api.isValidForItemType(creatorTypeID, typeID);
          if (typeof value !== "boolean") throw ruleError("creator type registry unavailable");
          return value;
        }
        const list = api.getTypesForItemType ? api.getTypesForItemType(typeID) : null;
        if (!Array.isArray(list)) throw ruleError("creator type registry unavailable");
        return list.some((entry: any) => entry && entry.id === creatorTypeID);
      } catch (error) {
        throw asRuleError(error, "creator type validity unavailable for item type " + typeID);
      }
    },
    primaryCreatorTypeID(typeID: number): number | null {
      const api = creatorsApi();
      if (!api || typeof api.getPrimaryIDForType !== "function") {
        throw ruleError("primary creator type rules unavailable");
      }
      try {
        const value = api.getPrimaryIDForType(typeID);
        if (value === false || value === null || value === undefined || value === 0) {
          return null;
        }
        const parsed = positiveInteger(value);
        if (parsed === null) throw ruleError("primary creator type rules unavailable");
        return parsed;
      } catch (error) {
        throw asRuleError(error, "primary creator type unavailable for item type " + typeID);
      }
    },
    itemTypeHasCreators(typeID: number): boolean | null {
      const api = creatorsApi();
      if (!api) throw ruleError("creator type rules unavailable");
      try {
        if (typeof api.itemTypeHasCreators === "function") {
          const value = api.itemTypeHasCreators(typeID);
          if (typeof value !== "boolean") throw ruleError("creator type rules unavailable");
          return value;
        }
        const list = api.getTypesForItemType ? api.getTypesForItemType(typeID) : null;
        if (!Array.isArray(list)) throw ruleError("creator type rules unavailable");
        return list.length > 0;
      } catch (error) {
        throw asRuleError(error, "creator type rules unavailable for item type " + typeID);
      }
    },
  };
}

export interface TypeChangePreviewContext {
  preview: Json;
  item: any;
  snapshot: MetadataSnapshot;
}

interface UsedFieldEntry {
  fieldID: number;
  name: string;
}

/**
 * Reads the native used-field list and cross-checks both id and name forms so
 * fields missing from a partial registry cannot silently disappear.
 */
export function readTypeChangeUsedFields(
  item: any,
  schema: TypeChangeSchema,
): UsedFieldEntry[] {
  let names: any;
  let ids: any;
  try {
    if (typeof item.getUsedFields !== "function") {
      throw previewError("missing getUsedFields");
    }
    names = item.getUsedFields(true);
    ids = item.getUsedFields(false);
  } catch {
    throw previewError(
      "Unable to read used metadata fields for the type change preview",
    );
  }
  if (!Array.isArray(names) || !Array.isArray(ids) || names.length !== ids.length) {
    throw previewError("Type change preview used metadata fields are inconsistent");
  }
  const seenIDs = new Set<number>();
  const seenNames = new Set<string>();
  const result: UsedFieldEntry[] = [];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const id = positiveInteger(ids[index]);
    if (typeof name !== "string" || !name.length || id === null) {
      throw previewError("Type change preview used metadata fields are inconsistent");
    }
    let byName: number | null;
    let byID: string | null;
    try {
      byName = schema.fieldID(name);
      byID = schema.fieldName(id);
    } catch (error) {
      throw asRuleError(error, "used field rules unavailable");
    }
    if (byName !== id || byID !== name) {
      throw previewError("Type change preview used metadata fields are inconsistent");
    }
    if (seenIDs.has(id) || seenNames.has(name)) {
      throw previewError("Type change preview used metadata fields are inconsistent");
    }
    seenIDs.add(id);
    seenNames.add(name);
    result.push({ fieldID: id, name });
  }
  return result;
}

/**
 * Builds the complete field snapshot for a resolved source/target type pair,
 * including every used field on the item, using the same strict snapshot reads
 * as the read-only preview. Raw values stay in memory.
 */
export function createTypeChangeSnapshot(
  item: any,
  schema: TypeChangeSchema,
  snapshot: MetadataSnapshot,
  targetTypeID: number,
): TypeChangeSnapshot {
  const sourceTypeID = positiveInteger(snapshot.itemTypeID);
  if (sourceTypeID === null) {
    throw previewError("Type change preview source item type could not be confirmed");
  }
  const usedFields = readTypeChangeUsedFields(item, schema);
  const sourceFields = requireFieldList(schema, sourceTypeID);
  const targetFields = requireFieldList(schema, targetTypeID);
  const candidates = new Map<number, string>();
  const addCandidate = (fieldID: number) => {
    if (candidates.has(fieldID)) return;
    const name = requireFieldName(schema, fieldID);
    candidates.set(fieldID, name);
  };
  for (const id of sourceFields) addCandidate(id);
  for (const id of targetFields) addCandidate(id);
  for (const used of usedFields) addCandidate(used.fieldID);
  const fieldSnapshot: TypeChangeFieldSnapshotEntry[] = [];
  for (const [fieldID, name] of candidates) {
    let value: string;
    try {
      value = snapshot.readField(name);
    } catch {
      throw previewError(
        "Unable to read metadata field " +
          name +
          " for the type change preview",
      );
    }
    fieldSnapshot.push({ fieldID, name, value });
  }
  return {
    itemKey: snapshot.itemKey,
    libraryID: snapshot.libraryID,
    itemType: snapshot.itemType,
    itemTypeID: snapshot.itemTypeID,
    version: snapshot.version,
    dateModified: snapshot.dateModified,
    fields: fieldSnapshot,
    creators: snapshot.creators,
  };
}

/**
 * Validates the target item, builds a complete snapshot of all source and
 * target schema fields plus ordered creators, and returns the read-only type
 * change preview. Uses the same single validated object as the detail output.
 */
export async function buildTypeChangePreviewContext(args: {
  itemKey: string;
  itemID?: number;
  libraryID?: number;
  typeChangePreview: unknown;
}): Promise<TypeChangePreviewContext> {
  const parsed = parseTypeChangePreviewRequest(args.typeChangePreview);
  const schema = nativeTypeChangeSchema();
  const target = resolveTypeChangeTarget(parsed, schema);
  if (typeof args.itemKey !== "string" || args.itemKey.length === 0) {
    throw previewError("Invalid itemKey");
  }
  let libraryID: number | null;
  if (args.libraryID === undefined) {
    let userLibraryID: unknown;
    try {
      userLibraryID = (Zotero as any)?.Libraries?.userLibraryID;
    } catch {
      throw previewError("Type change preview library could not be resolved");
    }
    libraryID = positiveInteger(userLibraryID);
  } else {
    libraryID = positiveInteger(args.libraryID);
  }
  if (libraryID === null) {
    throw previewError("Invalid libraryID");
  }
  let requestedItemID: number | undefined;
  if (args.itemID !== undefined) {
    const parsedItemID = positiveInteger(args.itemID);
    if (parsedItemID === null) throw previewError("Invalid itemID");
    requestedItemID = parsedItemID;
  }
  const libraries = (Zotero as any)?.Libraries;
  if (typeof libraries?.get === "function") {
    let libraryRecord: any;
    try {
      libraryRecord = libraries.get(libraryID);
    } catch {
      throw previewError("Type change preview library lookup failed");
    }
    if (!libraryRecord) {
      throw previewError("Unknown library: " + libraryID);
    }
  }
  let item: any;
  try {
    item = await (Zotero as any).Items.getByLibraryAndKeyAsync(
      libraryID,
      args.itemKey,
    );
  } catch {
    throw previewError("Type change preview target lookup failed");
  }
  if (!item) {
    throw previewError(
      "Type change preview target not found in the selected library",
    );
  }
  let resolvedLibraryID: number | null = null;
  try {
    resolvedLibraryID = positiveInteger(item.libraryID);
  } catch {
    resolvedLibraryID = null;
  }
  if (resolvedLibraryID !== libraryID) {
    throw previewError(
      "Type change preview target not found in the selected library",
    );
  }
  let deleted: unknown;
  let deletedReadable = true;
  try {
    deleted = item.deleted;
  } catch {
    deletedReadable = false;
  }
  if (!deletedReadable) {
    throw previewError("Type change preview target deletion state could not be read");
  }
  if (deleted === true) {
    throw previewError("Type change preview target is in the trash");
  }
  if (deleted !== false) {
    throw previewError(
      "Type change preview target deletion state could not be confirmed",
    );
  }
  let regular = false;
  try {
    regular =
      typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    regular = false;
  }
  if (!regular) {
    throw previewError("Type change preview requires a regular item");
  }
  if (requestedItemID !== undefined) {
    let nativeID: number | null = null;
    try {
      nativeID = positiveInteger(item.id);
    } catch {
      nativeID = null;
    }
    if (nativeID !== requestedItemID) {
      throw previewError(
        "Type change preview target identity could not be confirmed",
      );
    }
  }
  const snapshot = createMetadataSnapshot(item, nativeMetadataSchema(), {
    requireCreators: true,
    strictFieldTypes: true,
  });
  if (
    !snapshot.itemKey ||
    snapshot.itemKey !== args.itemKey ||
    snapshot.libraryID !== libraryID ||
    snapshot.itemTypeID <= 0 ||
    snapshot.itemType === "unknown"
  ) {
    throw previewError(
      "Type change preview target identity could not be confirmed",
    );
  }
  const typeSnapshot = createTypeChangeSnapshot(
    item,
    schema,
    snapshot,
    target.targetItemTypeID,
  );
  const permissions = libraryPermissions(libraryID, isWriteEnabled());
  const preview = buildTypeChangePreviewPlan(
    typeSnapshot,
    args.typeChangePreview,
    schema,
    permissions,
  );
  return { preview, item, snapshot };
}

export async function buildTypeChangePreview(args: {
  itemKey: string;
  itemID?: number;
  libraryID?: number;
  typeChangePreview: unknown;
}): Promise<Json> {
  return (await buildTypeChangePreviewContext(args)).preview;
}
