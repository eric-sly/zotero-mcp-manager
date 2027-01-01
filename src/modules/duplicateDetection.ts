/**
 * Read-only duplicate detection for search_library.duplicateDetection (M10).
 *
 * Scans active regular items in one selected library through native public
 * read APIs only. No setter, save, trash or other mutation API is referenced
 * in this module.
 */
import { normalizeDoi, normalizeTitleForMatch } from "./previewImport";

type Json = Record<string, any>;

export interface DuplicateDetectionErrorDetails {
  [key: string]: any;
}

export class DuplicateDetectionError extends Error {
  readonly code: string;
  readonly details: DuplicateDetectionErrorDetails;

  constructor(code: string, message: string, details: DuplicateDetectionErrorDetails = {}) {
    super(message);
    this.name = "DuplicateDetectionError";
    this.code = code;
    this.details = details;
  }
}

export function isDuplicateDetectionError(
  error: unknown,
): error is DuplicateDetectionError {
  return error instanceof DuplicateDetectionError;
}

function fail(
  code: string,
  message: string,
  details: DuplicateDetectionErrorDetails = {},
): never {
  throw new DuplicateDetectionError(code, message, details);
}

const MAX_LIMIT = 100;
const MAX_OFFSET = 100000;
const MAX_SCAN = 10000;
const MAX_CANDIDATES_PER_GROUP = 50;
const MAX_KEY_LENGTH = 128;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const ALLOWLIST_FIELDS = [
  "title",
  "date",
  "abstractNote",
  "language",
  "shortTitle",
  "extra",
] as const;
const IDENTIFIER_FIELDS = ["DOI", "ISBN", "ISSN", "PMID"] as const;
const COMPARISON_FIELDS = [...ALLOWLIST_FIELDS, ...IDENTIFIER_FIELDS];
const TOP_KEYS = new Set(["duplicateDetection", "libraryID", "libraryRef"]);
const INNER_KEYS = new Set(["includeWeak", "limit", "offset", "scanLimit"]);
const SIGNAL_ORDER = [
  "normalized_doi_exact",
  "normalized_isbn_exact",
  "normalized_pmid_exact",
  "normalized_title_exact",
  "year_match",
  "first_author_match",
];

export interface ParsedDuplicateDetectionRequest {
  includeWeak: boolean;
  limit: number;
  offset: number;
  scanLimit: number;
  libraryID?: number;
  libraryRef?: string;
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

function boundedInteger(
  value: unknown,
  min: number,
  max: number,
  field: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    fail("invalid_request", `${field} is out of range`);
  }
  return value;
}

export function parseDuplicateDetectionRequest(
  input: unknown,
): ParsedDuplicateDetectionRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "search_library expects a single strict request object");
  }
  for (const key of Object.keys(input)) {
    if (!TOP_KEYS.has(key)) {
      fail("invalid_request", "duplicateDetection cannot be combined with other search parameters");
    }
  }
  if (!hasOwn(input, "duplicateDetection") || !isPlainObject(input.duplicateDetection)) {
    fail("invalid_request", "duplicateDetection must be a strict object");
  }
  const inner = input.duplicateDetection;
  for (const key of Object.keys(inner)) {
    if (!INNER_KEYS.has(key)) {
      fail("invalid_request", "duplicateDetection contains an unsupported property");
    }
  }
  const parsed: ParsedDuplicateDetectionRequest = {
    includeWeak: true,
    limit: 20,
    offset: 0,
    scanLimit: 5000,
  };
  if (hasOwn(inner, "includeWeak")) {
    if (typeof inner.includeWeak !== "boolean") {
      fail("invalid_request", "includeWeak must be a boolean");
    }
    parsed.includeWeak = inner.includeWeak;
  }
  if (hasOwn(inner, "limit")) {
    parsed.limit = boundedInteger(inner.limit, 1, MAX_LIMIT, "limit");
  }
  if (hasOwn(inner, "offset")) {
    parsed.offset = boundedInteger(inner.offset, 0, MAX_OFFSET, "offset");
  }
  if (hasOwn(inner, "scanLimit")) {
    parsed.scanLimit = boundedInteger(inner.scanLimit, 1, MAX_SCAN, "scanLimit");
  }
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
  return parsed;
}

