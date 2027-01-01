/**
 * M06 item-tag write path (hardened write_tag).
 *
 * Pure parsing completes before any Zotero access. Execution uses only native
 * Zotero.Item tag APIs, saves at most once, reads back independently and tries
 * to restore the recorded before state on any save/read-back failure. Errors
 * and logs carry stable codes and safe counts only, never raw tag names, item
 * keys, library ids or native error text. No direct database, network or
 * dynamic code paths exist here.
 */

type Json = Record<string, any>;

export const PROTECTED_TAG_NAMES: readonly string[] = [
  "#MinerU-Parse",
  "#MinerU-Parsed",
];
export const MAX_TAG_NAME_LENGTH = 255;
export const MAX_TAGS_PER_REQUEST = 100;

export type TagType = 0 | 1;
export type TagWriteAction = "add" | "remove" | "set";
export type TagWriteScope = "manual" | "all";

export interface TagEntry {
  tag: string;
  type: TagType;
}

export interface ParsedTagEntry extends TagEntry {
  explicitType: boolean;
}

export interface ParsedTagWriteRequest {
  action: TagWriteAction;
  tags: ParsedTagEntry[];
  scope?: TagWriteScope;
  libraryID?: number;
  libraryRef?: string;
  itemKey?: string;
  itemID?: number;
}

export interface TagWriteErrorDetails {
  [key: string]: boolean | number | string | null | Json;
}

export class TagWriteError extends Error {
  readonly code: string;
  readonly details: TagWriteErrorDetails;

  constructor(
    code: string,
    message: string,
    details: TagWriteErrorDetails = {},
  ) {
    super(message);
    this.name = "TagWriteError";
    this.code = code;
    this.details = details;
  }
}

export function isTagWriteError(error: unknown): error is TagWriteError {
  return error instanceof TagWriteError;
}

function fail(
  code: string,
  message: string,
  details: TagWriteErrorDetails = {},
): never {
  throw new TagWriteError(code, message, details);
}

function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const ASCII_CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Normalize and validate a caller tag name: trim + NFC, 1..255 UTF-16 units,
 * no ASCII control characters, no lone surrogate. Returns null when invalid.
 */
export function normalizeTagName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (hasLoneSurrogate(raw)) return null;
  const normalized = raw.trim().normalize("NFC");
  if (
    normalized.length < 1 ||
    normalized.length > MAX_TAG_NAME_LENGTH ||
    ASCII_CONTROL.test(normalized) ||
    hasLoneSurrogate(normalized)
  ) {
    return null;
  }
  return normalized;
}

export function isProtectedTagName(tag: string): boolean {
  return PROTECTED_TAG_NAMES.includes(tag);
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : null;
}

const ACTIONS = new Set<TagWriteAction>(["add", "remove", "set"]);
const ALLOWED_KEYS = new Set([
  "action",
  "tags",
  "scope",
  "libraryID",
  "libraryRef",
  "itemKey",
  "itemID",
]);
const TAG_OBJECT_KEYS = new Set(["tag", "type"]);
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;

function parseTagEntry(raw: unknown): ParsedTagEntry {
  if (typeof raw === "string") {
    const tag = normalizeTagName(raw);
    if (tag === null) {
      fail("invalid_tag", "Each tag must be a non-empty bounded string without control characters or lone surrogates");
    }
    return { tag, type: 0, explicitType: false };
  }
  if (!isPlainObject(raw)) {
    fail("invalid_tag", "Each tag must be a string or an object with tag and type");
  }
  const keys = Object.keys(raw);
  if (
    keys.length !== 2 ||
    keys.some((key) => !TAG_OBJECT_KEYS.has(key)) ||
    !Object.prototype.hasOwnProperty.call(raw, "tag") ||
    !Object.prototype.hasOwnProperty.call(raw, "type")
  ) {
    fail("invalid_tag", "Each tag object must contain exactly tag and type");
  }
  const tag = normalizeTagName(raw.tag);
  if (tag === null) {
    fail("invalid_tag", "Tag name must be a non-empty bounded string without control characters or lone surrogates");
  }
  if (raw.type !== 0 && raw.type !== 1) {
    fail("invalid_tag", "Tag type must be 0 or 1");
  }
  return { tag, type: raw.type as TagType, explicitType: true };
}

