/**
 * Protected library_delete tool (M10): recoverable item/collection/saved
 * search trash and restore plus recoverable duplicate-group merge.
 *
 * Only native public Zotero object APIs are used. No direct database access,
 * explicit transaction API, dynamic code evaluation or network access exists
 * in this module. Permanent erasure is intentionally not implemented.
 */
import { normalizeDoi } from "./previewImport";

type Json = Record<string, any>;

export interface LibraryDeleteErrorDetails {
  [key: string]: any;
}

export class LibraryDeleteError extends Error {
  readonly code: string;
  readonly details: LibraryDeleteErrorDetails;

  constructor(code: string, message: string, details: LibraryDeleteErrorDetails = {}) {
    super(message);
    this.name = "LibraryDeleteError";
    this.code = code;
    this.details = details;
  }
}

export function isLibraryDeleteError(error: unknown): error is LibraryDeleteError {
  return error instanceof LibraryDeleteError;
}

function fail(
  code: string,
  message: string,
  details: LibraryDeleteErrorDetails = {},
): never {
  throw new LibraryDeleteError(code, message, details);
}

const PROTECTED_KEYS = new Set([
  "W95FGGAA",
  "SMDZP6N4",
  "HHA6DSPP",
  "IDJKIASV",
]);
const ALLOWLIST_FIELDS = [
  "title",
  "date",
  "abstractNote",
  "language",
  "shortTitle",
  "extra",
] as const;
const IDENTIFIER_FIELDS = ["DOI", "ISBN", "ISSN", "PMID"] as const;
const ALL_FIELDS = [...ALLOWLIST_FIELDS, ...IDENTIFIER_FIELDS];
const ALLOWLIST_SET = new Set<string>(ALLOWLIST_FIELDS);
const MAX_KEY_LENGTH = 128;
const MAX_OTHERS = 20;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const HEX32 = /^[0-9a-f]{32}$/;
const KEY_CONTROL = /[\u0000-\u001f\u007f]/;
const REQUEST_KEYS = new Set([
  "action",
  "targetType",
  "libraryID",
  "libraryRef",
  "itemKey",
  "collectionKey",
  "savedSearchKey",
  "savedSearchID",
  "primaryKey",
  "otherKeys",
  "fieldChoices",
  "acknowledgeWeakMatch",
  "execute",
  "expectedDigest",
]);
const LIMITATIONS = [
  "note_key_references_not_rewritten",
  "restore_does_not_move_children_back",
  "other_item_relations_not_rewritten",
  "other_outgoing_replaces_not_copied",
];
const RESTORE_HINT =
  "library_delete action=restore targetType=item itemKey=<otherKey> restores only the trash flag";

export interface ParsedLibraryDeleteRequest {
  action: "trash" | "restore" | "merge";
  targetType?: "item" | "collection" | "savedSearch";
  libraryID?: number;
  libraryRef?: string;
  itemKey?: string;
  collectionKey?: string;
  savedSearchKey?: string;
  savedSearchID?: number;
  primaryKey?: string;
  otherKeys?: string[];
  fieldChoices?: Record<string, string>;
  acknowledgeWeakMatch: boolean;
  execute: boolean;
  expectedDigest?: string;
}

function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function parseKeyValue(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_KEY_LENGTH ||
    raw.trim() !== raw ||
    KEY_CONTROL.test(raw)
  ) {
    fail("invalid_request", "A key value is malformed");
  }
  if (PROTECTED_KEYS.has(raw)) {
    fail("protected_object", "Protected historical objects cannot be changed");
  }
  return raw;
}

export function parseLibraryDeleteRequest(input: unknown): ParsedLibraryDeleteRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "library_delete expects a single strict request object");
  }
  for (const key of Object.keys(input)) {
    if (!REQUEST_KEYS.has(key)) {
      fail("invalid_request", "Request contains an unsupported property");
    }
  }
  if (!hasOwn(input, "action")) {
    fail("invalid_request", "action is required");
  }
  const action = input.action;
  if (action !== "trash" && action !== "restore" && action !== "merge") {
    fail("invalid_request", "action must be trash, restore or merge");
  }
  const req: ParsedLibraryDeleteRequest = {
    action,
    acknowledgeWeakMatch: false,
    execute: false,
  };
  if (hasOwn(input, "libraryID")) {
    const id = positiveSafeInteger(input.libraryID);
    if (id === null) {
      fail("invalid_request", "libraryID must be a positive safe integer");
    }
    req.libraryID = id;
  }
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "libraryRef must be user or group/<groupID>");
    }
    req.libraryRef = input.libraryRef;
  }
  if (action === "merge") {
    for (const forbidden of [
      "targetType",
      "itemKey",
      "collectionKey",
      "savedSearchKey",
      "savedSearchID",
    ]) {
      if (hasOwn(input, forbidden)) {
        fail("invalid_request", "merge cannot be combined with trash/restore target fields");
      }
    }
    if (!hasOwn(input, "primaryKey")) {
      fail("invalid_request", "primaryKey is required for merge");
    }
    req.primaryKey = parseKeyValue(input.primaryKey);
    if (!hasOwn(input, "otherKeys") || !Array.isArray(input.otherKeys)) {
      fail("invalid_request", "otherKeys must be a non-empty array of item keys");
    }
    const otherKeys = input.otherKeys;
    if (otherKeys.length < 1 || otherKeys.length > MAX_OTHERS) {
      fail("invalid_request", "otherKeys must contain 1 to 20 item keys");
    }
    const seen = new Set<string>([req.primaryKey]);
    const parsedOthers: string[] = [];
    for (const raw of otherKeys) {
      const key = parseKeyValue(raw);
      if (seen.has(key)) {
        fail("invalid_request", "otherKeys must be unique and must not contain primaryKey");
      }
      seen.add(key);
      parsedOthers.push(key);
    }
    req.otherKeys = parsedOthers;
    if (hasOwn(input, "fieldChoices")) {
      if (!isPlainObject(input.fieldChoices)) {
        fail("invalid_request", "fieldChoices must be a strict object");
      }
      const groupKeys = new Set<string>([req.primaryKey, ...parsedOthers]);
      const choices: Record<string, string> = {};
      const entries = Object.keys(input.fieldChoices);
      if (entries.length > ALLOWLIST_FIELDS.length) {
        fail("invalid_field_choice", "fieldChoices contains too many fields");
      }
      for (const field of entries) {
        if (!ALLOWLIST_SET.has(field)) {
          fail("invalid_field_choice", "fieldChoices contains a field outside the allowlist");
        }
        const sourceKey = input.fieldChoices[field];
        if (typeof sourceKey !== "string" || !groupKeys.has(sourceKey)) {
          fail("invalid_field_choice", "fieldChoices source must be a member of the merge group");
        }
        choices[field] = sourceKey;
      }
      req.fieldChoices = choices;
    }
    if (hasOwn(input, "acknowledgeWeakMatch")) {
      if (typeof input.acknowledgeWeakMatch !== "boolean") {
        fail("invalid_request", "acknowledgeWeakMatch must be a boolean");
      }
      req.acknowledgeWeakMatch = input.acknowledgeWeakMatch;
    }
  } else {
    for (const forbidden of ["primaryKey", "otherKeys", "fieldChoices", "acknowledgeWeakMatch"]) {
      if (hasOwn(input, forbidden)) {
        fail("invalid_request", "merge-only fields are not allowed for trash or restore");
      }
    }
    if (!hasOwn(input, "targetType")) {
      fail("invalid_request", "targetType is required for trash and restore");
    }
    const targetType = input.targetType;
    if (
      targetType !== "item" &&
      targetType !== "collection" &&
      targetType !== "savedSearch"
    ) {
      fail("invalid_request", "targetType must be item, collection or savedSearch");
    }
    req.targetType = targetType;
    if (targetType === "item") {
      for (const forbidden of ["collectionKey", "savedSearchKey", "savedSearchID"]) {
        if (hasOwn(input, forbidden)) {
          fail("invalid_request", "item targets accept only itemKey");
        }
      }
      if (!hasOwn(input, "itemKey")) {
        fail("invalid_request", "itemKey is required for item targets");
      }
      req.itemKey = parseKeyValue(input.itemKey);
    } else if (targetType === "collection") {
      for (const forbidden of ["itemKey", "savedSearchKey", "savedSearchID"]) {
        if (hasOwn(input, forbidden)) {
          fail("invalid_request", "collection targets accept only collectionKey");
        }
      }
      if (!hasOwn(input, "collectionKey")) {
        fail("invalid_request", "collectionKey is required for collection targets");
      }
      req.collectionKey = parseKeyValue(input.collectionKey);
    } else {
      for (const forbidden of ["itemKey", "collectionKey"]) {
        if (hasOwn(input, forbidden)) {
          fail("invalid_request", "savedSearch targets accept only savedSearchKey and savedSearchID");
        }
      }
      if (!hasOwn(input, "savedSearchKey") && !hasOwn(input, "savedSearchID")) {
        fail("invalid_request", "savedSearchKey or savedSearchID is required");
      }
      if (hasOwn(input, "savedSearchKey")) {
        req.savedSearchKey = parseKeyValue(input.savedSearchKey);
      }
      if (hasOwn(input, "savedSearchID")) {
        const id = positiveSafeInteger(input.savedSearchID);
        if (id === null) {
          fail("invalid_request", "savedSearchID must be a positive safe integer");
        }
        req.savedSearchID = id;
      }
    }
  }
  if (hasOwn(input, "execute")) {
    if (typeof input.execute !== "boolean") {
      fail("invalid_request", "execute must be a boolean");
    }
    req.execute = input.execute;
  }
  if (hasOwn(input, "expectedDigest")) {
    if (typeof input.expectedDigest !== "string" || !HEX32.test(input.expectedDigest)) {
      fail("invalid_request", "expectedDigest must be a 32-character lowercase hexadecimal digest");
    }
    req.expectedDigest = input.expectedDigest;
  }
  if (!req.execute && req.expectedDigest !== undefined) {
    fail("invalid_request", "expectedDigest is only valid when execute is true");
  }
  if (req.execute && req.expectedDigest === undefined) {
    fail("preview_required", "execute requires expectedDigest from a fresh preview");
  }
  return req;
}

// ---------------------------------------------------------------------------
// Deterministic 128-bit digests
// ---------------------------------------------------------------------------

function cyrb128Text(input: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function sortUTF16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const key of Object.keys(value).sort(sortUTF16)) {
      out[key] = stableValue(value[key]);
    }
    return out;
  }
  return value;
}

function buildDigest(payload: any): string {
  return cyrb128Text(JSON.stringify(stableValue(payload)));
}

function valueDigest(value: string): string {
  return cyrb128Text(value);
}

// ---------------------------------------------------------------------------
// Native helpers
// ---------------------------------------------------------------------------

function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Zotero API is unavailable");
  }
  return z;
}

