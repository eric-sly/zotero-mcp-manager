/**
 * M05 protected native saved search write management.
 *
 * Only Zotero native saved search APIs are used (Zotero.Search,
 * Zotero.Searches, Zotero.SearchConditions). No SQLite statements, direct
 * database writes, transactions, network calls or external lookups exist in
 * this module. All validation (permission gate, strict request schema,
 * identifier/library checks, native capability checks and condition legality)
 * completes before the single native save/erase operation. Every write is
 * followed by an independent read-back; updates/trash/restore attempt to
 * restore the recorded before state on a mismatch and report honestly.
 *
 * Error codes and logs contain only stable categories; caller values, saved
 * search names, condition values and native error text are never echoed.
 */

type Json = Record<string, any>;

export const SAVED_SEARCH_WRITE_VERSION = 1;
export const MAX_SAVED_SEARCH_CONDITIONS = 32;
export const MAX_SAVED_SEARCH_NAME_LENGTH = 256;
export const MAX_SAVED_SEARCH_CONDITION_NAME_LENGTH = 64;
export const MAX_SAVED_SEARCH_OPERATOR_LENGTH = 64;
export const MAX_SAVED_SEARCH_VALUE_LENGTH = 1024;
export const MAX_SAVED_SEARCH_KEY_LENGTH = 128;

export type SavedSearchWriteAction = "create" | "update" | "delete" | "restore";
export type SavedSearchJoinMode = "all" | "any";

export interface SavedSearchCondition {
  condition: string;
  operator: string;
  value: string;
}

export interface SavedSearchState {
  id: number;
  key: string;
  libraryID: number;
  name: string;
  deleted: boolean | null;
  joinMode: SavedSearchJoinMode;
  conditions: SavedSearchCondition[];
}

export interface ParsedSavedSearchWriteRequest {
  action: SavedSearchWriteAction;
  name?: string;
  joinMode?: SavedSearchJoinMode;
  conditions?: SavedSearchCondition[];
  savedSearchKey?: string;
  savedSearchID?: number;
  libraryID?: number;
  libraryRef?: string;
  permanent?: boolean;
}

export interface SavedSearchWriteErrorDetails {
  [key: string]: boolean | number | string | null;
}

export class SavedSearchWriteError extends Error {
  readonly code: string;
  readonly details: SavedSearchWriteErrorDetails;

  constructor(
    code: string,
    message: string,
    details: SavedSearchWriteErrorDetails = {},
  ) {
    super(message);
    this.name = "SavedSearchWriteError";
    this.code = code;
    this.details = details;
  }
}

export function isSavedSearchWriteError(
  error: unknown,
): error is SavedSearchWriteError {
  return error instanceof SavedSearchWriteError;
}

function fail(
  code: string,
  message: string,
  details: SavedSearchWriteErrorDetails = {},
): never {
  throw new SavedSearchWriteError(code, message, details);
}

const ACTIONS = new Set<SavedSearchWriteAction>([
  "create",
  "update",
  "delete",
  "restore",
]);

const TOP_LEVEL_KEYS: Record<SavedSearchWriteAction, Set<string>> = {
  create: new Set([
    "action",
    "name",
    "joinMode",
    "conditions",
    "libraryID",
    "libraryRef",
  ]),
  update: new Set([
    "action",
    "savedSearchKey",
    "savedSearchID",
    "name",
    "joinMode",
    "conditions",
    "libraryID",
    "libraryRef",
  ]),
  delete: new Set([
    "action",
    "savedSearchKey",
    "savedSearchID",
    "permanent",
    "libraryID",
    "libraryRef",
  ]),
  restore: new Set([
    "action",
    "savedSearchKey",
    "savedSearchID",
    "libraryID",
    "libraryRef",
  ]),
};

const CONDITION_KEYS = new Set(["condition", "operator", "value"]);
const NO_VALUE_OPERATORS = new Set([
  "isEmpty",
  "isNotEmpty",
  "true",
  "false",
]);
const STRUCTURAL_CONDITIONS = new Set([
  "joinMode",
  "groupStart",
  "groupEnd",
  "resultLevel",
]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;

export function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Native Zotero APIs may return objects created in another sandbox compartment
// (for example Zotero.Search.prototype.getConditions() builds a Chrome-realm
// object literal). Their prototype is that realm's Object.prototype rather
// than this realm's, so native return values are checked by object shape and
// field types instead of the strict plain-object prototype test used for
// caller-supplied input.
function isNativeObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : null;
}

function safeGet(object: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: object?.[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function validateName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_SAVED_SEARCH_NAME_LENGTH ||
    CONTROL_CHARS.test(value)
  ) {
    fail("invalid_name", "Saved search name must be a non-empty bounded string without control characters");
  }
  return value;
}

function validateJoinMode(value: unknown): SavedSearchJoinMode {
  if (value !== "all" && value !== "any") {
    fail("invalid_join_mode", 'joinMode must be "all" or "any"');
  }
  return value;
}

function validateSavedSearchKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_SAVED_SEARCH_KEY_LENGTH ||
    CONTROL_CHARS.test(value)
  ) {
    fail("invalid_identifier", "savedSearchKey must be a non-empty bounded string without control characters");
  }
  return value;
}