/**
 * Strict structural validation for write_tag. Runs after the unified write
 * permission gate and before any library, item or native method access.
 */
export function parseTagWriteRequest(input: unknown): ParsedTagWriteRequest {
  if (Array.isArray(input)) {
    fail("invalid_request", "Tag writes accept exactly one request object; batch arrays are not supported");
  }
  if (!isPlainObject(input)) {
    fail("invalid_request", "Tag write request must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      fail("invalid_request", "Tag write request contains an unsupported property");
    }
  }
  if (typeof input.action !== "string" || !ACTIONS.has(input.action as TagWriteAction)) {
    fail("invalid_request", "action must be add, remove or set");
  }
  const action = input.action as TagWriteAction;

  if (!Object.prototype.hasOwnProperty.call(input, "tags") || !Array.isArray(input.tags)) {
    fail("invalid_request", "tags must be an array");
  }
  const rawTags = input.tags as unknown[];
  if (action === "set") {
    if (rawTags.length > MAX_TAGS_PER_REQUEST) {
      fail("invalid_request", "set accepts at most 100 tags");
    }
  } else if (rawTags.length < 1 || rawTags.length > MAX_TAGS_PER_REQUEST) {
    fail("invalid_request", `${action} requires between 1 and 100 tags`);
  }

  const parsed: ParsedTagWriteRequest = { action, tags: [] };
  if (action === "set") {
    if (Object.prototype.hasOwnProperty.call(input, "scope")) {
      if (input.scope !== "manual" && input.scope !== "all") {
        fail("invalid_request", "scope must be manual or all");
      }
      parsed.scope = input.scope as TagWriteScope;
    } else {
      parsed.scope = "manual";
    }
  } else if (Object.prototype.hasOwnProperty.call(input, "scope")) {
    fail("invalid_request", "scope is only valid for action set");
  }

  if (Object.prototype.hasOwnProperty.call(input, "libraryID")) {
    const id = positiveSafeInteger(input.libraryID);
    if (id === null) {
      fail("invalid_request", "libraryID must be a positive safe integer");
    }
    parsed.libraryID = id;
  }
  if (Object.prototype.hasOwnProperty.call(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "libraryRef must be user or group/<groupID>");
    }
    parsed.libraryRef = input.libraryRef;
  }
  if (Object.prototype.hasOwnProperty.call(input, "itemKey")) {
    if (
      typeof input.itemKey !== "string" ||
      input.itemKey.trim().length === 0 ||
      input.itemKey.length > 128 ||
      ASCII_CONTROL.test(input.itemKey)
    ) {
      fail("invalid_request", "itemKey must be a non-empty bounded string without control characters");
    }
    parsed.itemKey = input.itemKey;
  }
  if (Object.prototype.hasOwnProperty.call(input, "itemID")) {
    const id = positiveSafeInteger(input.itemID);
    if (id === null) {
      fail("invalid_request", "itemID must be a positive safe integer");
    }
    parsed.itemID = id;
  }
  if (parsed.itemKey === undefined && parsed.itemID === undefined) {
    fail("invalid_request", "write_tag requires itemKey or itemID");
  }

  const entries = rawTags.map(parseTagEntry);
  if (action === "set" && parsed.scope === "manual") {
    for (const entry of entries) {
      if (entry.type === 1) {
        fail("invalid_request", "set with scope manual cannot include automatic (type 1) tag entries");
      }
    }
  }

  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.tag)) {
      fail("duplicate_tag", "Normalized tag names must be unique within a request");
    }
    seen.add(entry.tag);
  }
  for (const entry of entries) {
    if (isProtectedTagName(entry.tag)) {
      fail("protected_tag", "Protected MinerU tags cannot be modified by tag writes");
    }
  }
  parsed.tags = entries;
  return parsed;
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!z) fail("native_api_unavailable", "Zotero item API is unavailable");
  return z;
}

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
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