function safeGet(object: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: object?.[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function requireObject(target: any, property: string): any {
  let value: any;
  try {
    value = target?.[property];
  } catch {
    value = undefined;
  }
  if (!isCallableObject(value)) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return value;
}

function requireFunction(target: any, method: string): any {
  let value: any;
  try {
    value = target?.[method];
  } catch {
    value = undefined;
  }
  if (typeof value !== "function") {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return value;
}

async function requireLoaded(object: any): Promise<void> {
  const fn = requireFunction(object, "loadAllData");
  try {
    await fn.call(object);
  } catch {
    fail("native_api_shape_unexpected", "Native object data could not be loaded");
  }
}

interface LibraryContext {
  libraryID: number;
  library: any;
}

function resolveLibraryContext(
  z: any,
  req: ParsedLibraryDeleteRequest,
): LibraryContext {
  const libraries = requireObject(z, "Libraries");
  requireFunction(libraries, "get");
  const userRead = safeGet(libraries, "userLibraryID");
  const userID = userRead.ok ? positiveSafeInteger(userRead.value) : null;
  if (userID === null) {
    fail("native_api_unavailable", "Zotero user library is unavailable");
  }
  let resolved = req.libraryID ?? userID;
  if (req.libraryRef !== undefined) {
    let refID = userID;
    if (req.libraryRef !== "user") {
      const groups = requireObject(z, "Groups");
      requireFunction(groups, "getLibraryIDFromGroupID");
      const groupID = Number(req.libraryRef.slice("group/".length));
      let local: unknown;
      try {
        local = groups.getLibraryIDFromGroupID(groupID);
      } catch {
        fail("unknown_library", "Group library could not be resolved");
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
  let library: any;
  try {
    library = libraries.get(resolved);
  } catch {
    fail("native_api_unavailable", "Zotero library API is unavailable");
  }
  if (!library) {
    fail("unknown_library", "Unknown library");
  }
  const identity = safeGet(library, "libraryID");
  if (identity.ok && identity.value !== undefined && identity.value !== resolved) {
    fail("native_api_shape_unexpected", "Selected library identity did not match");
  }
  const editableRead = safeGet(library, "editable");
  if (!editableRead.ok || typeof editableRead.value !== "boolean") {
    fail("library_permission_unknown", "Library permissions could not be determined");
  }
  if (editableRead.value !== true) {
    fail("library_not_editable", "Selected library is not editable");
  }
  const trashRead = safeGet(library, "hasTrash");
  if (!trashRead.ok || trashRead.value !== true) {
    fail("trash_unavailable", "Selected library does not provide a recoverable trash");
  }
  return { libraryID: resolved, library };
}

function readDeletedStrict(object: any): boolean {
  const read = safeGet(object, "deleted");
  if (!read.ok || typeof read.value !== "boolean") {
    fail("native_api_shape_unexpected", "Deleted state could not be determined");
  }
  return read.value;
}

function getItemsApi(z: any): any {
  return requireObject(z, "Items");
}

async function lookupItemByKey(
  z: any,
  libraryID: number,
  key: string,
  notFoundCode: string,
): Promise<any | null> {
  const items = getItemsApi(z);
  const getter = requireFunction(items, "getByLibraryAndKeyAsync");
  let item: any;
  try {
    item = await getter.call(items, libraryID, key);
  } catch {
    fail("native_api_shape_unexpected", "Item lookup failed");
  }
  if (!item) return null;
  return item;
}

async function freshItemById(z: any, id: number): Promise<any | null> {
  const items = getItemsApi(z);
  const getAsync = requireFunction(items, "getAsync");
  let item: any;
  try {
    item = await getAsync.call(items, id, { noCache: true });
  } catch {
    fail("native_api_shape_unexpected", "Fresh item read-back failed");
  }
  return item || null;
}

async function itemById(z: any, id: number, fresh: boolean): Promise<any | null> {
  const items = getItemsApi(z);
  const getAsync = requireFunction(items, "getAsync");
  let item: any;
  try {
    item = fresh
      ? await getAsync.call(items, id, { noCache: true })
      : await getAsync.call(items, id);
  } catch {
    fail("native_api_shape_unexpected", "Item lookup failed");
  }
  return item || null;
}

function itemIdentity(
  item: any,
  libraryID: number,
  expectedKey?: string,
  expectedId?: number,
): { id: number; key: string } {
  const idRead = safeGet(item, "id");
  const keyRead = safeGet(item, "key");
  const libRead = safeGet(item, "libraryID");
  const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
  if (
    id === null ||
    !keyRead.ok ||
    typeof keyRead.value !== "string" ||
    keyRead.value.length === 0 ||
    !libRead.ok ||
    typeof libRead.value !== "number"
  ) {
    fail("native_api_shape_unexpected", "Item identity had an unexpected shape");
  }
  if (libRead.value !== libraryID) {
    fail("identity_mismatch", "Item identity did not match the selected library");
  }
  if (expectedKey !== undefined && keyRead.value !== expectedKey) {
    fail("identity_mismatch", "Item identity did not match the requested key");
  }
  if (expectedId !== undefined && id !== expectedId) {
    fail("identity_mismatch", "Item identity did not match the requested identifier");
  }
  return { id, key: keyRead.value };
}

function itemIsRegular(item: any): boolean {
  const fn = requireFunction(item, "isRegularItem");
  let value: any;
  try {
    value = fn.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item type could not be determined");
  }
  if (typeof value !== "boolean") {
    fail("native_api_shape_unexpected", "Item type had an unexpected shape");
  }
  return value;
}

function itemIsKind(item: any, method: string): boolean {
  const fn = requireFunction(item, method);
  let value: any;
  try {
    value = fn.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item child type could not be determined");
  }
  if (typeof value !== "boolean") {
    fail("native_api_shape_unexpected", "Item child type had an unexpected shape");
  }
  return value;
}

function readItemTypeName(z: any, item: any): { id: number; name: string } {
  const typeIdRead = safeGet(item, "itemTypeID");
  const id = positiveSafeInteger(typeIdRead.ok ? typeIdRead.value : null);
  if (id === null) {
    fail("native_api_shape_unexpected", "Item type had an unexpected shape");
  }
  const typesApi = requireObject(z, "ItemTypes");
  const getName = requireFunction(typesApi, "getName");
  let name: any;
  try {
    name = getName.call(typesApi, id);
  } catch {
    fail("native_api_shape_unexpected", "Item type name could not be read");
  }
  if (typeof name !== "string" || name.length === 0) {
    fail("native_api_shape_unexpected", "Item type name had an unexpected shape");
  }
  return { id, name };
}

function readFieldsStrict(z: any, item: any, itemTypeID: number): {
  fieldValues: Record<string, string>;
  fieldAll: Record<string, string | null>;
  fieldsDigest: string;
} {
  const fieldsApi = requireObject(z, "ItemFields");
  const getID = requireFunction(fieldsApi, "getID");
  const isValid = requireFunction(fieldsApi, "isValidForType");
  const getField = requireFunction(item, "getField");
  const fieldValues: Record<string, string> = {};
  for (const field of ALLOWLIST_FIELDS) fieldValues[field] = "";
  const fieldAll: Record<string, string | null> = {};
  for (const field of ALL_FIELDS) {
    let fieldID: any;
    try {
      fieldID = getID.call(fieldsApi, field);
    } catch {
      fail("native_api_unavailable", "Item field schema is unavailable");
    }
    const numeric = positiveSafeInteger(fieldID);
    if (numeric === null) {
      fail("native_api_unavailable", "Item field schema is unavailable");
    }
    let valid: any;
    try {
      valid = isValid.call(fieldsApi, numeric, itemTypeID);
    } catch {
      fail("native_api_shape_unexpected", "Item field schema could not be evaluated");
    }
    if (typeof valid !== "boolean") {
      fail("native_api_shape_unexpected", "Item field schema had an unexpected shape");
    }
    if (!valid) {
      fieldAll[field] = null;
      if (ALLOWLIST_SET.has(field)) fieldValues[field] = "";
      continue;
    }
    let raw: any;
    try {
      raw = getField.call(item, field);
    } catch {
      fail("native_api_shape_unexpected", "Item field could not be read");
    }
    if (typeof raw !== "string") {
      fail("native_api_shape_unexpected", "Item field had an unexpected shape");
    }
    fieldAll[field] = raw;
    if (ALLOWLIST_SET.has(field)) fieldValues[field] = raw;
  }
  return { fieldValues, fieldAll, fieldsDigest: buildDigest(fieldAll) };
}

function readCreatorsStrict(item: any): {
  creatorsDigest: string;
  creatorCount: number;
  creators: any[];
} {
  const getCreators = requireFunction(item, "getCreators");
  let raw: any;
  try {
    raw = getCreators.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item creators could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Item creators had an unexpected shape");
  }
  const creators = raw.map((creator: any) => {
    if (!isCallableObject(creator)) {
      fail("native_api_shape_unexpected", "Item creator had an unexpected shape");
    }
    const firstName = safeGet(creator, "firstName");
    const lastName = safeGet(creator, "lastName");
    const fieldMode = safeGet(creator, "fieldMode");
    const creatorType = safeGet(creator, "creatorType");
    const creatorTypeID = safeGet(creator, "creatorTypeID");
    const name = safeGet(creator, "name");
    return {
      firstName: firstName.ok && typeof firstName.value === "string" ? firstName.value : "",
      lastName: lastName.ok && typeof lastName.value === "string" ? lastName.value : "",
      fieldMode: fieldMode.ok && typeof fieldMode.value === "number" ? fieldMode.value : 0,
      creatorType: creatorType.ok && typeof creatorType.value === "string" ? creatorType.value : "",
      creatorTypeID: creatorTypeID.ok && typeof creatorTypeID.value === "number" ? creatorTypeID.value : null,
      name: name.ok && typeof name.value === "string" ? name.value : "",
    };
  });
  return {
    creators,
    creatorCount: creators.length,
    creatorsDigest: buildDigest(creators),
  };
}

async function collectionById(z: any, id: number, fresh: boolean): Promise<any | null> {
  const collections = requireObject(z, "Collections");
  let collection: any;
  if (typeof collections.getAsync === "function") {
    try {
      collection = fresh
        ? await collections.getAsync(id, { noCache: true })
        : await collections.getAsync(id);
    } catch {
      fail("native_api_shape_unexpected", "Collection lookup failed");
    }
    return collection || null;
  }
  const getter = requireFunction(collections, "get");
  try {
    collection = getter.call(collections, id);
  } catch {
    fail("native_api_shape_unexpected", "Collection lookup failed");
  }
  return collection || null;
}

function collectionIdentity(
  collection: any,
  libraryID: number,
  expectedKey?: string,
  expectedId?: number,
): { id: number; key: string; deleted: boolean } {
  const idRead = safeGet(collection, "id");
  const keyRead = safeGet(collection, "key");
  const libRead = safeGet(collection, "libraryID");
  const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
  if (
    id === null ||
    !keyRead.ok ||
    typeof keyRead.value !== "string" ||
    keyRead.value.length === 0 ||
    !libRead.ok ||
    typeof libRead.value !== "number"
  ) {
    fail("native_api_shape_unexpected", "Collection identity had an unexpected shape");
  }
  if (libRead.value !== libraryID) {
    fail("identity_mismatch", "Collection identity did not match the selected library");
  }
  if (expectedKey !== undefined && keyRead.value !== expectedKey) {
    fail("identity_mismatch", "Collection identity did not match the requested key");
  }
  if (expectedId !== undefined && id !== expectedId) {
    fail("identity_mismatch", "Collection identity did not match the requested identifier");
  }
  return { id, key: keyRead.value, deleted: readDeletedStrict(collection) };
}

function normalizeIdArray(value: any, label: string): number[] {
  if (!Array.isArray(value)) {
    fail("native_api_shape_unexpected", `${label} had an unexpected shape`);
  }
  const ids: number[] = [];
  for (const entry of value) {
    let id: number | null = null;
    if (typeof entry === "number") {
      id = positiveSafeInteger(entry);
    } else if (isCallableObject(entry)) {
      const idRead = safeGet(entry, "id");
      id = positiveSafeInteger(idRead.ok ? idRead.value : null);
    }
    if (id === null) {
      fail("native_api_shape_unexpected", `${label} had an unexpected shape`);
    }
    if (ids.includes(id)) {
      fail("native_api_shape_unexpected", `${label} contained duplicate entries`);
    }
    ids.push(id);
  }
  return ids;
}

function tagsCanonical(tags: Array<{ tag: string; type: number }>): Array<{ tag: string; type: number }> {
  return [...tags].sort((a, b) => sortUTF16(a.tag, b.tag));
}

function readTagsStrict(item: any): {
  tags: Array<{ tag: string; type: number }>;
  tagsDigest: string;
} {
  const getTags = requireFunction(item, "getTags");
  let raw: any;
  try {
    raw = getTags.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item tags could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
  }
  const tags: Array<{ tag: string; type: number }> = [];
  for (const entry of raw) {
    if (!isCallableObject(entry)) {
      fail("native_api_shape_unexpected", "Item tag had an unexpected shape");
    }
    const tagRead = safeGet(entry, "tag");
    const typeRead = safeGet(entry, "type");
    if (!tagRead.ok || typeof tagRead.value !== "string" || !typeRead.ok) {
      fail("native_api_shape_unexpected", "Item tag had an unexpected shape");
    }
    // Native Zotero.Tags.cleanData omits the type property for manual tags
    // (type 0), so getTags() returns { tag } without a type property. Treat a
    // missing/null type as manual 0 while still rejecting any other value.
    let type: number;
    if (typeRead.value === undefined || typeRead.value === null) {
      type = 0;
    } else if (typeRead.value === 0 || typeRead.value === 1) {
      type = typeRead.value;
    } else {
      fail("native_api_shape_unexpected", "Item tag had an unexpected shape");
    }
    tags.push({ tag: tagRead.value, type });
  }
  const canonical = tagsCanonical(tags);
  return { tags: canonical, tagsDigest: buildDigest(canonical) };
}

function readRelationsStrict(item: any): {
  relations: Array<{ predicate: string; object: string }>;
  relationsDigest: string;
} {
  const getRelations = requireFunction(item, "getRelations");
  let raw: any;
  try {
    raw = getRelations.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item relations could not be read");
  }
  const relations: Array<{ predicate: string; object: string }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isCallableObject(entry)) {
        fail("native_api_shape_unexpected", "Item relation had an unexpected shape");
      }
      const predicate = safeGet(entry, "predicate");
      const object = safeGet(entry, "object");
      if (
        !predicate.ok ||
        typeof predicate.value !== "string" ||
        predicate.value.length === 0 ||
        !object.ok ||
        typeof object.value !== "string" ||
        object.value.length === 0
      ) {
        fail("native_api_shape_unexpected", "Item relation had an unexpected shape");
      }
      relations.push({ predicate: predicate.value, object: object.value });
    }
  } else if (isCallableObject(raw)) {
    for (const predicate of Object.keys(raw)) {
      if (!predicate) {
        fail("native_api_shape_unexpected", "Item relation had an unexpected shape");
      }
      const objects = raw[predicate];
      if (!Array.isArray(objects)) {
        fail("native_api_shape_unexpected", "Item relation had an unexpected shape");
      }
      for (const object of objects) {
        if (typeof object !== "string" || object.length === 0) {
          fail("native_api_shape_unexpected", "Item relation had an unexpected shape");
        }
        relations.push({ predicate, object });
      }
    }
  } else {
    fail("native_api_shape_unexpected", "Item relations had an unexpected shape");
  }
  relations.sort(
    (a, b) =>
      sortUTF16(a.predicate, b.predicate) || sortUTF16(a.object, b.object),
  );
  return { relations, relationsDigest: buildDigest(relations) };
}

interface ChildNoteRecord {
  id: number;
  key: string;
  deleted: boolean;
  contentLength: number;
  contentDigest: string;
  item: any;
}
interface AttachmentRecord {
  id: number;
  key: string;
  deleted: boolean;
  linkMode: number | null;
  contentType: string;
  annotations: AnnotationRecord[];
  item: any;
}
interface AnnotationRecord {
  id: number;
  key: string;
  attachmentKey: string;
  type: string;
  color: string;
  commentDigest: string;
  commentLength: number;
  textDigest: string;
  textLength: number;
  pageLabel: string;
}

function notePublic(rec: ChildNoteRecord): Json {
  return {
    id: rec.id,
    key: rec.key,
    deleted: rec.deleted,
    contentLength: rec.contentLength,
    contentDigest: rec.contentDigest,
  };
}
function attachmentPublic(rec: AttachmentRecord): Json {
  return {
    id: rec.id,
    key: rec.key,
    deleted: rec.deleted,
    linkMode: rec.linkMode,
    contentTypeDigest: valueDigest(rec.contentType),
    annotationCount: rec.annotations.length,
  };
}
function annotationPublic(rec: AnnotationRecord): Json {
  return {
    id: rec.id,
    key: rec.key,
    attachmentKey: rec.attachmentKey,
    type: rec.type,
    color: rec.color,
    commentDigest: rec.commentDigest,
    commentLength: rec.commentLength,
    textDigest: rec.textDigest,
    textLength: rec.textLength,
    pageLabel: rec.pageLabel,
  };
}
function readNotesDigest(records: ChildNoteRecord[]): string {
  return buildDigest([...records].sort((a, b) => a.id - b.id).map(notePublic));
}
function readAttachmentsDigest(records: AttachmentRecord[]): string {
  return buildDigest([...records].sort((a, b) => a.id - b.id).map(attachmentPublic));
}
function readAnnotationsDigest(records: AnnotationRecord[]): string {
  return buildDigest([...records].sort((a, b) => a.id - b.id).map(annotationPublic));
}

async function readAnnotationsForAttachment(
  z: any,
  attachment: any,
  attachmentKey: string,
  libraryID: number,
): Promise<AnnotationRecord[]> {
  // Native getAnnotations() throws on non-file attachments (URL attachments,
  // linkMode 3). Decide with the public native isFileAttachment() first and
  // skip getAnnotations entirely for non-file attachments.
  const isFileAttachment = requireFunction(attachment, "isFileAttachment");
  let fileAttachmentFlag: any;
  try {
    fileAttachmentFlag = isFileAttachment.call(attachment);
  } catch {
    fail("native_api_shape_unexpected", "Attachment type state could not be read");
  }
  if (typeof fileAttachmentFlag !== "boolean") {
    fail("native_api_shape_unexpected", "Attachment type state had an unexpected shape");
  }
  if (fileAttachmentFlag === false) {
    return [];
  }
  const getAnnotations = requireFunction(attachment, "getAnnotations");
  let raw: any;
  try {
    raw = getAnnotations.call(attachment, true);
  } catch {
    fail("native_api_shape_unexpected", "Attachment annotations could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Attachment annotations had an unexpected shape");
  }
  const records: AnnotationRecord[] = [];
  for (const annotation of raw) {
    if (!isCallableObject(annotation)) {
      fail("native_api_shape_unexpected", "Annotation had an unexpected shape");
    }
    await requireLoaded(annotation);
    const idRead = safeGet(annotation, "id");
    const keyRead = safeGet(annotation, "key");
    const libRead = safeGet(annotation, "libraryID");
    const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
    if (
      id === null ||
      !keyRead.ok ||
      typeof keyRead.value !== "string" ||
      keyRead.value.length === 0 ||
      !libRead.ok ||
      libRead.value !== libraryID
    ) {
      fail("native_api_shape_unexpected", "Annotation identity had an unexpected shape");
    }
    const typeRead = safeGet(annotation, "annotationType");
    const colorRead = safeGet(annotation, "annotationColor");
    const commentRead = safeGet(annotation, "annotationComment");
    const textRead = safeGet(annotation, "annotationText");
    const pageRead = safeGet(annotation, "annotationPageLabel");
    const type = typeRead.ok && typeof typeRead.value === "string" ? typeRead.value : "";
    const color = colorRead.ok && typeof colorRead.value === "string" ? colorRead.value : "";
    const comment = commentRead.ok && typeof commentRead.value === "string" ? commentRead.value : "";
    const text = textRead.ok && typeof textRead.value === "string" ? textRead.value : "";
    const pageLabel = pageRead.ok && typeof pageRead.value === "string" ? pageRead.value : "";
    records.push({
      id,
      key: keyRead.value,
      attachmentKey,
      type,
      color,
      commentDigest: valueDigest(comment),
      commentLength: comment.length,
      textDigest: valueDigest(text),
      textLength: text.length,
      pageLabel,
    });
  }
  records.sort((a, b) => a.id - b.id);
  return records;
}

interface ItemStateInternal {
  id: number;
  key: string;
  libraryID: number;
  item: any;
  itemTypeID: number;
  itemType: string;
  deleted: boolean;
  dateAdded: string | null;
  dateModified: string | null;
  fieldValues: Record<string, string>;
  fieldAll: Record<string, string | null>;
  fieldsDigest: string;
  creators: any[];
  creatorCount: number;
  creatorsDigest: string;
  collectionIds: number[];
  collectionKeys: string[];
  collectionCount: number;
  collectionsDigest: string;
  tags: Array<{ tag: string; type: number }>;
  tagCount: number;
  tagsDigest: string;
  notes: ChildNoteRecord[];
  notesCount: number;
  notesDigest: string;
  attachments: AttachmentRecord[];
  attachmentsCount: number;
  attachmentsDigest: string;
  annotations: AnnotationRecord[];
  annotationsCount: number;
  annotationsDigest: string;
  relations: Array<{ predicate: string; object: string }>;
  relationCount: number;
  relationsDigest: string;
  strongIdentifiers: string[];
  summary: Json;
}

async function readItemState(
  z: any,
  item: any,
  libraryID: number,
  expectedKey?: string,
  expectedId?: number,
): Promise<ItemStateInternal> {
  await requireLoaded(item);
  const identity = itemIdentity(item, libraryID, expectedKey, expectedId);
  if (!itemIsRegular(item)) {
    fail("not_a_regular_item", "Target item is not a regular item");
  }
  const deleted = readDeletedStrict(item);
  const type = readItemTypeName(z, item);
  const fields = readFieldsStrict(z, item, type.id);
  const creators = readCreatorsStrict(item);
  const tagsRead = readTagsStrict(item);
  const relationsRead = readRelationsStrict(item);

  const getCollections = requireFunction(item, "getCollections");
  let rawCollections: any;
  try {
    rawCollections = getCollections.call(item, false);
  } catch {
    fail("native_api_shape_unexpected", "Item collections could not be read");
  }
  const collectionIdsRaw = normalizeIdArray(rawCollections, "Item collections");
  const collectionIds: number[] = [];
  const collectionKeys: string[] = [];
  for (const cid of collectionIdsRaw) {
    const collection = await collectionById(z, cid, false);
    if (!collection) {
      fail("native_api_shape_unexpected", "Item collection reference is missing");
    }
    await requireLoaded(collection);
    const cidIdentity = collectionIdentity(collection, libraryID);
    if (cidIdentity.id !== cid) {
      fail("identity_mismatch", "Collection identity did not match its identifier");
    }
    if (cidIdentity.deleted) continue;
    collectionIds.push(cid);
    collectionKeys.push(cidIdentity.key);
  }
  collectionIds.sort((a, b) => a - b);
  collectionKeys.sort(sortUTF16);

  const getNotes = requireFunction(item, "getNotes");
  const getAttachments = requireFunction(item, "getAttachments");
  let rawNoteIds: any;
  let rawAttachmentIds: any;
  try {
    rawNoteIds = getNotes.call(item, true);
    rawAttachmentIds = getAttachments.call(item, true);
  } catch {
    fail("native_api_shape_unexpected", "Item children could not be read");
  }
  const noteIds = normalizeIdArray(rawNoteIds, "Child notes").sort((a, b) => a - b);
  const attachmentIds = normalizeIdArray(rawAttachmentIds, "Child attachments").sort((a, b) => a - b);
  const notes: ChildNoteRecord[] = [];
  for (const noteId of noteIds) {
    const note = await itemById(z, noteId, true);
    if (!note) {
      fail("native_api_shape_unexpected", "Child note is missing");
    }
    await requireLoaded(note);
    const noteIdentity = itemIdentity(note, libraryID);
    if (noteIdentity.id !== noteId) {
      fail("identity_mismatch", "Child note identity did not match its identifier");
    }
    if (!itemIsKind(note, "isNote")) {
      fail("native_api_shape_unexpected", "Child note had an unexpected type");
    }
    const parentRead = safeGet(note, "parentItemID");
    if (parentRead.ok && parentRead.value !== identity.id) {
      fail("identity_mismatch", "Child note parent did not match");
    }
    const noteDeleted = readDeletedStrict(note);
    const getNote = requireFunction(note, "getNote");
    let html: any;
    try {
      html = getNote.call(note);
    } catch {
      fail("native_api_shape_unexpected", "Child note content could not be read");
    }
    if (typeof html !== "string") {
      fail("native_api_shape_unexpected", "Child note content had an unexpected shape");
    }
    notes.push({
      id: noteId,
      key: noteIdentity.key,
      deleted: noteDeleted,
      contentLength: html.length,
      contentDigest: valueDigest(html),
      item: note,
    });
  }
  const attachments: AttachmentRecord[] = [];
  const annotations: AnnotationRecord[] = [];
  for (const attachmentId of attachmentIds) {
    const attachment = await itemById(z, attachmentId, true);
    if (!attachment) {
      fail("native_api_shape_unexpected", "Child attachment is missing");
    }
    await requireLoaded(attachment);
    const attIdentity = itemIdentity(attachment, libraryID);
    if (attIdentity.id !== attachmentId) {
      fail("identity_mismatch", "Child attachment identity did not match its identifier");
    }
    if (!itemIsKind(attachment, "isAttachment")) {
      fail("native_api_shape_unexpected", "Child attachment had an unexpected type");
    }
    const parentRead = safeGet(attachment, "parentItemID");
    if (parentRead.ok && parentRead.value !== identity.id) {
      fail("identity_mismatch", "Child attachment parent did not match");
    }
    const attDeleted = readDeletedStrict(attachment);
    const linkRead = safeGet(attachment, "attachmentLinkMode");
    const linkMode = linkRead.ok && typeof linkRead.value === "number" ? linkRead.value : null;
    const contentTypeRead = safeGet(attachment, "attachmentContentType");
    const contentType = contentTypeRead.ok && typeof contentTypeRead.value === "string"
      ? contentTypeRead.value
      : "";
    const attAnnotations = await readAnnotationsForAttachment(
      z,
      attachment,
      attIdentity.key,
      libraryID,
    );
    attachments.push({
      id: attachmentId,
      key: attIdentity.key,
      deleted: attDeleted,
      linkMode,
      contentType,
      annotations: attAnnotations,
      item: attachment,
    });
    annotations.push(...attAnnotations);
  }
  annotations.sort((a, b) => a.id - b.id);

  const dateAddedRead = safeGet(item, "dateAdded");
  const dateAdded = dateAddedRead.ok && typeof dateAddedRead.value === "string"
    ? dateAddedRead.value
    : null;
  const dateModifiedRead = safeGet(item, "dateModified");
  const dateModified = dateModifiedRead.ok && typeof dateModifiedRead.value === "string"
    ? dateModifiedRead.value
    : null;

  const strongIdentifiers = await readStrongIdentifiers(z, item, type.id);
  const state: ItemStateInternal = {
    id: identity.id,
    key: identity.key,
    libraryID,
    item,
    itemTypeID: type.id,
    itemType: type.name,
    deleted,
    dateAdded,
    dateModified,
    fieldValues: fields.fieldValues,
    fieldAll: fields.fieldAll,
    fieldsDigest: fields.fieldsDigest,
    creators: creators.creators,
    creatorCount: creators.creatorCount,
    creatorsDigest: creators.creatorsDigest,
    collectionIds,
    collectionKeys,
    collectionCount: collectionKeys.length,
    collectionsDigest: buildDigest(collectionKeys),
    tags: tagsRead.tags,
    tagCount: tagsRead.tags.length,
    tagsDigest: tagsRead.tagsDigest,
    notes,
    notesCount: notes.length,
    notesDigest: readNotesDigest(notes),
    attachments,
    attachmentsCount: attachments.length,
    attachmentsDigest: readAttachmentsDigest(attachments),
    annotations,
    annotationsCount: annotations.length,
    annotationsDigest: readAnnotationsDigest(annotations),
    relations: relationsRead.relations,
    relationCount: relationsRead.relations.length,
    relationsDigest: relationsRead.relationsDigest,
    strongIdentifiers,
    summary: {},
  };
  state.summary = {
    deleted: state.deleted,
    dateModified: state.dateModified,
    dateAdded: state.dateAdded,
    itemType: state.itemType,
    fieldsDigest: state.fieldsDigest,
    creatorCount: state.creatorCount,
    creatorsDigest: state.creatorsDigest,
    collectionCount: state.collectionCount,
    collectionsDigest: state.collectionsDigest,
    tagCount: state.tagCount,
    tagsDigest: state.tagsDigest,
    notesCount: state.notesCount,
    notesDigest: state.notesDigest,
    attachmentsCount: state.attachmentsCount,
    attachmentsDigest: state.attachmentsDigest,
    annotationsCount: state.annotationsCount,
    annotationsDigest: state.annotationsDigest,
    relationCount: state.relationCount,
    relationsDigest: state.relationsDigest,
  };
  return state;
}

function summaryEqual(a: any, b: any, includeDeleted: boolean): boolean {
  const keys = [
    "dateAdded",
    "itemType",
    "fieldsDigest",
    "creatorCount",
    "creatorsDigest",
    "collectionCount",
    "collectionsDigest",
    "tagCount",
    "tagsDigest",
    "notesCount",
    "notesDigest",
    "attachmentsCount",
    "attachmentsDigest",
    "annotationsCount",
    "annotationsDigest",
    "relationCount",
    "relationsDigest",
  ];
  if (includeDeleted && a.deleted !== b.deleted) return false;
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function summaryClone(summary: Json): Json {
  return JSON.parse(JSON.stringify(summary));
}

async function readStrongIdentifiers(
  z: any,
  item: any,
  itemTypeID: number,
): Promise<string[]> {
  const fieldsApi = requireObject(z, "ItemFields");
  const getID = requireFunction(fieldsApi, "getID");
  const isValid = requireFunction(fieldsApi, "isValidForType");
  const getField = requireFunction(item, "getField");
  const values: string[] = [];
  for (const field of ["DOI", "ISBN", "PMID"] as const) {
    const fieldIdRaw = getID.call(fieldsApi, field);
    const fieldID = positiveSafeInteger(fieldIdRaw);
    if (fieldID === null) continue;
    let valid: any;
    try {
      valid = isValid.call(fieldsApi, fieldID, itemTypeID);
    } catch {
      fail("native_api_shape_unexpected", "Item field schema could not be evaluated");
    }
    if (valid !== true) continue;
    let raw: any;
    try {
      raw = getField.call(item, field);
    } catch {
      fail("native_api_shape_unexpected", "Identifier field could not be read");
    }
    if (typeof raw !== "string" || raw.trim() === "") continue;
    if (field === "DOI") {
      const normalized = normalizeDoi(raw);
      if (normalized.ok) values.push("DOI:" + normalized.normalized);
    } else if (field === "ISBN") {
      const compact = raw.replace(/[-\s]/g, "").toUpperCase();
      if (compact) values.push("ISBN:" + compact);
    } else {
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) values.push("PMID:" + trimmed);
    }
  }
  return values.sort(sortUTF16);
}

// ---------------------------------------------------------------------------
// Item, collection and saved search trash/restore plans
// ---------------------------------------------------------------------------

interface TrashPlan {
  action: "trash" | "restore";
  targetType: "item" | "collection" | "savedSearch";
  libraryID: number;
  targetState: "deleted" | "alive";
  wouldChange: boolean;
  previewDigest: string;
  target: Json;
  before: Json;
  after: Json;
  affected: Json;
  item?: ItemStateInternal;
  collection?: {
    object: any;
    id: number;
    key: string;
    before: Json;
    target: Json;
    affected: Json;
  };
  search?: {
    object: any;
    id: number;
    key: string;
    before: Json;
    target: Json;
    affected: Json;
  };
}

function itemTargetPublic(state: ItemStateInternal, targetDeleted: boolean): Json {
  return {
    targetType: "item",
    key: state.key,
    id: state.id,
    deletedBefore: state.deleted,
    deletedAfter: targetDeleted,
    itemType: state.itemType,
  };
}

function itemAffectedPublic(state: ItemStateInternal): Json {
  return {
    itemKey: state.key,
    childNotesCount: state.notesCount,
    childAttachmentsCount: state.attachmentsCount,
    annotationsCount: state.annotationsCount,
    collectionCount: state.collectionCount,
    tagCount: state.tagCount,
    relationCount: state.relationCount,
  };
}

async function itemTrashPlan(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
): Promise<TrashPlan> {
  const key = req.itemKey as string;
  const targetState = req.action === "trash" ? "deleted" : "alive";
  const targetDeleted = targetState === "deleted";
  const found = await lookupItemByKey(z, libraryID, key, "item_not_found");
  if (!found) fail("item_not_found", "Item was not found in the selected library");
  const idRead = safeGet(found, "id");
  const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
  if (id === null) {
    fail("native_api_shape_unexpected", "Item identity had an unexpected shape");
  }
  const item = await freshItemById(z, id);
  if (!item) fail("item_not_found", "Item was not found in the selected library");
  return buildItemTrashPlan(z, libraryID, req, item, key, targetDeleted);
}

async function buildItemTrashPlan(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
  item: any,
  expectedKey: string,
  targetDeleted: boolean,
): Promise<TrashPlan> {
  const state = await readItemState(z, item, libraryID, expectedKey);
  const before = state.summary;
  const after = summaryClone(before);
  after.deleted = targetDeleted;
  const wouldChange = state.deleted !== targetDeleted;
  const target = itemTargetPublic(state, targetDeleted);
  const affected = itemAffectedPublic(state);
  const previewDigest = buildDigest({
    tool: "library_delete",
    action: req.action,
    targetType: "item",
    libraryID,
    targetKey: state.key,
    targetId: state.id,
    requestedDeleted: targetDeleted,
    before,
    after,
    wouldChange,
  });
  return {
    action: req.action as "trash" | "restore",
    targetType: "item",
    libraryID,
    targetState: targetDeleted ? "deleted" : "alive",
    wouldChange,
    previewDigest,
    target,
    before,
    after,
    affected,
    item: state,
  };
}

async function scanCollectionDescendants(
  z: any,
  libraryID: number,
  root: any,
  rootId: number,
): Promise<{
  all: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }>;
  live: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }>;
}> {
  const all: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }> = [];
  const live: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }> = [];
  const visit = async (
    parent: any,
    parentId: number,
    out: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }>,
    liveOnly: boolean,
    seen: Set<number>,
  ) => {
    const getChildren = requireFunction(parent, "getChildCollections");
    let childIdsRaw: any;
    try {
      childIdsRaw = getChildren.call(parent, true, true);
    } catch {
      fail("native_api_shape_unexpected", "Collection children could not be read");
    }
    const childIds = normalizeIdArray(childIdsRaw, "Child collections").sort((a, b) => a - b);
    for (const childId of childIds) {
      if (seen.has(childId)) continue;
      seen.add(childId);
      const child = await collectionById(z, childId, true);
      if (!child) {
        fail("native_api_shape_unexpected", "Child collection is missing");
      }
      await requireLoaded(child);
      const childIdentity = collectionIdentity(child, libraryID);
      if (childIdentity.id !== childId) {
        fail("identity_mismatch", "Child collection identity did not match");
      }
      const nameRead = safeGet(child, "name");
      if (!nameRead.ok || typeof nameRead.value !== "string") {
        fail("native_api_shape_unexpected", "Collection name had an unexpected shape");
      }
      const parentRead = safeGet(child, "parentID");
      const childParentID = parentRead.ok && typeof parentRead.value === "number" ? parentRead.value : parentId;
      const entry = {
        id: childId,
        key: childIdentity.key,
        deleted: childIdentity.deleted,
        parentID: childParentID,
        nameDigest: valueDigest(nameRead.value),
        nameLength: nameRead.value.length,
      };
      if (!(liveOnly && childIdentity.deleted)) {
        out.push(entry);
        await visit(child, childId, out, liveOnly, seen);
      }
    }
  };
  await visit(root, rootId, all, false, new Set<number>([rootId]));
  await visit(root, rootId, live, true, new Set<number>([rootId]));
  all.sort((a, b) => a.id - b.id);
  live.sort((a, b) => a.id - b.id);
  return { all, live };
}

