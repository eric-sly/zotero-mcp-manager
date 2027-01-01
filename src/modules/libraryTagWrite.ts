/**
 * M06 library-wide tag management (write_library_tag).
 *
 * All queries and mutations use native Zotero tag/item APIs only. No direct
 * database access, explicit database transactions, network access or dynamic
 * code evaluation exist in this module. Every action is a two-step preview /
 * execute flow: execute requires the preview digest of the freshly recomputed
 * state, and permanent delete additionally requires explicit confirmation.
 * Writes are independently read back and rolled back with native APIs on
 * failure, reporting recovery honestly.
 */

import {
  PROTECTED_TAG_NAMES,
  isProtectedTagName,
  normalizeTagName,
} from "./tagWrite";

type Json = Record<string, any>;

export const LIBRARY_TAG_WRITE_VERSION = 1;
export const MAX_COLORED_TAG_COUNT = 9;
export const MAX_AFFECTED_KEYS = 100;

export type LibraryTagAction =
  | "rename"
  | "merge"
  | "delete"
  | "color"
  | "sort";
type TagType = 0 | 1;

export interface ParsedLibraryTagWriteRequest {
  action: LibraryTagAction;
  tag?: string;
  newName?: string;
  targetTag?: string;
  types?: TagType[];
  color?: string | null;
  position?: number;
  order?: string[];
  libraryID?: number;
  libraryRef?: string;
  execute: boolean;
  expectedDigest?: string;
  confirmPermanent?: boolean;
}

export interface LibraryTagWriteErrorDetails {
  [key: string]: any;
}

export class LibraryTagWriteError extends Error {
  readonly code: string;
  readonly details: LibraryTagWriteErrorDetails;

  constructor(
    code: string,
    message: string,
    details: LibraryTagWriteErrorDetails = {},
  ) {
    super(message);
    this.name = "LibraryTagWriteError";
    this.code = code;
    this.details = details;
  }
}

export function isLibraryTagWriteError(
  error: unknown,
): error is LibraryTagWriteError {
  return error instanceof LibraryTagWriteError;
}

function fail(
  code: string,
  message: string,
  details: LibraryTagWriteErrorDetails = {},
): never {
  throw new LibraryTagWriteError(code, message, details);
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

const ACTIONS = new Set<LibraryTagAction>([
  "rename",
  "merge",
  "delete",
  "color",
  "sort",
]);
const COMMON_KEYS = new Set([
  "action",
  "libraryID",
  "libraryRef",
  "execute",
  "expectedDigest",
]);
const ACTION_KEYS: Record<LibraryTagAction, Set<string>> = {
  rename: new Set(["tag", "newName"]),
  merge: new Set(["tag", "targetTag"]),
  delete: new Set(["tag", "types", "confirmPermanent"]),
  color: new Set(["tag", "color", "position"]),
  sort: new Set(["order"]),
};
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

function parseRequiredTag(raw: unknown, field: string): string {
  if (raw === undefined) {
    fail("invalid_request", `${field} is required`);
  }
  const normalized = normalizeTagName(raw);
  if (normalized === null) {
    fail("invalid_tag", "Tag names must be non-empty bounded strings without control characters or lone surrogates");
  }
  if (isProtectedTagName(normalized)) {
    fail("protected_tag", "Protected MinerU tags cannot be changed by library tag writes");
  }
  return normalized;
}

/**
 * Strict structural validation. Runs after the unified write permission gate
 * and before any native API, library or object access.
 */
export function parseLibraryTagWriteRequest(
  input: unknown,
): ParsedLibraryTagWriteRequest {
  if (Array.isArray(input)) {
    fail("invalid_request", "Library tag writes accept exactly one request object; batch arrays are not supported");
  }
  if (!isPlainObject(input)) {
    fail("invalid_request", "Library tag write request must be an object");
  }
  if (typeof input.action !== "string" || !ACTIONS.has(input.action as LibraryTagAction)) {
    fail("invalid_request", "action must be rename, merge, delete, color or sort");
  }
  const action = input.action as LibraryTagAction;
  const allowed = new Set([...COMMON_KEYS, ...ACTION_KEYS[action]]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail("invalid_request", "Library tag write request contains an unsupported property");
    }
  }
  const parsed: ParsedLibraryTagWriteRequest = { action, execute: false };
  if (hasOwn(input, "libraryID")) {
    const id = positiveSafeInteger(input.libraryID);
    if (id === null) {
      fail("invalid_request", "libraryID must be a positive safe integer");
    }
    parsed.libraryID = id;
  }
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "libraryRef must be user or group/<groupID>");
    }
    parsed.libraryRef = input.libraryRef;
  }
  if (hasOwn(input, "execute")) {
    if (typeof input.execute !== "boolean") {
      fail("invalid_request", "execute must be a boolean");
    }
    parsed.execute = input.execute;
  }
  if (hasOwn(input, "expectedDigest")) {
    if (
      typeof input.expectedDigest !== "string" ||
      input.expectedDigest.length < 1 ||
      input.expectedDigest.length > 256
    ) {
      fail("invalid_request", "expectedDigest must be a non-empty bounded string");
    }
    parsed.expectedDigest = input.expectedDigest;
  }
  if (!parsed.execute && parsed.expectedDigest !== undefined) {
    fail("invalid_request", "expectedDigest is only valid when execute is true");
  }
  if (hasOwn(input, "confirmPermanent")) {
    if (action !== "delete") {
      fail("invalid_request", "confirmPermanent is only valid for action delete");
    }
    if (typeof input.confirmPermanent !== "boolean") {
      fail("invalid_request", "confirmPermanent must be a boolean");
    }
    parsed.confirmPermanent = input.confirmPermanent;
  }

  switch (action) {
    case "rename": {
      if (!hasOwn(input, "newName")) {
        fail("invalid_request", "rename requires tag and newName");
      }
      parsed.tag = parseRequiredTag(input.tag, "tag");
      parsed.newName = parseRequiredTag(input.newName, "newName");
      if (parsed.newName === parsed.tag) {
        fail("invalid_request", "newName must differ from tag");
      }
      break;
    }
    case "merge": {
      if (!hasOwn(input, "targetTag")) {
        fail("invalid_request", "merge requires tag and targetTag");
      }
      parsed.tag = parseRequiredTag(input.tag, "tag");
      parsed.targetTag = parseRequiredTag(input.targetTag, "targetTag");
      if (parsed.targetTag === parsed.tag) {
        fail("invalid_request", "targetTag must differ from tag");
      }
      break;
    }
    case "delete": {
      parsed.tag = parseRequiredTag(input.tag, "tag");
      if (!hasOwn(input, "types")) {
        parsed.types = [0, 1];
      } else {
        if (!Array.isArray(input.types) || input.types.length === 0 || input.types.length > 2) {
          fail("invalid_request", "types must be a non-empty unique subset of 0 and 1");
        }
        const seen = new Set<number>();
        for (const value of input.types) {
          if (value !== 0 && value !== 1) {
            fail("invalid_request", "types must contain only 0 or 1");
          }
          if (seen.has(value)) {
            fail("invalid_request", "types must not contain duplicates");
          }
          seen.add(value);
        }
        parsed.types = [...seen].sort((a, b) => a - b) as TagType[];
      }
      break;
    }
    case "color": {
      parsed.tag = parseRequiredTag(input.tag, "tag");
      if (!hasOwn(input, "color")) {
        fail("invalid_request", "color action requires color (#RRGGBB or null)");
      }
      if (input.color === null) {
        parsed.color = null;
      } else if (
        typeof input.color !== "string" ||
        !COLOR_PATTERN.test(input.color)
      ) {
        fail("invalid_color", "color must be #RRGGBB or null");
      } else {
        parsed.color = input.color;
      }
      if (hasOwn(input, "position")) {
        if (
          typeof input.position !== "number" ||
          !Number.isInteger(input.position) ||
          input.position < 0 ||
          input.position > 8
        ) {
          fail("invalid_position", "position must be an integer between 0 and 8");
        }
        parsed.position = input.position;
      }
      break;
    }
    case "sort": {
      if (!hasOwn(input, "order") || !Array.isArray(input.order)) {
        fail("invalid_request", "sort requires an order array");
      }
      const order: string[] = [];
      for (const raw of input.order) {
        if (typeof raw !== "string") {
          fail("invalid_order", "order must contain only tag name strings");
        }
        const normalized = normalizeTagName(raw);
        if (normalized === null) {
          fail("invalid_tag", "Order tag names must be non-empty bounded strings without control characters or lone surrogates");
        }
        if (isProtectedTagName(normalized)) {
          fail("protected_tag", "Protected MinerU tags cannot be included in colored tag order changes");
        }
        order.push(normalized);
      }
      if (order.length < 1 || order.length > MAX_COLORED_TAG_COUNT) {
        fail("invalid_order", "order must contain between 1 and 9 colored tag names");
      }
      if (new Set(order).size !== order.length) {
        fail("invalid_order", "order must not contain duplicate tags");
      }
      parsed.order = order;
      break;
    }
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Hash and canonical formatting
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

function canonicalString(value: any): string {
  return JSON.stringify(stableValue(value));
}

// ---------------------------------------------------------------------------
// Native API shape helpers
// ---------------------------------------------------------------------------

interface TagEntry {
  tag: string;
  type: TagType;
}

interface TagPair {
  tag: string;
  type: TagType;
}

interface ColorEntry {
  tag: string;
  color: string;
  position: number;
}

interface LoadedItem {
  id: number;
  key: string;
  tags: TagEntry[];
  tagType?: TagType;
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!z) fail("native_api_unavailable", "Zotero library tag API is unavailable");
  return z;
}