function resolveLibraryID(
  z: any,
  req: ParsedTagWriteRequest,
): { libraryID: number; editable: boolean } {
  const libraries = z.Libraries;
  if (!libraries || typeof libraries.get !== "function") {
    fail("native_api_unavailable", "Zotero library API is unavailable");
  }
  const userID = positiveId(libraries.userLibraryID);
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
        fail("unknown_library", "Group library could not be resolved");
      }
      const localID = positiveId(local);
      if (localID === null) {
        fail("unknown_library", "Unknown group library");
      }
      refID = localID;
    }
    if (req.libraryID !== undefined && req.libraryID !== refID) {
      fail("invalid_request", "Conflicting libraryRef and libraryID");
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
  const editable = safeGet(library, "editable");
  return {
    libraryID: resolved,
    editable: editable.ok && editable.value === true,
  };
}

async function locateItem(
  z: any,
  libraryID: number,
  req: ParsedTagWriteRequest,
): Promise<any> {
  const items = z.Items;
  if (
    !items ||
    typeof items.getAsync !== "function" ||
    typeof items.getByLibraryAndKeyAsync !== "function"
  ) {
    fail("native_api_unavailable", "Zotero item lookup API is unavailable");
  }
  let item: any = null;
  if (req.itemID !== undefined) {
    try {
      item = await items.getAsync(req.itemID);
    } catch {
      fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
    }
    if (!item) fail("item_not_found", "Item not found in the selected library");
    const idRead = safeGet(item, "id");
    const keyRead = safeGet(item, "key");
    const libRead = safeGet(item, "libraryID");
    if (
      idRead.value !== req.itemID ||
      typeof keyRead.value !== "string" ||
      keyRead.value.length === 0 ||
      libRead.value !== libraryID
    ) {
      fail("item_not_found", "Item not found in the selected library");
    }
    if (req.itemKey !== undefined && keyRead.value !== req.itemKey) {
      fail("item_not_found", "Item not found in the selected library");
    }
  } else {
    try {
      item = await items.getByLibraryAndKeyAsync(libraryID, req.itemKey);
    } catch {
      fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
    }
    if (!item) fail("item_not_found", "Item not found in the selected library");
    const keyRead = safeGet(item, "key");
    const libRead = safeGet(item, "libraryID");
    if (
      typeof keyRead.value !== "string" ||
      keyRead.value !== req.itemKey ||
      libRead.value !== libraryID
    ) {
      fail("item_not_found", "Item not found in the selected library");
    }
  }
  return item;
}

function requireItemMethods(item: any): void {
  const methods = ["getTags", "setTags", "addTag", "removeTag", "saveTx"];
  for (const method of methods) {
    let fn: any;
    try {
      fn = item[method];
    } catch {
      fn = undefined;
    }
    if (typeof fn !== "function") {
      fail("native_api_unavailable", "Required native item tag API is unavailable");
    }
  }
}

function readIdentity(item: any, libraryID: number): { id: number; key: string } {
  const id = positiveId(safeGet(item, "id").value);
  const key = safeGet(item, "key");
  const lib = safeGet(item, "libraryID");
  if (
    id === null ||
    !key.ok ||
    typeof key.value !== "string" ||
    key.value.length === 0 ||
    !lib.ok ||
    lib.value !== libraryID
  ) {
    fail("native_api_shape_unexpected", "Item identity had an unexpected shape");
  }
  return { id, key: key.value as string };
}

function canonicalTags(rows: unknown): TagEntry[] {
  if (!Array.isArray(rows)) {
    fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
  }
  const seen = new Set<string>();
  const out: TagEntry[] = [];
  for (const row of rows) {
    const tag = safeGet(row, "tag");
    const type = safeGet(row, "type");
    if (!tag.ok || typeof tag.value !== "string" || tag.value.length === 0) {
      fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
    }
    let normalizedType: TagType;
    if (type.value === undefined || type.value === null || type.value === 0 || type.value === "0") {
      normalizedType = 0;
    } else if (type.value === 1 || type.value === "1") {
      normalizedType = 1;
    } else {
      fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
    }
    const normalized = String(tag.value).normalize("NFC");
    if (seen.has(normalized)) {
      fail("native_api_shape_unexpected", "Item tags had an unexpected duplicate shape");
    }
    seen.add(normalized);
    out.push({ tag: normalized, type: normalizedType });
  }
  out.sort((a, b) => {
    if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
    return a.type - b.type;
  });
  return out;
}