async function readCollectionState(
  z: any,
  libraryID: number,
  collection: any,
  expectedKey: string | undefined,
  expectedId: number | undefined,
): Promise<{
  id: number;
  key: string;
  deleted: boolean;
  dateModified: string | null;
  nameDigest: string;
  nameLength: number;
  parentID: number | null;
  parentKey: string | null;
  parentDeleted: boolean;
  liveDescendantKeys: string[];
  allDescendants: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }>;
  liveDescendants: Array<{ id: number; key: string; deleted: boolean; parentID: number | null; nameDigest: string; nameLength: number }>;
  childItemCount: number;
  childItemsDigest: string;
  summary: Json;
}> {
  const idRead = safeGet(collection, "id");
  const preId = positiveSafeInteger(idRead.ok ? idRead.value : null);
  if (preId === null) {
    fail("native_api_shape_unexpected", "Collection identity had an unexpected shape");
  }
  await requireLoaded(collection);
  const identity = collectionIdentity(collection, libraryID, expectedKey, expectedId);
  const nameRead = safeGet(collection, "name");
  if (!nameRead.ok || typeof nameRead.value !== "string") {
    fail("native_api_shape_unexpected", "Collection name had an unexpected shape");
  }
  const parentIdRead = safeGet(collection, "parentID");
  const parentID = parentIdRead.ok && typeof parentIdRead.value === "number" && Number.isSafeInteger(parentIdRead.value) && parentIdRead.value > 0
    ? parentIdRead.value
    : null;
  const parentKeyRead = safeGet(collection, "parentKey");
  const parentKey = parentKeyRead.ok && typeof parentKeyRead.value === "string" && parentKeyRead.value.length > 0
    ? parentKeyRead.value
    : null;
  const dateModifiedRead = safeGet(collection, "dateModified");
  const dateModified = dateModifiedRead.ok && typeof dateModifiedRead.value === "string"
    ? dateModifiedRead.value
    : null;
  let parentDeleted = false;
  if (parentID !== null) {
    const parent = await collectionById(z, parentID, true);
    if (parent) {
      await requireLoaded(parent);
      const parentIdentity = collectionIdentity(parent, libraryID);
      if (parentIdentity.id !== parentID) {
        fail("identity_mismatch", "Parent collection identity did not match");
      }
      parentDeleted = parentIdentity.deleted;
    }
  }
  const descendants = await scanCollectionDescendants(z, libraryID, collection, identity.id);
  const getChildItems = requireFunction(collection, "getChildItems");
  let rawChildItems: any;
  try {
    rawChildItems = getChildItems.call(collection, true);
  } catch {
    fail("native_api_shape_unexpected", "Collection items could not be read");
  }
  const childItemIds = normalizeIdArray(rawChildItems, "Collection items").sort((a, b) => a - b);
  const childItemRecords: Array<{ id: number; key: string }> = [];
  for (const itemId of childItemIds) {
    const item = await itemById(z, itemId, true);
    if (!item) {
      fail("native_api_shape_unexpected", "Collection item reference is missing");
    }
    const itemIdRead = safeGet(item, "id");
    const itemKeyRead = safeGet(item, "key");
    const itemLibRead = safeGet(item, "libraryID");
    const currentId = positiveSafeInteger(itemIdRead.ok ? itemIdRead.value : null);
    if (
      currentId !== itemId ||
      !itemKeyRead.ok ||
      typeof itemKeyRead.value !== "string" ||
      !itemLibRead.ok ||
      itemLibRead.value !== libraryID
    ) {
      fail("native_api_shape_unexpected", "Collection item identity had an unexpected shape");
    }
    childItemRecords.push({ id: itemId, key: itemKeyRead.value });
  }
  const allKeys = descendants.all.map((entry) => entry.key).sort(sortUTF16);
  const liveKeys = descendants.live.map((entry) => entry.key).sort(sortUTF16);
  const descendantTreeDigest = buildDigest(descendants.all);
  const childItemsDigest = buildDigest(childItemRecords);
  const summary = {
    deleted: identity.deleted,
    dateModified,
    nameDigest: valueDigest(nameRead.value),
    nameLength: nameRead.value.length,
    parentID,
    parentKey,
    descendantKeys: allKeys,
    descendantCount: allKeys.length,
    descendantTreeDigest,
    childItemCount: childItemRecords.length,
    childItemsDigest,
  };
  return {
    id: identity.id,
    key: identity.key,
    deleted: identity.deleted,
    dateModified,
    nameDigest: summary.nameDigest,
    nameLength: summary.nameLength,
    parentID,
    parentKey,
    parentDeleted,
    liveDescendantKeys: liveKeys,
    allDescendants: descendants.all,
    liveDescendants: descendants.live,
    childItemCount: childItemRecords.length,
    childItemsDigest,
    summary,
  };
}