function safeGet(object: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: object?.[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function requireFunction(target: any, method: string, unavailable = false): void {
  let value: any;
  try {
    value = target?.[method];
  } catch {
    value = undefined;
  }
  if (typeof value !== "function") {
    fail(
      unavailable ? "native_api_unavailable" : "native_api_shape_unexpected",
      "Required native Zotero tag API is unavailable or has an unexpected shape",
    );
  }
}

function checkCoreApi(z: any): any {
  const tags = z.Tags;
  if (!tags || typeof tags !== "object") {
    fail("native_api_unavailable", "Zotero tag API is unavailable");
  }
  for (const method of [
    "getAll",
    "getID",
    "getTagItems",
    "getColors",
    "setColor",
    "rename",
    "removeFromLibrary",
  ]) {
    requireFunction(tags, method, true);
  }
  const synced = z.SyncedSettings;
  if (!synced || typeof synced.get !== "function") {
    fail("native_api_unavailable", "Zotero synced settings API is unavailable");
  }
  const items = z.Items;
  if (!items || typeof items.getAsync !== "function") {
    fail("native_api_unavailable", "Zotero item API is unavailable");
  }
  const libraries = z.Libraries;
  if (!libraries || typeof libraries.get !== "function") {
    fail("native_api_unavailable", "Zotero library API is unavailable");
  }
  return tags;
}

function resolveLibrary(
  z: any,
  req: ParsedLibraryTagWriteRequest,
): { libraryID: number; editable: boolean } {
  const libraries = z.Libraries;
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
  const editableRead = safeGet(library, "editable");
  return {
    libraryID: resolved,
    editable: editableRead.ok && editableRead.value === true,
  };
}

async function readTagPairs(z: any, libraryID: number): Promise<TagPair[]> {
  const tags = z.Tags;
  let raw: any;
  try {
    raw = await tags.getAll(libraryID);
  } catch {
    fail("native_api_shape_unexpected", "Zotero tag list could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Zotero tag list had an unexpected shape");
  }
  const seen = new Set<string>();
  const out: TagPair[] = [];
  for (const row of raw) {
    const tagRead = safeGet(row, "tag");
    const typeRead = safeGet(row, "type");
    if (
      !tagRead.ok ||
      typeof tagRead.value !== "string" ||
      tagRead.value.length === 0
    ) {
      fail("native_api_shape_unexpected", "Zotero tag list had an unexpected shape");
    }
    let type: TagType;
    if (
      typeRead.value === undefined ||
      typeRead.value === null ||
      typeRead.value === false ||
      typeRead.value === 0 ||
      typeRead.value === "0"
    ) {
      type = 0;
    } else if (typeRead.value === 1 || typeRead.value === "1") {
      type = 1;
    } else {
      fail("native_api_shape_unexpected", "Zotero tag list had an unexpected shape");
    }
    const tag = String(tagRead.value).normalize("NFC");
    const key = tag + "\u0000" + type;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tag, type });
  }
  out.sort((a, b) =>
    a.tag !== b.tag ? sortUTF16(a.tag, b.tag) : a.type - b.type,
  );
  return out;
}

function isMapLike(value: any): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return false;
  return (
    typeof value.get === "function" &&
    typeof value.has === "function" &&
    typeof value.forEach === "function" &&
    typeof value.size === "number"
  );
}

async function readColors(z: any, libraryID: number): Promise<ColorEntry[]> {
  let raw: any;
  try {
    raw = await z.Tags.getColors(libraryID);
  } catch {
    fail("native_api_shape_unexpected", "Zotero tag colors could not be read");
  }
  if (!isMapLike(raw)) {
    fail("native_api_shape_unexpected", "Zotero tag colors had an unexpected shape");
  }
  const entries: Array<{ tag: string; color: string; position: number }> = [];
  try {
    raw.forEach((value: any, key: any) => {
      if (typeof key !== "string" || key.length === 0) {
        throw new Error("shape");
      }
      const colorRead = safeGet(value, "color");
      const posRead = safeGet(value, "position");
      if (
        !colorRead.ok ||
        typeof colorRead.value !== "string" ||
        colorRead.value.length === 0 ||
        !posRead.ok ||
        typeof posRead.value !== "number" ||
        !Number.isInteger(posRead.value) ||
        posRead.value < 0
      ) {
        throw new Error("shape");
      }
      entries.push({
        tag: key.normalize("NFC"),
        color: colorRead.value,
        position: posRead.value,
      });
    });
  } catch {
    fail("native_api_shape_unexpected", "Zotero tag colors had an unexpected shape");
  }
  if (entries.length > MAX_COLORED_TAG_COUNT) {
    fail("native_api_shape_unexpected", "Zotero tag colors had an unexpected shape");
  }
  entries.sort((a, b) => a.position - b.position);
  const names = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    if (
      entries[i].position !== i ||
      names.has(entries[i].tag)
    ) {
      fail("native_api_shape_unexpected", "Zotero tag colors had an unexpected shape");
    }
    names.add(entries[i].tag);
  }
  return entries;
}