function readItemTags(item: any): TagEntry[] {
  let raw: unknown;
  try {
    raw = item.getTags();
  } catch {
    fail("native_api_shape_unexpected", "Item tags could not be read");
  }
  return canonicalTags(raw);
}

async function readBackTags(
  z: any,
  itemID: number,
  libraryID: number,
): Promise<{ tags: TagEntry[]; key: string }> {
  const items = z.Items;
  if (items && typeof items.reload === "function") {
    try {
      await items.reload([itemID], ["tags"]);
    } catch {
      fail("readback_mismatch", "Independent tag read-back failed");
    }
  }
  let fresh: any;
  try {
    fresh = await items.getAsync(itemID);
  } catch {
    fail("readback_mismatch", "Independent tag read-back failed");
  }
  if (!fresh) fail("readback_mismatch", "Independent tag read-back failed");
  const identity = readIdentity(fresh, libraryID);
  if (identity.id !== itemID) {
    fail("readback_mismatch", "Independent tag read-back failed");
  }
  return { tags: readItemTags(fresh), key: identity.key };
}

function tagsEqual(left: TagEntry[], right: TagEntry[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].tag !== right[i].tag || left[i].type !== right[i].type) {
      return false;
    }
  }
  return true;
}

function computeExpected(
  action: TagWriteAction,
  scope: TagWriteScope | undefined,
  before: TagEntry[],
  requested: ParsedTagEntry[],
): TagEntry[] {
  if (action === "add") {
    const map = new Map<string, TagType>();
    for (const entry of before) map.set(entry.tag, entry.type);
    for (const entry of requested) {
      if (map.has(entry.tag)) {
        if (map.get(entry.tag) !== entry.type) {
          fail("tag_type_conflict", "A requested tag already exists on the item with a different type");
        }
      } else {
        map.set(entry.tag, entry.type);
      }
    }
    return [...map.entries()]
      .map(([tag, type]) => ({ tag, type }))
      .sort((a, b) => (a.tag !== b.tag ? (a.tag < b.tag ? -1 : 1) : a.type - b.type));
  }
  if (action === "remove") {
    const removeAny = new Set<string>();
    const removeTyped = new Map<string, TagType>();
    for (const entry of requested) {
      if (entry.explicitType) removeTyped.set(entry.tag, entry.type);
      else removeAny.add(entry.tag);
    }
    return before
      .filter((entry) => {
        if (removeAny.has(entry.tag)) return false;
        if (removeTyped.has(entry.tag) && removeTyped.get(entry.tag) === entry.type) {
          return false;
        }
        return true;
      })
      .sort((a, b) => (a.tag !== b.tag ? (a.tag < b.tag ? -1 : 1) : a.type - b.type));
  }
  // set
  const requestMap = new Map<string, TagType>();
  for (const entry of requested) requestMap.set(entry.tag, entry.type);
  if (scope === "manual") {
    for (const entry of before) {
      if (entry.tag && isProtectedTagName(entry.tag) && entry.type === 0) {
        fail("protected_tag", "Protected MinerU tags cannot be removed by tag writes");
      }
      if (
        entry.type === 1 &&
        requestMap.has(entry.tag)
      ) {
        fail("tag_type_conflict", "A requested manual tag already exists on the item as automatic");
      }
    }
    const result = new Map<string, TagType>();
    for (const entry of before) {
      if (entry.type === 1) result.set(entry.tag, 1);
    }
    for (const entry of requested) result.set(entry.tag, 0);
    return [...result.entries()]
      .map(([tag, type]) => ({ tag, type }))
      .sort((a, b) => (a.tag !== b.tag ? (a.tag < b.tag ? -1 : 1) : a.type - b.type));
  }
  // scope all
  for (const entry of before) {
    if (isProtectedTagName(entry.tag)) {
      fail("protected_tag", "Protected MinerU tags cannot be removed or changed by tag writes");
    }
  }
  return [...requestMap.entries()]
    .map(([tag, type]) => ({ tag, type }))
    .sort((a, b) => (a.tag !== b.tag ? (a.tag < b.tag ? -1 : 1) : a.type - b.type));
}