function validateConditionObject(raw: unknown): SavedSearchCondition {
  if (!isPlainObject(raw)) {
    fail("invalid_condition", "Each saved search condition must be an object");
  }
  const keys = Object.keys(raw);
  if (keys.length !== 3 || keys.some((key) => !CONDITION_KEYS.has(key))) {
    fail("invalid_condition", "Each saved search condition must contain exactly condition, operator and value");
  }
  if (hasOwn(raw, "condition") && typeof raw.condition !== "string") {
    fail("invalid_condition", "Condition name must be a string");
  }
  if (hasOwn(raw, "operator") && typeof raw.operator !== "string") {
    fail("invalid_condition", "Condition operator must be a string");
  }
  if (!hasOwn(raw, "condition") || !hasOwn(raw, "operator") || !hasOwn(raw, "value")) {
    fail("invalid_condition", "Each saved search condition requires condition, operator and value");
  }
  const condition = raw.condition as string;
  const operator = raw.operator as string;
  if (
    condition.length === 0 ||
    condition.length > MAX_SAVED_SEARCH_CONDITION_NAME_LENGTH ||
    CONTROL_CHARS.test(condition)
  ) {
    fail("invalid_condition", "Condition name must be a non-empty bounded string without control characters");
  }
  if (
    operator.length > MAX_SAVED_SEARCH_OPERATOR_LENGTH ||
    CONTROL_CHARS.test(operator)
  ) {
    fail("invalid_operator", "Condition operator must be a bounded string without control characters");
  }
  if (typeof raw.value !== "string") {
    fail("invalid_condition_value", "Condition value must be a string");
  }
  const value = raw.value as string;
  if (
    value.length > MAX_SAVED_SEARCH_VALUE_LENGTH ||
    CONTROL_CHARS.test(value)
  ) {
    fail("invalid_condition_value", "Condition value must be a bounded string without control characters");
  }
  return {
    condition,
    operator,
    value: value.normalize(),
  };
}

function validateConditions(raw: unknown): SavedSearchCondition[] {
  if (Array.isArray(raw)) {
    // Explicitly handled below as a bounded condition list.
  } else {
    fail("invalid_condition", "conditions must be an array of condition objects");
  }
  const list = raw as unknown[];
  if (list.length < 1 || list.length > MAX_SAVED_SEARCH_CONDITIONS) {
    fail("invalid_condition", "conditions must contain between 1 and 32 items");
  }
  return list.map(validateConditionObject);
}

/**
 * Pure structural validation. Runs after the unified write-permission gate and
 * before any library, saved search or condition registry access.
 */
export function parseSavedSearchWriteRequest(
  input: unknown,
): ParsedSavedSearchWriteRequest {
  if (Array.isArray(input)) {
    fail("batch_not_supported", "Saved search writes accept exactly one request object");
  }
  if (!isPlainObject(input)) {
    fail("invalid_request", "Saved search write request must be an object");
  }
  if (!hasOwn(input, "action") || typeof input.action !== "string") {
    fail("invalid_request", "action is required");
  }
  const action = input.action as SavedSearchWriteAction;
  if (!ACTIONS.has(action)) {
    fail("unknown_action", "action must be create, update, delete or restore");
  }
  const allowed = TOP_LEVEL_KEYS[action];
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail("unsupported_property", "Saved search write request contains an unsupported property");
    }
  }
  const parsed: ParsedSavedSearchWriteRequest = { action };
  if (hasOwn(input, "libraryID")) {
    const id = positiveSafeInteger(input.libraryID);
    if (id === null) fail("invalid_argument", "libraryID must be a positive safe integer");
    parsed.libraryID = id;
  }
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_argument", "libraryRef must be user or group/<groupID>");
    }
    parsed.libraryRef = input.libraryRef;
  }
  if (hasOwn(input, "name")) {
    parsed.name = validateName(input.name);
  }
  if (hasOwn(input, "joinMode")) {
    parsed.joinMode = validateJoinMode(input.joinMode);
  }
  if (hasOwn(input, "conditions")) {
    parsed.conditions = validateConditions(input.conditions);
  }
  if (hasOwn(input, "savedSearchKey")) {
    parsed.savedSearchKey = validateSavedSearchKey(input.savedSearchKey);
  }
  if (hasOwn(input, "savedSearchID")) {
    const id = positiveSafeInteger(input.savedSearchID);
    if (id === null) fail("invalid_identifier", "savedSearchID must be a positive safe integer");
    parsed.savedSearchID = id;
  }
  if (hasOwn(input, "permanent")) {
    if (typeof input.permanent !== "boolean") {
      fail("invalid_argument", "permanent must be a boolean");
    }
    parsed.permanent = input.permanent;
  }

  if (action === "create") {
    if (parsed.name === undefined || parsed.conditions === undefined) {
      fail("invalid_request", "create requires name and conditions");
    }
  } else if (action === "update") {
    if (parsed.savedSearchKey === undefined && parsed.savedSearchID === undefined) {
      fail("invalid_request", "update requires savedSearchKey or savedSearchID");
    }
    if (
      parsed.name === undefined &&
      parsed.joinMode === undefined &&
      parsed.conditions === undefined
    ) {
      fail("invalid_request", "update requires at least one of name, joinMode or conditions");
    }
  } else {
    if (parsed.savedSearchKey === undefined && parsed.savedSearchID === undefined) {
      fail("invalid_request", action + " requires savedSearchKey or savedSearchID");
    }
  }
  return parsed;
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!z) fail("native_api_unavailable", "Zotero saved search API is unavailable");
  return z;
}

function getSearches(z: any): any {
  const searches = z.Searches;
  if (
    !searches ||
    typeof searches.getAsync !== "function" ||
    typeof searches.getByLibraryAndKeyAsync !== "function"
  ) {
    fail("native_api_unavailable", "Zotero saved search API is unavailable");
  }
  return searches;
}

function getConditionDefinitions(z: any): any {
  const defs = z.SearchConditions;
  if (
    !defs ||
    typeof defs.get !== "function" ||
    typeof defs.hasOperator !== "function"
  ) {
    fail("native_api_unavailable", "Zotero saved search condition API is unavailable");
  }
  return defs;
}