function collectionInvariantEqual(before: Json, after: Json, includeDescendantTree: boolean): boolean {
  if (
    before.nameDigest !== after.nameDigest ||
    before.nameLength !== after.nameLength ||
    before.parentID !== after.parentID ||
    before.parentKey !== after.parentKey ||
    before.childItemCount !== after.childItemCount ||
    before.childItemsDigest !== after.childItemsDigest ||
    JSON.stringify(before.descendantKeys) !== JSON.stringify(after.descendantKeys)
  ) {
    return false;
  }
  if (includeDescendantTree && before.descendantTreeDigest !== after.descendantTreeDigest) {
    return false;
  }
  return true;
}

async function buildCollectionTrashPlan(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
  collection: any,
  expectedKey: string | undefined,
  expectedId: number | undefined,
): Promise<TrashPlan> {
  const targetDeleted = req.action === "trash";
  const state = await readCollectionState(z, libraryID, collection, expectedKey, expectedId);
  const before = state.summary;
  const after = summaryClone(before);
  after.deleted = targetDeleted;
  const wouldChange = state.deleted !== targetDeleted;
  const parentDeleted = state.parentDeleted;
  const target = {
    targetType: "collection",
    key: state.key,
    id: state.id,
    deletedBefore: state.deleted,
    deletedAfter: targetDeleted,
    parentID: state.parentID,
    parentKey: state.parentKey,
    nameDigest: state.nameDigest,
    nameLength: state.nameLength,
    descendantCollectionKeys: state.liveDescendantKeys,
    parentDeleted,
  };
  const affected = {
    collectionKey: state.key,
    descendantCollectionKeys: state.liveDescendantKeys,
    descendantCollectionCount: state.liveDescendantKeys.length,
    descendantKeysAll: before.descendantKeys,
    childItemCount: state.childItemCount,
    parentDeleted,
  };
  const previewDigest = buildDigest({
    tool: "library_delete",
    action: req.action,
    targetType: "collection",
    libraryID,
    targetKey: state.key,
    targetId: state.id,
    requestedDeleted: targetDeleted,
    parentDeleted,
    before,
    after,
    wouldChange,
  });
  return {
    action: req.action as "trash" | "restore",
    targetType: "collection",
    libraryID,
    targetState: targetDeleted ? "deleted" : "alive",
    wouldChange,
    previewDigest,
    target,
    before,
    after,
    affected,
    collection: {
      object: collection,
      id: state.id,
      key: state.key,
      before,
      target,
      affected,
    },
  };
}

async function collectionLookupByKey(z: any, libraryID: number, key: string): Promise<any | null> {
  const collections = requireObject(z, "Collections");
  const getter = requireFunction(collections, "getByLibraryAndKeyAsync");
  try {
    return (await getter.call(collections, libraryID, key)) || null;
  } catch {
    fail("native_api_shape_unexpected", "Collection lookup failed");
  }
}

async function searchLookupById(z: any, id: number, fresh: boolean): Promise<any | null> {
  const searches = requireObject(z, "Searches");
  const getter = requireFunction(searches, "getAsync");
  try {
    const search = fresh
      ? await getter.call(searches, id, { noCache: true })
      : await getter.call(searches, id);
    return search || null;
  } catch {
    fail("native_api_shape_unexpected", "Saved search lookup failed");
  }
}

async function searchLookupByKey(z: any, libraryID: number, key: string): Promise<any | null> {
  const searches = requireObject(z, "Searches");
  const getter = requireFunction(searches, "getByLibraryAndKeyAsync");
  try {
    return (await getter.call(searches, libraryID, key)) || null;
  } catch {
    fail("native_api_shape_unexpected", "Saved search lookup failed");
  }
}

function searchIdentity(search: any): { id: number; key: string } {
  const idRead = safeGet(search, "id");
  const keyRead = safeGet(search, "key");
  const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
  if (id === null || !keyRead.ok || typeof keyRead.value !== "string" || keyRead.value.length === 0) {
    fail("native_api_shape_unexpected", "Saved search identity had an unexpected shape");
  }
  return { id, key: keyRead.value };
}

function searchLibraryId(search: any): number | null {
  const libRead = safeGet(search, "libraryID");
  return libRead.ok ? positiveSafeInteger(libRead.value) : null;
}

function readSearchConditionsStrict(search: any): {
  joinMode: "all" | "any";
  rows: Array<{ condition: string; operator: string; value: string; mode: string | null }>;
} {
  const getConditions = requireFunction(search, "getConditions");
  let raw: any;
  try {
    raw = getConditions.call(search);
  } catch {
    fail("native_api_shape_unexpected", "Saved search conditions could not be read");
  }
  if (!isCallableObject(raw)) {
    fail("native_api_shape_unexpected", "Saved search conditions had an unexpected shape");
  }
  const keys = Object.keys(raw).sort((a, b) => {
    const na = /^\d+$/.test(a) ? Number(a) : NaN;
    const nb = /^\d+$/.test(b) ? Number(b) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return 0;
  });
  const rows: Array<{ condition: string; operator: string; value: string; mode: string | null }> = [];
  let joinMode: "all" | "any" | null = null;
  for (const key of keys) {
    const entry = raw[key];
    if (!isCallableObject(entry)) {
      fail("native_api_shape_unexpected", "Saved search condition had an unexpected shape");
    }
    const condition = safeGet(entry, "condition");
    const operator = safeGet(entry, "operator");
    const value = safeGet(entry, "value");
    const mode = safeGet(entry, "mode");
    if (
      !condition.ok ||
      typeof condition.value !== "string" ||
      condition.value.length === 0 ||
      !operator.ok ||
      typeof operator.value !== "string"
    ) {
      fail("native_api_shape_unexpected", "Saved search condition had an unexpected shape");
    }
    let valueString = "";
    if (value.ok && value.value !== null && value.value !== undefined) {
      if (typeof value.value !== "string") {
        fail("native_api_shape_unexpected", "Saved search condition value had an unexpected shape");
      }
      valueString = value.value;
    }
    let modeValue: string | null = null;
    if (mode.ok && mode.value !== false && mode.value !== null && mode.value !== undefined && mode.value !== "") {
      if (typeof mode.value !== "string") {
        fail("native_api_shape_unexpected", "Saved search condition mode had an unexpected shape");
      }
      modeValue = mode.value;
    }
    if (condition.value === "joinMode") {
      if (operator.value === "any") joinMode = "any";
      else if (operator.value === "all") joinMode = "all";
      else {
        fail("native_api_shape_unexpected", "Saved search join mode had an unexpected shape");
      }
    }
    rows.push({
      condition: condition.value,
      operator: operator.value,
      value: valueString,
      mode: modeValue,
    });
  }
  const declaredJoin = safeGet(search, "joinMode");
  if (declaredJoin.ok && (declaredJoin.value === "all" || declaredJoin.value === "any")) {
    joinMode = declaredJoin.value;
  }
  return { joinMode: joinMode || "all", rows };
}

async function readSearchState(
  z: any,
  libraryID: number,
  search: any,
  expectedKey: string | undefined,
  expectedId: number | undefined,
): Promise<{
  id: number;
  key: string;
  nameDigest: string;
  nameLength: number;
  joinMode: "all" | "any";
  conditionCount: number;
  conditionsDigest: string;
  deleted: boolean;
  summary: Json;
  rows: Json[];
}> {
  const identity = searchIdentity(search);
  await requireLoaded(search);
  const loadedIdentity = searchIdentity(search);
  const libID = searchLibraryId(search);
  if (libID === null) {
    fail("native_api_shape_unexpected", "Saved search library identity had an unexpected shape");
  }
  if (libID !== libraryID) {
    fail("saved_search_not_found", "Saved search was not found in the selected library");
  }
  if (loadedIdentity.id !== identity.id || loadedIdentity.key !== identity.key) {
    fail("identity_mismatch", "Saved search identity changed while loading");
  }
  if (expectedId !== undefined && loadedIdentity.id !== expectedId) {
    fail("conflicting_identifier", "Saved search key and savedSearchID did not identify the same object");
  }
  if (expectedKey !== undefined && loadedIdentity.key !== expectedKey) {
    fail("conflicting_identifier", "Saved search key and savedSearchID did not identify the same object");
  }
  const nameRead = safeGet(search, "name");
  if (!nameRead.ok || typeof nameRead.value !== "string") {
    fail("native_api_shape_unexpected", "Saved search name had an unexpected shape");
  }
  const deleted = readDeletedStrict(search);
  const conditions = readSearchConditionsStrict(search);
  const dateModifiedRead = safeGet(search, "dateModified");
  const dateModified = dateModifiedRead.ok && typeof dateModifiedRead.value === "string"
    ? dateModifiedRead.value
    : null;
  const summary = {
    deleted,
    dateModified,
    nameDigest: valueDigest(nameRead.value),
    nameLength: nameRead.value.length,
    joinMode: conditions.joinMode,
    conditionCount: conditions.rows.length,
    conditionsDigest: buildDigest(conditions.rows),
  };
  return {
    id: loadedIdentity.id,
    key: loadedIdentity.key,
    nameDigest: summary.nameDigest,
    nameLength: summary.nameLength,
    joinMode: conditions.joinMode,
    conditionCount: conditions.rows.length,
    conditionsDigest: summary.conditionsDigest,
    deleted,
    summary,
    rows: conditions.rows,
  };
}