async function readSyncedColors(
  z: any,
  libraryID: number,
): Promise<ColorEntry[]> {
  let raw: any;
  try {
    raw = await z.SyncedSettings.get(libraryID, "tagColors");
  } catch {
    fail("native_api_shape_unexpected", "Zotero tag color setting could not be read");
  }
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_COLORED_TAG_COUNT) {
    fail("native_api_shape_unexpected", "Zotero tag color setting had an unexpected shape");
  }
  const out: ColorEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i];
    const nameRead = safeGet(row, "name");
    const colorRead = safeGet(row, "color");
    if (
      !nameRead.ok ||
      typeof nameRead.value !== "string" ||
      nameRead.value.length === 0 ||
      !colorRead.ok ||
      typeof colorRead.value !== "string" ||
      colorRead.value.length === 0
    ) {
      fail("native_api_shape_unexpected", "Zotero tag color setting had an unexpected shape");
    }
    const tag = String(nameRead.value).normalize("NFC");
    if (seen.has(tag)) {
      fail("native_api_shape_unexpected", "Zotero tag color setting had an unexpected shape");
    }
    seen.add(tag);
    out.push({ tag, color: colorRead.value as string, position: i });
  }
  return out;
}

function colorsEqual(left: ColorEntry[], right: ColorEntry[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (
      left[i].tag !== right[i].tag ||
      left[i].color !== right[i].color ||
      left[i].position !== right[i].position
    ) {
      return false;
    }
  }
  return true;
}

function canonicalItemTags(rows: unknown): TagEntry[] {
  if (!Array.isArray(rows)) {
    fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
  }
  const seen = new Set<string>();
  const out: TagEntry[] = [];
  for (const row of rows) {
    const tagRead = safeGet(row, "tag");
    const typeRead = safeGet(row, "type");
    if (
      !tagRead.ok ||
      typeof tagRead.value !== "string" ||
      tagRead.value.length === 0
    ) {
      fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
    }
    let type: TagType;
    if (
      typeRead.value === undefined ||
      typeRead.value === null ||
      typeRead.value === 0 ||
      typeRead.value === "0"
    ) {
      type = 0;
    } else if (typeRead.value === 1 || typeRead.value === "1") {
      type = 1;
    } else {
      fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
    }
    const tag = String(tagRead.value).normalize("NFC");
    if (seen.has(tag)) {
      fail("native_api_shape_unexpected", "Item tags had an unexpected duplicate shape");
    }
    seen.add(tag);
    out.push({ tag, type });
  }
  out.sort((a, b) =>
    a.tag !== b.tag ? sortUTF16(a.tag, b.tag) : a.type - b.type,
  );
  return out;
}

function readItemTags(item: any): TagEntry[] {
  requireFunction(item, "getTags", true);
  let raw: any;
  try {
    raw = item.getTags();
  } catch {
    fail("native_api_shape_unexpected", "Item tags could not be read");
  }
  return canonicalItemTags(raw);
}

function validateLoadedItem(
  item: any,
  expectedID: number,
  libraryID: number,
): { id: number; key: string; tags: TagEntry[] } {
  if (!item || (typeof item !== "object" && typeof item !== "function")) {
    fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
  }
  const idRead = positiveSafeInteger(safeGet(item, "id").value);
  const keyRead = safeGet(item, "key");
  const libRead = safeGet(item, "libraryID");
  if (
    idRead === null ||
    idRead !== expectedID ||
    !keyRead.ok ||
    typeof keyRead.value !== "string" ||
    keyRead.value.length === 0 ||
    !libRead.ok ||
    libRead.value !== libraryID
  ) {
    fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
  }
  return {
    id: idRead,
    key: keyRead.value as string,
    tags: readItemTags(item),
  };
}

async function loadItemsByIds(
  z: any,
  libraryID: number,
  ids: number[],
  requireTagMutation: boolean,
): Promise<Array<{ id: number; key: string; tags: TagEntry[]; item?: any }>> {
  const unique = [...new Set(ids)].sort((a, b) => a - b);
  if (!unique.length) return [];
  let raw: any;
  try {
    raw = await z.Items.getAsync(unique);
  } catch {
    fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
  }
  const byId = new Map<number, any>();
  for (const item of raw) {
    if (!item) continue;
    const idRead = positiveSafeInteger(safeGet(item, "id").value);
    if (idRead === null) {
      fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
    }
    if (byId.has(idRead)) {
      fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
    }
    byId.set(idRead, item);
  }
  const out: Array<{ id: number; key: string; tags: TagEntry[]; item: any }> = [];
  for (const id of unique) {
    const item = byId.get(id);
    if (!item) {
      fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
    }
    const info = validateLoadedItem(item, id, libraryID);
    if (requireTagMutation) {
      requireFunction(item, "setTags", true);
      requireFunction(item, "saveTx", true);
    }
    out.push({ ...info, item });
  }
  out.sort((a, b) => sortUTF16(a.key, b.key));
  return out;
}