function resolveLibraryID(z: any, req: ParsedSavedSearchWriteRequest): number {
  const libraries = z.Libraries;
  if (!libraries) {
    fail("native_api_unavailable", "Zotero library API is unavailable");
  }
  const userID = positiveSafeInteger(libraries.userLibraryID);
  if (userID === null) {
    fail("native_api_unavailable", "Zotero user library is unavailable");
  }
  let resolved = req.libraryID ?? userID;
  if (req.libraryRef !== undefined) {
    let refID = userID;
    if (req.libraryRef !== "user") {
      const groups = z.Groups;
      if (!groups || typeof groups.getLibraryIDFromGroupID !== "function") {
        fail("native_api_unavailable", "Zotero group library API is unavailable");
      }
      const groupID = Number(req.libraryRef.slice("group/".length));
      let local: unknown;
      try {
        local = groups.getLibraryIDFromGroupID(groupID);
      } catch {
        fail("invalid_library", "Group library could not be resolved");
      }
      const localID = positiveSafeInteger(local);
      if (localID === null) {
        fail("unknown_library", "Unknown group library");
      }
      refID = localID;
    }
    if (req.libraryID !== undefined && req.libraryID !== refID) {
      fail("conflicting_library", "Conflicting libraryRef and libraryID");
    }
    resolved = refID;
  }
  if (typeof libraries.get === "function") {
    let library: any;
    try {
      library = libraries.get(resolved);
    } catch {
      fail("native_api_unavailable", "Zotero library API is unavailable");
    }
    if (!library) {
      fail("unknown_library", "Unknown library");
    }
  }
  return resolved;
}

function validateNativeConditions(
  z: any,
  conditions: SavedSearchCondition[],
): SavedSearchCondition[] {
  const defs = getConditionDefinitions(z);
  const out: SavedSearchCondition[] = [];
  for (const condition of conditions) {
    if (STRUCTURAL_CONDITIONS.has(condition.condition)) {
      fail(
        "structural_condition_not_allowed",
        "Structural conditions (joinMode, groupStart, groupEnd, resultLevel) are managed by the tool and are not accepted in conditions",
      );
    }
    let definition: any;
    try {
      definition = defs.get(condition.condition);
    } catch {
      fail("condition_validation_unavailable", "Zotero search condition registry could not be read");
    }
    if (!definition) {
      fail("condition_not_supported", "Unknown Zotero search condition");
    }
    if (definition.noLoad) {
      fail("condition_not_loadable", "This Zotero search condition cannot be loaded from saved searches");
    }
    let operatorOk = false;
    try {
      operatorOk = defs.hasOperator(condition.condition, condition.operator) === true;
    } catch {
      fail("invalid_operator", "Condition operator is not supported for this condition");
    }
    if (!operatorOk) {
      fail("invalid_operator", "Condition operator is not supported for this condition");
    }
    if (NO_VALUE_OPERATORS.has(condition.operator)) {
      if (condition.value !== "") {
        fail("invalid_condition_value", "This condition operator requires an empty value");
      }
    } else if (condition.value.trim().length === 0) {
      fail("invalid_condition_value", "Condition value cannot be empty or whitespace-only");
    }
    out.push({
      condition: condition.condition,
      operator: condition.operator,
      value: condition.value.normalize(),
    });
  }
  return out;
}

interface SearchIdentity {
  id: number;
  key: string;
  libraryID: number;
  name: string;
  deleted: boolean | null;
}

function extractIdentity(search: any): SearchIdentity {
  if (!search || (typeof search !== "object" && typeof search !== "function")) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  const idValue = safeGet(search, "id");
  const keyValue = safeGet(search, "key");
  const libraryValue = safeGet(search, "libraryID");
  const nameValue = safeGet(search, "name");
  const deletedValue = safeGet(search, "deleted");
  const id = positiveSafeInteger(idValue.ok ? idValue.value : undefined);
  const key = keyValue.ok ? keyValue.value : undefined;
  const libraryID = positiveSafeInteger(
    libraryValue.ok ? libraryValue.value : undefined,
  );
  if (
    id === null ||
    typeof key !== "string" ||
    key.length === 0 ||
    libraryID === null ||
    !nameValue.ok ||
    typeof nameValue.value !== "string"
  ) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  return {
    id,
    key: key as string,
    libraryID,
    name: nameValue.value as string,
    deleted:
      deletedValue.ok && typeof deletedValue.value === "boolean"
        ? deletedValue.value
        : null,
  };
}