async function locateSavedSearch(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
  fresh: boolean,
): Promise<any> {
  if (req.savedSearchKey !== undefined && req.savedSearchID !== undefined) {
    const byKey = await searchLookupByKey(z, libraryID, req.savedSearchKey);
    let byIdObj: any = null;
    if (fresh) {
      byIdObj = await searchLookupById(z, req.savedSearchID, true);
    } else {
      byIdObj = await searchLookupById(z, req.savedSearchID, false);
    }
    if (!byKey && !byIdObj) {
      fail("saved_search_not_found", "Saved search was not found in the selected library");
    }
    if (!byKey || !byIdObj) {
      // A key/id pair that does not resolve to one object is either missing
      // or conflicting; resolve both identities to choose a stable code.
      if (byKey && !byIdObj) {
        const idCheck = await searchLookupById(z, req.savedSearchID, false);
        if (!idCheck) {
          fail("saved_search_not_found", "Saved search was not found in the selected library");
        }
      }
      if (!byKey && byIdObj) {
        const keyCheck = await searchLookupByKey(z, libraryID, req.savedSearchKey);
        if (!keyCheck) {
          fail("saved_search_not_found", "Saved search was not found in the selected library");
        }
      }
      fail("conflicting_identifier", "Saved search key and savedSearchID did not identify the same object");
    }
    const keyId = searchIdentity(byKey);
    const idId = searchIdentity(byIdObj);
    if (keyId.id !== idId.id || keyId.key !== idId.key) {
      fail("conflicting_identifier", "Saved search key and savedSearchID did not identify the same object");
    }
    return fresh ? byIdObj : byKey;
  }
  if (req.savedSearchKey !== undefined) {
    const byKey = await searchLookupByKey(z, libraryID, req.savedSearchKey);
    if (!byKey) {
      fail("saved_search_not_found", "Saved search was not found in the selected library");
    }
    if (fresh) {
      const identity = searchIdentity(byKey);
      const byId = await searchLookupById(z, identity.id, true);
      if (!byId) {
        fail("saved_search_not_found", "Saved search was not found in the selected library");
      }
      return byId;
    }
    return byKey;
  }
  const byId = await searchLookupById(z, req.savedSearchID as number, fresh);
  if (!byId) {
    fail("saved_search_not_found", "Saved search was not found in the selected library");
  }
  const libID = searchLibraryId(byId);
  if (libID === null) {
    fail("native_api_shape_unexpected", "Saved search library identity had an unexpected shape");
  }
  if (libID !== libraryID) {
    fail("saved_search_not_found", "Saved search was not found in the selected library");
  }
  return byId;
}

async function buildSavedSearchTrashPlan(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
  fresh: boolean,
): Promise<TrashPlan> {
  const targetDeleted = req.action === "trash";
  const search = await locateSavedSearch(z, libraryID, req, fresh);
  const state = await readSearchState(
    z,
    libraryID,
    search,
    req.savedSearchKey,
    req.savedSearchID,
  );
  const before = state.summary;
  const after = summaryClone(before);
  after.deleted = targetDeleted;
  const wouldChange = state.deleted !== targetDeleted;
  const target = {
    targetType: "savedSearch",
    key: state.key,
    id: state.id,
    deletedBefore: state.deleted,
    deletedAfter: targetDeleted,
    nameDigest: state.nameDigest,
    nameLength: state.nameLength,
    joinMode: state.joinMode,
    conditionCount: state.conditionCount,
    conditionsDigest: state.conditionsDigest,
  };
  const affected = {
    savedSearchKey: state.key,
    savedSearchID: state.id,
    joinMode: state.joinMode,
    conditionCount: state.conditionCount,
  };
  const previewDigest = buildDigest({
    tool: "library_delete",
    action: req.action,
    targetType: "savedSearch",
    libraryID,
    targetKey: state.key,
    targetId: state.id,
    requestedDeleted: targetDeleted,
    before,
    after,
    wouldChange,
  });
  return {
    action: req.action as "trash" | "restore",
    targetType: "savedSearch",
    libraryID,
    targetState: targetDeleted ? "deleted" : "alive",
    wouldChange,
    previewDigest,
    target,
    before,
    after,
    affected,
    search: {
      object: search,
      id: state.id,
      key: state.key,
      before,
      target,
      affected,
    },
  };
}

// ---------------------------------------------------------------------------
// Trash/restore execution, compensation and read-back
// ---------------------------------------------------------------------------

function hasPropertySetter(object: any, property: string): boolean {
  let current = object;
  while (current && current !== Object.prototype) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, property);
    } catch {
      return false;
    }
    if (descriptor) return typeof descriptor.set === "function";
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      return false;
    }
  }
  return false;
}

function requireNativeSetter(object: any, property: string): void {
  if (!hasPropertySetter(object, property)) {
    fail("native_api_unavailable", "Required native update API is unavailable");
  }
}

function requireSave(object: any): any {
  const saveTx = safeGet(object, "saveTx");
  if (!saveTx.ok || typeof saveTx.value !== "function") {
    fail("native_api_unavailable", "Required native save API is unavailable");
  }
  return saveTx.value;
}

function trashExecutionResponse(plan: TrashPlan, changed: boolean): Json {
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    version: 1,
    action: plan.action,
    targetType: plan.targetType,
    libraryID: plan.libraryID,
    changed,
    wouldChange: plan.wouldChange,
    verified: true,
    readback: true,
    recovery: { attempted: false, recovered: false },
    target: plan.target,
    before: plan.before,
    after: plan.after,
    affected: plan.affected,
  };
}

async function freshTrashRead(
  z: any,
  plan: TrashPlan,
  req: ParsedLibraryDeleteRequest,
): Promise<TrashPlan | null> {
  if (plan.targetType === "item") {
    if (!plan.item) return null;
    const fresh = await freshItemById(z, plan.item.id);
    if (!fresh) return null;
    return buildItemTrashPlan(
      z,
      plan.libraryID,
      req,
      fresh,
      plan.item.key,
      plan.targetState === "deleted",
    );
  }
  if (plan.targetType === "collection") {
    if (!plan.collection) return null;
    const fresh = await collectionById(z, plan.collection.id, true);
    if (!fresh) return null;
    return buildCollectionTrashPlan(z, plan.libraryID, req, fresh, plan.collection.key, plan.collection.id);
  }
  if (!plan.search) return null;
  return buildSavedSearchTrashPlan(z, plan.libraryID, req, true);
}

async function verifyTrashPreserved(plan: TrashPlan, freshPlan: TrashPlan | null): Promise<boolean> {
  if (!freshPlan) return false;
  if (
    freshPlan.target.key !== plan.target.key ||
    freshPlan.target.id !== plan.target.id
  ) {
    return false;
  }
  if (freshPlan.before.deleted !== plan.target.deletedAfter) return false;
  if (plan.targetType === "item") {
    return summaryEqual(plan.before, freshPlan.before, false);
  }
  if (plan.targetType === "collection") {
    return collectionInvariantEqual(plan.before, freshPlan.before, plan.targetState !== "deleted");
  }
  return (
    plan.before.nameDigest === freshPlan.before.nameDigest &&
    plan.before.nameLength === freshPlan.before.nameLength &&
    plan.before.joinMode === freshPlan.before.joinMode &&
    plan.before.conditionCount === freshPlan.before.conditionCount &&
    plan.before.conditionsDigest === freshPlan.before.conditionsDigest
  );
}

async function verifyTrashRestored(plan: TrashPlan, freshPlan: TrashPlan | null): Promise<boolean> {
  if (!freshPlan) return false;
  if (
    freshPlan.target.key !== plan.target.key ||
    freshPlan.target.id !== plan.target.id
  ) {
    return false;
  }
  if (freshPlan.before.deleted !== plan.before.deleted) return false;
  if (plan.targetType === "item") {
    return summaryEqual(plan.before, freshPlan.before, true);
  }
  if (plan.targetType === "collection") {
    return collectionInvariantEqual(plan.before, freshPlan.before, true);
  }
  return (
    plan.before.nameDigest === freshPlan.before.nameDigest &&
    plan.before.nameLength === freshPlan.before.nameLength &&
    plan.before.joinMode === freshPlan.before.joinMode &&
    plan.before.conditionCount === freshPlan.before.conditionCount &&
    plan.before.conditionsDigest === freshPlan.before.conditionsDigest
  );
}

async function attemptTrashCompensation(
  z: any,
  plan: TrashPlan,
  req: ParsedLibraryDeleteRequest,
): Promise<boolean> {
  try {
    const fresh = await freshTrashRead(z, plan, req);
    if (!fresh) return false;
    if (fresh.before.deleted === plan.before.deleted) {
      // Already at the old state; verify full invariants only.
      return verifyTrashRestored(plan, fresh);
    }
    const object =
      plan.targetType === "item"
        ? fresh.item?.item
        : plan.targetType === "collection"
          ? fresh.collection?.object
          : fresh.search?.object;
    if (!object) return false;
    requireNativeSetter(object, "deleted");
    const saveTx = requireSave(object);
    object.deleted = plan.before.deleted;
    await saveTx.call(object);
    const checked = await freshTrashRead(z, plan, req);
    return verifyTrashRestored(plan, checked);
  } catch {
    return false;
  }
}

async function executeTrashPlan(
  z: any,
  plan: TrashPlan,
  req: ParsedLibraryDeleteRequest,
): Promise<Json> {
  if (!plan.wouldChange) {
    return trashExecutionResponse(plan, false);
  }
  const object =
    plan.targetType === "item"
      ? plan.item?.item
      : plan.targetType === "collection"
        ? plan.collection?.object
        : plan.search?.object;
  if (!object) {
    fail("native_api_unavailable", "Target object is unavailable");
  }
  requireNativeSetter(object, "deleted");
  const saveTx = requireSave(object);
  let threw = false;
  try {
    object.deleted = plan.targetState === "deleted";
    await saveTx.call(object);
  } catch {
    threw = true;
  }
  if (threw) {
    const recovered = await attemptTrashCompensation(z, plan, req);
    const recovery = { attempted: true, recovered };
    if (recovered) {
      fail("write_failed", "Library change failed; previous state was restored", {
        recovery,
        changed: false,
        verified: false,
        readback: false,
      });
    }
    fail("recovery_failed", "Library change failed and previous state could not be restored", {
      recovery,
      changed: false,
      verified: false,
      readback: false,
    });
  }
  let freshPlan: TrashPlan | null = null;
  let matched = false;
  try {
    freshPlan = await freshTrashRead(z, plan, req);
    matched = await verifyTrashPreserved(plan, freshPlan);
  } catch {
    matched = false;
  }
  if (matched && freshPlan) {
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      version: 1,
      action: plan.action,
      targetType: plan.targetType,
      libraryID: plan.libraryID,
      changed: true,
      wouldChange: true,
      verified: true,
      readback: true,
      recovery: { attempted: false, recovered: false },
      target: plan.target,
      before: plan.before,
      after: freshPlan.before,
      affected: plan.affected,
    };
  }
  const recovered = await attemptTrashCompensation(z, plan, req);
  const recovery = { attempted: true, recovered };
  if (recovered) {
    fail("readback_mismatch", "Read-back did not match the requested state; previous state was restored", {
      recovery,
      changed: false,
      verified: false,
      readback: false,
    });
  }
  fail("recovery_failed", "Read-back did not match and previous state could not be restored", {
    recovery,
    changed: false,
    verified: false,
    readback: false,
  });
}

// ---------------------------------------------------------------------------
// Merge planning
// ---------------------------------------------------------------------------

interface MergeMember {
  key: string;
  item: any;
  state: ItemStateInternal;
}

interface ChildMoveEntry {
  item: any;
  id: number;
  key: string;
  oldParentID: number;
  oldParentKey: string;
  isNote: boolean;
  note?: ChildNoteRecord;
  attachment?: AttachmentRecord;
}

interface SubjectEntry {
  predicate: string;
  oldObject: string;
  newObject: string;
  otherKey: string;
}

interface SubjectPlan {
  item: any;
  id: number;
  key: string;
  beforeRelations: Array<{ predicate: string; object: string }>;
  entries: SubjectEntry[];
}

interface MergePlanInternal {
  req: ParsedLibraryDeleteRequest;
  libraryID: number;
  primary: MergeMember;
  others: MergeMember[];
  members: MergeMember[];
  matchStrength: "strong" | "weak";
  conferenceJournalVariant: boolean;
  mixedItemType: boolean;
  weakMatchAcknowledged: boolean;
  primaryURI: string;
  otherURIs: Record<string, string>;
  replacedPredicate: string;
  fieldChoices: Record<string, string>;
  fieldAfter: Record<string, string>;
  fieldPlan: Json;
  finalDateAdded: string | null;
  movedChildren: Json;
  children: ChildMoveEntry[];
  collections: Json;
  collectionToAdd: Array<{ id: number; key: string }>;
  tags: Json;
  tagsToAdd: Array<{ tag: string; type: number }>;
  tagsToUpgrade: Array<{ tag: string; type: number }>;
  relationsPublic: Json;
  relationCopy: Array<{ predicate: string; object: string }>;
  relationMergeTracking: Array<{ predicate: string; object: string }>;
  plannedPrimaryRelations: Array<{ predicate: string; object: string }>;
  subjects: SubjectPlan[];
  before: Json;
  after: Json;
  affected: Json;
  plannedPrimarySummary: Json;
  previewDigest: string;
  publicPayload: Json;
}

function publicMemberSummary(state: ItemStateInternal): Json {
  return summaryClone(state.summary);
}

async function resolveMergeMember(
  z: any,
  libraryID: number,
  key: string,
  freshById?: number,
): Promise<MergeMember> {
  if (PROTECTED_KEYS.has(key)) {
    fail("protected_object", "Protected historical objects cannot be changed");
  }
  let item: any;
  if (freshById !== undefined) {
    item = await freshItemById(z, freshById);
    if (!item) {
      fail("item_not_found", "Item was not found in the selected library");
    }
  } else {
    item = await lookupItemByKey(z, libraryID, key, "item_not_found");
    if (!item) {
      fail("item_not_found", "Item was not found in the selected library");
    }
  }
  const quickId = safeGet(item, "id");
  const id = positiveSafeInteger(quickId.ok ? quickId.value : null);
  if (id === null) {
    fail("native_api_shape_unexpected", "Item identity had an unexpected shape");
  }
  await requireLoaded(item);
  const identity = itemIdentity(item, libraryID, key, id);
  if (!itemIsRegular(item)) {
    fail("not_a_regular_item", "A merge member is not a regular item");
  }
  const deleted = readDeletedStrict(item);
  if (deleted) {
    fail("item_in_trash", "A merge member is in the trash");
  }
  const state = await readItemState(z, item, libraryID, key, id);
  return { key: identity.key, item, state };
}

function getReplacedPredicate(z: any): string {
  const relations = safeGet(z, "Relations");
  if (relations.ok && isCallableObject(relations.value)) {
    const pred = safeGet(relations.value, "replacedItemPredicate");
    if (pred.ok && typeof pred.value === "string" && pred.value.length > 0) {
      return pred.value;
    }
  }
  return "dc:replaces";
}

async function getItemURI(z: any, item: any): Promise<string> {
  const uriApi = requireObject(z, "URI");
  const getItemURI = requireFunction(uriApi, "getItemURI");
  let uri: any;
  try {
    uri = getItemURI.call(uriApi, item);
  } catch {
    fail("native_api_shape_unexpected", "Item URI could not be computed");
  }
  if (typeof uri !== "string" || uri.length === 0) {
    fail("native_api_shape_unexpected", "Item URI had an unexpected shape");
  }
  return uri;
}