async function loadTaggedItems(
  z: any,
  libraryID: number,
  tagName: string,
  pairs: TagPair[],
  requireTagMutation: boolean,
): Promise<LoadedItem[]> {
  const pairTypes = new Set(
    pairs.filter((pair) => pair.tag === tagName).map((pair) => pair.type),
  );
  if (!pairTypes.size) return [];
  let tagID: any;
  try {
    tagID = await z.Tags.getID(tagName);
  } catch {
    fail("native_api_shape_unexpected", "Zotero tag lookup returned an unexpected shape");
  }
  const id = positiveSafeInteger(tagID);
  if (id === null) {
    fail("native_api_shape_unexpected", "Zotero tag lookup returned an unexpected shape");
  }
  let rawIds: any;
  try {
    rawIds = await z.Tags.getTagItems(libraryID, id);
  } catch {
    fail("native_api_shape_unexpected", "Tagged item lookup returned an unexpected shape");
  }
  if (!Array.isArray(rawIds)) {
    fail("native_api_shape_unexpected", "Tagged item lookup returned an unexpected shape");
  }
  const ids: number[] = [];
  for (const value of rawIds) {
    const valid = positiveSafeInteger(value);
    if (valid === null) {
      fail("native_api_shape_unexpected", "Tagged item lookup returned an unexpected shape");
    }
    ids.push(valid);
  }
  const loaded = await loadItemsByIds(z, libraryID, ids, requireTagMutation);
  const out: LoadedItem[] = [];
  for (const entry of loaded) {
    const matches = entry.tags.filter((tag) => tag.tag === tagName);
    if (matches.length !== 1) {
      fail("native_api_shape_unexpected", "Tagged item state had an unexpected shape");
    }
    const type = matches[0].type;
    if (!pairTypes.has(type)) {
      fail("native_api_shape_unexpected", "Tagged item state had an unexpected shape");
    }
    out.push({
      id: entry.id,
      key: entry.key,
      tags: entry.tags,
      tagType: type,
    });
  }
  out.sort((a, b) => sortUTF16(a.key, b.key));
  return out;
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

function sortTags(tags: TagEntry[]): TagEntry[] {
  return [...tags].sort((a, b) =>
    a.tag !== b.tag ? sortUTF16(a.tag, b.tag) : a.type - b.type,
  );
}

function normalizeColorNames(colors: ColorEntry[]): ColorEntry[] {
  return colors.map((entry, index) => ({
    tag: entry.tag,
    color: entry.color,
    position: index,
  }));
}

function makeColoredList(colors: ColorEntry[]): Json[] {
  return colors.map((entry) => ({
    tag: entry.tag,
    color: entry.color,
    position: entry.position,
  }));
}

function buildAffected(
  tagCount: number,
  entries: LoadedItem[],
  extras: Json = {},
): Json {
  const manual = entries.filter((entry) => entry.tagType === 0).length;
  const automatic = entries.filter((entry) => entry.tagType === 1).length;
  const keys = [...new Set(entries.map((entry) => entry.key))].sort(sortUTF16);
  const limited = keys.slice(0, MAX_AFFECTED_KEYS);
  return {
    tagCount,
    itemCount: keys.length,
    typeCounts: { manual, automatic },
    items: {
      total: keys.length,
      keyLimit: MAX_AFFECTED_KEYS,
      keys: limited,
      truncated: limited.length < keys.length,
    },
    ...extras,
  };
}

function infoByKey(items: Array<{ id: number; key: string; tags: TagEntry[] }>): Json[] {
  return [...items]
    .sort((a, b) => sortUTF16(a.key, b.key))
    .map((item) => ({
      key: item.key,
      tags: item.tags.map((entry) => ({ ...entry })),
    }));
}

function typeInTags(tags: TagEntry[], tag: string): TagType | null {
  const found = tags.find((entry) => entry.tag === tag);
  return found ? found.type : null;
}

function itemIncludesTag(item: { tags: TagEntry[] }, tag: string): TagType | null {
  return typeInTags(item.tags, tag);
}

function expectedPairsFor(
  beforePairs: TagPair[],
  removeTags: Set<string>,
  replacements: TagPair[],
): TagPair[] {
  const seen = new Set<string>();
  const out: TagPair[] = [];
  for (const pair of beforePairs) {
    if (removeTags.has(pair.tag)) continue;
    const key = pair.tag + "\u0000" + pair.type;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tag: pair.tag, type: pair.type });
  }
  for (const pair of replacements) {
    const key = pair.tag + "\u0000" + pair.type;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tag: pair.tag, type: pair.type });
  }
  out.sort((a, b) =>
    a.tag !== b.tag ? sortUTF16(a.tag, b.tag) : a.type - b.type,
  );
  return out;
}

function pairsEqual(left: TagPair[], right: TagPair[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].tag !== right[i].tag || left[i].type !== right[i].type) {
      return false;
    }
  }
  return true;
}

interface VerifyItem {
  id: number;
  key: string;
  before: TagEntry[];
  expected: TagEntry[];
}

interface Plan {
  req: ParsedLibraryTagWriteRequest;
  libraryID: number;
  editable: boolean;
  action: LibraryTagAction;
  before: Json;
  after: Json;
  affected: Json;
  warnings: string[];
  wouldChange: boolean;
  previewDigest: string;
  colorsBefore: ColorEntry[];
  colorsAfter: ColorEntry[];
  pairsBefore: TagPair[];
  expectedPairs: TagPair[];
  verifyItems: VerifyItem[];
  colorBefore?: ColorEntry | null;
  tagID?: number;
  types?: TagType[];
  colorAfter?: ColorEntry | null;
  colorCleared?: boolean;
  tagRemovedFromLibrary?: boolean;
  position?: number;
}

function buildPreviewDigest(
  req: ParsedLibraryTagWriteRequest,
  libraryID: number,
  payload: {
    before: Json;
    after: Json;
    affected: Json;
    warnings: string[];
    wouldChange: boolean;
    colorsBefore: ColorEntry[];
    colorsAfter: ColorEntry[];
    pairsBefore: TagPair[];
    expectedPairs: TagPair[];
    verifyItems: VerifyItem[];
  },
): string {
  const relevantTags = new Set<string>();
  for (const name of [req.tag, req.newName, req.targetTag]) {
    if (name) relevantTags.add(name);
  }
  if (req.order) for (const name of req.order) relevantTags.add(name);
  for (const color of payload.colorsBefore) relevantTags.add(color.tag);
  for (const color of payload.colorsAfter) relevantTags.add(color.tag);
  const relevantPairsBefore = payload.pairsBefore.filter((pair) =>
    relevantTags.has(pair.tag),
  );
  const relevantPairsAfter = payload.expectedPairs.filter((pair) =>
    relevantTags.has(pair.tag),
  );
  const digestInput = {
    v: 1,
    action: req.action,
    libraryID,
    params: {
      tag: req.tag ?? null,
      newName: req.newName ?? null,
      targetTag: req.targetTag ?? null,
      types: req.types ?? null,
      color: req.color === undefined ? null : req.color,
      position: req.position ?? null,
      order: req.order ?? null,
    },
    pairsBefore: relevantPairsBefore,
    pairsAfter: relevantPairsAfter,
    items: payload.verifyItems
      .map((entry) => ({
        key: entry.key,
        before: entry.before,
        expected: entry.expected,
      }))
      .sort((a, b) => sortUTF16(a.key, b.key)),
    colorsBefore: payload.colorsBefore,
    colorsAfter: payload.colorsAfter,
    affected: {
      tagCount: payload.affected.tagCount,
      itemCount: payload.affected.itemCount,
      typeCounts: payload.affected.typeCounts,
      items: payload.affected.items,
    },
    warnings: payload.warnings,
    wouldChange: payload.wouldChange,
    before: payload.before,
    after: payload.after,
  };
  return cyrb128Text(canonicalString(digestInput));
}