// ---------------------------------------------------------------------------
// Deterministic 128-bit digests (32 lowercase hex characters)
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

export function duplicateFieldDigest(value: string): string {
  return cyrb128Text(String(value));
}

export function duplicateGroupId(
  candidateKeys: readonly string[],
  signals: readonly string[],
): string {
  const payload = {
    candidates: [...candidateKeys],
    signals: [...signals],
  };
  return cyrb128Text(JSON.stringify(stableValue(payload)));
}

// ---------------------------------------------------------------------------
// Native read helpers
// ---------------------------------------------------------------------------

function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Zotero read API is unavailable");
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
    fail("native_api_unavailable", "Required native read API is unavailable");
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
    fail("native_api_unavailable", "Required native read API is unavailable");
  }
  return value;
}

function resolveLibraryContext(z: any, req: ParsedDuplicateDetectionRequest): {
  libraryID: number;
} {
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
  return { libraryID: resolved };
}

interface ScannedCandidate {
  item: any;
  id: number;
  key: string;
  itemType: string;
  dateAdded: string | null;
  fields: Record<string, string | null>;
  identifiers: Record<string, string | null>;
  titleKey: string;
  year: string | null;
  firstAuthorKey: string | null;
  strongIdentifierCount: number;
  metadataCompleteness: number;
  childNotesCount: number;
  childAttachmentsCount: number;
  collectionCount: number;
  tagCount: number;
  relationCount: number;
}

function extractYear(value: string | null): string | null {
  if (value === null) return null;
  const match = /\b(1\d{3}|20\d{2})\b/.exec(value);
  return match ? match[1] : null;
}