async function scanInboundSubjects(
  z: any,
  libraryID: number,
  otherURIs: Map<string, string>,
  excludeIds: Set<number>,
  primaryURI: string,
  replacedPredicate: string,
): Promise<SubjectPlan[]> {
  if (otherURIs.size === 0) return [];
  const itemsApi = getItemsApi(z);
  const getAll = requireFunction(itemsApi, "getAll");
  let rawList: any;
  try {
    rawList = await getAll.call(itemsApi, libraryID, false, false, false);
  } catch {
    fail("native_api_shape_unexpected", "Library item list could not be read");
  }
  if (!Array.isArray(rawList)) {
    fail("native_api_shape_unexpected", "Library item list had an unexpected shape");
  }
  const subjects: SubjectPlan[] = [];
  for (const item of rawList) {
    if (!isCallableObject(item)) {
      fail("native_api_shape_unexpected", "Library item list had an unexpected shape");
    }
    const idRead = safeGet(item, "id");
    const keyRead = safeGet(item, "key");
    const libRead = safeGet(item, "libraryID");
    const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
    if (
      id === null ||
      !keyRead.ok ||
      typeof keyRead.value !== "string" ||
      !libRead.ok ||
      typeof libRead.value !== "number"
    ) {
      fail("native_api_shape_unexpected", "Library item identity had an unexpected shape");
    }
    if (libRead.value !== libraryID || excludeIds.has(id)) continue;
    if (!itemIsRegular(item)) continue;
    await requireLoaded(item);
    const deleted = readDeletedStrict(item);
    if (deleted) continue;
    const relationsRead = readRelationsStrict(item);
    const entries: SubjectEntry[] = [];
    for (const relation of relationsRead.relations) {
      if (relation.predicate === replacedPredicate) continue;
      const otherKey = otherURIs.get(relation.object);
      if (!otherKey) continue;
      entries.push({
        predicate: relation.predicate,
        oldObject: relation.object,
        newObject: primaryURI,
        otherKey,
      });
    }
    if (entries.length > 0) {
      entries.sort(
        (a, b) =>
          sortUTF16(a.predicate, b.predicate) ||
          sortUTF16(a.oldObject, b.oldObject),
      );
      subjects.push({
        item,
        id,
        key: keyRead.value,
        beforeRelations: relationsRead.relations,
        entries,
      });
    }
  }
  subjects.sort((a, b) => a.id - b.id);
  return subjects;
}

function digestTagsMap(map: Map<string, number>): { tags: Array<{ tag: string; type: number }>; digest: string } {
  const tags = [...map.entries()]
    .map(([tag, type]) => ({ tag, type }))
    .sort((a, b) => sortUTF16(a.tag, b.tag));
  return { tags, digest: buildDigest(tags) };
}

function strongLinked(a: MergeMember, b: MergeMember): boolean {
  const set = new Set(a.state.strongIdentifiers);
  return b.state.strongIdentifiers.some((value) => set.has(value));
}

async function buildMergePlan(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
  members: { primary: MergeMember; others: MergeMember[] },
): Promise<MergePlanInternal> {
  const { primary, others } = members;
  const allMembers = [primary, ...others];
  const excludeIds = new Set(allMembers.map((m) => m.state.id));
  const matchStrength: "strong" | "weak" = others.every((other) => strongLinked(primary, other))
    ? "strong"
    : "weak";
  let conferenceJournalVariant = false;
  for (let i = 0; i < allMembers.length; i++) {
    for (let j = i + 1; j < allMembers.length; j++) {
      const ta = allMembers[i].state.itemType;
      const tb = allMembers[j].state.itemType;
      if (
        (ta === "conferencePaper" && tb === "journalArticle") ||
        (ta === "journalArticle" && tb === "conferencePaper")
      ) {
        conferenceJournalVariant = true;
      }
    }
  }
  const typeSet = new Set(allMembers.map((m) => m.state.itemType));
  const mixedItemType = typeSet.size > 1;
  if (matchStrength === "weak" && req.acknowledgeWeakMatch !== true) {
    if (conferenceJournalVariant) {
      fail("version_variant_conflict", "Conference and journal versions require explicit weak-match acknowledgement");
    }
    fail("weak_match_confirmation_required", "Weak duplicate match requires explicit acknowledgement");
  }
  const weakMatchAcknowledged = matchStrength === "weak" && req.acknowledgeWeakMatch === true;

  const primaryState = primary.state;

  // Fields and dateAdded
  const fieldChoices = req.fieldChoices || {};
  const fieldAfter: Record<string, string> = { ...primaryState.fieldValues };
  const sourceByKey = new Map<string, MergeMember>();
  for (const member of allMembers) sourceByKey.set(member.key, member);
  for (const field of ALLOWLIST_FIELDS) {
    if (!hasOwn(fieldChoices, field)) continue;
    const source = sourceByKey.get(fieldChoices[field]);
    if (!source) {
      fail("invalid_field_choice", "fieldChoices source is not a member of the merge group");
    }
    const value = source.state.fieldValues[field];
    if (typeof value !== "string" || value.length === 0) {
      fail("invalid_field_choice", "fieldChoices source field is empty or invalid");
    }
    fieldAfter[field] = value;
  }
  const changedFields = ALLOWLIST_FIELDS.filter((field) => fieldAfter[field] !== primaryState.fieldValues[field]);
  const unchangedFields = ALLOWLIST_FIELDS.filter((field) => fieldAfter[field] === primaryState.fieldValues[field]);
  const choiceFields = ALLOWLIST_FIELDS.filter((field) => hasOwn(fieldChoices, field)).map((field) => ({
    field,
    sourceKey: fieldChoices[field],
    before: {
      length: primaryState.fieldValues[field].length,
      digest: valueDigest(primaryState.fieldValues[field]),
    },
    after: {
      length: fieldAfter[field].length,
      digest: valueDigest(fieldAfter[field]),
    },
  }));
  let earliest: string | null = null;
  for (const member of allMembers) {
    const value = member.state.dateAdded;
    if (value !== null && (earliest === null || value < earliest)) {
      earliest = value;
    }
  }
  const finalDateAdded = earliest !== null ? earliest : primaryState.dateAdded;
  const dateAddedChanged = finalDateAdded !== primaryState.dateAdded;
  const fieldPlan = {
    choiceFields,
    changedFields,
    unchangedFields,
    dateAdded: {
      before: {
        length: (primaryState.dateAdded || "").length,
        digest: valueDigest(primaryState.dateAdded || ""),
      },
      after: {
        length: (finalDateAdded || "").length,
        digest: valueDigest(finalDateAdded || ""),
      },
      changed: dateAddedChanged,
    },
  };

  // Collections union
  const primaryBeforeKeys = [...primaryState.collectionKeys].sort(sortUTF16);
  const unionKeySet = new Set<string>();
  for (const member of allMembers) {
    for (const key of member.state.collectionKeys) unionKeySet.add(key);
  }
  const unionKeys = [...unionKeySet].sort(sortUTF16);
  const toAddKeys = unionKeys.filter((key) => !primaryBeforeKeys.includes(key));
  const keyToId = new Map<string, number>();
  for (const member of allMembers) {
    const getCollections = requireFunction(member.state.item, "getCollections");
    let raw: any;
    try {
      raw = getCollections.call(member.state.item, false);
    } catch {
      fail("native_api_shape_unexpected", "Item collections could not be read");
    }
    const ids = normalizeIdArray(raw, "Item collections");
    for (const cid of ids) {
      const collection = await collectionById(z, cid, false);
      if (!collection) continue;
      await requireLoaded(collection);
      const cidIdentity = collectionIdentity(collection, libraryID);
      if (cidIdentity.deleted) continue;
      keyToId.set(cidIdentity.key, cid);
    }
  }
  const collectionToAdd = toAddKeys.map((key) => {
    const id = keyToId.get(key);
    if (id === undefined) {
      fail("native_api_shape_unexpected", "Collection key mapping could not be resolved");
    }
    return { id, key };
  });
  const collectionsPublic = {
    primaryBeforeKeys,
    toAddKeys,
    alreadyPresentKeys: primaryBeforeKeys.filter((key) => unionKeySet.has(key)),
  };

  // Tags union (manual dominates automatic)
  const primaryTagMap = new Map<string, number>();
  for (const entry of primaryState.tags) primaryTagMap.set(entry.tag, entry.type);
  const unionTagMap = new Map<string, number>(primaryTagMap);
  for (const member of others) {
    for (const entry of member.state.tags) {
      const existing = unionTagMap.get(entry.tag);
      if (existing === undefined) unionTagMap.set(entry.tag, entry.type);
      else if (existing !== 0 && entry.type === 0) unionTagMap.set(entry.tag, 0);
    }
  }
  const tagsToAdd: Array<{ tag: string; type: number }> = [];
  const tagsToUpgrade: Array<{ tag: string; type: number }> = [];
  for (const [tag, type] of [...unionTagMap.entries()].sort((a, b) => sortUTF16(a[0], b[0]))) {
    if (!primaryTagMap.has(tag)) {
      tagsToAdd.push({ tag, type });
    } else if (primaryTagMap.get(tag) !== 0 && type === 0) {
      tagsToUpgrade.push({ tag, type: 0 });
    }
  }
  const plannedTags = digestTagsMap(unionTagMap);
  const tagsPublic = {
    primaryBeforeCount: primaryState.tagCount,
    toAddCount: tagsToAdd.length,
    toUpgradeCount: tagsToUpgrade.length,
    afterCount: primaryState.tagCount + tagsToAdd.length,
  };

  // Relations
  const primaryURI = await getItemURI(z, primary.item);
  const otherURIs: Record<string, string> = {};
  const otherUriByUri = new Map<string, string>();
  for (const member of others) {
    const uri = await getItemURI(z, member.item);
    otherURIs[member.key] = uri;
    otherUriByUri.set(uri, member.key);
  }
  const replacedPredicate = getReplacedPredicate(z);
  const primaryRelationSet = new Set(
    primaryState.relations.map((r) => r.predicate + "\u0000" + r.object),
  );
  const copy: Array<{ predicate: string; object: string }> = [];
  const copySeen = new Set<string>();
  for (const member of others) {
    const selfUri = otherURIs[member.key];
    for (const relation of member.state.relations) {
      if (relation.predicate === replacedPredicate) continue;
      if (relation.object === primaryURI || relation.object === selfUri) continue;
      const key = relation.predicate + "\u0000" + relation.object;
      if (primaryRelationSet.has(key) || copySeen.has(key)) continue;
      copySeen.add(key);
      copy.push({ predicate: relation.predicate, object: relation.object });
    }
  }
  copy.sort(
    (a, b) => sortUTF16(a.predicate, b.predicate) || sortUTF16(a.object, b.object),
  );
  const mergeTracking = others.map((member) => ({
    predicate: replacedPredicate,
    object: otherURIs[member.key],
  }));
  const plannedRelationMap = new Map<string, { predicate: string; object: string }>();
  for (const relation of primaryState.relations) {
    plannedRelationMap.set(relation.predicate + "\u0000" + relation.object, relation);
  }
  for (const relation of copy) {
    plannedRelationMap.set(relation.predicate + "\u0000" + relation.object, relation);
  }
  for (const relation of mergeTracking) {
    plannedRelationMap.set(relation.predicate + "\u0000" + relation.object, relation);
  }
  const plannedPrimaryRelations = [...plannedRelationMap.values()].sort(
    (a, b) => sortUTF16(a.predicate, b.predicate) || sortUTF16(a.object, b.object),
  );
  const subjects = await scanInboundSubjects(
    z,
    libraryID,
    otherUriByUri,
    excludeIds,
    primaryURI,
    replacedPredicate,
  );
  const inboundCount = subjects.reduce((sum, subject) => sum + subject.entries.length, 0);
  const relationsPublic = {
    toCopyCount: copy.length,
    inboundToRepointCount: inboundCount,
    mergeTrackingCount: others.length,
  };

  // Children moves
  const children: ChildMoveEntry[] = [];
  const notesFromOthers: Json[] = [];
  const attachmentsFromOthers: Json[] = [];
  let totalNotes = 0;
  let totalAttachments = 0;
  let annotationsOnAttachments = 0;
  for (const member of others) {
    let noteCount = 0;
    for (const note of member.state.notes) {
      children.push({
        item: note.item,
        id: note.id,
        key: note.key,
        oldParentID: member.state.id,
        oldParentKey: member.key,
        isNote: true,
        note,
      });
      noteCount++;
    }
    let attachmentCount = 0;
    for (const attachment of member.state.attachments) {
      children.push({
        item: attachment.item,
        id: attachment.id,
        key: attachment.key,
        oldParentID: member.state.id,
        oldParentKey: member.key,
        isNote: false,
        attachment,
      });
      attachmentCount++;
      annotationsOnAttachments += attachment.annotations.length;
    }
    notesFromOthers.push({
      itemKey: member.key,
      count: member.state.notesCount,
      digest: member.state.notesDigest,
    });
    attachmentsFromOthers.push({
      itemKey: member.key,
      count: member.state.attachmentsCount,
      digest: member.state.attachmentsDigest,
    });
    totalNotes += member.state.notesCount;
    totalAttachments += member.state.attachmentsCount;
  }
  const movedChildren = {
    notesFromOthers,
    attachmentsFromOthers,
    totalNotes,
    totalAttachments,
    annotationsOnAttachments,
  };

  // Planned primary summary
  const plannedFieldsAll: Record<string, string | null> = { ...primaryState.fieldAll };
  for (const field of ALLOWLIST_FIELDS) plannedFieldsAll[field] = fieldAfter[field];
  const plannedNotes = [...primaryState.notes];
  const plannedAttachments = [...primaryState.attachments];
  const plannedAnnotations = [...primaryState.annotations];
  for (const member of others) {
    plannedNotes.push(...member.state.notes);
    plannedAttachments.push(...member.state.attachments);
    plannedAnnotations.push(...member.state.annotations);
  }
  plannedNotes.sort((a, b) => a.id - b.id);
  plannedAttachments.sort((a, b) => a.id - b.id);
  plannedAnnotations.sort((a, b) => a.id - b.id);
  const plannedPrimarySummary: Json = {
    deleted: false,
    dateModified: primaryState.dateModified,
    dateAdded: finalDateAdded,
    itemType: primaryState.itemType,
    fieldsDigest: buildDigest(plannedFieldsAll),
    creatorCount: primaryState.creatorCount,
    creatorsDigest: primaryState.creatorsDigest,
    collectionCount: unionKeys.length,
    collectionsDigest: buildDigest(unionKeys),
    tagCount: plannedTags.tags.length,
    tagsDigest: plannedTags.digest,
    notesCount: plannedNotes.length,
    notesDigest: readNotesDigest(plannedNotes),
    attachmentsCount: plannedAttachments.length,
    attachmentsDigest: readAttachmentsDigest(plannedAttachments),
    annotationsCount: plannedAnnotations.length,
    annotationsDigest: readAnnotationsDigest(plannedAnnotations),
    relationCount: plannedPrimaryRelations.length,
    relationsDigest: buildDigest(plannedPrimaryRelations),
  };

  const before = {
    primary: { itemKey: primary.key, ...publicMemberSummary(primaryState) },
    others: others.map((member) => ({
      itemKey: member.key,
      ...publicMemberSummary(member.state),
    })),
  };
  const afterOthers = others.map((member) => {
    const clone = publicMemberSummary(member.state);
    clone.deleted = true;
    clone.notesCount = 0;
    clone.notesDigest = readNotesDigest([]);
    clone.attachmentsCount = 0;
    clone.attachmentsDigest = readAttachmentsDigest([]);
    clone.annotationsCount = 0;
    clone.annotationsDigest = readAnnotationsDigest([]);
    return { itemKey: member.key, ...clone };
  });
  const after = {
    primary: { itemKey: primary.key, ...plannedPrimarySummary },
    others: afterOthers,
  };
  const affected = {
    primaryKey: primary.key,
    otherKeys: others.map((m) => m.key),
    fieldsChangedCount: changedFields.length,
    dateAddedChanged,
    notesMoved: totalNotes,
    attachmentsMoved: totalAttachments,
    collectionsAdded: toAddKeys.length,
    tagsAdded: tagsToAdd.length,
    tagsUpgraded: tagsToUpgrade.length,
    relationsCopied: copy.length,
    inboundRelationsRepointed: inboundCount,
    mergeTrackingRelations: others.length,
    othersTrashed: others.length,
  };
  const target = {
    primaryKey: primary.key,
    otherKeys: others.map((m) => m.key),
    matchStrength,
    conferenceJournalVariant,
    mixedItemType,
  };
  const othersPublic = {
    trashedKeys: others.map((m) => m.key),
    recoverable: true,
  };
  const publicPayload: Json = {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    version: 1,
    action: "merge",
    targetType: null,
    libraryID,
    previewDigest: "",
    wouldChange: true,
    editable: true,
    warnings: [],
    secondaryWarnings: [],
    automatic: false,
    matchStrength,
    conferenceJournalVariant,
    mixedItemType,
    weakMatchAcknowledged,
    target,
    fieldPlan,
    movedChildren,
    collections: collectionsPublic,
    tags: tagsPublic,
    relations: relationsPublic,
    others: othersPublic,
    before,
    after,
    affected,
    limitations: LIMITATIONS,
    recoverable: true,
  };
  const previewDigest = buildDigest({
    tool: "library_delete",
    action: "merge",
    libraryID,
    primaryKey: primary.key,
    otherKeys: others.map((m) => m.key),
    members: allMembers.map((member) => ({
      itemKey: member.key,
      state: member.state.summary,
      notes: member.state.notes.map(notePublic),
      attachments: member.state.attachments.map(attachmentPublic),
      annotations: member.state.annotations.map(annotationPublic),
      collections: [...member.state.collectionKeys].sort(sortUTF16),
      tags: member.state.tags,
      relations: member.state.relations,
      fieldValues: member.state.fieldValues,
      identifiers: member.state.strongIdentifiers,
    })),
    fieldChoices,
    acknowledgeWeakMatch: req.acknowledgeWeakMatch === true,
    matchStrength,
    conferenceJournalVariant,
    mixedItemType,
    fieldPlan,
    movedChildren,
    collections: collectionsPublic,
    tags: tagsPublic,
    relations: relationsPublic,
    others: othersPublic,
    subjects: subjects.map((subject) => ({
      itemKey: subject.key,
      beforeRelations: subject.beforeRelations,
      entries: subject.entries,
    })),
    plannedPrimarySummary,
    afterOthers,
    affected,
    before,
    after,
    wouldChange: true,
  });
  publicPayload.previewDigest = previewDigest;
  return {
    req,
    libraryID,
    primary,
    others,
    members: allMembers,
    matchStrength,
    conferenceJournalVariant,
    mixedItemType,
    weakMatchAcknowledged,
    primaryURI,
    otherURIs,
    replacedPredicate,
    fieldChoices,
    fieldAfter,
    fieldPlan,
    finalDateAdded,
    movedChildren,
    children,
    collections: collectionsPublic,
    collectionToAdd,
    tags: tagsPublic,
    tagsToAdd,
    tagsToUpgrade,
    relationsPublic,
    relationCopy: copy,
    relationMergeTracking: mergeTracking,
    plannedPrimaryRelations,
    subjects,
    before,
    after: { primary: plannedPrimarySummary, others: afterOthers },
    affected,
    plannedPrimarySummary,
    previewDigest,
    publicPayload,
  };
}