function requireMethod(target: any, method: string): void {
  if (!target || typeof target[method] !== "function") {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
}

async function loadSearchData(search: any): Promise<void> {
  try {
    if (typeof search.loadAllData === "function") {
      await search.loadAllData();
      return;
    }
    if (typeof search.loadDataType === "function") {
      await search.loadDataType("conditions");
      return;
    }
  } catch {
    fail("saved_search_read_failed", "Saved search data could not be loaded");
  }
  fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
}

interface RawConditionRow {
  condition: string;
  mode: string | null;
  operator: string;
  value: string;
}

function readRawConditions(search: any): RawConditionRow[] {
  requireMethod(search, "getConditions");
  let raw: any;
  try {
    raw = search.getConditions();
  } catch {
    fail("saved_search_read_failed", "Saved search conditions could not be read");
  }
  if (!isNativeObject(raw)) {
    fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
  }
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(raw);
  } catch {
    fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
  }
  const keys = rawKeys.sort((a, b) => {
    const na = /^\d+$/.test(a) ? Number(a) : NaN;
    const nb = /^\d+$/.test(b) ? Number(b) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return 0;
  });
  const rows: RawConditionRow[] = [];
  for (const key of keys) {
    let entry: any;
    try {
      entry = raw[key];
    } catch {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    if (!isNativeObject(entry)) {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    let entryCondition: any;
    let entryOperator: any;
    let entryValue: any;
    let entryMode: any;
    try {
      entryCondition = entry.condition;
      entryOperator = entry.operator;
      entryValue = entry.value;
      entryMode = entry.mode;
    } catch {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    if (typeof entryCondition !== "string" || entryCondition.length === 0) {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    if (typeof entryOperator !== "string") {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    let value = "";
    if (entryValue === null || entryValue === undefined) {
      value = "";
    } else if (typeof entryValue === "string") {
      value = entryValue;
    } else {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    let mode: string | null = null;
    if (
      entryMode === false ||
      entryMode === null ||
      entryMode === undefined ||
      entryMode === ""
    ) {
      mode = null;
    } else if (typeof entryMode === "string") {
      mode = entryMode;
    } else {
      fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
    }
    rows.push({
      condition: entryCondition,
      mode,
      operator: entryOperator,
      value,
    });
  }
  return rows;
}

async function readSearchState(
  z: any,
  search: any,
  libraryID: number,
  strictDefinitions: boolean,
): Promise<SavedSearchState> {
  const identity = extractIdentity(search);
  if (identity.libraryID !== libraryID) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  if (
    typeof search.loadAllData !== "function" &&
    typeof search.loadDataType !== "function"
  ) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  await loadSearchData(search);
  // Read identity again after loading: an independent read-back must observe
  // the loaded native state rather than a pre-load cached view.
  const loadedIdentity = extractIdentity(search);
  if (
    loadedIdentity.id !== identity.id ||
    loadedIdentity.key !== identity.key ||
    loadedIdentity.libraryID !== identity.libraryID
  ) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  identity.name = loadedIdentity.name;
  identity.deleted = loadedIdentity.deleted;
  const rows = readRawConditions(search);
  let joinMode: SavedSearchJoinMode = "all";
  let joinMarkerCount = 0;
  const conditions: SavedSearchCondition[] = [];
  for (const row of rows) {
    if (row.condition === "joinMode") {
      joinMarkerCount += 1;
      if (strictDefinitions && (joinMarkerCount > 1 || row.mode !== null)) {
        fail("unsupported_saved_search_structure", "Saved search structure is not supported for update");
      }
      if (row.operator !== "all" && row.operator !== "any") {
        if (strictDefinitions) {
          fail("unsupported_saved_search_structure", "Saved search structure is not supported for update");
        }
        fail("native_api_shape_unexpected", "Zotero saved search conditions had an unexpected shape");
      }
      if (row.operator === "any") joinMode = "any";
      continue;
    }
    if (strictDefinitions) {
      if (row.mode !== null || STRUCTURAL_CONDITIONS.has(row.condition)) {
        fail("unsupported_saved_search_structure", "Saved search structure is not supported for update");
      }
      const defs = getConditionDefinitions(z);
      let definition: any;
      try {
        definition = defs.get(row.condition);
      } catch {
        fail("unsupported_saved_search_structure", "Saved search structure is not supported for update");
      }
      if (!definition || definition.noLoad) {
        fail("unsupported_saved_search_structure", "Saved search structure is not supported for update");
      }
      let operatorOk = false;
      try {
        operatorOk = defs.hasOperator(row.condition, row.operator) === true;
      } catch {
        operatorOk = false;
      }
      if (!operatorOk) {
        fail("unsupported_saved_search_structure", "Saved search structure is not supported for update");
      }
    }
    conditions.push({
      condition: row.condition,
      operator: row.operator,
      value: row.value,
    });
  }
  return {
    id: identity.id,
    key: identity.key,
    libraryID: identity.libraryID,
    name: identity.name,
    deleted: identity.deleted,
    joinMode,
    conditions,
  };
}

function deletedValue(search: any): boolean | null {
  const read = safeGet(search, "deleted");
  return read.ok && typeof read.value === "boolean" ? read.value : null;
}

async function locateSearch(
  z: any,
  searches: any,
  libraryID: number,
  req: ParsedSavedSearchWriteRequest,
): Promise<{ search: any; identity: SearchIdentity }> {
  let search: any;
  if (req.savedSearchID !== undefined) {
    try {
      search = await searches.getAsync(req.savedSearchID);
    } catch {
      fail("saved_search_lookup_failed", "Saved search lookup failed");
    }
    if (!search) {
      if (req.savedSearchKey !== undefined) {
        let byKey: any = false;
        try {
          byKey = await searches.getByLibraryAndKeyAsync(
            libraryID,
            req.savedSearchKey,
          );
        } catch {
          fail("saved_search_lookup_failed", "Saved search lookup failed");
        }
        if (byKey) {
          fail(
            "conflicting_identifiers",
            "savedSearchKey and savedSearchID do not identify the same saved search",
          );
        }
      }
      fail("saved_search_not_found", "Saved search not found in selected library");
    }
    const identity = extractIdentity(search);
    if (identity.id !== req.savedSearchID) {
      fail("native_api_shape_unexpected", "Saved search lookup returned a mismatched identity");
    }
    if (identity.libraryID !== libraryID) {
      fail("saved_search_not_found", "Saved search not found in selected library");
    }
    if (
      req.savedSearchKey !== undefined &&
      identity.key !== req.savedSearchKey
    ) {
      fail(
        "conflicting_identifiers",
        "savedSearchKey and savedSearchID do not identify the same saved search",
      );
    }
    return { search, identity };
  }
  try {
    search = await searches.getByLibraryAndKeyAsync(
      libraryID,
      req.savedSearchKey,
    );
  } catch {
    fail("saved_search_lookup_failed", "Saved search lookup failed");
  }
  if (!search) {
    fail("saved_search_not_found", "Saved search not found in selected library");
  }
  const identity = extractIdentity(search);
  if (identity.libraryID !== libraryID) {
    fail("saved_search_not_found", "Saved search not found in selected library");
  }
  if (identity.key !== req.savedSearchKey) {
    fail("native_api_shape_unexpected", "Saved search lookup returned a mismatched identity");
  }
  return { search, identity };
}

async function removeAllConditions(search: any): Promise<void> {
  requireMethod(search, "getConditions");
  requireMethod(search, "removeCondition");
  let guard = 0;
  while (true) {
    let raw: any;
    try {
      raw = search.getConditions();
    } catch {
      fail("write_failed", "Native saved search condition replacement failed");
    }
    if (!isNativeObject(raw)) {
      fail("write_failed", "Native saved search condition replacement failed");
    }
    let keys: string[];
    try {
      keys = Object.keys(raw);
    } catch {
      fail("write_failed", "Native saved search condition replacement failed");
    }
    if (keys.length === 0) break;
    guard += 1;
    if (guard > MAX_SAVED_SEARCH_CONDITIONS + 8) {
      fail("write_failed", "Native saved search condition replacement failed");
    }
    const key = keys[0];
    const id = /^\d+$/.test(key) ? Number(key) : key;
    try {
      search.removeCondition(id);
    } catch {
      fail("write_failed", "Native saved search condition replacement failed");
    }
  }
}

async function replaceNativeConditions(
  search: any,
  joinMode: SavedSearchJoinMode,
  conditions: SavedSearchCondition[],
): Promise<void> {
  requireMethod(search, "addCondition");
  requireMethod(search, "removeCondition");
  await removeAllConditions(search);
  try {
    if (joinMode === "any") {
      search.addCondition("joinMode", "any", "");
    }
    for (const condition of conditions) {
      search.addCondition(
        condition.condition,
        condition.operator,
        condition.value,
      );
    }
  } catch {
    fail("write_failed", "Native saved search condition replacement failed");
  }
}

interface ReadbackResult {
  status: "ok" | "absent" | "invalid";
  search?: any;
  state?: SavedSearchState;
}

async function fetchStateForReadback(
  z: any,
  searches: any,
  libraryID: number,
  id: number,
  key: string,
  strictDefinitions: boolean,
): Promise<ReadbackResult> {
  let search: any;
  try {
    search = await searches.getAsync(id);
  } catch {
    return { status: "invalid" };
  }
  if (!search) return { status: "absent" };
  let identity: SearchIdentity;
  try {
    identity = extractIdentity(search);
  } catch {
    return { status: "invalid" };
  }
  if (
    identity.id !== id ||
    identity.key !== key ||
    identity.libraryID !== libraryID
  ) {
    return { status: "invalid" };
  }
  try {
    const state = await readSearchState(
      z,
      search,
      libraryID,
      strictDefinitions,
    );
    return { status: "ok", search, state };
  } catch {
    return { status: "invalid" };
  }
}

function conditionsEqual(
  left: SavedSearchCondition[],
  right: SavedSearchCondition[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (
      left[i].condition !== right[i].condition ||
      left[i].operator !== right[i].operator ||
      left[i].value !== right[i].value
    ) {
      return false;
    }
  }
  return true;
}

function stateMatches(
  actual: SavedSearchState | undefined,
  expected: SavedSearchState | { name: string; joinMode: SavedSearchJoinMode; conditions: SavedSearchCondition[]; deleted?: boolean | null },
  checkDeleted = true,
): boolean {
  if (!actual) return false;
  if (actual.name !== expected.name) return false;
  if (actual.joinMode !== expected.joinMode) return false;
  if (!conditionsEqual(actual.conditions, expected.conditions)) return false;
  if (checkDeleted && expected.deleted !== undefined && actual.deleted !== expected.deleted) {
    return false;
  }
  return true;
}

async function attemptRestoreBefore(
  z: any,
  searches: any,
  target: any,
  identity: SearchIdentity,
  before: SavedSearchState,
  options: {
    replaceConditions: boolean;
    restoreDeleted: boolean;
    strictReadback: boolean;
  },
): Promise<boolean> {
  try {
    requireMethod(target, "saveTx");
    if (options.replaceConditions) {
      target.name = before.name;
      await replaceNativeConditions(target, before.joinMode, before.conditions);
    } else if (typeof options.restoreDeleted === "boolean") {
      // Even a flag-only restore keeps the recorded name in memory.
      target.name = before.name;
    }
    if (options.restoreDeleted && typeof before.deleted === "boolean") {
      try {
        target.deleted = before.deleted;
      } catch {
        return false;
      }
    }
    await target.saveTx();
  } catch {
    return false;
  }
  const rb = await fetchStateForReadback(
    z,
    searches,
    before.libraryID,
    identity.id,
    identity.key,
    options.strictReadback,
  );
  if (rb.status !== "ok") return false;
  return stateMatches(rb.state, before, true);
}

async function restoreBeforeInMemory(
  target: any,
  before: SavedSearchState,
  options: { replaceConditions: boolean; restoreDeleted: boolean },
): Promise<void> {
  try {
    if (options.replaceConditions) {
      target.name = before.name;
      await replaceNativeConditions(target, before.joinMode, before.conditions);
    }
    if (options.restoreDeleted && typeof before.deleted === "boolean") {
      try {
        target.deleted = before.deleted;
      } catch {
        // Best-effort cache reconciliation; the persisted read-back is authoritative.
      }
    }
  } catch {
    // Best-effort cache reconciliation; the persisted read-back is authoritative.
  }
}

function summaryOf(state: SavedSearchState): Json {
  return {
    id: state.id,
    key: state.key,
    libraryID: state.libraryID,
    name: state.name,
    deleted: state.deleted,
    joinMode: state.joinMode,
    conditionCount: state.conditions.length,
    conditions: state.conditions.map((c) => ({ ...c })),
  };
}

function publicState(state: SavedSearchState | null): Json | null {
  if (!state) return null;
  return {
    id: state.id,
    key: state.key,
    libraryID: state.libraryID,
    name: state.name,
    deleted: state.deleted,
    joinMode: state.joinMode,
    conditions: state.conditions.map((c) => ({ ...c })),
  };
}

function changedFlags(
  before: SavedSearchState | null,
  after: SavedSearchState | null,
): Json {
  if (!before || !after) {
    return { name: false, joinMode: false, conditions: false, deleted: false };
  }
  return {
    name: before.name !== after.name,
    joinMode: before.joinMode !== after.joinMode,
    conditions: !conditionsEqual(before.conditions, after.conditions),
    deleted: before.deleted !== after.deleted,
  };
}

function verificationFlags(state: SavedSearchState | null): Json {
  if (!state) return { readback: true, absent: true };
  return {
    readback: true,
    name: true,
    joinMode: true,
    conditions: true,
    deleted: true,
  };
}

async function executeCreate(
  z: any,
  searches: any,
  req: ParsedSavedSearchWriteRequest,
): Promise<Json> {
  if (typeof z.Search !== "function") {
    fail("native_api_unavailable", "Zotero saved search constructor is unavailable");
  }
  const libraryID = resolveLibraryID(z, req);
  const joinMode = req.joinMode ?? "all";
  const conditions = validateNativeConditions(z, req.conditions as SavedSearchCondition[]);
  let search: any;
  try {
    search = new z.Search();
  } catch {
    fail("native_api_unavailable", "Zotero saved search constructor is unavailable");
  }
  if (!search || (typeof search !== "object" && typeof search !== "function")) {
    fail("native_api_unavailable", "Zotero saved search constructor is unavailable");
  }
  requireMethod(search, "addCondition");
  requireMethod(search, "removeCondition");
  requireMethod(search, "getConditions");
  requireMethod(search, "saveTx");
  try {
    search.libraryID = libraryID;
  } catch {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  try {
    search.name = req.name as string;
    await replaceNativeConditions(search, joinMode, conditions);
  } catch (error) {
    if (isSavedSearchWriteError(error)) throw error;
    fail("write_failed", "Native saved search creation failed; no saved search was created");
  }
  try {
    await search.saveTx();
  } catch {
    // Native saveTx is transactional; if a defective native/mock layer still
    // persisted the new object before throwing, remove that unverified object.
    let cleanedUp = false;
    const idRead = safeGet(search, "id");
    const keyRead = safeGet(search, "key");
    const newID = positiveSafeInteger(idRead.ok ? idRead.value : undefined);
    const newKey = keyRead.ok ? keyRead.value : undefined;
    if (newID !== null && typeof newKey === "string" && newKey) {
      const rb = await fetchStateForReadback(
        z,
        searches,
        libraryID,
        newID,
        newKey,
        true,
      );
      if (rb.status === "ok") {
        try {
          if (typeof search.eraseTx === "function") await search.eraseTx();
        } catch {
          cleanedUp = false;
        }
        const check = await fetchStateForReadback(
          z,
          searches,
          libraryID,
          newID,
          newKey,
          true,
        );
        cleanedUp = check.status === "absent";
      }
    }
    fail(
      "write_failed",
      cleanedUp
        ? "Native saved search creation failed; the partially created saved search was removed."
        : "Native saved search creation failed; no saved search is claimed as created.",
      { recovered: false, cleanedUp },
    );
  }
  const savedIdentity = extractIdentity(search);
  const expected = {
    name: req.name as string,
    joinMode,
    conditions,
    deleted: false,
  };
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    savedIdentity.id,
    savedIdentity.key,
    true,
  );
  if (rb.status === "ok" && stateMatches(rb.state, expected, true)) {
    const after = rb.state as SavedSearchState;
    return {
      version: SAVED_SEARCH_WRITE_VERSION,
      success: true,
      action: "create",
      readOnly: false,
      executed: true,
      libraryID,
      mode: "create",
      created: true,
      savedSearch: summaryOf(after),
      before: null,
      after: publicState(after),
      changed: changedFlags(null, after),
      verified: verificationFlags(after),
      recoverable: true,
      restore: null,
    };
  }
  // Cleanup the unverified new object when possible and never claim success.
  let cleanedUp = false;
  try {
    if (typeof search.eraseTx === "function") {
      await search.eraseTx();
    } else if (rb.search && typeof rb.search.eraseTx === "function") {
      await rb.search.eraseTx();
    } else if (typeof search.saveTx === "function") {
      search.deleted = true;
      await search.saveTx();
    }
  } catch {
    cleanedUp = false;
  }
  const check = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    savedIdentity.id,
    savedIdentity.key,
    true,
  );
  cleanedUp = check.status === "absent";
  fail(
    "readback_mismatch",
    cleanedUp
      ? "Saved search could not be verified after creation; the unverified object was removed."
      : "Saved search could not be verified after creation; cleanup could not be confirmed.",
    { recovered: false, cleanedUp },
  );
}

async function reconcileUpdateFailure(
  z: any,
  searches: any,
  libraryID: number,
  target: any,
  identity: SearchIdentity,
  before: SavedSearchState,
): Promise<boolean> {
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    identity.id,
    identity.key,
    true,
  );
  if (rb.status === "ok" && stateMatches(rb.state, before, true)) {
    return true;
  }
  if (rb.status === "absent") return false;
  return await attemptRestoreBefore(z, searches, target, identity, before, {
    replaceConditions: true,
    restoreDeleted: true,
    strictReadback: true,
  });
}

async function executeUpdate(
  z: any,
  searches: any,
  req: ParsedSavedSearchWriteRequest,
): Promise<Json> {
  const libraryID = resolveLibraryID(z, req);
  const newConditions =
    req.conditions !== undefined
      ? validateNativeConditions(z, req.conditions)
      : undefined;
  // Existing structure validation always needs the native condition registry.
  getConditionDefinitions(z);
  const { search, identity } = await locateSearch(
    z,
    searches,
    libraryID,
    req,
  );
  if (identity.deleted === null) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  if (identity.deleted === true) {
    fail(
      "saved_search_is_deleted",
      "Saved search is in the trash. Restore it with action restore before updating it.",
    );
  }
  requireMethod(search, "getConditions");
  requireMethod(search, "removeCondition");
  requireMethod(search, "addCondition");
  requireMethod(search, "saveTx");
  const before = await readSearchState(z, search, libraryID, true);
  if (before.deleted !== false) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  const desired: {
    name: string;
    joinMode: SavedSearchJoinMode;
    conditions: SavedSearchCondition[];
    deleted: boolean;
  } = {
    name: req.name ?? before.name,
    joinMode: req.joinMode ?? before.joinMode,
    conditions: newConditions ?? before.conditions,
    deleted: false,
  };
  const rebuildConditions =
    req.conditions !== undefined || req.joinMode !== undefined;
  try {
    search.name = desired.name;
    if (rebuildConditions) {
      await replaceNativeConditions(search, desired.joinMode, desired.conditions);
    }
    await search.saveTx();
  } catch (error) {
    if (isSavedSearchWriteError(error) && error.code !== "write_failed") {
      throw error;
    }
    await restoreBeforeInMemory(search, before, {
      replaceConditions: true,
      restoreDeleted: true,
    });
    const recovered = await reconcileUpdateFailure(
      z,
      searches,
      libraryID,
      search,
      identity,
      before,
    );
    fail(
      "write_failed",
      recovered
        ? "Native saved search update failed; the previous state was confirmed."
        : "Native saved search update failed; the previous state could not be confirmed as restored.",
      { recovered },
    );
  }
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    identity.id,
    identity.key,
    true,
  );
  if (rb.status === "ok" && stateMatches(rb.state, desired, true)) {
    const after = rb.state as SavedSearchState;
    return {
      version: SAVED_SEARCH_WRITE_VERSION,
      success: true,
      action: "update",
      readOnly: false,
      executed: true,
      libraryID,
      mode: "update",
      updated: true,
      savedSearch: summaryOf(after),
      before: publicState(before),
      after: publicState(after),
      changed: changedFlags(before, after),
      verified: verificationFlags(after),
      recoverable: true,
      restore: null,
    };
  }
  const recovered = await attemptRestoreBefore(
    z,
    searches,
    search,
    identity,
    before,
    {
      replaceConditions: true,
      restoreDeleted: true,
      strictReadback: true,
    },
  );
  fail(
    "readback_mismatch",
    recovered
      ? "Saved search could not be verified after updating; the previous state was restored."
      : "Saved search could not be verified after updating; the previous state could not be confirmed as restored.",
    { recovered },
  );
}

async function reconcileDeleteFailure(
  z: any,
  searches: any,
  libraryID: number,
  target: any,
  identity: SearchIdentity,
  before: SavedSearchState,
): Promise<boolean> {
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    identity.id,
    identity.key,
    false,
  );
  if (
    rb.status === "ok" &&
    rb.state &&
    rb.state.deleted === before.deleted &&
    stateMatches(rb.state, before, false)
  ) {
    return true;
  }
  if (rb.status === "absent") return false;
  return await attemptRestoreBefore(z, searches, target, identity, before, {
    replaceConditions: false,
    restoreDeleted: true,
    strictReadback: false,
  });
}

async function executeDelete(
  z: any,
  searches: any,
  req: ParsedSavedSearchWriteRequest,
): Promise<Json> {
  const libraryID = resolveLibraryID(z, req);
  const { search, identity } = await locateSearch(
    z,
    searches,
    libraryID,
    req,
  );
  const permanent = req.permanent === true;
  if (permanent) {
    if (typeof search.eraseTx !== "function") {
      fail(
        "permanent_delete_unsupported",
        "Refusing to permanently delete saved search: this Zotero version cannot erase saved searches. Nothing was deleted.",
      );
    }
    const before = await readSearchState(z, search, libraryID, false);
    try {
      await search.eraseTx();
    } catch {
      fail(
        "write_failed",
        "Native saved search permanent deletion failed; the saved search was not confirmed as deleted.",
        { recovered: false, erased: false },
      );
    }
    const rb = await fetchStateForReadback(
      z,
      searches,
      libraryID,
      identity.id,
      identity.key,
      false,
    );
    if (rb.status !== "absent") {
      fail(
        "readback_mismatch",
        "Saved search permanent deletion could not be verified; the saved search may still exist.",
        { recovered: false, erased: false },
      );
    }
    return {
      version: SAVED_SEARCH_WRITE_VERSION,
      success: true,
      action: "delete",
      readOnly: false,
      executed: true,
      libraryID,
      mode: "permanent",
      movedToTrash: false,
      permanentlyDeleted: true,
      recoverable: false,
      savedSearch: null,
      before: publicState(before),
      after: null,
      changed: {
        name: false,
        joinMode: false,
        conditions: false,
        deleted: true,
      },
      verified: { readback: true, absent: true },
      restore: null,
    };
  }

  const currentDeleted = deletedValue(search);
  if (currentDeleted === null) {
    fail(
      "recoverable_delete_unsupported",
      "Refusing to delete saved search: this Zotero version cannot move saved searches to the trash, so deletion could not be undone. Nothing was deleted. Use permanent: true only if irreversible deletion is intended.",
    );
  }
  if (currentDeleted === true) {
    fail(
      "already_in_trash",
      'Saved search is already in the trash. Use write_saved_search { action: "restore", savedSearchKey } to restore it, or delete with permanent: true to erase it irreversibly.',
    );
  }
  requireMethod(search, "saveTx");
  requireMethod(search, "getConditions");
  const before = await readSearchState(z, search, libraryID, false);
  if (before.deleted !== false) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  try {
    search.deleted = true;
    await search.saveTx();
  } catch {
    await restoreBeforeInMemory(search, before, {
      replaceConditions: false,
      restoreDeleted: true,
    });
    const recovered = await reconcileDeleteFailure(
      z,
      searches,
      libraryID,
      search,
      identity,
      before,
    );
    fail(
      "write_failed",
      recovered
        ? "Native saved search move to trash failed; the previous state was confirmed."
        : "Native saved search move to trash failed; the previous state could not be confirmed as restored.",
      { recovered },
    );
  }
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    identity.id,
    identity.key,
    false,
  );
  if (
    rb.status === "ok" &&
    rb.state &&
    rb.state.deleted === true &&
    stateMatches(rb.state, before, false)
  ) {
    const after = rb.state;
    return {
      version: SAVED_SEARCH_WRITE_VERSION,
      success: true,
      action: "delete",
      readOnly: false,
      executed: true,
      libraryID,
      mode: "trash",
      movedToTrash: true,
      permanentlyDeleted: false,
      recoverable: true,
      savedSearch: summaryOf(after),
      before: publicState(before),
      after: publicState(after),
      changed: {
        name: false,
        joinMode: false,
        conditions: false,
        deleted: true,
      },
      verified: verificationFlags(after),
      restore: {
        tool: "write_saved_search",
        arguments: { action: "restore", savedSearchKey: identity.key },
        hint: "Restores only this saved search from the trash; its name and conditions are preserved.",
      },
    };
  }
  const recovered = await attemptRestoreBefore(
    z,
    searches,
    search,
    identity,
    before,
    {
      replaceConditions: false,
      restoreDeleted: true,
      strictReadback: false,
    },
  );
  fail(
    "readback_mismatch",
    recovered
      ? "Saved search could not be verified after moving to trash; the previous state was restored."
      : "Saved search could not be verified after moving to trash; the previous state could not be confirmed as restored.",
    { recovered },
  );
}

async function reconcileRestoreFailure(
  z: any,
  searches: any,
  libraryID: number,
  target: any,
  identity: SearchIdentity,
  before: SavedSearchState,
): Promise<boolean> {
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    identity.id,
    identity.key,
    false,
  );
  if (
    rb.status === "ok" &&
    rb.state &&
    rb.state.deleted === before.deleted &&
    stateMatches(rb.state, before, false)
  ) {
    return true;
  }
  if (rb.status === "absent") return false;
  return await attemptRestoreBefore(z, searches, target, identity, before, {
    replaceConditions: false,
    restoreDeleted: true,
    strictReadback: false,
  });
}