async function buildPlan(
  z: any,
  req: ParsedLibraryTagWriteRequest,
  libraryID: number,
  editable: boolean,
): Promise<Plan> {
  const pairsBefore = await readTagPairs(z, libraryID);
  const colorsBefore = await readColors(z, libraryID);
  // The dual read-back source must exist with a valid shape before any action,
  // so an unavailable color setting fails closed even in preview.
  await readSyncedColors(z, libraryID);

  const action = req.action;
  let before: Json;
  let after: Json;
  let affected: Json;
  let warnings: string[] = [];
  let wouldChange = true;
  let colorsAfter: ColorEntry[] = colorsBefore;
  let expectedPairs: TagPair[] = pairsBefore;
  const verifyItems: VerifyItem[] = [];
  const extra: Partial<Plan> = {};

  if (action === "rename") {
    const tag = req.tag as string;
    const newName = req.newName as string;
    if (!pairsBefore.some((pair) => pair.tag === tag)) {
      fail("tag_not_found", "Source tag has no associations in the selected library");
    }
    if (
      pairsBefore.some((pair) => pair.tag === newName) ||
      colorsBefore.some((entry) => entry.tag === newName)
    ) {
      fail("target_exists", "Target tag name already exists in the selected library; use merge instead");
    }
    const sourceItems = await loadTaggedItems(z, libraryID, tag, pairsBefore, true);
    if (!sourceItems.length) {
      fail("native_api_shape_unexpected", "Tagged item state had an unexpected shape");
    }
    const manual = sourceItems.filter((item) => item.tagType === 0).length;
    const automatic = sourceItems.filter((item) => item.tagType === 1).length;
    const colorBefore =
      colorsBefore.find((entry) => entry.tag === tag) ?? null;
    colorsAfter = colorBefore
      ? normalizeColorNames(
          colorsBefore.map((entry) =>
            entry.tag === tag
              ? { tag: newName, color: entry.color, position: entry.position }
              : entry,
          ),
        )
      : colorsBefore.map((entry) => ({ ...entry }));
    if (colorBefore) {
      const targetIndex = colorsAfter.findIndex((entry) => entry.tag === newName);
      if (targetIndex >= 0) {
        // Keep the source color position; the new name is the only entry.
        colorsAfter[targetIndex] = {
          tag: newName,
          color: colorBefore.color,
          position: colorBefore.position,
        };
      }
      colorsAfter = colorsAfter.map((entry) => ({ ...entry }));
    }
    for (const item of sourceItems) {
      const expected = sortTags(
        item.tags.map((entry) =>
          entry.tag === tag
            ? { tag: newName, type: 0 as TagType }
            : { ...entry },
        ),
      );
      verifyItems.push({
        id: item.id,
        key: item.key,
        before: item.tags,
        expected,
      });
    }
    const colorTransferred = colorBefore
      ? { from: tag, to: newName }
      : null;
    if (automatic > 0) warnings.push("automatic_tags_become_manual");
    expectedPairs = expectedPairsFor(
      pairsBefore,
      new Set([tag, newName]),
      [{ tag: newName, type: 0 }],
    );
    affected = buildAffected(1, sourceItems, {
      effects: {
        resultingType: "manual",
        automaticConvertedToManual: automatic,
        colorTransferred,
      },
    });
    before = {
      tag,
      newName,
      itemCount: sourceItems.length,
      typeCounts: { manual, automatic },
      color: colorBefore ? { ...colorBefore } : null,
      coloredTags: makeColoredList(colorsBefore),
    };
    const afterColor = colorsAfter.find((entry) => entry.tag === newName) ?? null;
    after = {
      tag: newName,
      sourceTagRemoved: true,
      itemCount: sourceItems.length,
      typeCounts: { manual: sourceItems.length, automatic: 0 },
      color: afterColor ? { ...afterColor } : null,
      coloredTags: makeColoredList(colorsAfter),
    };
    extra.colorBefore = colorBefore;
  } else if (action === "merge") {
    const source = req.tag as string;
    const target = req.targetTag as string;
    if (!pairsBefore.some((pair) => pair.tag === source)) {
      fail("tag_not_found", "Source tag has no associations in the selected library");
    }
    if (!pairsBefore.some((pair) => pair.tag === target)) {
      fail("target_not_found", "Target tag has no associations in the selected library; use rename instead");
    }
    const sourceColor =
      colorsBefore.find((entry) => entry.tag === source) ?? null;
    const targetColor =
      colorsBefore.find((entry) => entry.tag === target) ?? null;
    if (sourceColor && targetColor) {
      fail("color_conflict", "Both source and target tags are colored; clear one color before merging");
    }
    const sourceItems = await loadTaggedItems(z, libraryID, source, pairsBefore, true);
    const targetItems = await loadTaggedItems(z, libraryID, target, pairsBefore, true);
    if (!sourceItems.length || !targetItems.length) {
      fail("native_api_shape_unexpected", "Tagged item state had an unexpected shape");
    }
    const sourceMap = new Map(sourceItems.map((item) => [item.id, item]));
    const targetMap = new Map(targetItems.map((item) => [item.id, item]));
    const sourceManual = sourceItems.filter((item) => item.tagType === 0).length;
    const sourceAutomatic = sourceItems.filter((item) => item.tagType === 1).length;
    const targetManual = targetItems.filter((item) => item.tagType === 0).length;
    const targetAutomatic = targetItems.filter((item) => item.tagType === 1).length;
    const overlapItems = targetItems.filter((item) => sourceMap.has(item.id));
    const overlapTargetAutomatic = overlapItems.filter(
      (item) => item.tagType === 1,
    ).length;
    const automaticConverted = sourceAutomatic + overlapTargetAutomatic;
    const overlapKeys = overlapItems.map((item) => item.key).sort(sortUTF16);
    const unionItems = new Map<number, LoadedItem>();
    for (const item of sourceItems) unionItems.set(item.id, item);
    for (const item of targetItems) {
      if (!unionItems.has(item.id)) unionItems.set(item.id, item);
    }
    for (const item of [...unionItems.values()].sort((a, b) =>
      sortUTF16(a.key, b.key),
    )) {
      const fromSource = sourceMap.has(item.id);
      let expected: TagEntry[];
      if (fromSource) {
        expected = sortTags(
          item.tags
            .filter((entry) => entry.tag !== source && entry.tag !== target)
            .concat([{ tag: target, type: 0 as TagType }]),
        );
      } else {
        expected = item.tags.map((entry) => ({ ...entry }));
      }
      verifyItems.push({
        id: item.id,
        key: item.key,
        before: item.tags,
        expected,
      });
    }
    colorsAfter = sourceColor
      ? normalizeColorNames(
          colorsBefore.map((entry) =>
            entry.tag === source
              ? { tag: target, color: entry.color, position: entry.position }
              : entry,
          ),
        )
      : colorsBefore.map((entry) => ({ ...entry }));
    if (sourceColor) {
      // Target had no color; replacing the source entry keeps its position.
      colorsAfter = normalizeColorNames(colorsAfter);
    }
    const targetTypeSet = new Set<TagType>();
    for (const verify of verifyItems) {
      const type = typeInTags(verify.expected, target);
      if (type !== null) targetTypeSet.add(type);
    }
    expectedPairs = expectedPairsFor(
      pairsBefore,
      new Set([source, target]),
      [...targetTypeSet].map((type) => ({ tag: target, type })),
    );
    if (sourceAutomatic > 0 || overlapTargetAutomatic > 0) {
      warnings.push("automatic_tags_become_manual");
    }
    if (overlapItems.length > 0) warnings.push("overlap_items_retagged_manual");
    const unionExpected = verifyItems.map((entry) => ({
      ...entry,
      tagType: typeInTags(entry.expected, target) ?? 0,
    }));
    const resultManual = unionExpected.filter((entry) => entry.tagType === 0).length;
    const resultAutomatic = unionExpected.filter((entry) => entry.tagType === 1).length;
    const colorTransferred = sourceColor
      ? { from: source, to: target }
      : null;
    affected = buildAffected(1, sourceItems, {
      merge: {
        targetItemCount: targetItems.length,
        targetTypeCounts: { manual: targetManual, automatic: targetAutomatic },
        overlapCount: overlapItems.length,
        overlapKeys: overlapKeys.slice(0, MAX_AFFECTED_KEYS),
        resultingType: "manual",
        automaticConvertedToManual: automaticConverted,
      },
      effects: {
        resultingType: "manual",
        automaticConvertedToManual: automaticConverted,
        colorTransferred,
      },
    });
    const afterTargetColor =
      colorsAfter.find((entry) => entry.tag === target) ?? null;
    before = {
      source: {
        tag: source,
        itemCount: sourceItems.length,
        typeCounts: { manual: sourceManual, automatic: sourceAutomatic },
        color: sourceColor ? { ...sourceColor } : null,
      },
      target: {
        tag: target,
        itemCount: targetItems.length,
        typeCounts: { manual: targetManual, automatic: targetAutomatic },
        color: targetColor ? { ...targetColor } : null,
      },
      overlapCount: overlapItems.length,
      coloredTags: makeColoredList(colorsBefore),
    };
    after = {
      sourceTagRemoved: true,
      target: {
        tag: target,
        itemCount: unionItems.size,
        typeCounts: { manual: resultManual, automatic: resultAutomatic },
        color: afterTargetColor ? { ...afterTargetColor } : null,
      },
      coloredTags: makeColoredList(colorsAfter),
    };
    extra.colorBefore = sourceColor;
  } else if (action === "delete") {
    const tag = req.tag as string;
    const types = (req.types ?? [0, 1]) as TagType[];
    const sourcePairs = pairsBefore.filter((pair) => pair.tag === tag);
    if (!sourcePairs.length) {
      fail("tag_not_found", "Tag has no associations in the selected library");
    }
    const requestedTypes = new Set(types);
    const matchingPairs = sourcePairs.filter((pair) =>
      requestedTypes.has(pair.type),
    );
    if (!matchingPairs.length) {
      fail("tag_not_found", "Tag has no associations of the requested types in the selected library");
    }
    const allSourceItems = await loadTaggedItems(z, libraryID, tag, pairsBefore, true);
    if (!allSourceItems.length) {
      fail("native_api_shape_unexpected", "Tagged item state had an unexpected shape");
    }
    const affectedItems = allSourceItems.filter((item) =>
      requestedTypes.has(item.tagType as TagType),
    );
    const remainingTypes = [
      ...new Set(
        sourcePairs
          .filter((pair) => !requestedTypes.has(pair.type))
          .map((pair) => pair.type),
      ),
    ].sort((a, b) => a - b) as TagType[];
    const tagRemovedFromLibrary = remainingTypes.length === 0;
    const colorBefore =
      colorsBefore.find((entry) => entry.tag === tag) ?? null;
    const colorCleared = tagRemovedFromLibrary && colorBefore !== null;
    colorsAfter = colorCleared
      ? normalizeColorNames(colorsBefore.filter((entry) => entry.tag !== tag))
      : colorsBefore.map((entry) => ({ ...entry }));
    for (const item of allSourceItems) {
      const expected = requestedTypes.has(item.tagType as TagType)
        ? sortTags(
            item.tags.filter(
              (entry) =>
                !(entry.tag === tag && requestedTypes.has(entry.type)),
            ),
          )
        : item.tags.map((entry) => ({ ...entry }));
      verifyItems.push({
        id: item.id,
        key: item.key,
        before: item.tags,
        expected,
      });
    }
    expectedPairs = expectedPairsFor(
      pairsBefore,
      new Set([tag]),
      remainingTypes.map((type) => ({ tag, type })),
    );
    const manual = affectedItems.filter((item) => item.tagType === 0).length;
    const automatic = affectedItems.filter((item) => item.tagType === 1).length;
    affected = buildAffected(1, affectedItems, {
      permanent: true,
      effects: {
        remainingTypes,
        tagRemovedFromLibrary,
        colorCleared,
      },
    });
    let tagID: any;
    try {
      tagID = await z.Tags.getID(tag);
    } catch {
      fail("native_api_shape_unexpected", "Zotero tag lookup returned an unexpected shape");
    }
    const resolvedTagID = positiveSafeInteger(tagID);
    if (resolvedTagID === null) {
      fail("native_api_shape_unexpected", "Zotero tag lookup returned an unexpected shape");
    }
    before = {
      tag,
      types,
      itemCount: affectedItems.length,
      typeCounts: { manual, automatic },
      sourceTypeCounts: {
        manual: allSourceItems.filter((item) => item.tagType === 0).length,
        automatic: allSourceItems.filter((item) => item.tagType === 1).length,
      },
      color: colorBefore ? { ...colorBefore } : null,
      coloredTags: makeColoredList(colorsBefore),
    };
    after = {
      tag,
      remainingTypes,
      tagRemovedFromLibrary,
      color: colorCleared ? null : colorBefore ? { ...colorBefore } : null,
      coloredTags: makeColoredList(colorsAfter),
    };
    extra.colorBefore = colorBefore;
    extra.tagID = resolvedTagID;
    extra.types = types;
    extra.tagRemovedFromLibrary = tagRemovedFromLibrary;
    extra.colorCleared = colorCleared;
  } else if (action === "color") {
    const tag = req.tag as string;
    const requestedColor = req.color === undefined ? null : req.color;
    const currentColor =
      colorsBefore.find((entry) => entry.tag === tag) ?? null;
    const hasAssociations = pairsBefore.some((pair) => pair.tag === tag);
    if (!hasAssociations && !currentColor) {
      fail("tag_not_found", "Tag has no associations and no color in the selected library");
    }
    const items = hasAssociations
      ? await loadTaggedItems(z, libraryID, tag, pairsBefore, false)
      : [];
    for (const item of items) {
      verifyItems.push({
        id: item.id,
        key: item.key,
        before: item.tags,
        expected: item.tags.map((entry) => ({ ...entry })),
      });
    }
    const count = colorsBefore.length;
    if (requestedColor === null) {
      wouldChange = currentColor !== null;
      colorsAfter = currentColor
        ? normalizeColorNames(colorsBefore.filter((entry) => entry.tag !== tag))
        : colorsBefore.map((entry) => ({ ...entry }));
      extra.colorAfter = null;
      extra.position = undefined;
    } else {
      if (currentColor) {
        if (req.position !== undefined) {
          if (req.position < 0 || req.position > count - 1) {
            fail("invalid_position", "position is out of range for an existing colored tag");
          }
        }
        const newPosition =
          req.position === undefined ? currentColor.position : req.position;
        const without = colorsBefore.filter((entry) => entry.tag !== tag);
        const inserted = [...without];
        inserted.splice(
          Math.min(newPosition, inserted.length),
          0,
          { tag, color: requestedColor, position: newPosition },
        );
        colorsAfter = normalizeColorNames(inserted);
        wouldChange =
          currentColor.color !== requestedColor ||
          currentColor.position !== newPosition;
        extra.position = newPosition;
      } else {
        if (req.position !== undefined) {
          if (req.position < 0 || req.position > count) {
            fail("invalid_position", "position is out of range for a new colored tag");
          }
        }
        if (count >= MAX_COLORED_TAG_COUNT) {
          fail("color_limit", "The library already has the maximum number of colored tags");
        }
        const newPosition =
          req.position === undefined ? count : req.position;
        const inserted = [...colorsBefore];
        inserted.splice(Math.min(newPosition, inserted.length), 0, {
          tag,
          color: requestedColor,
          position: newPosition,
        });
        colorsAfter = normalizeColorNames(inserted);
        wouldChange = true;
        extra.position = newPosition;
      }
      const afterEntry = colorsAfter.find((entry) => entry.tag === tag) ?? null;
      extra.colorAfter = afterEntry;
    }
    const manual = items.filter((item) => item.tagType === 0).length;
    const automatic = items.filter((item) => item.tagType === 1).length;
    warnings = ["item_tags_unchanged"];
    affected = buildAffected(1, items, {
      coloredTagsBefore: makeColoredList(colorsBefore),
      coloredTagsAfter: makeColoredList(colorsAfter),
    });
    before = {
      tag,
      color: currentColor ? currentColor.color : null,
      position: currentColor ? currentColor.position : null,
      itemCount: items.length,
      typeCounts: { manual, automatic },
      coloredTags: makeColoredList(colorsBefore),
    };
    const afterEntry = colorsAfter.find((entry) => entry.tag === tag) ?? null;
    after = {
      tag,
      color: afterEntry ? afterEntry.color : null,
      position: afterEntry ? afterEntry.position : null,
      itemCount: items.length,
      typeCounts: { manual, automatic },
      coloredTags: makeColoredList(colorsAfter),
    };
    extra.colorBefore = currentColor;
  } else {
    // sort
    const order = req.order as string[];
    if (colorsBefore.some((entry) => isProtectedTagName(entry.tag))) {
      fail("protected_tag", "A protected MinerU tag is currently colored; colored order cannot be changed");
    }
    if (!colorsBefore.length) {
      fail("invalid_order", "No colored tags exist in the selected library");
    }
    const currentNames = colorsBefore.map((entry) => entry.tag);
    if (order.length !== currentNames.length) {
      fail("invalid_order", "order must be an exact permutation of the currently colored tags");
    }
    const currentSet = new Set(currentNames);
    if (order.some((name) => !currentSet.has(name)) || new Set(order).size !== order.length) {
      fail("invalid_order", "order must be an exact permutation of the currently colored tags");
    }
    const colorByName = new Map(
      colorsBefore.map((entry) => [entry.tag, entry.color]),
    );
    colorsAfter = order.map((name, index) => ({
      tag: name,
      color: colorByName.get(name) as string,
      position: index,
    }));
    wouldChange = colorsAfter.some(
      (entry, index) => entry.tag !== colorsBefore[index].tag,
    );
    affected = {
      tagCount: colorsAfter.length,
      itemCount: 0,
      typeCounts: { manual: 0, automatic: 0 },
      items: {
        total: 0,
        keyLimit: MAX_AFFECTED_KEYS,
        keys: [],
        truncated: false,
      },
      coloredTagsBefore: makeColoredList(colorsBefore),
      coloredTagsAfter: makeColoredList(colorsAfter),
    };
    before = { coloredTags: makeColoredList(colorsBefore) };
    after = { coloredTags: makeColoredList(colorsAfter) };
  }

  const previewDigest = buildPreviewDigest(req, libraryID, {
    before,
    after,
    affected,
    warnings,
    wouldChange,
    colorsBefore,
    colorsAfter,
    pairsBefore,
    expectedPairs,
    verifyItems,
  });
  return {
    req,
    libraryID,
    editable,
    action,
    before,
    after,
    affected,
    warnings: [...warnings],
    wouldChange,
    previewDigest,
    colorsBefore,
    colorsAfter,
    pairsBefore,
    expectedPairs,
    verifyItems,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Independent read-back and recovery
// ---------------------------------------------------------------------------

async function readBackItems(
  z: any,
  libraryID: number,
  verifyItems: VerifyItem[],
  expected: "before" | "expected",
): Promise<boolean> {
  if (!verifyItems.length) return true;
  const ids = verifyItems.map((entry) => entry.id);
  if (z.Items && typeof z.Items.reload === "function") {
    try {
      await z.Items.reload(ids, ["tags"]);
    } catch {
      return false;
    }
  }
  let loaded: Array<{ id: number; key: string; tags: TagEntry[] }>;
  try {
    loaded = await loadItemsByIds(z, libraryID, ids, false);
  } catch {
    return false;
  }
  const map = new Map(loaded.map((entry) => [entry.id, entry]));
  for (const verify of verifyItems) {
    const actual = map.get(verify.id);
    const wanted = expected === "before" ? verify.before : verify.expected;
    if (
      !actual ||
      actual.key !== verify.key ||
      !tagsEqual(actual.tags, wanted)
    ) {
      return false;
    }
  }
  return true;
}

async function verifyLibraryState(
  z: any,
  plan: Plan,
  mode: "before" | "expected",
): Promise<boolean> {
  try {
    if (!(await readBackItems(z, plan.libraryID, plan.verifyItems, mode))) {
      return false;
    }
    if (mode === "expected") {
      const pairs = await readTagPairs(z, plan.libraryID);
      if (!pairsEqual(pairs, plan.expectedPairs)) return false;
      const colors = await readColors(z, plan.libraryID);
      const synced = await readSyncedColors(z, plan.libraryID);
      if (!colorsEqual(colors, plan.colorsAfter)) return false;
      if (!colorsEqual(synced, plan.colorsAfter)) return false;
      return true;
    }
    if (!pairsEqual(await readTagPairs(z, plan.libraryID), plan.pairsBefore)) {
      return false;
    }
    const colors = await readColors(z, plan.libraryID);
    const synced = await readSyncedColors(z, plan.libraryID);
    return (
      colorsEqual(colors, plan.colorsBefore) &&
      colorsEqual(synced, plan.colorsBefore)
    );
  } catch {
    return false;
  }
}

async function attemptRecovery(z: any, plan: Plan): Promise<boolean> {
  // Restore affected items to their exact recorded before tags. Each item uses
  // one native setTags + saveTx; this also recreates tags removed or renamed.
  if (plan.verifyItems.length) {
    const ids = plan.verifyItems.map((entry) => entry.id);
    if (z.Items && typeof z.Items.reload === "function") {
      try {
        await z.Items.reload(ids, ["tags"]);
      } catch {
        // Fetching fresh objects below still provides the best recovery path.
      }
    }
    let loaded: Array<{ id: number; item?: any }> = [];
    try {
      loaded = await loadItemsByIds(z, plan.libraryID, ids, true);
    } catch {
      loaded = [];
    }
    const map = new Map(loaded.map((entry) => [entry.id, entry.item]));
    for (const verify of plan.verifyItems) {
      const item = map.get(verify.id);
      if (!item) continue;
      try {
        item.setTags(
          verify.before.map((entry) => ({ tag: entry.tag, type: entry.type })),
        );
        await item.saveTx();
      } catch {
        // Continue restoring remaining items; verification is authoritative.
      }
    }
  }
  // Restore native tag colors (including color-only tags and exact order).
  try {
    const current = await readColors(z, plan.libraryID);
    for (const entry of current) {
      try {
        await z.Tags.setColor(plan.libraryID, entry.tag, false);
      } catch {
        // Keep trying remaining colors.
      }
    }
    for (let i = 0; i < plan.colorsBefore.length; i++) {
      const entry = plan.colorsBefore[i];
      try {
        await z.Tags.setColor(plan.libraryID, entry.tag, entry.color, i);
      } catch {
        // Verification below reports whether recovery succeeded.
      }
    }
  } catch {
    // Verification below reports recovery failure.
  }
  return await verifyLibraryState(z, plan, "before");
}

async function executePlan(
  z: any,
  plan: Plan,
): Promise<Json> {
  const req = plan.req;
  if (!plan.wouldChange) {
    const verified = await verifyLibraryState(z, plan, "expected");
    if (!verified) {
      fail(
        "readback_mismatch",
        "Library tag state could not be verified without a change",
        {
          success: false,
          verified: false,
          readback: false,
          changed: false,
          recoverable: false,
          recovery: { attempted: false, recovered: false },
        },
      );
    }
    return {
      version: LIBRARY_TAG_WRITE_VERSION,
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: plan.action,
      libraryID: plan.libraryID,
      before: plan.before,
      after: plan.after,
      affected: plan.affected,
      verified: true,
      readback: true,
      changed: false,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }

  let writeFailed = false;
  try {
    switch (plan.action) {
      case "rename":
        await z.Tags.rename(plan.libraryID, req.tag, req.newName);
        break;
      case "merge":
        await z.Tags.rename(plan.libraryID, req.tag, req.targetTag);
        break;
      case "delete": {
        await z.Tags.removeFromLibrary(
          plan.libraryID,
          [plan.tagID],
          undefined,
          plan.types,
        );
        if (plan.colorCleared) {
          await z.Tags.setColor(plan.libraryID, req.tag, false);
        }
        break;
      }
      case "color": {
        if (req.color === null) {
          await z.Tags.setColor(plan.libraryID, req.tag, false);
        } else {
          await z.Tags.setColor(
            plan.libraryID,
            req.tag,
            req.color,
            plan.position,
          );
        }
        break;
      }
      case "sort": {
        const colorByName = new Map(
          plan.colorsBefore.map((entry) => [entry.tag, entry.color]),
        );
        const order = req.order as string[];
        for (let i = 0; i < order.length; i++) {
          await z.Tags.setColor(
            plan.libraryID,
            order[i],
            colorByName.get(order[i]),
            i,
          );
        }
        break;
      }
    }
  } catch {
    writeFailed = true;
  }

  if (!writeFailed) {
    const verified = await verifyLibraryState(z, plan, "expected");
    if (verified) {
      return {
        version: LIBRARY_TAG_WRITE_VERSION,
        success: true,
        readOnly: false,
        executed: true,
        mode: "executed",
        action: plan.action,
        libraryID: plan.libraryID,
        before: plan.before,
        after: plan.after,
        affected: plan.affected,
        verified: true,
        readback: true,
        changed: true,
        recoverable: false,
        recovery: { attempted: false, recovered: false },
      };
    }
  }

  const cause = writeFailed ? "write_failed" : "readback_mismatch";
  const recovered = await attemptRecovery(z, plan);
  if (!recovered) {
    fail(
      "recovery_failed",
      "Library tag write failed and the recorded before state could not be confirmed as restored",
      {
        success: false,
        verified: false,
        readback: false,
        recoverable: false,
        recovered: false,
        recoveryAttempted: true,
        recovery: { attempted: true, recovered: false },
        cause,
      },
    );
  }
  fail(
    cause,
    writeFailed
      ? "Native library tag write failed; the recorded before state was restored and verified"
      : "Library tag write could not be verified by independent read-back; the recorded before state was restored and verified",
    {
      success: false,
      verified: false,
      readback: false,
      recoverable: false,
      recovered: true,
      recoveryAttempted: true,
      recovery: { attempted: true, recovered: true },
    },
  );
}

export async function executeLibraryTagWrite(
  req: ParsedLibraryTagWriteRequest,
): Promise<Json> {
  const z = getZotero();
  checkCoreApi(z);
  if (req.execute) {
    if (req.expectedDigest === undefined) {
      fail("preview_required", "execute requires expectedDigest from a fresh preview");
    }
    if (req.action === "delete" && req.confirmPermanent !== true) {
      fail(
        "confirmation_required",
        "Permanent tag delete requires confirmPermanent: true; native tag deletion has no trash or restore",
      );
    }
  }
  const library = resolveLibrary(z, req);
  if (req.execute && !library.editable) {
    fail("library_not_editable", "Selected library is not editable");
  }
  const plan = await buildPlan(z, req, library.libraryID, library.editable);
  if (!req.execute) {
    return {
      version: LIBRARY_TAG_WRITE_VERSION,
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      action: req.action,
      libraryID: plan.libraryID,
      editable: plan.editable,
      previewDigest: plan.previewDigest,
      wouldChange: plan.wouldChange,
      sideEffects: 0,
      warnings: plan.warnings,
      affected: plan.affected,
      before: plan.before,
      after: plan.after,
    };
  }
  if (req.expectedDigest !== plan.previewDigest) {
    fail(
      "preview_stale",
      "Library tag state changed since the preview; request a new preview before executing",
      {
        currentDigest: plan.previewDigest,
        wouldChange: plan.wouldChange,
        editable: plan.editable,
        tagCount: plan.affected.tagCount,
        itemCount: plan.affected.itemCount,
      },
    );
  }
  return await executePlan(z, plan);
}