async function resolveMergeGroup(
  z: any,
  libraryID: number,
  req: ParsedLibraryDeleteRequest,
  freshIds?: { primary: number; others: number[] },
): Promise<{ primary: MergeMember; others: MergeMember[] }> {
  const primaryKey = req.primaryKey as string;
  const otherKeys = req.otherKeys as string[];
  for (const key of [primaryKey, ...otherKeys]) {
    if (PROTECTED_KEYS.has(key)) {
      fail("protected_object", "Protected historical objects cannot be changed");
    }
  }
  let primary: MergeMember;
  let others: MergeMember[];
  if (freshIds) {
    primary = await resolveMergeMember(z, libraryID, primaryKey, freshIds.primary);
    others = [];
    for (let i = 0; i < otherKeys.length; i++) {
      others.push(await resolveMergeMember(z, libraryID, otherKeys[i], freshIds.others[i]));
    }
  } else {
    primary = await resolveMergeMember(z, libraryID, primaryKey);
    others = [];
    for (const key of otherKeys) {
      others.push(await resolveMergeMember(z, libraryID, key));
    }
  }
  return { primary, others };
}

// ---------------------------------------------------------------------------
// Merge execution, compensation and read-back
// ---------------------------------------------------------------------------

function relationKeySet(relations: Array<{ predicate: string; object: string }>): Set<string> {
  return new Set(relations.map((r) => r.predicate + "\u0000" + r.object));
}