async function executeRestore(
  z: any,
  searches: any,
  req: ParsedSavedSearchWriteRequest,
): Promise<Json> {
  const libraryID = resolveLibraryID(z, req);
  const { search, identity } = await locateSearch(
    z,
    searches,
    libraryID,
    req,
  );
  const currentDeleted = deletedValue(search);
  if (currentDeleted === null) {
    fail(
      "recoverable_delete_unsupported",
      "Refusing to restore saved search: this Zotero version cannot track trashed saved searches.",
    );
  }
  if (currentDeleted === false) {
    fail(
      "not_in_trash",
      "Saved search is not in the trash, so there is nothing to restore.",
    );
  }
  requireMethod(search, "saveTx");
  requireMethod(search, "getConditions");
  const before = await readSearchState(z, search, libraryID, false);
  if (before.deleted !== true) {
    fail("native_api_shape_unexpected", "Zotero saved search API returned an unexpected shape");
  }
  try {
    search.deleted = false;
    await search.saveTx();
  } catch {
    await restoreBeforeInMemory(search, before, {
      replaceConditions: false,
      restoreDeleted: true,
    });
    const recovered = await reconcileRestoreFailure(
      z,
      searches,
      libraryID,
      search,
      identity,
      before,
    );
    fail(
      "write_failed",
      recovered
        ? "Native saved search restore failed; the previous state was confirmed."
        : "Native saved search restore failed; the previous state could not be confirmed as restored.",
      { recovered },
    );
  }
  const rb = await fetchStateForReadback(
    z,
    searches,
    libraryID,
    identity.id,
    identity.key,
    false,
  );
  if (
    rb.status === "ok" &&
    rb.state &&
    rb.state.deleted === false &&
    stateMatches(rb.state, before, false)
  ) {
    const after = rb.state;
    return {
      version: SAVED_SEARCH_WRITE_VERSION,
      success: true,
      action: "restore",
      readOnly: false,
      executed: true,
      libraryID,
      mode: "restore",
      restored: true,
      inTrash: false,
      savedSearch: summaryOf(after),
      before: publicState(before),
      after: publicState(after),
      changed: {
        name: false,
        joinMode: false,
        conditions: false,
        deleted: true,
      },
      verified: verificationFlags(after),
      recoverable: true,
      restore: null,
    };
  }
  const recovered = await attemptRestoreBefore(
    z,
    searches,
    search,
    identity,
    before,
    {
      replaceConditions: false,
      restoreDeleted: true,
      strictReadback: false,
    },
  );
  fail(
    "readback_mismatch",
    recovered
      ? "Saved search could not be verified after restoring; the previous state was restored."
      : "Saved search could not be verified after restoring; the previous state could not be confirmed as restored.",
    { recovered },
  );
}

export async function executeSavedSearchWrite(
  req: ParsedSavedSearchWriteRequest,
): Promise<Json> {
  const z = getZotero();
  const searches = getSearches(z);
  switch (req.action) {
    case "create":
      return await executeCreate(z, searches, req);
    case "update":
      return await executeUpdate(z, searches, req);
    case "delete":
      return await executeDelete(z, searches, req);
    case "restore":
      return await executeRestore(z, searches, req);
    default:
      fail("unknown_action", "Unknown saved search write action");
  }
}