async function attemptRecovery(
  z: any,
  item: any,
  libraryID: number,
  identity: { id: number; key: string },
  before: TagEntry[],
): Promise<{ attempted: boolean; recovered: boolean }> {
  try {
    item.setTags(before.map((entry) => ({ tag: entry.tag, type: entry.type })));
    await item.saveTx();
  } catch {
    // Best effort; verification below is authoritative.
  }
  try {
    const actual = await readBackTags(z, identity.id, libraryID);
    return {
      attempted: true,
      recovered: actual.key === identity.key && tagsEqual(actual.tags, before),
    };
  } catch {
    return { attempted: true, recovered: false };
  }
}

export async function executeTagWrite(
  req: ParsedTagWriteRequest,
): Promise<Json> {
  const z = getZotero();
  const { libraryID, editable } = resolveLibraryID(z, req);
  const item = await locateItem(z, libraryID, req);
  if (!editable) {
    fail("library_not_editable", "Selected library is not editable");
  }
  requireItemMethods(item);
  const identity = readIdentity(item, libraryID);
  const before = readItemTags(item);
  const expected = computeExpected(
    req.action,
    req.scope,
    before,
    req.tags,
  );
  const changed = !tagsEqual(before, expected);

  if (!changed) {
    const current = await readBackTags(z, identity.id, libraryID);
    if (current.key !== identity.key || !tagsEqual(current.tags, before)) {
      fail(
        "readback_mismatch",
        "Item tags could not be verified without a change",
        { verified: false, readback: false, changed: false },
      );
    }
    const result: Json = {
      success: true,
      readOnly: false,
      executed: true,
      action: req.action,
      ...(req.action === "set" ? { scope: req.scope } : {}),
      libraryID,
      item: { key: identity.key, id: identity.id },
      beforeTags: before.map((entry) => ({ ...entry })),
      afterTags: before.map((entry) => ({ ...entry })),
      changed: false,
      verified: true,
      readback: true,
    };
    return result;
  }

  let saveError = false;
  try {
    item.setTags(expected.map((entry) => ({ tag: entry.tag, type: entry.type })));
    await item.saveTx();
  } catch {
    saveError = true;
  }

  if (!saveError) {
    let actual: { tags: TagEntry[]; key: string } | null = null;
    try {
      actual = await readBackTags(z, identity.id, libraryID);
    } catch {
      actual = null;
    }
    if (
      actual &&
      actual.key === identity.key &&
      tagsEqual(actual.tags, expected)
    ) {
      const result: Json = {
        success: true,
        readOnly: false,
        executed: true,
        action: req.action,
        ...(req.action === "set" ? { scope: req.scope } : {}),
        libraryID,
        item: { key: identity.key, id: identity.id },
        beforeTags: before.map((entry) => ({ ...entry })),
        afterTags: expected.map((entry) => ({ ...entry })),
        changed: true,
        verified: true,
        readback: true,
      };
      return result;
    }
  }

  const originalCode = saveError ? "write_failed" : "readback_mismatch";
  const recovery = await attemptRecovery(
    z,
    item,
    libraryID,
    identity,
    before,
  );
  if (!recovery.recovered) {
    fail(
      "recovery_failed",
      "Tag write failed and the previous item tags could not be confirmed as restored",
      {
        success: false,
        verified: false,
        readback: false,
        changed: false,
        recovered: false,
        recoveryAttempted: true,
        recovery,
        cause: originalCode,
      },
    );
  }
  fail(
    originalCode,
    saveError
      ? "Native tag save failed; the previous item tags were restored and verified"
      : "Item tags could not be verified after saving; the previous item tags were restored and verified",
    {
      success: false,
      verified: false,
      readback: false,
      changed: false,
      recovered: true,
      recoveryAttempted: true,
      recovery,
    },
  );
}