function compareRelationSets(
  expected: Array<{ predicate: string; object: string }>,
  actual: Array<{ predicate: string; object: string }>,
): boolean {
  const a = relationKeySet(expected);
  const b = relationKeySet(actual);
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

async function freshMemberState(
  z: any,
  libraryID: number,
  member: MergeMember,
): Promise<ItemStateInternal> {
  const item = await freshItemById(z, member.state.id);
  if (!item) {
    fail("native_api_shape_unexpected", "Fresh merge member read-back failed");
  }
  return readItemState(z, item, libraryID, member.key, member.state.id);
}

async function verifyRestoredBefore(
  z: any,
  plan: MergePlanInternal,
): Promise<boolean> {
  try {
    const primaryState = await freshMemberState(z, plan.libraryID, plan.primary);
    if (!summaryEqual(plan.primary.state.summary, primaryState.summary, true)) return false;
    for (const other of plan.others) {
      const state = await freshMemberState(z, plan.libraryID, other);
      if (!summaryEqual(other.state.summary, state.summary, true)) return false;
    }
    for (const subject of plan.subjects) {
      const item = await freshItemById(z, subject.id);
      if (!item) return false;
      await requireLoaded(item);
      const identity = itemIdentity(item, plan.libraryID, subject.key, subject.id);
      if (identity.key !== subject.key) return false;
      const relations = readRelationsStrict(item).relations;
      if (!compareRelationSets(subject.beforeRelations, relations)) return false;
    }
    for (const child of plan.children) {
      const item = await freshItemById(z, child.id);
      if (!item) return false;
      await requireLoaded(item);
      const parentRead = safeGet(item, "parentItemID");
      if (!parentRead.ok || parentRead.value !== child.oldParentID) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function attemptMergeCompensation(
  z: any,
  plan: MergePlanInternal,
  _progress: any,
): Promise<boolean> {
  try {
    // 1. Restore any trashed others to live.
    for (const other of plan.others) {
      const fresh = await freshItemById(z, other.state.id);
      if (!fresh) return false;
      await requireLoaded(fresh);
      const identity = itemIdentity(fresh, plan.libraryID, other.key, other.state.id);
      const deleted = readDeletedStrict(fresh);
      if (deleted !== other.state.deleted) {
        requireNativeSetter(fresh, "deleted");
        const saveTx = requireSave(fresh);
        fresh.deleted = other.state.deleted;
        await saveTx.call(fresh);
      }
      if (identity.key !== other.key) return false;
    }
    // 2. Move children back to their original parents.
    for (const child of plan.children) {
      const fresh = await freshItemById(z, child.id);
      if (!fresh) return false;
      await requireLoaded(fresh);
      const identity = itemIdentity(fresh, plan.libraryID, child.key, child.id);
      if (identity.id !== child.id) return false;
      const parentRead = safeGet(fresh, "parentItemID");
      if (!parentRead.ok || typeof parentRead.value !== "number") return false;
      if (parentRead.value !== child.oldParentID) {
        requireNativeSetter(fresh, "parentItemID");
        const saveTx = requireSave(fresh);
        fresh.parentItemID = child.oldParentID;
        await saveTx.call(fresh);
      }
    }
    // 3. Restore subjects' original relations.
    for (const subject of plan.subjects) {
      const fresh = await freshItemById(z, subject.id);
      if (!fresh) return false;
      await requireLoaded(fresh);
      const identity = itemIdentity(fresh, plan.libraryID, subject.key, subject.id);
      if (identity.id !== subject.id) return false;
      const current = readRelationsStrict(fresh).relations;
      const expected = relationKeySet(subject.beforeRelations);
      const actual = relationKeySet(current);
      let dirty = false;
      for (const relation of current) {
        if (!expected.has(relation.predicate + "\u0000" + relation.object)) {
          const removeRelation = requireFunction(fresh, "removeRelation");
          removeRelation.call(fresh, relation.predicate, relation.object);
          dirty = true;
        }
      }
      for (const relation of subject.beforeRelations) {
        if (!actual.has(relation.predicate + "\u0000" + relation.object)) {
          const addRelation = requireFunction(fresh, "addRelation");
          addRelation.call(fresh, relation.predicate, relation.object);
          dirty = true;
        }
      }
      if (dirty) {
        const saveTx = requireSave(fresh);
        await saveTx.call(fresh);
      }
    }
    // 4. Restore the primary item to its full before state.
    const primaryFresh = await freshItemById(z, plan.primary.state.id);
    if (!primaryFresh) return false;
    await requireLoaded(primaryFresh);
    const primaryIdentity = itemIdentity(
      primaryFresh,
      plan.libraryID,
      plan.primary.key,
      plan.primary.state.id,
    );
    if (primaryIdentity.id !== plan.primary.state.id) return false;
    const beforeState = plan.primary.state;
    let primaryDirty = false;
    // fields
    const getField = requireFunction(primaryFresh, "getField");
    for (const field of ALLOWLIST_FIELDS) {
      let current: any;
      try {
        current = getField.call(primaryFresh, field);
      } catch {
        return false;
      }
      if (typeof current !== "string") return false;
      if (current !== beforeState.fieldValues[field]) {
        const setField = requireFunction(primaryFresh, "setField");
        setField.call(primaryFresh, field, beforeState.fieldValues[field]);
        primaryDirty = true;
      }
    }
    // dateAdded
    const dateRead = safeGet(primaryFresh, "dateAdded");
    if (dateRead.ok && dateRead.value !== beforeState.dateAdded) {
      requireNativeSetter(primaryFresh, "dateAdded");
      primaryFresh.dateAdded = beforeState.dateAdded;
      primaryDirty = true;
    }
    // collections
    const getCollections = requireFunction(primaryFresh, "getCollections");
    let currentCollectionIdsRaw: any;
    try {
      currentCollectionIdsRaw = getCollections.call(primaryFresh, false);
    } catch {
      return false;
    }
    const currentCollectionIds = normalizeIdArray(currentCollectionIdsRaw, "Item collections");
    const beforeCollectionIds = beforeState.collectionIds;
    for (const cid of currentCollectionIds) {
      if (!beforeCollectionIds.includes(cid)) {
        const removeFromCollection = requireFunction(primaryFresh, "removeFromCollection");
        removeFromCollection.call(primaryFresh, cid);
        primaryDirty = true;
      }
    }
    for (const cid of beforeCollectionIds) {
      if (!currentCollectionIds.includes(cid)) {
        const addToCollection = requireFunction(primaryFresh, "addToCollection");
        addToCollection.call(primaryFresh, cid);
        primaryDirty = true;
      }
    }
    // tags
    const currentTags = readTagsStrict(primaryFresh).tags;
    const beforeTagMap = new Map(beforeState.tags.map((t) => [t.tag, t.type]));
    const currentTagMap = new Map(currentTags.map((t) => [t.tag, t.type]));
    for (const entry of currentTags) {
      if (!beforeTagMap.has(entry.tag)) {
        const removeTag = requireFunction(primaryFresh, "removeTag");
        removeTag.call(primaryFresh, entry.tag);
        primaryDirty = true;
      }
    }
    for (const entry of beforeState.tags) {
      const currentType = currentTagMap.get(entry.tag);
      if (currentType === undefined) {
        const addTag = requireFunction(primaryFresh, "addTag");
        addTag.call(primaryFresh, entry.tag, entry.type);
        primaryDirty = true;
      } else if (currentType !== entry.type) {
        const removeTag = requireFunction(primaryFresh, "removeTag");
        removeTag.call(primaryFresh, entry.tag);
        const addTag = requireFunction(primaryFresh, "addTag");
        addTag.call(primaryFresh, entry.tag, entry.type);
        primaryDirty = true;
      }
    }
    // relations
    const currentRelations = readRelationsStrict(primaryFresh).relations;
    const expectedRelations = relationKeySet(beforeState.relations);
    const actualRelations = relationKeySet(currentRelations);
    for (const relation of currentRelations) {
      if (!expectedRelations.has(relation.predicate + "\u0000" + relation.object)) {
        const removeRelation = requireFunction(primaryFresh, "removeRelation");
        removeRelation.call(primaryFresh, relation.predicate, relation.object);
        primaryDirty = true;
      }
    }
    for (const relation of beforeState.relations) {
      if (!actualRelations.has(relation.predicate + "\u0000" + relation.object)) {
        const addRelation = requireFunction(primaryFresh, "addRelation");
        addRelation.call(primaryFresh, relation.predicate, relation.object);
        primaryDirty = true;
      }
    }
    if (primaryDirty) {
      const saveTx = requireSave(primaryFresh);
      await saveTx.call(primaryFresh);
    }
    return await verifyRestoredBefore(z, plan);
  } catch {
    return false;
  }
}

async function verifyMergePostState(
  z: any,
  plan: MergePlanInternal,
): Promise<{ ok: boolean; after?: Json }> {
  try {
    const primaryState = await freshMemberState(z, plan.libraryID, plan.primary);
    if (!summaryEqual(plan.plannedPrimarySummary, primaryState.summary, true)) return { ok: false };
    if (primaryState.deleted !== false) return { ok: false };
    const afterOthers: Json[] = [];
    for (let i = 0; i < plan.others.length; i++) {
      const other = plan.others[i];
      const state = await freshMemberState(z, plan.libraryID, other);
      const planned = plan.after.others[i];
      if (!summaryEqual(planned, state.summary, true)) return { ok: false };
      if (state.deleted !== true) return { ok: false };
      if (state.notesCount !== 0 || state.attachmentsCount !== 0) return { ok: false };
      afterOthers.push({ itemKey: other.key, ...summaryClone(state.summary) });
    }
    for (const subject of plan.subjects) {
      const item = await freshItemById(z, subject.id);
      if (!item) return { ok: false };
      await requireLoaded(item);
      const identity = itemIdentity(item, plan.libraryID, subject.key, subject.id);
      if (identity.id !== subject.id) return { ok: false };
      const expected = subject.beforeRelations.map((r) => ({ ...r }));
      for (const entry of subject.entries) {
        const idx = expected.findIndex(
          (r) => r.predicate === entry.predicate && r.object === entry.oldObject,
        );
        if (idx >= 0) expected.splice(idx, 1);
        if (!expected.some((r) => r.predicate === entry.predicate && r.object === entry.newObject)) {
          expected.push({ predicate: entry.predicate, object: entry.newObject });
        }
      }
      const relations = readRelationsStrict(item).relations;
      if (!compareRelationSets(expected, relations)) return { ok: false };
    }
    return {
      ok: true,
      after: {
        primary: { itemKey: plan.primary.key, ...summaryClone(primaryState.summary) },
        others: afterOthers,
      },
    };
  } catch {
    return { ok: false };
  }
}

async function executeMergePlan(
  z: any,
  plan: MergePlanInternal,
  req: ParsedLibraryDeleteRequest,
): Promise<Json> {
  const primaryItem = plan.primary.item;
  const primaryBefore = plan.primary.state;
  const progress: Json = {};

  // Precheck native write APIs before mutating anything.
  requireNativeSetter(primaryItem, "deleted");
  requireSave(primaryItem);
  if (plan.fieldPlan.changedFields.length > 0) {
    requireFunction(primaryItem, "setField");
  }
  if (plan.fieldPlan.dateAdded.changed) {
    requireNativeSetter(primaryItem, "dateAdded");
  }
  if (plan.collectionToAdd.length > 0) {
    requireFunction(primaryItem, "addToCollection");
  }
  if (plan.tagsToAdd.length > 0 || plan.tagsToUpgrade.length > 0) {
    requireFunction(primaryItem, "addTag");
  }
  if (plan.relationCopy.length > 0 || plan.relationMergeTracking.length > 0) {
    requireFunction(primaryItem, "addRelation");
  }
  for (const child of plan.children) {
    requireNativeSetter(child.item, "parentItemID");
    requireSave(child.item);
  }
  for (const other of plan.others) {
    requireNativeSetter(other.item, "deleted");
    requireSave(other.item);
  }
  for (const subject of plan.subjects) {
    requireFunction(subject.item, "removeRelation");
    requireFunction(subject.item, "addRelation");
    requireSave(subject.item);
  }

  try {
    // Step 1: primary fields/dateAdded/collections/tags/copied relations (in memory).
    for (const field of ALLOWLIST_FIELDS) {
      const afterValue = plan.fieldAfter[field];
      if (afterValue !== primaryBefore.fieldValues[field]) {
        primaryItem.setField(field, afterValue);
      }
    }
    if (plan.fieldPlan.dateAdded.changed) {
      primaryItem.dateAdded = plan.finalDateAdded;
    }
    for (const entry of plan.collectionToAdd) {
      primaryItem.addToCollection(entry.id);
    }
    for (const entry of plan.tagsToAdd) {
      primaryItem.addTag(entry.tag, entry.type);
    }
    for (const entry of plan.tagsToUpgrade) {
      primaryItem.addTag(entry.tag, entry.type);
    }
    for (const relation of plan.relationCopy) {
      primaryItem.addRelation(relation.predicate, relation.object);
    }
    // Inbound subject repoint and save.
    for (const subject of plan.subjects) {
      for (const entry of subject.entries) {
        subject.item.removeRelation(entry.predicate, entry.oldObject);
        subject.item.addRelation(entry.predicate, entry.newObject);
      }
      await subject.item.saveTx();
    }
    // Step 2: move children to primary and save children first.
    for (const child of plan.children) {
      child.item.parentItemID = primaryItem.id;
      await child.item.saveTx();
    }
    // Step 3: primary merge-tracking relations and one save.
    for (const relation of plan.relationMergeTracking) {
      primaryItem.addRelation(relation.predicate, relation.object);
    }
    await primaryItem.saveTx();
    progress.primarySaved = true;
    // Step 4: trash others (recoverable).
    for (const other of plan.others) {
      other.item.deleted = true;
      await other.item.saveTx();
    }
  } catch {
    const recovered = await attemptMergeCompensation(z, plan, progress);
    const recovery = { attempted: true, recovered };
    if (recovered) {
      fail("write_failed", "Merge failed; previous state was restored", {
        recovery,
        changed: false,
        verified: false,
        readback: false,
      });
    }
    fail("recovery_failed", "Merge failed and previous state could not be restored", {
      recovery,
      changed: false,
      verified: false,
      readback: false,
    });
  }
  const verified = await verifyMergePostState(z, plan);
  if (!verified.ok || !verified.after) {
    const recovered = await attemptMergeCompensation(z, plan, progress);
    const recovery = { attempted: true, recovered };
    if (recovered) {
      fail("readback_mismatch", "Merge read-back did not match the plan; previous state was restored", {
        recovery,
        changed: false,
        verified: false,
        readback: false,
      });
    }
    fail("recovery_failed", "Merge read-back did not match and previous state could not be restored", {
      recovery,
      changed: false,
      verified: false,
      readback: false,
    });
  }
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    version: 1,
    action: "merge",
    targetType: null,
    libraryID: plan.libraryID,
    changed: true,
    wouldChange: true,
    verified: true,
    readback: true,
    recovery: { attempted: false, recovered: false },
    automatic: false,
    matchStrength: plan.matchStrength,
    conferenceJournalVariant: plan.conferenceJournalVariant,
    mixedItemType: plan.mixedItemType,
    weakMatchAcknowledged: plan.weakMatchAcknowledged,
    primaryKey: plan.primary.key,
    otherKeys: plan.others.map((m) => m.key),
    fieldPlan: plan.fieldPlan,
    before: plan.before,
    after: verified.after,
    affected: plan.affected,
    others: {
      trashedKeys: plan.others.map((m) => m.key),
      recoverable: true,
    },
    limitations: LIMITATIONS,
    recoverable: true,
    restoreHint: RESTORE_HINT,
  };
}

// ---------------------------------------------------------------------------
// Public handler
// ---------------------------------------------------------------------------

export async function handleLibraryDelete(input: unknown): Promise<Json> {
  const req = parseLibraryDeleteRequest(input);
  const z = getZotero();
  const ctx = resolveLibraryContext(z, req);
  if (req.action === "merge") {
    let members: { primary: MergeMember; others: MergeMember[] };
    if (!req.execute) {
      members = await resolveMergeGroup(z, ctx.libraryID, req);
      const plan = await buildMergePlan(z, ctx.libraryID, req, members);
      return plan.publicPayload;
    }
    // Execution: recalculate fresh and compare with the expected digest.
    // First resolve fresh by key to obtain IDs, then reload by ID with noCache.
    const initial = await resolveMergeGroup(z, ctx.libraryID, req).catch((error) => {
      if (
        isLibraryDeleteError(error) &&
        ["item_not_found", "item_trash", "item_in_trash", "not_a_regular_item", "protected_object", "version_variant_conflict", "weak_match_confirmation_required"].includes(error.code)
      ) {
        fail("preview_stale", "Merge state changed since the preview; request a new preview before executing", {
          currentDigest: null,
          wouldChange: true,
          causeCode: error.code,
        });
      }
      throw error;
    });
    let plan: MergePlanInternal;
    try {
      const freshMembers = await resolveMergeGroup(z, ctx.libraryID, req, {
        primary: initial.primary.state.id,
        others: initial.others.map((m) => m.state.id),
      });
      plan = await buildMergePlan(z, ctx.libraryID, req, freshMembers);
    } catch (error) {
      if (
        isLibraryDeleteError(error) &&
        ["item_not_found", "item_in_trash", "not_a_regular_item", "invalid_field_choice", "version_variant_conflict", "weak_match_confirmation_required", "protected_object"].includes(error.code)
      ) {
        fail("preview_stale", "Merge state changed since the preview; request a new preview before executing", {
          currentDigest: null,
          wouldChange: true,
          causeCode: error.code,
        });
      }
      throw error;
    }
    if (plan.previewDigest !== req.expectedDigest) {
      fail("preview_stale", "Merge state changed since the preview; request a new preview before executing", {
        currentDigest: plan.previewDigest,
        wouldChange: true,
      });
    }
    return executeMergePlan(z, plan, req);
  }

  if (req.action === "trash" || req.action === "restore") {
    if (!req.execute) {
      let plan: TrashPlan;
      if (req.targetType === "item") {
        plan = await itemTrashPlan(z, ctx.libraryID, req);
      } else if (req.targetType === "collection") {
        const key = req.collectionKey as string;
        const found = await collectionLookupByKey(z, ctx.libraryID, key);
        if (!found) {
          fail("collection_not_found", "Collection was not found in the selected library");
        }
        const idRead = safeGet(found, "id");
        const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
        if (id === null) {
          fail("native_api_shape_unexpected", "Collection identity had an unexpected shape");
        }
        const collection = await collectionById(z, id, true);
        if (!collection) {
          fail("collection_not_found", "Collection was not found in the selected library");
        }
        plan = await buildCollectionTrashPlan(z, ctx.libraryID, req, collection, key, id);
      } else {
        plan = await buildSavedSearchTrashPlan(z, ctx.libraryID, req, true);
      }
      return {
        success: true,
        readOnly: true,
        executed: false,
        mode: "preview",
        version: 1,
        action: plan.action,
        targetType: plan.targetType,
        libraryID: plan.libraryID,
        previewDigest: plan.previewDigest,
        wouldChange: plan.wouldChange,
        editable: true,
        warnings: [],
        target: plan.target,
        before: plan.before,
        after: plan.after,
        affected: plan.affected,
      };
    }
    let plan: TrashPlan;
    try {
      if (req.targetType === "item") {
        plan = await itemTrashPlan(z, ctx.libraryID, req);
      } else if (req.targetType === "collection") {
        const key = req.collectionKey as string;
        const found = await collectionLookupByKey(z, ctx.libraryID, key);
        if (!found) {
          fail("collection_not_found", "Collection was not found in the selected library");
        }
        const idRead = safeGet(found, "id");
        const id = positiveSafeInteger(idRead.ok ? idRead.value : null);
        if (id === null) {
          fail("native_api_shape_unexpected", "Collection identity had an unexpected shape");
        }
        const collection = await collectionById(z, id, true);
        if (!collection) {
          fail("collection_not_found", "Collection was not found in the selected library");
        }
        plan = await buildCollectionTrashPlan(z, ctx.libraryID, req, collection, key, id);
      } else {
        plan = await buildSavedSearchTrashPlan(z, ctx.libraryID, req, true);
      }
    } catch (error) {
      if (
        isLibraryDeleteError(error) &&
        ["item_not_found", "item_in_trash", "collection_not_found", "saved_search_not_found", "conflicting_identifier", "not_a_regular_item", "identity_mismatch"].includes(error.code)
      ) {
        fail("preview_stale", "Target state changed since the preview; request a new preview before executing", {
          currentDigest: null,
          wouldChange: true,
          causeCode: error.code,
        });
      }
      throw error;
    }
    if (plan.previewDigest !== req.expectedDigest) {
      fail("preview_stale", "Target state changed since the preview; request a new preview before executing", {
        currentDigest: plan.previewDigest,
        wouldChange: plan.wouldChange,
      });
    }
    return executeTrashPlan(z, plan, req);
  }
  fail("invalid_request", "Unsupported request");
}

export function buildLibraryDeleteInputSchema(): Json {
  const key = {
    type: "string",
    minLength: 1,
    maxLength: MAX_KEY_LENGTH,
    pattern: "^[^\\u0000-\\u001f\\u007f]+$",
  };
  const fieldChoicesProperties: Json = {};
  for (const field of ALLOWLIST_FIELDS) {
    fieldChoicesProperties[field] = { type: "string", minLength: 1, maxLength: MAX_KEY_LENGTH };
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["trash", "restore", "merge"] },
      targetType: { type: "string", enum: ["item", "collection", "savedSearch"] },
      libraryID: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      libraryRef: { type: "string", pattern: "^(user|group/[1-9][0-9]*)$" },
      itemKey: key,
      collectionKey: key,
      savedSearchKey: key,
      savedSearchID: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      primaryKey: key,
      otherKeys: { type: "array", items: key, minItems: 1, maxItems: MAX_OTHERS },
      fieldChoices: {
        type: "object",
        additionalProperties: false,
        properties: fieldChoicesProperties,
      },
      acknowledgeWeakMatch: { type: "boolean" },
      execute: { type: "boolean", default: false },
      expectedDigest: { type: "string", pattern: "^[0-9a-f]{32}$" },
    },
    oneOf: [
      {
        properties: { action: { const: "merge" } },
        required: ["action", "primaryKey", "otherKeys"],
        not: {
          anyOf: [
            { required: ["targetType"] },
            { required: ["itemKey"] },
            { required: ["collectionKey"] },
            { required: ["savedSearchKey"] },
            { required: ["savedSearchID"] },
          ],
        },
      },
      {
        properties: { action: { enum: ["trash", "restore"] }, targetType: { const: "item" } },
        required: ["action", "targetType", "itemKey"],
        not: {
          anyOf: [
            { required: ["collectionKey"] },
            { required: ["savedSearchKey"] },
            { required: ["savedSearchID"] },
            { required: ["primaryKey"] },
            { required: ["otherKeys"] },
            { required: ["fieldChoices"] },
            { required: ["acknowledgeWeakMatch"] },
          ],
        },
      },
      {
        properties: { action: { enum: ["trash", "restore"] }, targetType: { const: "collection" } },
        required: ["action", "targetType", "collectionKey"],
        not: {
          anyOf: [
            { required: ["itemKey"] },
            { required: ["savedSearchKey"] },
            { required: ["savedSearchID"] },
            { required: ["primaryKey"] },
            { required: ["otherKeys"] },
            { required: ["fieldChoices"] },
            { required: ["acknowledgeWeakMatch"] },
          ],
        },
      },
      {
        properties: { action: { enum: ["trash", "restore"] }, targetType: { const: "savedSearch" } },
        required: ["action", "targetType"],
        anyOf: [{ required: ["savedSearchKey"] }, { required: ["savedSearchID"] }],
        not: {
          anyOf: [
            { required: ["itemKey"] },
            { required: ["collectionKey"] },
            { required: ["primaryKey"] },
            { required: ["otherKeys"] },
            { required: ["fieldChoices"] },
            { required: ["acknowledgeWeakMatch"] },
          ],
        },
      },
    ],
  };
}

export const LIBRARY_DELETE_TOOL_DESCRIPTION =
  "Protected strict library delete, restore and recoverable merge (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or object access). Accepts one strict object (additionalProperties false) with action trash, restore or merge. trash/restore require targetType item, collection or savedSearch and only the matching key fields: itemKey; collectionKey; savedSearchKey and/or savedSearchID (both must agree, otherwise conflicting_identifier). Only recoverable trash is supported: permanent, erase, deleteItems and force are rejected as invalid_request, and nothing is ever erased. The selected library must exist, be editable (library_not_editable / library_permission_unknown) and report hasTrash true before any change (trash_unavailable otherwise). Protected historical objects W95FGGAA, SMDZP6N4, HHA6DSPP and IDJKIASV are always rejected with protected_object. Items must be regular active items in the selected library (item_not_found / not_a_regular_item); collection trash marks the target and its live descendant collections in the trash without moving items or passing deleteItems, and restore restores only the target while descendants remain in the trash and parentDeleted is reported; saved search trash/restore only toggles the deleted flag and keeps name, joinMode and conditions unchanged. Every trash/restore is a read-only preview unless execute:true with the 32-character lowercase hex previewDigest from a fresh preview (preview_required / preview_stale); already-in-target-state calls are idempotent no-ops without native writes. Execution uses the native deleted flag setter and saveTx, reads back fresh objects and checks invariants, and compensates natively on write failure or read-back mismatch, reporting write_failed, readback_mismatch or recovery_failed with recovery {attempted, recovered}. merge requires primaryKey and 1-20 unique otherKeys of live regular items in the same library; fieldChoices may pick primaryKey/otherKeys as the source for allowlist fields title, date, abstractNote, language, shortTitle and extra (non-allowlist field, non-member source or empty source returns invalid_field_choice). Merge keeps the primary item's fields by default, sets dateAdded to the earliest in the group, unions active collections and tags (manual tags dominate, upgrading automatic primary tags), copies others' non-merge outgoing relations without self/primary loops, repoints live same-library inbound non-merge relations to the primary, moves all child notes and attachments (including individually trashed ones) to the primary without rewriting note HTML, adds dc:replaces merge-tracking relations to the primary, saves the primary exactly once, and moves each other item to the recoverable trash without erasing or rewriting its own fields, tags, collections or relations. Weak matches (primary does not share a normalized DOI/ISBN/PMID with every other) fail with weak_match_confirmation_required, and conference/journal version variants fail with version_variant_conflict, unless acknowledgeWeakMatch:true is explicitly supplied; automatic is always false and nothing is ever merged automatically. Merge is previewed first and executed only with execute:true and the matching expectedDigest; execution re-reads fresh objects, verifies all planned state, and compensates natively in reverse on failure or read-back mismatch. Limitations are reported as stable categories: note_key_references_not_rewritten, restore_does_not_move_children_back, other_item_relations_not_rewritten, other_outgoing_replaces_not_copied. Responses contain only keys, ids, counts, digests, booleans and stable categories, never titles, field values, note content, comments, paths, URLs or native error text; failures are -32603 stable codes without input echo. The library-wide update concept is not exposed as a separate literal tool; legacy tools are unchanged.";