function normalizeCreatorName(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function creatorIsAuthor(z: any, creator: any): boolean {
  if (!creator || typeof creator !== "object") return false;
  if (typeof creator.creatorType === "string") {
    return creator.creatorType === "author";
  }
  const typeID = positiveSafeInteger(creator.creatorTypeID);
  if (typeID === null) return false;
  const types = safeGet(z, "CreatorTypes");
  if (!types.ok || !isCallableObject(types.value)) return false;
  const getName = safeGet(types.value, "getName");
  if (!getName.ok || typeof getName.value !== "function") return false;
  try {
    return getName.value.call(types.value, typeID) === "author";
  } catch {
    return false;
  }
}

function firstAuthorKey(z: any, creators: any[]): string | null {
  for (const creator of creators) {
    if (!creatorIsAuthor(z, creator)) continue;
    let raw = "";
    if (creator.fieldMode === 1) {
      raw = typeof creator.lastName === "string" && creator.lastName.trim()
        ? creator.lastName
        : typeof creator.name === "string"
          ? creator.name
          : "";
    } else if (typeof creator.lastName === "string" || typeof creator.firstName === "string") {
      raw = ((creator.lastName || "") + " " + (creator.firstName || "")).trim();
    } else if (typeof creator.name === "string") {
      raw = creator.name;
    }
    const normalized = normalizeCreatorName(raw);
    return normalized || null;
  }
  return null;
}

function liveArray(value: unknown, label: string): any[] {
  if (!Array.isArray(value)) {
    fail("native_api_shape_unexpected", `${label} had an unexpected shape`);
  }
  return value;
}

function readCandidate(
  z: any,
  item: any,
  itemType: string,
  itemTypeID: number,
  fieldIDs: Record<string, number>,
  counters: { unreadable: number; malformedDoi: number },
): ScannedCandidate {
  const identityId = safeGet(item, "id");
  const identityKey = safeGet(item, "key");
  const id = positiveSafeInteger(identityId.ok ? identityId.value : null);
  const key = identityKey.ok ? identityKey.value : null;
  if (id === null || typeof key !== "string" || key.length === 0) {
    fail("native_api_shape_unexpected", "Scanned item identity had an unexpected shape");
  }
  const fieldsApi = requireObject(z, "ItemFields");
  const isValidForType = requireFunction(fieldsApi, "isValidForType");
  const fieldValid = (name: string): boolean => {
    const fieldID = fieldIDs[name];
    if (fieldID === undefined) {
      fail("native_api_unavailable", "Required item field is unavailable");
    }
    let valid: any;
    try {
      valid = isValidForType.call(fieldsApi, fieldID, itemTypeID);
    } catch {
      fail("native_api_shape_unexpected", "Item field schema could not be evaluated");
    }
    if (typeof valid !== "boolean") {
      fail("native_api_shape_unexpected", "Item field schema had an unexpected shape");
    }
    return valid;
  };
  const getField = safeGet(item, "getField");
  if (!getField.ok || typeof getField.value !== "function") {
    fail("native_api_unavailable", "Native item field read API is unavailable");
  }
  const readValue = (name: string): string | null => {
    if (!fieldValid(name)) return null;
    let raw: any;
    try {
      raw = getField.value.call(item, name);
    } catch {
      counters.unreadable += 1;
      return null;
    }
    if (typeof raw !== "string") {
      counters.unreadable += 1;
      return null;
    }
    return raw;
  };
  const fields: Record<string, string | null> = {};
  for (const field of ALLOWLIST_FIELDS) {
    const raw = readValue(field);
    fields[field] = raw === null || raw === "" ? null : raw;
  }
  const identifiers: Record<string, string | null> = {
    DOI: null,
    ISBN: null,
    ISSN: null,
    PMID: null,
  };
  const doiRaw = readValue("DOI");
  if (doiRaw !== null && doiRaw.trim() !== "") {
    const normalized = normalizeDoi(doiRaw);
    if (normalized.ok) identifiers.DOI = normalized.normalized;
    else counters.malformedDoi += 1;
  }
  const isbnRaw = readValue("ISBN");
  if (isbnRaw !== null) {
    const compact = isbnRaw.replace(/[-\s]/g, "").toUpperCase();
    if (compact !== "") identifiers.ISBN = compact;
  }
  const issnRaw = readValue("ISSN");
  if (issnRaw !== null) {
    const trimmed = issnRaw.trim();
    if (trimmed !== "") identifiers.ISSN = trimmed;
  }
  const pmidRaw = readValue("PMID");
  if (pmidRaw !== null) {
    const trimmed = pmidRaw.trim();
    if (/^\d+$/.test(trimmed)) identifiers.PMID = trimmed;
  }
  const titleValue = fields.title;
  const titleKey = titleValue ? normalizeTitleForMatch(titleValue) : "";
  const year = extractYear(fields.date);
  let authorKey: string | null = null;
  const getCreators = safeGet(item, "getCreators");
  if (!getCreators.ok || typeof getCreators.value !== "function") {
    fail("native_api_unavailable", "Native creator read API is unavailable");
  }
  let creatorsRaw: any;
  try {
    creatorsRaw = getCreators.value.call(item);
  } catch {
    counters.unreadable += 1;
    creatorsRaw = [];
  }
  if (!Array.isArray(creatorsRaw)) {
    counters.unreadable += 1;
    creatorsRaw = [];
  }
  authorKey = firstAuthorKey(z, creatorsRaw);

  const getNotes = requireFunction(item, "getNotes");
  const getAttachments = requireFunction(item, "getAttachments");
  const getCollections = requireFunction(item, "getCollections");
  const getTags = requireFunction(item, "getTags");
  const getRelations = requireFunction(item, "getRelations");
  let notes: any[];
  let attachments: any[];
  let collections: any[];
  let tags: any[];
  let relationCount: number;
  try {
    notes = liveArray(getNotes.call(item), "Child notes");
    attachments = liveArray(getAttachments.call(item), "Child attachments");
    collections = liveArray(getCollections.call(item, false), "Collections");
    tags = liveArray(getTags.call(item), "Tags");
    const rawRelations = getRelations.call(item);
    if (Array.isArray(rawRelations)) {
      for (const entry of rawRelations) {
        if (
          !isCallableObject(entry) ||
          typeof entry.predicate !== "string" ||
          typeof entry.object !== "string"
        ) {
          fail("native_api_shape_unexpected", "Scanned item relations had an unexpected shape");
        }
      }
      relationCount = rawRelations.length;
    } else if (isCallableObject(rawRelations)) {
      let count = 0;
      for (const predicate of Object.keys(rawRelations)) {
        if (!predicate) {
          fail("native_api_shape_unexpected", "Scanned item relations had an unexpected shape");
        }
        const objects = rawRelations[predicate];
        if (!Array.isArray(objects) || objects.some((value) => typeof value !== "string")) {
          fail("native_api_shape_unexpected", "Scanned item relations had an unexpected shape");
        }
        count += objects.length;
      }
      relationCount = count;
    } else {
      fail("native_api_shape_unexpected", "Scanned item relations had an unexpected shape");
    }
  } catch (error) {
    if (isDuplicateDetectionError(error)) throw error;
    fail("native_api_shape_unexpected", "Scanned item details could not be read");
  }
  const dateAddedRead = safeGet(item, "dateAdded");
  const dateAdded = dateAddedRead.ok && typeof dateAddedRead.value === "string"
    ? dateAddedRead.value
    : null;
  const strongIdentifierCount =
    (identifiers.DOI ? 1 : 0) +
    (identifiers.ISBN ? 1 : 0) +
    (identifiers.PMID ? 1 : 0);
  const metadataCompleteness = ALLOWLIST_FIELDS.reduce(
    (count, field) => count + (fields[field] ? 1 : 0),
    0,
  );
  return {
    item,
    id,
    key,
    itemType,
    dateAdded,
    fields,
    identifiers,
    titleKey,
    year,
    firstAuthorKey: authorKey,
    strongIdentifierCount,
    metadataCompleteness,
    childNotesCount: notes.length,
    childAttachmentsCount: attachments.length,
    collectionCount: collections.length,
    tagCount: tags.length,
    relationCount,
  };
}

function parentChain(node: number, parent: number[]): number {
  let root = node;
  while (parent[root] !== root) root = parent[root];
  let cur = node;
  while (parent[cur] !== cur) {
    const next = parent[cur];
    parent[cur] = root;
    cur = next;
  }
  return root;
}

function unionNodes(a: number, b: number, parent: number[]): void {
  const ra = parentChain(a, parent);
  const rb = parentChain(b, parent);
  if (ra !== rb) parent[rb] = ra;
}

function compareCandidatesForPrimary(a: ScannedCandidate, b: ScannedCandidate): number {
  if (a.strongIdentifierCount !== b.strongIdentifierCount) {
    return b.strongIdentifierCount - a.strongIdentifierCount;
  }
  if (a.metadataCompleteness !== b.metadataCompleteness) {
    return b.metadataCompleteness - a.metadataCompleteness;
  }
  const childA = a.childNotesCount + a.childAttachmentsCount;
  const childB = b.childNotesCount + b.childAttachmentsCount;
  if (childA !== childB) return childB - childA;
  if (a.dateAdded !== b.dateAdded) {
    if (a.dateAdded === null) return 1;
    if (b.dateAdded === null) return -1;
    return a.dateAdded < b.dateAdded ? -1 : 1;
  }
  return sortUTF16(a.key, b.key);
}

function primaryDecision(a: ScannedCandidate, b: ScannedCandidate): string {
  if (a.strongIdentifierCount !== b.strongIdentifierCount) return "strong_identifier_count";
  if (a.metadataCompleteness !== b.metadataCompleteness) return "metadata_completeness";
  const childA = a.childNotesCount + a.childAttachmentsCount;
  const childB = b.childNotesCount + b.childAttachmentsCount;
  if (childA !== childB) return "child_items";
  if (a.dateAdded !== b.dateAdded) return "earliest_date_added";
  return "item_key";
}

export async function handleDuplicateDetection(input: unknown): Promise<Json> {
  const req = parseDuplicateDetectionRequest(input);
  const z = getZotero();
  const { libraryID } = resolveLibraryContext(z, req);
  const itemsApi = requireObject(z, "Items");
  const getAll = requireFunction(itemsApi, "getAll");
  const itemsApiTypes = requireObject(z, "ItemTypes");
  const getTypeName = requireFunction(itemsApiTypes, "getName");
  const fieldsApi = requireObject(z, "ItemFields");
  const getFieldID = requireFunction(fieldsApi, "getID");
  const fieldIDs: Record<string, number> = {};
  for (const name of [...ALLOWLIST_FIELDS, ...IDENTIFIER_FIELDS]) {
    let id: any;
    try {
      id = getFieldID.call(fieldsApi, name);
    } catch {
      fail("native_api_unavailable", "Item field identifiers are unavailable");
    }
    const numeric = positiveSafeInteger(id);
    if (numeric === null) {
      fail("native_api_unavailable", "Item field identifiers are unavailable");
    }
    fieldIDs[name] = numeric;
  }
  let rawList: any;
  try {
    rawList = await getAll.call(itemsApi, libraryID, false, false, false);
  } catch {
    fail("native_api_shape_unexpected", "Library item list could not be read");
  }
  if (!Array.isArray(rawList)) {
    fail("native_api_shape_unexpected", "Library item list had an unexpected shape");
  }
  const regular: Array<{ item: any; id: number; key: string; itemType: string; itemTypeID: number }> = [];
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
      keyRead.value.length === 0 ||
      !libRead.ok ||
      typeof libRead.value !== "number"
    ) {
      fail("native_api_shape_unexpected", "Library item list had an unexpected shape");
    }
    if (libRead.value !== libraryID) continue;
    const deletedRead = safeGet(item, "deleted");
    if (!deletedRead.ok || typeof deletedRead.value !== "boolean") {
      fail("native_api_shape_unexpected", "Item deleted state had an unexpected shape");
    }
    if (deletedRead.value === true) continue;
    let regularFlag: any;
    const isRegular = safeGet(item, "isRegularItem");
    if (!isRegular.ok || typeof isRegular.value !== "function") {
      fail("native_api_unavailable", "Native regular-item check API is unavailable");
    }
    try {
      regularFlag = isRegular.value.call(item);
    } catch {
      fail("native_api_shape_unexpected", "Item type state had an unexpected shape");
    }
    if (typeof regularFlag !== "boolean") {
      fail("native_api_shape_unexpected", "Item type state had an unexpected shape");
    }
    if (!regularFlag) continue;
    const typeIdRead = safeGet(item, "itemTypeID");
    const itemTypeID = positiveSafeInteger(typeIdRead.ok ? typeIdRead.value : null);
    if (itemTypeID === null) {
      fail("native_api_shape_unexpected", "Item type had an unexpected shape");
    }
    let typeName: any;
    try {
      typeName = getTypeName.call(itemsApiTypes, itemTypeID);
    } catch {
      fail("native_api_shape_unexpected", "Item type name could not be read");
    }
    if (typeof typeName !== "string" || typeName.length === 0) {
      fail("native_api_shape_unexpected", "Item type had an unexpected shape");
    }
    regular.push({ item, id, key: keyRead.value, itemType: typeName, itemTypeID });
  }
  regular.sort((a, b) => a.id - b.id);
  const regularItemCount = regular.length;
  const scan = regular.slice(0, req.scanLimit);
  const truncated = regularItemCount > req.scanLimit;
  const counters = { unreadable: 0, malformedDoi: 0 };
  const candidates: ScannedCandidate[] = [];
  for (const entry of scan) {
    const loadAllData = requireFunction(entry.item, "loadAllData");
    try {
      await loadAllData.call(entry.item);
    } catch {
      fail("native_api_shape_unexpected", "Scanned item data could not be loaded");
    }
    candidates.push(
      readCandidate(z, entry.item, entry.itemType, entry.itemTypeID, fieldIDs, counters),
    );
  }
  const n = candidates.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const edgeSignals = new Map<string, Set<string>>();
  const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const addEdge = (a: number, b: number, signal: string, strong: boolean) => {
    if (a === b) return;
    unionNodes(a, b, parent);
    const key = edgeKey(a, b);
    let set = edgeSignals.get(key);
    if (!set) {
      set = new Set<string>();
      edgeSignals.set(key, set);
    }
    set.add(signal);
    if (strong) strongEdges.add(key);
  };
  const strongEdges = new Set<string>();
  const strongMaps: Record<string, Map<string, number[]>> = {
    DOI: new Map(),
    ISBN: new Map(),
    PMID: new Map(),
  };
  const strongSignalByField: Record<string, string> = {
    DOI: "normalized_doi_exact",
    ISBN: "normalized_isbn_exact",
    PMID: "normalized_pmid_exact",
  };
  for (let i = 0; i < n; i++) {
    const c = candidates[i];
    for (const field of ["DOI", "ISBN", "PMID"] as const) {
      const value = c.identifiers[field];
      if (!value) continue;
      let bucket = strongMaps[field].get(value);
      if (!bucket) {
        bucket = [];
        strongMaps[field].set(value, bucket);
      }
      bucket.push(i);
    }
  }
  for (const field of ["DOI", "ISBN", "PMID"] as const) {
    for (const bucket of strongMaps[field].values()) {
      for (let x = 0; x < bucket.length; x++) {
        for (let y = x + 1; y < bucket.length; y++) {
          addEdge(bucket[x], bucket[y], strongSignalByField[field], true);
        }
      }
    }
  }
  if (req.includeWeak) {
    const titleMaps = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const titleKey = candidates[i].titleKey;
      if (!titleKey) continue;
      let bucket = titleMaps.get(titleKey);
      if (!bucket) {
        bucket = [];
        titleMaps.set(titleKey, bucket);
      }
      bucket.push(i);
    }
    for (const bucket of titleMaps.values()) {
      for (let x = 0; x < bucket.length; x++) {
        for (let y = x + 1; y < bucket.length; y++) {
          const a = candidates[bucket[x]];
          const b = candidates[bucket[y]];
          addEdge(bucket[x], bucket[y], "normalized_title_exact", false);
          if (a.year !== null && b.year !== null && a.year === b.year) {
            addEdge(bucket[x], bucket[y], "year_match", false);
          }
          if (
            a.firstAuthorKey !== null &&
            b.firstAuthorKey !== null &&
            a.firstAuthorKey === b.firstAuthorKey
          ) {
            addEdge(bucket[x], bucket[y], "first_author_match", false);
          }
        }
      }
    }
  }
  const components = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = parentChain(i, parent);
    let bucket = components.get(root);
    if (!bucket) {
      bucket = [];
      components.set(root, bucket);
    }
    bucket.push(i);
  }
  const groups: Json[] = [];
  const sortSignals = (set: Iterable<string>): string[] => {
    const arr = [...new Set(set)];
    arr.sort(sortUTF16);
    return arr;
  };
  for (const memberIndexes of components.values()) {
    if (memberIndexes.length < 2) continue;
    const members = memberIndexes.map((i) => candidates[i]);
    members.sort((a, b) => sortUTF16(a.key, b.key));
    const memberIndexSet = new Set(memberIndexes);
    const groupSignals = new Set<string>();
    const candidateSignals = new Map<number, Set<string>>();
    for (const i of memberIndexes) candidateSignals.set(i, new Set<string>());
    for (const [key, signals] of edgeSignals) {
      const [aStr, bStr] = key.split(":");
      const a = Number(aStr);
      const b = Number(bStr);
      if (!memberIndexSet.has(a) || !memberIndexSet.has(b)) continue;
      for (const s of signals) {
        groupSignals.add(s);
        candidateSignals.get(a)!.add(s);
        candidateSignals.get(b)!.add(s);
      }
    }
    const signals = sortSignals(groupSignals);
    // Strong-connectivity of the whole component using only strong edges.
    const strongAdj = new Map<number, number[]>();
    for (const i of memberIndexes) strongAdj.set(i, []);
    for (const key of strongEdges) {
      const [aStr, bStr] = key.split(":");
      const a = Number(aStr);
      const b = Number(bStr);
      if (!memberIndexSet.has(a) || !memberIndexSet.has(b)) continue;
      strongAdj.get(a)!.push(b);
      strongAdj.get(b)!.push(a);
    }
    const visited = new Set<number>();
    const stack = [memberIndexes[0]];
    while (stack.length) {
      const cur = stack.pop() as number;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of strongAdj.get(cur) || []) {
        if (!visited.has(next)) stack.push(next);
      }
    }
    const matchStrength = visited.size === memberIndexes.length ? "strong" : "weak";
    const types = new Set(members.map((c) => c.itemType));
    const hasVariantPair = members.some(
      (a) =>
        members.some(
          (b) =>
            (a.itemType === "conferencePaper" && b.itemType === "journalArticle") ||
            (a.itemType === "journalArticle" && b.itemType === "conferencePaper"),
        ),
    );
    const versionClass = hasVariantPair
      ? "conference_journal_variant"
      : types.size > 1
        ? "mixed_item_type"
        : "same_item_type";
    const conferenceJournalVariant = versionClass === "conference_journal_variant";
    const autoMergeEligible = matchStrength === "strong" && versionClass === "same_item_type";
    const sortedByStrength = [...members].sort(compareCandidatesForPrimary);
    const recommendedPrimaryKey = sortedByStrength[0].key;
    const recommendedPrimaryReason =
      sortedByStrength.length > 1
        ? primaryDecision(sortedByStrength[0], sortedByStrength[1])
        : "item_key";
    const candidateCount = members.length;
    const returned = members.slice(0, MAX_CANDIDATES_PER_GROUP);
    const displayCandidates = returned.map((c) => ({
      itemKey: c.key,
      itemType: c.itemType,
      dateAdded: c.dateAdded,
      matchSignals: sortSignals(candidateSignals.get(memberIndexes.find((i) => candidates[i].key === c.key) as number) || new Set<string>()),
      childNotesCount: c.childNotesCount,
      childAttachmentsCount: c.childAttachmentsCount,
      collectionCount: c.collectionCount,
      tagCount: c.tagCount,
      relationCount: c.relationCount,
      fields: {
        title: c.fields.title,
        date: c.fields.date,
        abstractNote: c.fields.abstractNote,
        language: c.fields.language,
        shortTitle: c.fields.shortTitle,
        extra: c.fields.extra,
      },
      identifiers: {
        DOI: c.identifiers.DOI,
        ISBN: c.identifiers.ISBN,
        ISSN: c.identifiers.ISSN,
        PMID: c.identifiers.PMID,
      },
    }));
    const fieldComparison = COMPARISON_FIELDS.map((field) => {
      const values = returned.map((c) => {
        const raw =
          (ALLOWLIST_FIELDS as readonly string[]).includes(field)
            ? c.fields[field] ?? ""
            : c.identifiers[field] ?? "";
        return {
          itemKey: c.key,
          present: raw !== "",
          length: raw.length,
          digest: duplicateFieldDigest(raw),
        };
      });
      const unique = new Set(
        returned.map((c) =>
          (ALLOWLIST_FIELDS as readonly string[]).includes(field)
            ? c.fields[field] ?? ""
            : c.identifiers[field] ?? "",
        ),
      );
      return { field, differs: unique.size > 1, values };
    });
    const keys = members.map((c) => c.key);
    groups.push({
      groupId: duplicateGroupId(keys, signals),
      matchStrength,
      autoMergeEligible,
      versionClass,
      conferenceJournalVariant,
      signals,
      candidateCount,
      candidatesTruncated: candidateCount > MAX_CANDIDATES_PER_GROUP,
      recommendedPrimaryKey,
      recommendedPrimaryReason,
      candidates: displayCandidates,
      fieldComparison,
    });
  }
  const strengthRank = (value: string) => (value === "strong" ? 0 : 1);
  groups.sort(
    (a, b) =>
      strengthRank(a.matchStrength) - strengthRank(b.matchStrength) ||
      sortUTF16(a.groupId, b.groupId),
  );
  const totalGroups = groups.length;
  const pageGroups = groups.slice(req.offset, req.offset + req.limit);
  const hasMore = req.offset + pageGroups.length < totalGroups;
  const warnings: string[] = [];
  if (truncated) warnings.push("scan_truncated");
  if (counters.unreadable > 0) warnings.push("candidate_unreadable");
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "duplicateDetection",
    duplicateDetection: {
      version: 1,
      libraryID,
      scannedCount: scan.length,
      regularItemCount,
      truncated,
      complete: !truncated && counters.unreadable === 0,
      unreadableCount: counters.unreadable,
      malformedDoiCount: counters.malformedDoi,
      groups: pageGroups,
      pagination: {
        totalGroups,
        offset: req.offset,
        limit: req.limit,
        hasMore,
        nextOffset: hasMore ? req.offset + pageGroups.length : null,
      },
      warnings,
    },
  };
}
