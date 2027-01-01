/**
 * Read-only offline preview for importing one structured manual bibliographic
 * record into a Zotero library.
 *
 * The module never creates an Item, never calls a setter/save/erase, never
 * touches SQLite directly, never fetches a URL or resolves an identifier over
 * the network and never imports a file. It validates schema/values, resolves
 * the target library and collections read-only, and scans regular items in the
 * selected library for exact normalized DOI and weak title/year/first-author
 * duplicate candidates. Raw request values and candidate field values are
 * never written to logs or errors; dedupe entries expose only Key, item type,
 * deletion state, match basis, signals and conflicts.
 */

import { isWriteEnabled } from "./toolAccess";
import { previewSafeIdentifier } from "./previewSafety";
import { nativeMetadataSchema } from "./metadataPreview";

type Json = Record<string, any>;

export const PREVIEW_IMPORT_VERSION = 1;
export const PREVIEW_IMPORT_MATCH_LIMIT = 25;

// Internal, non-serialized evidence about the COMPLETE pre-truncation match
// sets. It is kept out of the preview_import response (weak map keyed by the
// dedupe object) and is consumed only by the protected manual-create service.
const dedupeEvidenceMap = new WeakMap<object, Json>();
const previewBasisMap = new WeakMap<object, Json>();

export interface PreviewImportOptions {
  dedupeProvider?: (context: { libraryID: number; request: DedupeRequest }) => Promise<Json>;
}

function evidenceHashEntries(entries: Json[]): string {
  const sorted = [...entries].sort((a, b) =>
    String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0,
  );
  const text = JSON.stringify(
    sorted.map((entry) => [
      entry.key,
      entry.itemType,
      entry.deleted,
      entry.classification || "exact_doi_match",
      entry.basis || [],
      entry.signals || null,
      entry.conflicts || [],
    ]),
  );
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

export function getDedupeEvidence(dedupe: Json): Json | null {
  if (!dedupe || typeof dedupe !== "object") return null;
  return dedupeEvidenceMap.get(dedupe) || null;
}

const MAX_FIELD_COUNT = 200;
const MAX_CREATORS = 200;
const MAX_TAGS = 200;
const MAX_COLLECTION_KEYS = 100;
const MAX_TITLE_LENGTH = 5000;
const MAX_ABSTRACT_LENGTH = 200000;
const MAX_FIELD_LENGTH = 20000;
const MAX_LANGUAGE_LENGTH = 40;
const MAX_URL_LENGTH = 2048;
const MAX_DOI_LENGTH = 512;
const MAX_NAME_LENGTH = 300;
const MAX_TAG_LENGTH = 500;
const MAX_COLLECTION_KEY_LENGTH = 32;
const SCAN_CHUNK_SIZE = 200;

const BLOCKED_FIELDS = new Set([
  "itemType",
  "itemTypeID",
  "typeName",
  "key",
  "id",
  "itemID",
  "libraryID",
  "version",
  "dateAdded",
  "dateModified",
  "deleted",
  "synced",
  "parentItem",
  "parentItemID",
  "parentKey",
  "tags",
  "collections",
  "attachments",
  "notes",
  "relations",
  "creators",
  "annotationType",
  "annotationText",
  "annotationComment",
  "annotationColor",
  "annotationPageLabel",
  "annotationSortIndex",
  "annotationPosition",
  "annotationAuthorName",
  "annotationIsExternal",
]);

const NON_REGULAR_TYPES = new Set(["attachment", "note", "annotation"]);

export class PreviewImportError extends Error {
  readonly code: string;

  constructor(code: string) {
    super("preview_import rejected (" + code + ")");
    this.name = "PreviewImportError";
    this.code = code;
  }
}

export function isPreviewImportError(
  error: unknown,
): error is PreviewImportError {
  return error instanceof PreviewImportError;
}

function isPlainObject(value: unknown): value is Json {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function safeRead(object: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: object[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function pushBlocker(
  list: Json[],
  code: string,
  options: {
    path?: string;
    field?: string;
    index?: number;
    detail?: string;
  } = {},
): void {
  const blocker: Json = { code };
  if (options.path !== undefined) blocker.path = options.path;
  if (options.field !== undefined) blocker.field = options.field;
  if (options.index !== undefined) blocker.index = options.index;
  if (options.detail !== undefined) blocker.detail = options.detail;
  list.push(blocker);
}

function sortBlockers(list: Json[]): Json[] {
  const key = (b: Json) =>
    [
      String(b.path ?? ""),
      String(b.code ?? ""),
      typeof b.index === "number"
        ? String(b.index).padStart(4, "0")
        : "",
      String(b.detail ?? ""),
    ].join("\u0000");
  return [...list].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function addDifference(
  list: Json[],
  path: string,
  change: string,
): void {
  list.push({ path, change });
}

function normalizeText(value: string): string {
  return value.normalize("NFC");
}

function splitResolverPath(pathAndSuffix: string): {
  path: string;
  removed: boolean;
} {
  const query = pathAndSuffix.indexOf("?");
  const fragment = pathAndSuffix.indexOf("#");
  let cut = -1;
  if (query >= 0 && fragment >= 0) cut = Math.min(query, fragment);
  else if (query >= 0) cut = query;
  else if (fragment >= 0) cut = fragment;
  if (cut < 0) return { path: pathAndSuffix, removed: false };
  return { path: pathAndSuffix.slice(0, cut), removed: true };
}

function decodeDoiResolverPath(path: string):
  | { ok: true; value: string; decoded: boolean }
  | { ok: false; code: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return { ok: false, code: "doi_invalid_escape" };
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) {
    return { ok: false, code: "doi_control_character" };
  }
  if (/\s/.test(decoded)) {
    return { ok: false, code: "doi_internal_whitespace" };
  }
  return { ok: true, value: decoded, decoded: decoded !== path };
}

export function normalizeDoi(
  raw: unknown,
):
  | { ok: true; normalized: string; changes: string[] }
  | { ok: false; code: string } {
  if (typeof raw !== "string") return { ok: false, code: "doi_not_string" };
  if (raw.length > MAX_DOI_LENGTH) return { ok: false, code: "doi_too_long" };
  const changes = new Set<string>();
  let value = raw;
  const trimmed = value.trim();
  if (trimmed !== value) changes.add("trimmed");
  value = trimmed;
  if (!value) return { ok: false, code: "doi_empty" };
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, code: "doi_control_character" };
  }
  const httpUrl = /^https?:\/\//i.test(value);
  const schemeLessResolver = /^(?:dx\.)?doi\.org\//i.test(value);
  if (httpUrl) {
    const parsed = /^https?:\/\/([^/?#]*)(.*)$/i.exec(value);
    if (!parsed) return { ok: false, code: "doi_unsupported_url" };
    const host = parsed[1].toLowerCase();
    if (host !== "doi.org" && host !== "dx.doi.org") {
      return { ok: false, code: "doi_unsupported_url" };
    }
    const afterAuthority = parsed[2];
    if (!afterAuthority.startsWith("/")) {
      return { ok: false, code: "doi_unsupported_url" };
    }
    let path = afterAuthority.slice(1);
    const split = splitResolverPath(path);
    if (split.removed) changes.add("query_or_fragment_removed");
    path = split.path;
    const decoded = decodeDoiResolverPath(path);
    if (!decoded.ok) return { ok: false, code: decoded.code };
    if (decoded.decoded) changes.add("percent_decoded");
    value = decoded.value;
    changes.add("prefix_removed");
  } else if (schemeLessResolver) {
    let path = value.replace(/^(?:dx\.)?doi\.org\//i, "");
    const split = splitResolverPath(path);
    if (split.removed) changes.add("query_or_fragment_removed");
    path = split.path;
    const decoded = decodeDoiResolverPath(path);
    if (!decoded.ok) return { ok: false, code: decoded.code };
    if (decoded.decoded) changes.add("percent_decoded");
    value = decoded.value;
    changes.add("prefix_removed");
  } else {
    const prefixed = /^doi\s*:\s*/i.exec(value);
    if (prefixed) {
      value = value.slice(prefixed[0].length);
      changes.add("prefix_removed");
      const next = value.trim();
      if (next !== value) changes.add("trimmed");
      value = next;
    }
  }
  if (!value) return { ok: false, code: "doi_empty" };
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, code: "doi_control_character" };
  }
  if (/\s/.test(value)) return { ok: false, code: "doi_internal_whitespace" };
  let stripped = false;
  while (/[.,]$/.test(value)) {
    value = value.slice(0, -1);
    stripped = true;
  }
  if (stripped) changes.add("trailing_punctuation_removed");
  if (!value) return { ok: false, code: "doi_empty" };
  const lower = value.toLowerCase();
  if (lower !== value) {
    changes.add("lowercased");
    value = lower;
  }
  if (!/^10\.\d{4,9}\/[^\s]+$/.test(value)) {
    return { ok: false, code: "invalid_doi" };
  }
  return {
    ok: true,
    normalized: value,
    changes: [...changes].sort(),
  };
}

export function normalizeTitleForMatch(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.,;:!?。，；：！？]+$/u, "")
    .trim();
}

function normalizeNameForMatch(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[.,'"\u2018\u2019\u201c\u201d]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractYear(value: string): string | null {
  const match = /\b(1\d{3}|20\d{2})\b/.exec(value);
  return match ? match[1] : null;
}

function daysInGregorianMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function explicitCalendarParts(value: string): {
  year: number;
  month: number;
  day: number;
} | null {
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T\s])/.exec(
    value.trim(),
  );
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function validateIsbn(value: string): boolean {
  const compact = value.replace(/[-\s]/g, "");
  return /^(?:\d{9}[\dXx]|\d{13})$/.test(compact);
}

function validateIssn(value: string): boolean {
  const compact = value.replace(/[-\s]/g, "");
  return /^\d{7}[\dXx]$/.test(compact);
}

function validatePmid(value: string): boolean {
  return /^\d{1,9}$/.test(value);
}

function validateUrl(value: string): boolean {
  if (/\s/.test(value)) return false;
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function fieldValueLimit(canonical: string): number {
  if (canonical === "title") return MAX_TITLE_LENGTH;
  if (canonical === "abstractNote") return MAX_ABSTRACT_LENGTH;
  if (canonical === "language") return MAX_LANGUAGE_LENGTH;
  if (canonical === "url") return MAX_URL_LENGTH;
  if (canonical === "DOI") return MAX_DOI_LENGTH;
  return MAX_FIELD_LENGTH;
}

function parseEnvelope(raw: unknown): {
  libraryID?: number;
  itemType: string;
  fields: Json;
  creators: any[];
  tags: any[];
  collectionKeys: any[];
} {
  if (Array.isArray(raw)) throw new PreviewImportError("batch_not_supported");
  if (!isPlainObject(raw)) throw new PreviewImportError("invalid_request");
  const allowed = new Set([
    "libraryID",
    "itemType",
    "fields",
    "creators",
    "tags",
    "collectionKeys",
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) {
    throw new PreviewImportError("unsupported_property");
  }
  if (raw.libraryID !== undefined) {
    if (positiveInteger(raw.libraryID) === null) {
      throw new PreviewImportError("invalid_library_id");
    }
  }
  if (raw.itemType === undefined) {
    throw new PreviewImportError("missing_item_type");
  }
  if (typeof raw.itemType !== "string" || raw.itemType.length === 0) {
    throw new PreviewImportError("invalid_item_type");
  }
  if (raw.fields !== undefined && !isPlainObject(raw.fields)) {
    throw new PreviewImportError("invalid_fields");
  }
  if (raw.creators !== undefined && !Array.isArray(raw.creators)) {
    throw new PreviewImportError("invalid_creators");
  }
  if (raw.tags !== undefined && !Array.isArray(raw.tags)) {
    throw new PreviewImportError("invalid_tags");
  }
  if (
    raw.collectionKeys !== undefined &&
    !Array.isArray(raw.collectionKeys)
  ) {
    throw new PreviewImportError("invalid_collection_keys");
  }
  return {
    libraryID: raw.libraryID,
    itemType: raw.itemType,
    fields: raw.fields || {},
    creators: raw.creators || [],
    tags: raw.tags || [],
    collectionKeys: raw.collectionKeys || [],
  };
}

function resolveItemType(name: string): { name: string; id: number } {
  const api = (Zotero as any)?.ItemTypes;
  if (!api || typeof api.getTypes !== "function") {
    throw new PreviewImportError("type_schema_unavailable");
  }
  let types: any;
  try {
    types = api.getTypes();
  } catch {
    throw new PreviewImportError("type_schema_unavailable");
  }
  if (!Array.isArray(types)) {
    throw new PreviewImportError("type_schema_unavailable");
  }
  const found = types.find((entry) => entry && entry.name === name);
  if (!found || positiveInteger(found.id) === null) {
    throw new PreviewImportError("invalid_item_type");
  }
  if (NON_REGULAR_TYPES.has(name)) {
    throw new PreviewImportError("unsupported_item_type");
  }
  let canonical = name;
  if (typeof api.getName === "function") {
    try {
      const read = api.getName(found.id);
      if (typeof read === "string" && read.length > 0) canonical = read;
    } catch {
      // keep the matched programmatic name
    }
  }
  if (canonical !== name || NON_REGULAR_TYPES.has(canonical)) {
    throw new PreviewImportError(
      NON_REGULAR_TYPES.has(canonical)
        ? "unsupported_item_type"
        : "invalid_item_type",
    );
  }
  return { name, id: found.id };
}

export function resolvePreviewLibrary(requested: number | undefined): {
  libraryID: number;
  library: any;
} {
  return resolveLibrary(requested);
}

function resolveLibrary(requested: number | undefined): {
  libraryID: number;
  library: any;
} {
  const api = (Zotero as any)?.Libraries;
  if (!api || typeof api.get !== "function") {
    throw new PreviewImportError("library_unverifiable");
  }
  let libraryID: number;
  if (requested === undefined) {
    const user = safeRead(api, "userLibraryID");
    const id = user.ok ? positiveInteger(user.value) : null;
    if (id === null) throw new PreviewImportError("library_unverifiable");
    libraryID = id;
  } else {
    libraryID = requested;
  }
  let library: any;
  try {
    library = api.get(libraryID);
  } catch {
    throw new PreviewImportError("library_unverifiable");
  }
  if (!library) throw new PreviewImportError("unknown_library");
  const identity = safeRead(library, "libraryID");
  const identityID = identity.ok ? positiveInteger(identity.value) : null;
  if (identityID === null) {
    throw new PreviewImportError("library_unverifiable");
  }
  if (identityID !== libraryID) {
    throw new PreviewImportError("library_identity_mismatch");
  }
  return { libraryID, library };
}

function emptyGroup(): Json {
  return { totalCount: 0, returnedCount: 0, truncated: false, items: [] };
}

function finalizeGroup(entries: Json[]): Json {
  const sorted = [...entries].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  const items = sorted.slice(0, PREVIEW_IMPORT_MATCH_LIMIT);
  return {
    totalCount: sorted.length,
    returnedCount: items.length,
    truncated: sorted.length > items.length,
    items,
  };
}

function skippedDedupe(requestBasis: Json): Json {
  return {
    status: "skipped",
    complete: false,
    scope: "target_library_regular_items_including_trash",
    requestBasis,
    candidateTotal: null,
    scannedCount: 0,
    unreadableCount: 0,
    malformedCandidateDoiCount: 0,
    incompleteReasons: ["insufficient_request_identifiers"],
    exact: { active: emptyGroup(), trashed: emptyGroup() },
    weak: { active: emptyGroup(), trashed: emptyGroup() },
    conflictCount: 0,
    multipleExactActive: false,
    risk: { level: "unknown", reasons: ["dedupe_skipped"] },
  };
}

export interface DedupeRequest {
  itemType: string;
  doi: string | null;
  titleKey: string | null;
  year: string | null;
  firstAuthorKey: string | null;
  titleField: string;
  dateField: string;
  doiField: string;
  basis: Json;
}

export function readPreviewCandidateField(
  item: any,
  field: string,
  includeBaseMapped = false,
): { ok: boolean; value: string } {
  return readCandidateField(item, field, includeBaseMapped);
}

function readCandidateField(
  item: any,
  field: string,
  includeBaseMapped = false,
): { ok: boolean; value: string } {
  if (typeof item.getField !== "function") return { ok: false, value: "" };
  let raw: any;
  try {
    raw = item.getField(field, false, includeBaseMapped);
  } catch {
    return { ok: false, value: "" };
  }
  if (typeof raw !== "string") return { ok: false, value: "" };
  return { ok: true, value: raw };
}

function nativeCreatorCanonical(creator: any): string | null {
  if (!creator || typeof creator !== "object" || Array.isArray(creator)) {
    return null;
  }
  if (creator.fieldMode === 1) {
    if (typeof creator.lastName === "string" && creator.lastName.trim()) {
      return normalizeNameForMatch(creator.lastName) || null;
    }
    if (typeof creator.name === "string" && creator.name.trim()) {
      return normalizeNameForMatch(creator.name) || null;
    }
    return null;
  }
  if (typeof creator.lastName === "string") {
    const first =
      typeof creator.firstName === "string" ? creator.firstName : "";
    const text = (creator.lastName + " " + first).trim();
    if (text) return normalizeNameForMatch(text) || null;
  }
  if (typeof creator.name === "string" && creator.name.trim()) {
    return normalizeNameForMatch(creator.name) || null;
  }
  return null;
}

function candidateFirstAuthorKey(creators: any[]): {
  ok: boolean;
  key: string | null;
  reason?: string;
} {
  if (!Array.isArray(creators)) {
    return { ok: false, key: null, reason: "candidate_creators_unreadable" };
  }
  if (creators.length === 0) return { ok: true, key: null };
  const api = (Zotero as any)?.CreatorTypes;
  if (!api || typeof api.getName !== "function") {
    return {
      ok: false,
      key: null,
      reason: "candidate_creator_roles_unavailable",
    };
  }
  let chosen: any = null;
  for (const creator of creators) {
    if (!creator || typeof creator !== "object" || Array.isArray(creator)) {
      return {
        ok: false,
        key: null,
        reason: "candidate_creator_role_unverifiable",
      };
    }
    const roleIDRead = safeRead(creator, "creatorTypeID");
    const roleID = roleIDRead.ok ? positiveInteger(roleIDRead.value) : null;
    if (roleID === null) {
      return {
        ok: false,
        key: null,
        reason: "candidate_creator_role_unverifiable",
      };
    }
    let role: any;
    try {
      role = api.getName(roleID);
    } catch {
      return {
        ok: false,
        key: null,
        reason: "candidate_creator_roles_unavailable",
      };
    }
    if (typeof role !== "string" || role.length === 0) {
      return {
        ok: false,
        key: null,
        reason: "candidate_creator_role_unverifiable",
      };
    }
    if (chosen === null) chosen = creator;
    if (role === "author") {
      chosen = creator;
      break;
    }
  }
  return { ok: true, key: nativeCreatorCanonical(chosen) };
}

function requestFirstAuthorKey(creators: Json[]): string | null {
  if (!Array.isArray(creators) || creators.length === 0) return null;
  const first =
    creators.find((creator) => creator.creatorType === "author") ||
    creators[0];
  if (!first) return null;
  if (first.kind === "organization") {
    return normalizeNameForMatch(String(first.name ?? "")) || null;
  }
  const text = (
    String(first.lastName ?? "") +
    " " +
    String(first.firstName ?? "")
  ).trim();
  return normalizeNameForMatch(text) || null;
}

async function scanLibrary(
  libraryID: number,
  request: DedupeRequest,
): Promise<Json> {
  const dedupe: Json = {
    status: "incomplete",
    complete: false,
    scope: "target_library_regular_items_including_trash",
    requestBasis: request.basis,
    candidateTotal: null,
    scannedCount: 0,
    unreadableCount: 0,
    malformedCandidateDoiCount: 0,
    incompleteReasons: [],
    exact: { active: emptyGroup(), trashed: emptyGroup() },
    weak: { active: emptyGroup(), trashed: emptyGroup() },
    conflictCount: 0,
    multipleExactActive: false,
    risk: { level: "unknown", reasons: [] },
  };
  const reasons: string[] = dedupe.incompleteReasons;
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const exactActive: Json[] = [];
  const exactTrashed: Json[] = [];
  const weakActive: Json[] = [];
  const weakTrashed: Json[] = [];

  const Z = Zotero as any;
  const SearchCtor = Z?.Search;
  if (typeof SearchCtor !== "function") {
    addReason("search_unavailable");
    return finalizeDedupe(dedupe, requestsFinalState());
  }
  function requestsFinalState(): {
    exactActive: Json[];
    exactTrashed: Json[];
    weakActive: Json[];
    weakTrashed: Json[];
  } {
    return { exactActive, exactTrashed, weakActive, weakTrashed };
  }
  let scope: any;
  try {
    scope = new SearchCtor();
    if (
      typeof scope.addCondition !== "function" ||
      typeof scope.search !== "function"
    ) {
      addReason("search_unavailable");
      return finalizeDedupe(dedupe, requestsFinalState());
    }
    scope.libraryID = libraryID;
    scope.addCondition("itemType", "isNot", "attachment");
    scope.addCondition("itemType", "isNot", "note");
    scope.addCondition("itemType", "isNot", "annotation");
    scope.addCondition("includeDeleted", "true", "");
  } catch {
    addReason("search_failed");
    return finalizeDedupe(dedupe, requestsFinalState());
  }
  let rawIDs: any;
  try {
    rawIDs = await scope.search();
  } catch {
    addReason("search_failed");
    return finalizeDedupe(dedupe, requestsFinalState());
  }
  if (!Array.isArray(rawIDs)) {
    addReason("invalid_search_result");
    return finalizeDedupe(dedupe, requestsFinalState());
  }
  dedupe.candidateTotal = rawIDs.length;
  const ids: number[] = [];
  const seenIds = new Set<number>();
  for (const raw of rawIDs) {
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      raw <= 0
    ) {
      addReason("invalid_candidate_id");
      continue;
    }
    if (!seenIds.has(raw)) {
      seenIds.add(raw);
      ids.push(raw);
    }
  }
  const loader = Z?.Items?.getAsync;
  if (typeof loader !== "function") {
    addReason("item_loader_unavailable");
    return finalizeDedupe(dedupe, requestsFinalState());
  }

  const processedIds = new Set<number>();
  const typeApi = Z?.ItemTypes;
  const typeNameFor = (itemTypeID: any): string | null => {
    if (!typeApi || typeof typeApi.getName !== "function") return null;
    if (positiveInteger(itemTypeID) === null) return null;
    try {
      const name = typeApi.getName(itemTypeID);
      return typeof name === "string" && name.length > 0 ? name : null;
    } catch {
      return null;
    }
  };

  for (let start = 0; start < ids.length; start += SCAN_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + SCAN_CHUNK_SIZE);
    let loaded: any;
    try {
      loaded = await loader.call(Z.Items, chunk);
    } catch {
      addReason("candidate_load_failed");
      dedupe.unreadableCount += chunk.length;
      continue;
    }
    if (!Array.isArray(loaded)) {
      addReason("candidate_load_failed");
      dedupe.unreadableCount += chunk.length;
      continue;
    }
    const loadedIds = new Set<number>();
    for (const item of loaded) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        addReason("candidate_load_invalid");
        dedupe.unreadableCount += 1;
        continue;
      }
      const idRead = safeRead(item, "id");
      const itemId = idRead.ok ? positiveInteger(idRead.value) : null;
      if (itemId === null || !chunk.includes(itemId)) {
        addReason("candidate_load_invalid");
        dedupe.unreadableCount += 1;
        continue;
      }
      loadedIds.add(itemId);
      const libraryRead = safeRead(item, "libraryID");
      if (libraryRead.value !== libraryID) {
        addReason("candidate_library_mismatch");
        continue;
      }
      const deletedRead = safeRead(item, "deleted");
      if (typeof deletedRead.value !== "boolean") {
        addReason("candidate_deleted_state_unverified");
        dedupe.unreadableCount += 1;
        continue;
      }
      const keyRead = safeRead(item, "key");
      if (typeof keyRead.value !== "string" || keyRead.value.length === 0) {
        addReason("candidate_identity_unverified");
        dedupe.unreadableCount += 1;
        continue;
      }
      if (processedIds.has(itemId)) continue;
      processedIds.add(itemId);
      const typeRead = safeRead(item, "itemTypeID");
      const typeName = typeNameFor(typeRead.value);
      if (typeName === null) {
        addReason("candidate_type_unverified");
        dedupe.unreadableCount += 1;
        continue;
      }
      if (NON_REGULAR_TYPES.has(typeName)) {
        addReason("candidate_not_regular");
        dedupe.unreadableCount += 1;
        continue;
      }
      dedupe.scannedCount += 1;
      const key = keyRead.value;
      const deleted = deletedRead.value;

      const doiRead = readCandidateField(item, request.doiField);
      if (!doiRead.ok) {
        addReason("candidate_field_unreadable");
        dedupe.unreadableCount += 1;
        continue;
      }
      let candidateDoi: string | null = null;
      let candidateDoiMalformed = false;
      if (doiRead.value.trim() !== "") {
        const normalized = normalizeDoi(doiRead.value);
        if (normalized.ok) candidateDoi = normalized.normalized;
        else {
          candidateDoiMalformed = true;
          dedupe.malformedCandidateDoiCount += 1;
        }
      }
      if (request.doi && candidateDoi && candidateDoi === request.doi) {
        const match: Json = {
          key,
          itemType: typeName,
          deleted,
          classification: "exact_doi_match",
          basis: ["normalized_doi_exact"],
          conflicts: [],
        };
        (deleted ? exactTrashed : exactActive).push(match);
        continue;
      }
      const titleRead = readCandidateField(item, request.titleField, true);
      if (!titleRead.ok) {
        addReason("candidate_field_unreadable");
        dedupe.unreadableCount += 1;
        continue;
      }
      if (titleRead.value.trim() === "") continue;
      const candidateTitleKey = normalizeTitleForMatch(titleRead.value);
      if (
        !request.titleKey ||
        !candidateTitleKey ||
        candidateTitleKey !== request.titleKey
      ) {
        continue;
      }

      let candidateYear: string | null = null;
      let yearSignal: string;
      const dateRead = readCandidateField(item, request.dateField, true);
      if (!dateRead.ok) {
        addReason("candidate_field_unreadable");
        yearSignal = "candidate_unreadable";
      } else {
        candidateYear =
          dateRead.value.trim() === ""
            ? null
            : extractYear(dateRead.value);
        if (request.year === null && candidateYear === null) {
          yearSignal = "both_missing";
        } else if (request.year === null) {
          yearSignal = "request_missing";
        } else if (candidateYear === null) {
          yearSignal = "candidate_missing";
        } else {
          yearSignal = candidateYear === request.year ? "match" : "mismatch";
        }
      }

      let candidateAuthor: string | null = null;
      let firstAuthorSignal: string;
      if (typeof item.getCreators !== "function") {
        addReason("candidate_creators_unreadable");
        firstAuthorSignal = "candidate_unreadable";
      } else {
        let creatorsRaw: any;
        try {
          creatorsRaw = item.getCreators();
        } catch {
          creatorsRaw = undefined;
        }
        if (!Array.isArray(creatorsRaw)) {
          addReason("candidate_creators_unreadable");
          firstAuthorSignal = "candidate_unreadable";
        } else {
          const authorRead = candidateFirstAuthorKey(creatorsRaw);
          if (!authorRead.ok) {
            addReason(
              authorRead.reason || "candidate_creator_role_unverifiable",
            );
            firstAuthorSignal = "candidate_unreadable";
          } else {
            candidateAuthor = authorRead.key;
            if (request.firstAuthorKey === null && candidateAuthor === null) {
              firstAuthorSignal = "both_missing";
            } else if (request.firstAuthorKey === null) {
              firstAuthorSignal = "request_missing";
            } else if (candidateAuthor === null) {
              firstAuthorSignal = "candidate_missing";
            } else {
              firstAuthorSignal =
                candidateAuthor === request.firstAuthorKey
                  ? "match"
                  : "mismatch";
            }
          }
        }
      }

      let doiSignal: string;
      if (candidateDoiMalformed) {
        doiSignal = "candidate_unverifiable";
      } else if (request.doi && candidateDoi) {
        doiSignal = "mismatch";
      } else if (request.doi && !candidateDoi) {
        doiSignal = "candidate_missing";
      } else if (!request.doi && candidateDoi) {
        doiSignal = "request_missing";
      } else {
        doiSignal = "both_missing";
      }

      const conflicts: string[] = [];
      if (doiSignal === "mismatch") conflicts.push("different_doi");
      if (yearSignal === "mismatch") conflicts.push("year_mismatch");
      if (firstAuthorSignal === "mismatch") {
        conflicts.push("first_author_mismatch");
      }
      if (typeName !== request.itemType) {
        const versionPair =
          (typeName === "journalArticle" &&
            request.itemType === "conferencePaper") ||
          (typeName === "conferencePaper" &&
            request.itemType === "journalArticle");
        conflicts.push(
          versionPair ? "conference_journal_version" : "item_type_mismatch",
        );
      }
      let classification: string;
      if (conflicts.includes("conference_journal_version")) {
        classification = "conference_journal_version";
      } else if (conflicts.length > 0) {
        classification = "same_title_different_work";
      } else if (
        yearSignal === "match" ||
        firstAuthorSignal === "match"
      ) {
        classification = "weak_duplicate_candidate";
      } else {
        classification = "weak_title_only";
      }
      const basis = ["normalized_title_exact"];
      if (yearSignal === "match") basis.push("year_match");
      if (firstAuthorSignal === "match") basis.push("first_author_match");
      if (doiSignal === "match") basis.push("doi_match");
      const weakEntry: Json = {
        key,
        itemType: typeName,
        deleted,
        classification,
        basis,
        signals: {
          year: yearSignal,
          firstAuthor: firstAuthorSignal,
          doi: doiSignal,
        },
        conflicts,
      };
      (deleted ? weakTrashed : weakActive).push(weakEntry);
    }
    for (const id of chunk) {
      if (!loadedIds.has(id)) {
        addReason("candidate_load_failed");
        dedupe.unreadableCount += 1;
      }
    }
  }
  return finalizeDedupe(dedupe, {
    exactActive,
    exactTrashed,
    weakActive,
    weakTrashed,
  });
}

function finalizeDedupe(
  dedupe: Json,
  matches: {
    exactActive: Json[];
    exactTrashed: Json[];
    weakActive: Json[];
    weakTrashed: Json[];
  },
): Json {
  const { exactActive, exactTrashed, weakActive, weakTrashed } = matches;
  const complete = dedupe.incompleteReasons.length === 0;
  dedupe.complete = complete;
  dedupe.status = complete ? "complete" : "incomplete";
  dedupe.exact = {
    active: finalizeGroup(exactActive),
    trashed: finalizeGroup(exactTrashed),
  };
  dedupe.weak = {
    active: finalizeGroup(weakActive),
    trashed: finalizeGroup(weakTrashed),
  };
  dedupe.conflictCount = [...weakActive, ...weakTrashed].filter(
    (entry) => entry.conflicts.length > 0,
  ).length;
  dedupe.multipleExactActive = exactActive.length > 1;
  const reasons: string[] = [];
  if (exactActive.length > 0) reasons.push("exact_doi_active");
  if (exactActive.length > 1) reasons.push("multiple_exact_active");
  if (exactTrashed.length > 0) reasons.push("trashed_exact_doi");
  if (weakActive.length > 0) reasons.push("weak_title_candidates");
  if (
    weakActive.some(
      (entry) => entry.classification === "conference_journal_version",
    )
  ) {
    reasons.push("conference_journal_version_candidates");
  }
  if (
    weakActive.some(
      (entry) => entry.classification === "same_title_different_work",
    )
  ) {
    reasons.push("same_title_conflict_candidates");
  }
  if (weakTrashed.length > 0) reasons.push("trashed_weak_candidates");
  if (!complete) reasons.push("dedupe_incomplete");
  let level: string;
  if (exactActive.length > 0) level = "high";
  else if (!complete) level = "unknown";
  else if (exactTrashed.length > 0) level = "medium";
  else if (weakActive.length > 0) {
    const hasNonConflict = weakActive.some(
      (entry) => entry.classification !== "same_title_different_work",
    );
    level = hasNonConflict ? "medium" : "low";
  } else if (weakTrashed.length > 0) level = "low";
  else level = "none";
  dedupe.risk = { level, reasons };
  const evidence = {
    exactActiveCount: exactActive.length,
    exactTrashedCount: exactTrashed.length,
    weakActiveCount: weakActive.length,
    weakTrashedCount: weakTrashed.length,
    scanComplete: complete,
    status: dedupe.status,
    scannedCount: dedupe.scannedCount,
    unreadableCount: dedupe.unreadableCount,
    malformedCandidateDoiCount: dedupe.malformedCandidateDoiCount,
    incompleteReasons: [...dedupe.incompleteReasons],
    exactActiveDigest: evidenceHashEntries(exactActive),
    exactTrashedDigest: evidenceHashEntries(exactTrashed),
    weakActiveDigest: evidenceHashEntries(weakActive),
    weakTrashedDigest: evidenceHashEntries(weakTrashed),
  };
  dedupeEvidenceMap.set(dedupe, evidence);
  return dedupe;
}

interface IndexedCandidate {
  key: string;
  itemType: string;
  deleted: boolean;
  doiReadable: boolean;
  doi: string | null;
  doiMalformed: boolean;
  titleReadable: boolean;
  titleKey: string;
  dateReadable: boolean;
  year: string | null;
  creatorsReadable: boolean;
  creatorReason: string | null;
  firstAuthorKey: string | null;
}

interface LibraryCandidateIndex {
  fieldsKey: string;
  globalReasons: string[];
  globalUnreadableCount: number;
  malformedDoiCount: number;
  candidateTotal: number | null;
  scannedCount: number;
  searchCalls: number;
  itemLoadCalls: number;
  candidates: IndexedCandidate[];
}

async function buildLibraryIndex(
  libraryID: number,
  fields: { titleField: string; dateField: string; doiField: string },
  ignoreKeys?: ReadonlySet<string>,
): Promise<LibraryCandidateIndex> {
  const keyFields =
    fields.titleField + "|" + fields.dateField + "|" + fields.doiField;
  const index: LibraryCandidateIndex = {
    fieldsKey: keyFields,
    globalReasons: [],
    globalUnreadableCount: 0,
    malformedDoiCount: 0,
    candidateTotal: null,
    scannedCount: 0,
    searchCalls: 0,
    itemLoadCalls: 0,
    candidates: [],
  };
  const addReason = (reason: string): void => {
    if (!index.globalReasons.includes(reason)) index.globalReasons.push(reason);
  };
  const Z = Zotero as any;
  const SearchCtor = Z?.Search;
  if (typeof SearchCtor !== "function") {
    addReason("search_unavailable");
    return index;
  }
  let scope: any;
  try {
    scope = new SearchCtor();
    if (
      typeof scope.addCondition !== "function" ||
      typeof scope.search !== "function"
    ) {
      addReason("search_unavailable");
      return index;
    }
    scope.libraryID = libraryID;
    scope.addCondition("itemType", "isNot", "attachment");
    scope.addCondition("itemType", "isNot", "note");
    scope.addCondition("itemType", "isNot", "annotation");
    scope.addCondition("includeDeleted", "true", "");
  } catch {
    addReason("search_failed");
    return index;
  }
  let rawIDs: any;
  try {
    index.searchCalls += 1;
    rawIDs = await scope.search();
  } catch {
    addReason("search_failed");
    return index;
  }
  if (!Array.isArray(rawIDs)) {
    addReason("invalid_search_result");
    return index;
  }
  index.candidateTotal = rawIDs.length;
  const ids: number[] = [];
  const seenIds = new Set<number>();
  for (const raw of rawIDs) {
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      raw <= 0
    ) {
      addReason("invalid_candidate_id");
      continue;
    }
    if (!seenIds.has(raw)) {
      seenIds.add(raw);
      ids.push(raw);
    }
  }
  const loader = Z?.Items?.getAsync;
  if (typeof loader !== "function") {
    addReason("item_loader_unavailable");
    return index;
  }
  const processedIds = new Set<number>();
  const typeApi = Z?.ItemTypes;
  const typeNameFor = (itemTypeID: any): string | null => {
    if (!typeApi || typeof typeApi.getName !== "function") return null;
    if (positiveInteger(itemTypeID) === null) return null;
    try {
      const name = typeApi.getName(itemTypeID);
      return typeof name === "string" && name.length > 0 ? name : null;
    } catch {
      return null;
    }
  };

  for (let start = 0; start < ids.length; start += SCAN_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + SCAN_CHUNK_SIZE);
    let loaded: any;
    try {
      index.itemLoadCalls += 1;
      loaded = await loader.call(Z.Items, chunk);
    } catch {
      addReason("candidate_load_failed");
      index.globalUnreadableCount += chunk.length;
      continue;
    }
    if (!Array.isArray(loaded)) {
      addReason("candidate_load_failed");
      index.globalUnreadableCount += chunk.length;
      continue;
    }
    const loadedIds = new Set<number>();
    for (const item of loaded) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        addReason("candidate_load_invalid");
        index.globalUnreadableCount += 1;
        continue;
      }
      const idRead = safeRead(item, "id");
      const itemId = idRead.ok ? positiveInteger(idRead.value) : null;
      if (itemId === null || !chunk.includes(itemId)) {
        addReason("candidate_load_invalid");
        index.globalUnreadableCount += 1;
        continue;
      }
      loadedIds.add(itemId);
      const libraryRead = safeRead(item, "libraryID");
      if (libraryRead.value !== libraryID) {
        addReason("candidate_library_mismatch");
        continue;
      }
      const deletedRead = safeRead(item, "deleted");
      if (typeof deletedRead.value !== "boolean") {
        addReason("candidate_deleted_state_unverified");
        index.globalUnreadableCount += 1;
        continue;
      }
      const keyRead = safeRead(item, "key");
      if (typeof keyRead.value !== "string" || keyRead.value.length === 0) {
        addReason("candidate_identity_unverified");
        index.globalUnreadableCount += 1;
        continue;
      }
      if (ignoreKeys && ignoreKeys.has(keyRead.value)) continue;
      if (processedIds.has(itemId)) continue;
      processedIds.add(itemId);
      const typeRead = safeRead(item, "itemTypeID");
      const typeName = typeNameFor(typeRead.value);
      if (typeName === null) {
        addReason("candidate_type_unverified");
        index.globalUnreadableCount += 1;
        continue;
      }
      if (NON_REGULAR_TYPES.has(typeName)) {
        addReason("candidate_not_regular");
        index.globalUnreadableCount += 1;
        continue;
      }
      index.scannedCount += 1;
      const doiRead = readCandidateField(item, fields.doiField);
      let doiReadable = true;
      let candidateDoi: string | null = null;
      let candidateDoiMalformed = false;
      if (!doiRead.ok) {
        doiReadable = false;
      } else if (doiRead.value.trim() !== "") {
        const normalized = normalizeDoi(doiRead.value);
        if (normalized.ok) candidateDoi = normalized.normalized;
        else {
          candidateDoiMalformed = true;
          index.malformedDoiCount += 1;
        }
      }
      let titleReadable = true;
      let candidateTitleKey = "";
      const titleRead = readCandidateField(item, fields.titleField, true);
      if (!titleRead.ok) titleReadable = false;
      else if (titleRead.value.trim() !== "") {
        candidateTitleKey = normalizeTitleForMatch(titleRead.value);
      }
      let dateReadable = true;
      let candidateYear: string | null = null;
      const dateRead = readCandidateField(item, fields.dateField, true);
      if (!dateRead.ok) dateReadable = false;
      else {
        candidateYear =
          dateRead.value.trim() === "" ? null : extractYear(dateRead.value);
      }
      let creatorsReadable = true;
      let creatorReason: string | null = null;
      let firstAuthorKey: string | null = null;
      if (typeof item.getCreators !== "function") {
        creatorsReadable = false;
        creatorReason = "candidate_creators_unreadable";
      } else {
        let creatorsRaw: any;
        try {
          creatorsRaw = item.getCreators();
        } catch {
          creatorsRaw = undefined;
        }
        if (!Array.isArray(creatorsRaw)) {
          creatorsReadable = false;
          creatorReason = "candidate_creators_unreadable";
        } else {
          const authorRead = candidateFirstAuthorKey(creatorsRaw);
          if (!authorRead.ok) {
            creatorsReadable = false;
            creatorReason =
              authorRead.reason || "candidate_creator_role_unverifiable";
          } else {
            firstAuthorKey = authorRead.key;
          }
        }
      }
      index.candidates.push({
        key: keyRead.value,
        itemType: typeName,
        deleted: deletedRead.value,
        doiReadable,
        doi: candidateDoi,
        doiMalformed: candidateDoiMalformed,
        titleReadable,
        titleKey: candidateTitleKey,
        dateReadable,
        year: candidateYear,
        creatorsReadable,
        creatorReason,
        firstAuthorKey,
      });
    }
    for (const id of chunk) {
      if (!loadedIds.has(id)) {
        addReason("candidate_load_failed");
        index.globalUnreadableCount += 1;
      }
    }
  }
  return index;
}

function matchIndexedDedupe(
  index: LibraryCandidateIndex,
  request: DedupeRequest,
): Json {
  const dedupe: Json = {
    status: "incomplete",
    complete: false,
    scope: "target_library_regular_items_including_trash",
    requestBasis: request.basis,
    candidateTotal: index.candidateTotal,
    scannedCount: index.scannedCount,
    unreadableCount: index.globalUnreadableCount,
    malformedCandidateDoiCount: index.malformedDoiCount,
    incompleteReasons: [...index.globalReasons],
    exact: { active: emptyGroup(), trashed: emptyGroup() },
    weak: { active: emptyGroup(), trashed: emptyGroup() },
    conflictCount: 0,
    multipleExactActive: false,
    risk: { level: "unknown", reasons: [] },
  };
  const reasons: string[] = dedupe.incompleteReasons;
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const exactActive: Json[] = [];
  const exactTrashed: Json[] = [];
  const weakActive: Json[] = [];
  const weakTrashed: Json[] = [];
  for (const candidate of index.candidates) {
    if (!candidate.doiReadable) {
      addReason("candidate_field_unreadable");
      dedupe.unreadableCount += 1;
      continue;
    }
    if (request.doi && candidate.doi && candidate.doi === request.doi) {
      const match: Json = {
        key: candidate.key,
        itemType: candidate.itemType,
        deleted: candidate.deleted,
        classification: "exact_doi_match",
        basis: ["normalized_doi_exact"],
        conflicts: [],
      };
      (candidate.deleted ? exactTrashed : exactActive).push(match);
      continue;
    }
    if (!candidate.titleReadable) {
      addReason("candidate_field_unreadable");
      dedupe.unreadableCount += 1;
      continue;
    }
    if (candidate.titleKey === "") continue;
    if (!request.titleKey || candidate.titleKey !== request.titleKey) continue;

    let candidateYear: string | null = null;
    let yearSignal: string;
    if (!candidate.dateReadable) {
      addReason("candidate_field_unreadable");
      yearSignal = "candidate_unreadable";
    } else {
      candidateYear = candidate.year;
      if (request.year === null && candidateYear === null) {
        yearSignal = "both_missing";
      } else if (request.year === null) {
        yearSignal = "request_missing";
      } else if (candidateYear === null) {
        yearSignal = "candidate_missing";
      } else {
        yearSignal = candidateYear === request.year ? "match" : "mismatch";
      }
    }

    let candidateAuthor: string | null = null;
    let firstAuthorSignal: string;
    if (!candidate.creatorsReadable) {
      addReason(candidate.creatorReason || "candidate_creator_role_unverifiable");
      firstAuthorSignal = "candidate_unreadable";
    } else {
      candidateAuthor = candidate.firstAuthorKey;
      if (request.firstAuthorKey === null && candidateAuthor === null) {
        firstAuthorSignal = "both_missing";
      } else if (request.firstAuthorKey === null) {
        firstAuthorSignal = "request_missing";
      } else if (candidateAuthor === null) {
        firstAuthorSignal = "candidate_missing";
      } else {
        firstAuthorSignal =
          candidateAuthor === request.firstAuthorKey ? "match" : "mismatch";
      }
    }

    let doiSignal: string;
    if (candidate.doiMalformed) {
      doiSignal = "candidate_unverifiable";
    } else if (request.doi && candidate.doi) {
      doiSignal = "mismatch";
    } else if (request.doi && !candidate.doi) {
      doiSignal = "candidate_missing";
    } else if (!request.doi && candidate.doi) {
      doiSignal = "request_missing";
    } else {
      doiSignal = "both_missing";
    }

    const conflicts: string[] = [];
    if (doiSignal === "mismatch") conflicts.push("different_doi");
    if (yearSignal === "mismatch") conflicts.push("year_mismatch");
    if (firstAuthorSignal === "mismatch") {
      conflicts.push("first_author_mismatch");
    }
    if (candidate.itemType !== request.itemType) {
      const versionPair =
        (candidate.itemType === "journalArticle" &&
          request.itemType === "conferencePaper") ||
        (candidate.itemType === "conferencePaper" &&
          request.itemType === "journalArticle");
      conflicts.push(
        versionPair ? "conference_journal_version" : "item_type_mismatch",
      );
    }
    let classification: string;
    if (conflicts.includes("conference_journal_version")) {
      classification = "conference_journal_version";
    } else if (conflicts.length > 0) {
      classification = "same_title_different_work";
    } else if (
      yearSignal === "match" ||
      firstAuthorSignal === "match"
    ) {
      classification = "weak_duplicate_candidate";
    } else {
      classification = "weak_title_only";
    }
    const basis = ["normalized_title_exact"];
    if (yearSignal === "match") basis.push("year_match");
    if (firstAuthorSignal === "match") basis.push("first_author_match");
    if (doiSignal === "match") basis.push("doi_match");
    const weakEntry: Json = {
      key: candidate.key,
      itemType: candidate.itemType,
      deleted: candidate.deleted,
      classification,
      basis,
      signals: {
        year: yearSignal,
        firstAuthor: firstAuthorSignal,
        doi: doiSignal,
      },
      conflicts,
    };
    (candidate.deleted ? weakTrashed : weakActive).push(weakEntry);
  }
  return finalizeDedupe(dedupe, {
    exactActive,
    exactTrashed,
    weakActive,
    weakTrashed,
  });
}

export function createIndexedDedupeProvider(options?: {
  ignoreKeys?: Iterable<string>;
}): {
  provider: (context: { libraryID: number; request: DedupeRequest }) => Promise<Json>;
  getStats: () => Json;
} {
  const ignoreKeys = new Set<string>();
  if (options && options.ignoreKeys) {
    for (const key of options.ignoreKeys) {
      if (typeof key === "string" && key.length > 0) ignoreKeys.add(key);
    }
  }
  const cache = new Map<string, LibraryCandidateIndex>();
  let scanCount = 0;
  let searchCount = 0;
  let itemLoadCalls = 0;
  let candidateScannedCount = 0;
  let candidateLoadedCount = 0;
  let matchCount = 0;
  const provider = async (context: {
    libraryID: number;
    request: DedupeRequest;
  }): Promise<Json> => {
    const request = context.request;
    const key =
      context.libraryID +
      "|" +
      request.titleField +
      "|" +
      request.dateField +
      "|" +
      request.doiField;
    let index = cache.get(key);
    if (!index) {
      scanCount += 1;
      index = await buildLibraryIndex(
        context.libraryID,
        {
          titleField: request.titleField,
          dateField: request.dateField,
          doiField: request.doiField,
        },
        ignoreKeys,
      );
      cache.set(key, index);
      searchCount += index.searchCalls;
      itemLoadCalls += index.itemLoadCalls;
      candidateScannedCount += index.scannedCount;
      candidateLoadedCount += index.candidates.length;
    }
    matchCount += 1;
    return matchIndexedDedupe(index, request);
  };
  return {
    provider,
    getStats: () => ({
      scanCount,
      searchCount,
      itemLoadCalls,
      candidateScannedCount,
      candidateLoadedCount,
      matchCount,
    }),
  };
}

async function buildPreviewImport(raw: unknown, options?: PreviewImportOptions): Promise<Json> {
  const envelope = parseEnvelope(raw);
  const itemType = resolveItemType(envelope.itemType);
  const { libraryID, library } = resolveLibrary(envelope.libraryID);

  const recordBlockers: Json[] = [];
  const targetBlockers: Json[] = [];
  const differences: Json[] = [];
  const warnings = new Set<string>();
  const normalizedFields: Json = {};
  const normalizedCreators: Json[] = [];
  const normalizedTags: string[] = [];
  const normalizedCollectionKeys: string[] = [];
  const suppliedFields = new Set<string>();

  // Native field schema precheck: never rely on a silent null fallback.
  const itemFieldsApi = (Zotero as any)?.ItemFields;
  if (
    !itemFieldsApi ||
    typeof itemFieldsApi.getID !== "function" ||
    typeof itemFieldsApi.getName !== "function" ||
    typeof itemFieldsApi.isValidForType !== "function" ||
    typeof itemFieldsApi.getFieldIDFromTypeAndBase !== "function" ||
    typeof itemFieldsApi.getBaseIDFromTypeAndField !== "function"
  ) {
    throw new PreviewImportError("field_schema_unavailable");
  }
  const schema = nativeMetadataSchema();
  const baseTitleFieldID = schema.resolveFieldName("title");
  const baseDateFieldID = schema.resolveFieldName("date");
  const baseTitleName =
    baseTitleFieldID !== null ? schema.fieldName(baseTitleFieldID) || "title" : "title";
  const baseDateName =
    baseDateFieldID !== null ? schema.fieldName(baseDateFieldID) || "date" : "date";
  const doiFieldID = schema.resolveFieldName("DOI");
  const doiFieldName =
    doiFieldID !== null ? schema.fieldName(doiFieldID) || "DOI" : "DOI";

  // Target library state and permissions (read-only).
  const deletedRead = safeRead(library, "deleted");
  let targetDeleted: boolean | null;
  if (!deletedRead.ok) {
    targetDeleted = null;
    pushBlocker(targetBlockers, "library_deleted_state_unverified", {
      path: "target.libraryID",
    });
  } else if (deletedRead.value === undefined) {
    targetDeleted = false;
  } else if (typeof deletedRead.value === "boolean") {
    targetDeleted = deletedRead.value;
    if (targetDeleted) {
      pushBlocker(targetBlockers, "library_deleted", {
        path: "target.libraryID",
      });
    }
  } else {
    targetDeleted = null;
    pushBlocker(targetBlockers, "library_deleted_state_unverified", {
      path: "target.libraryID",
    });
  }

  const typeRead = safeRead(library, "libraryType");
  const libraryType =
    typeRead.ok && typeof typeRead.value === "string"
      ? typeRead.value
      : null;
  if (libraryType === null) {
    pushBlocker(targetBlockers, "library_type_unverified", {
      path: "target.libraryType",
    });
  } else if (libraryType === "feed") {
    pushBlocker(targetBlockers, "library_type_unsupported", {
      path: "target.libraryType",
    });
  }

  const editableRead = safeRead(library, "editable");
  const editable =
    editableRead.ok && typeof editableRead.value === "boolean"
      ? editableRead.value
      : null;
  const filesRead = safeRead(library, "filesEditable");
  const filesEditable =
    filesRead.ok && typeof filesRead.value === "boolean"
      ? filesRead.value
      : null;
  if (editable === false) {
    pushBlocker(targetBlockers, "library_read_only", {
      path: "target.permissions.editable",
    });
  } else if (editable === null) {
    pushBlocker(targetBlockers, "library_permission_unknown", {
      path: "target.permissions.editable",
    });
  }
  let writeEnabled = false;
  try {
    writeEnabled = isWriteEnabled();
  } catch {
    writeEnabled = false;
  }
  const permissions = {
    editable,
    filesEditable,
    managerWriteEnabled: writeEnabled,
    canEditItems: writeEnabled && editable === true,
    canEditFiles:
      writeEnabled && editable === true && filesEditable === true,
  };
  if (!writeEnabled) warnings.add("write_gate_disabled");

  // Fields validation.
  const fieldEntries = Object.entries(envelope.fields);
  if (fieldEntries.length > MAX_FIELD_COUNT) {
    pushBlocker(recordBlockers, "too_many_items", {
      path: "fields",
      detail: "fields_limit_exceeded",
    });
  }
  const fieldBaseOwners = new Map<number, string>();
  let logicalTitleValue: string | null = null;
  let logicalDateValue: string | null = null;
  let suppliedLogicalTitle = false;
  let suppliedLogicalDate = false;
  for (const [rawName, rawValue] of fieldEntries.slice(0, MAX_FIELD_COUNT)) {
    const safeName = previewSafeIdentifier(rawName);
    if (BLOCKED_FIELDS.has(rawName)) {
      pushBlocker(recordBlockers, "system_field", { field: safeName });
      continue;
    }
    const fieldID = schema.resolveFieldName(rawName);
    if (fieldID === null) {
      pushBlocker(recordBlockers, "unknown_field", { field: safeName });
      continue;
    }
    const typeFieldID = schema.typeFieldID(fieldID, itemType.id);
    if (typeFieldID === null) {
      pushBlocker(recordBlockers, "field_not_valid_for_type", {
        field: safeName,
        detail: itemType.name,
      });
      continue;
    }
    const canonical = schema.fieldName(typeFieldID) || rawName;
    if (BLOCKED_FIELDS.has(canonical) || BLOCKED_FIELDS.has(rawName)) {
      pushBlocker(recordBlockers, "system_field", {
        field: previewSafeIdentifier(canonical),
      });
      continue;
    }
    const baseID = schema.baseFieldID(typeFieldID, itemType.id);
    const baseName = schema.fieldName(baseID) || canonical;
    const isTitleBase =
      baseTitleFieldID !== null && baseID === baseTitleFieldID;
    const isDateBase = baseDateFieldID !== null && baseID === baseDateFieldID;
    const owner = fieldBaseOwners.get(baseID);
    if (owner !== undefined && owner !== rawName) {
      pushBlocker(recordBlockers, "field_alias_conflict", {
        field: previewSafeIdentifier(canonical),
        detail: "alias_of_" + previewSafeIdentifier(baseName),
      });
      continue;
    }
    if (owner === undefined) fieldBaseOwners.set(baseID, rawName);

    if (rawValue === null || rawValue === "") continue;
    suppliedFields.add(canonical);
    if (isTitleBase) suppliedLogicalTitle = true;
    if (isDateBase) suppliedLogicalDate = true;
    if (typeof rawValue !== "string") {
      pushBlocker(recordBlockers, "invalid_field_value", {
        field: previewSafeIdentifier(canonical),
        detail: "not_string_or_null",
      });
      continue;
    }
    const changes: string[] = [];
    let work = rawValue.trim();
    if (work === "") {
      pushBlocker(recordBlockers, "invalid_field_value", {
        field: previewSafeIdentifier(canonical),
        detail: "whitespace_only",
      });
      continue;
    }
    if (rawValue !== work) changes.push("trimmed");
    const limit = fieldValueLimit(canonical);
    if (work.length > limit) {
      pushBlocker(recordBlockers, "value_too_long", {
        field: previewSafeIdentifier(canonical),
      });
      continue;
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(work)) {
      pushBlocker(recordBlockers, "unsafe_content", {
        field: previewSafeIdentifier(canonical),
        detail: "control_character",
      });
      continue;
    }
    if (/<\s*\/?\s*script\b/i.test(work)) {
      pushBlocker(recordBlockers, "unsafe_content", {
        field: previewSafeIdentifier(canonical),
        detail: "script_markup",
      });
      continue;
    }

    let multiline = canonical === "abstractNote";
    if (typeof itemFieldsApi.isMultiline === "function") {
      try {
        multiline = itemFieldsApi.isMultiline(typeFieldID) === true;
      } catch {
        // keep canonical fallback
      }
    }
    if (multiline) {
      const lf = work.replace(/\r\n?/g, "\n");
      if (lf !== work) {
        changes.push("linebreak_normalized");
        work = lf;
      }
    } else {
      const single = work.replace(/[\r\n\t]+/g, " ");
      if (single !== work) {
        changes.push("linebreak_normalized");
        work = single.trim();
      }
    }
    const nfc = normalizeText(work);
    if (nfc !== work) {
      changes.push("unicode_normalized");
      work = nfc;
    }
    if (work === "") {
      pushBlocker(recordBlockers, "invalid_field_value", {
        field: previewSafeIdentifier(canonical),
        detail: "whitespace_only",
      });
      continue;
    }

    if (canonical === "DOI") {
      const doi = normalizeDoi(work);
      if (!doi.ok) {
        pushBlocker(recordBlockers, "invalid_identifier", {
          field: "DOI",
          detail: doi.code,
        });
        continue;
      }
      for (const change of doi.changes) {
        if (!changes.includes(change)) changes.push(change);
      }
      work = doi.normalized;
    } else if (canonical === "ISBN") {
      if (!validateIsbn(work)) {
        pushBlocker(recordBlockers, "invalid_identifier", {
          field: "ISBN",
          detail: "invalid_isbn",
        });
        continue;
      }
    } else if (canonical === "ISSN") {
      if (!validateIssn(work)) {
        pushBlocker(recordBlockers, "invalid_identifier", {
          field: "ISSN",
          detail: "invalid_issn",
        });
        continue;
      }
    } else if (canonical === "PMID") {
      if (!validatePmid(work)) {
        pushBlocker(recordBlockers, "invalid_identifier", {
          field: "PMID",
          detail: "invalid_pmid",
        });
        continue;
      }
    } else if (canonical === "url") {
      if (!validateUrl(work)) {
        pushBlocker(recordBlockers, "invalid_url", { field: "url" });
        continue;
      }
    } else if (isDateBase) {
      const dateApi = (Zotero as any)?.Date;
      if (
        !dateApi ||
        typeof dateApi.strToMultipart !== "function" ||
        typeof dateApi.multipartToStr !== "function"
      ) {
        pushBlocker(recordBlockers, "date_validation_unavailable", {
          field: baseDateName,
        });
        continue;
      }
      let multipart: any;
      try {
        multipart = dateApi.strToMultipart(work);
      } catch {
        pushBlocker(recordBlockers, "date_validation_unavailable", {
          field: baseDateName,
        });
        continue;
      }
      const matched =
        typeof multipart === "string"
          ? /^(\d{4})-(\d{2})-(\d{2}) /.exec(multipart)
          : null;
      if (!matched) {
        pushBlocker(recordBlockers, "invalid_date", {
          field: baseDateName,
          detail: "unparseable_date",
        });
        continue;
      }
      const year = Number(matched[1]);
      const month = Number(matched[2]);
      const day = Number(matched[3]);
      if (
        matched[1] === "0000" ||
        year < 1 ||
        month > 12 ||
        day > 31
      ) {
        pushBlocker(recordBlockers, "invalid_date", {
          field: baseDateName,
          detail: "date_out_of_range",
        });
        continue;
      }
      const explicit = explicitCalendarParts(work);
      const calendar =
        explicit || (month >= 1 && day >= 1 ? { year, month, day } : null);
      if (calendar) {
        if (calendar.month < 1 || calendar.month > 12) {
          pushBlocker(recordBlockers, "invalid_date", {
            field: baseDateName,
            detail: "date_out_of_range",
          });
          continue;
        }
        const maxDay = daysInGregorianMonth(calendar.year, calendar.month);
        if (calendar.day < 1 || calendar.day > maxDay) {
          pushBlocker(recordBlockers, "invalid_date", {
            field: baseDateName,
            detail: "date_out_of_range",
          });
          continue;
        }
        if (
          explicit &&
          (explicit.year !== year ||
            explicit.month !== month ||
            explicit.day !== day)
        ) {
          pushBlocker(recordBlockers, "invalid_date", {
            field: baseDateName,
            detail: "date_normalized",
          });
          continue;
        }
      }
      if (month === 0 || day === 0) {
        warnings.add("partial_date");
      }
    } else if (canonical === "language") {
      const bcp =
        /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/.test(work) ||
        /^[A-Za-z][A-Za-z ]{1,39}$/.test(work);
      if (!bcp) warnings.add("language_format_unusual");
    }

    if (rawName !== canonical) changes.push("canonical_field_name");
    if (changes.length) {
      for (const change of [...new Set(changes)].sort()) {
        addDifference(differences, "fields." + canonical, change);
      }
    }
    if (isTitleBase) logicalTitleValue = work;
    if (isDateBase) logicalDateValue = work;
    normalizedFields[canonical] = work;
  }

  const hasTitle =
    typeof logicalTitleValue === "string" && logicalTitleValue.length > 0;
  const missingRequired: string[] = [];
  if (!hasTitle) {
    if (!suppliedLogicalTitle) {
      missingRequired.push(baseTitleName);
      pushBlocker(recordBlockers, "missing_required_field", {
        path: "fields." + baseTitleName,
        detail: "minimum_record_requires_title",
      });
    }
  }
  const missingOptional: string[] = [];

  // Creators validation.
  const creatorApi = (Zotero as any)?.CreatorTypes;
  const creatorSchemaAvailable =
    !!creatorApi &&
    typeof creatorApi.getID === "function" &&
    typeof creatorApi.getName === "function" &&
    typeof creatorApi.getTypesForItemType === "function";
  let allowedRoleIDs: number[] = [];
  if (!creatorSchemaAvailable) {
    pushBlocker(recordBlockers, "creator_schema_unavailable", {
      path: "creators",
    });
  } else {
    allowedRoleIDs = schema.creatorTypeIDsForItemType(itemType.id);
  }
  if (envelope.creators.length > MAX_CREATORS) {
    pushBlocker(recordBlockers, "too_many_items", {
      path: "creators",
      detail: "creators_limit_exceeded",
    });
  }
  for (
    let index = 0;
    index < Math.min(envelope.creators.length, MAX_CREATORS);
    index += 1
  ) {
    if (!creatorSchemaAvailable) break;
    const entry = envelope.creators[index];
    if (!isPlainObject(entry)) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "must_be_object",
      });
      continue;
    }
    const extra = Object.keys(entry).filter(
      (key) =>
        !["creatorType", "firstName", "lastName", "name"].includes(key),
    );
    if (extra.length) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "unsupported_property",
      });
      continue;
    }
    const rawRole = entry.creatorType;
    if (typeof rawRole !== "string" || rawRole.length === 0) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "creator_type_required",
      });
      continue;
    }
    const roleID = schema.resolveCreatorType(rawRole);
    if (roleID === null) {
      pushBlocker(recordBlockers, "unknown_creator_type", {
        index,
        detail: "unknown_creator_type",
      });
      continue;
    }
    if (!allowedRoleIDs.includes(roleID)) {
      pushBlocker(recordBlockers, "creator_type_not_allowed", {
        index,
        detail: "creator_type_not_allowed",
      });
      continue;
    }
    const role = schema.creatorTypeName(roleID) || rawRole;
    const hasName = hasOwn(entry, "name");
    const hasPersonal =
      hasOwn(entry, "firstName") || hasOwn(entry, "lastName");
    if (hasName && hasPersonal) {
      pushBlocker(recordBlockers, "ambiguous_creator_form", { index });
      continue;
    }
    if (!hasName && !hasPersonal) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "creator_form_missing",
      });
      continue;
    }
    if (hasName) {
      if (typeof entry.name !== "string") {
        pushBlocker(recordBlockers, "invalid_creator", {
          index,
          detail: "organization_name_not_string",
        });
        continue;
      }
      const rawName = entry.name;
      const trimmed = rawName.trim();
      if (trimmed === "") {
        pushBlocker(recordBlockers, "whitespace_only_name", { index });
        continue;
      }
      if (trimmed.length > MAX_NAME_LENGTH) {
        pushBlocker(recordBlockers, "invalid_creator", {
          index,
          detail: "value_too_long",
        });
        continue;
      }
      if (
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed) ||
        /<\s*\/?\s*script\b/i.test(trimmed)
      ) {
        pushBlocker(recordBlockers, "invalid_creator", {
          index,
          detail: "unsafe_content",
        });
        continue;
      }
      const name = normalizeText(trimmed);
      if (name !== rawName) addDifference(differences, "creators[" + index + "].name", "trimmed");
      if (normalizeText(trimmed) !== trimmed) {
        addDifference(differences, "creators[" + index + "].name", "unicode_normalized");
      }
      normalizedCreators.push({
        creatorType: role,
        kind: "organization",
        name,
      });
      continue;
    }
    let firstName = "";
    if (hasOwn(entry, "firstName")) {
      if (typeof entry.firstName !== "string") {
        pushBlocker(recordBlockers, "invalid_creator", {
          index,
          detail: "first_name_not_string",
        });
        continue;
      }
      const rawFirst = entry.firstName;
      if (rawFirst !== "" && rawFirst.trim() === "") {
        pushBlocker(recordBlockers, "whitespace_only_name", { index });
        continue;
      }
      const trimmedFirst = rawFirst.trim();
      firstName = normalizeText(trimmedFirst);
      if (rawFirst !== trimmedFirst) {
        addDifference(differences, "creators[" + index + "].firstName", "trimmed");
      }
      if (normalizeText(trimmedFirst) !== trimmedFirst) {
        addDifference(differences, "creators[" + index + "].firstName", "unicode_normalized");
      }
    }
    if (typeof entry.lastName !== "string") {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "person_requires_last_name",
      });
      continue;
    }
    const rawLast = entry.lastName;
    const trimmedLast = rawLast.trim();
    if (trimmedLast === "") {
      pushBlocker(recordBlockers, "whitespace_only_name", { index });
      continue;
    }
    if (trimmedLast.length > MAX_NAME_LENGTH) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "value_too_long",
      });
      continue;
    }
    if (
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmedLast) ||
      /<\s*\/?\s*script\b/i.test(trimmedLast)
    ) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "unsafe_content",
      });
      continue;
    }
    if (
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(firstName) ||
      /<\s*\/?\s*script\b/i.test(firstName)
    ) {
      pushBlocker(recordBlockers, "invalid_creator", {
        index,
        detail: "unsafe_content",
      });
      continue;
    }
    const lastName = normalizeText(trimmedLast);
    if (rawLast !== trimmedLast) {
      addDifference(differences, "creators[" + index + "].lastName", "trimmed");
    }
    if (normalizeText(trimmedLast) !== trimmedLast) {
      addDifference(differences, "creators[" + index + "].lastName", "unicode_normalized");
    }
    normalizedCreators.push({
      creatorType: role,
      kind: "person",
      firstName,
      lastName,
    });
  }
  if (normalizedCreators.length === 0) {
    missingOptional.push("creators");
    if (creatorSchemaAvailable && allowedRoleIDs.length > 0) {
      warnings.add("no_creators");
    }
  }

  // Date/DOI missing optional tracking.
  if (!suppliedLogicalDate && !logicalDateValue) {
    missingOptional.push(baseDateName);
    warnings.add("no_date");
  }
  if (!suppliedFields.has(doiFieldName) && !normalizedFields[doiFieldName]) {
    missingOptional.push(doiFieldName);
  }

  // Tags validation.
  if (envelope.tags.length > MAX_TAGS) {
    pushBlocker(recordBlockers, "too_many_items", {
      path: "tags",
      detail: "tags_limit_exceeded",
    });
  }
  const seenTags = new Set<string>();
  for (
    let index = 0;
    index < Math.min(envelope.tags.length, MAX_TAGS);
    index += 1
  ) {
    const rawTag = envelope.tags[index];
    if (typeof rawTag !== "string") {
      pushBlocker(recordBlockers, "invalid_tag", {
        index,
        detail: "must_be_string",
      });
      continue;
    }
    const trimmed = rawTag.trim();
    if (trimmed === "") {
      pushBlocker(recordBlockers, "invalid_tag", {
        index,
        detail: "whitespace_only",
      });
      continue;
    }
    if (trimmed.length > MAX_TAG_LENGTH) {
      pushBlocker(recordBlockers, "invalid_tag", {
        index,
        detail: "value_too_long",
      });
      continue;
    }
    if (
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed) ||
      /<\s*\/?\s*script\b/i.test(trimmed)
    ) {
      pushBlocker(recordBlockers, "invalid_tag", {
        index,
        detail: "unsafe_content",
      });
      continue;
    }
    const tag = normalizeText(trimmed);
    if (rawTag !== trimmed) addDifference(differences, "tags[" + index + "]", "trimmed");
    if (normalizeText(trimmed) !== trimmed) {
      addDifference(differences, "tags[" + index + "]", "unicode_normalized");
    }
    if (seenTags.has(tag)) {
      warnings.add("duplicate_tags_removed");
      addDifference(differences, "tags", "duplicate_removed");
      continue;
    }
    seenTags.add(tag);
    normalizedTags.push(tag);
  }

  // Collection key validation.
  if (envelope.collectionKeys.length > MAX_COLLECTION_KEYS) {
    pushBlocker(recordBlockers, "too_many_items", {
      path: "collectionKeys",
      detail: "collection_keys_limit_exceeded",
    });
  }
  const seenCollectionKeys = new Set<string>();
  for (
    let index = 0;
    index < Math.min(envelope.collectionKeys.length, MAX_COLLECTION_KEYS);
    index += 1
  ) {
    const rawKey = envelope.collectionKeys[index];
    if (typeof rawKey !== "string") {
      pushBlocker(recordBlockers, "invalid_collection_key", {
        index,
        detail: "must_be_string",
      });
      continue;
    }
    const trimmed = rawKey.trim();
    if (trimmed !== rawKey) {
      addDifference(
        differences,
        "collectionKeys[" + index + "]",
        "trimmed",
      );
    }
    if (trimmed === "") {
      pushBlocker(recordBlockers, "invalid_collection_key", {
        index,
        detail: "empty_key",
      });
      continue;
    }
    if (/^\d+$/.test(trimmed)) {
      pushBlocker(recordBlockers, "invalid_collection_key", {
        index,
        detail: "numeric_id_not_key",
      });
      continue;
    }
    if (
      trimmed.length > MAX_COLLECTION_KEY_LENGTH ||
      !/^[A-Za-z0-9]+$/.test(trimmed)
    ) {
      pushBlocker(recordBlockers, "invalid_collection_key", {
        index,
        detail: "invalid_key_format",
      });
      continue;
    }
    if (seenCollectionKeys.has(trimmed)) {
      warnings.add("duplicate_collection_keys_removed");
      addDifference(differences, "collectionKeys", "duplicate_removed");
      continue;
    }
    seenCollectionKeys.add(trimmed);
    normalizedCollectionKeys.push(trimmed);
  }

  // Collections read-only validation.
  const collections: Json[] = [];
  if (normalizedCollectionKeys.length > 0) {
    const collectionApi = (Zotero as any)?.Collections;
    const lookup =
      collectionApi && typeof collectionApi.getByLibraryAndKeyAsync === "function"
        ? collectionApi.getByLibraryAndKeyAsync.bind(collectionApi)
        : null;
    if (!lookup) {
      pushBlocker(targetBlockers, "collection_lookup_unavailable", {
        path: "collectionKeys",
      });
      for (const key of normalizedCollectionKeys) {
        collections.push({
          key,
          exists: false,
          deleted: null,
          status: "unavailable",
          valid: false,
        });
      }
    } else {
      for (let index = 0; index < normalizedCollectionKeys.length; index += 1) {
        const key = normalizedCollectionKeys[index];
        let collection: any;
        try {
          collection = await lookup(libraryID, key);
        } catch {
          pushBlocker(targetBlockers, "collection_unverifiable", {
            path: "collectionKeys[" + index + "]",
          });
          collections.push({
            key,
            exists: false,
            deleted: null,
            status: "unverifiable",
            valid: false,
          });
          continue;
        }
        if (!collection) {
          pushBlocker(targetBlockers, "collection_not_found", {
            path: "collectionKeys[" + index + "]",
          });
          collections.push({
            key,
            exists: false,
            deleted: null,
            status: "not_found",
            valid: false,
          });
          continue;
        }
        const libRead = safeRead(collection, "libraryID");
        const keyRead = safeRead(collection, "key");
        if (libRead.value !== libraryID || keyRead.value !== key) {
          pushBlocker(targetBlockers, "collection_identity_mismatch", {
            path: "collectionKeys[" + index + "]",
          });
          collections.push({
            key,
            exists: false,
            deleted: null,
            status: "identity_mismatch",
            valid: false,
          });
          continue;
        }
        const deletedReadCollection = safeRead(collection, "deleted");
        if (!deletedReadCollection.ok) {
          pushBlocker(targetBlockers, "collection_unverifiable", {
            path: "collectionKeys[" + index + "]",
          });
          collections.push({
            key,
            exists: true,
            deleted: null,
            status: "unverifiable",
            valid: false,
          });
          continue;
        }
        if (typeof deletedReadCollection.value !== "boolean") {
          pushBlocker(
            targetBlockers,
            "collection_deleted_state_unverified",
            { path: "collectionKeys[" + index + "]" },
          );
          collections.push({
            key,
            exists: true,
            deleted: null,
            status: "unverifiable",
            valid: false,
          });
          continue;
        }
        if (deletedReadCollection.value === true) {
          pushBlocker(targetBlockers, "collection_trashed", {
            path: "collectionKeys[" + index + "]",
          });
          collections.push({
            key,
            exists: true,
            deleted: true,
            status: "trashed",
            valid: false,
          });
          continue;
        }
        collections.push({
          key,
          exists: true,
          deleted: false,
          status: "ok",
          valid: true,
        });
      }
    }
  }

  // Dedupe request basis and scan.
  const titleKey =
    typeof logicalTitleValue === "string" && logicalTitleValue.length > 0
      ? normalizeTitleForMatch(logicalTitleValue)
      : null;
  const requestDoi =
    typeof normalizedFields[doiFieldName] === "string" &&
    normalizedFields[doiFieldName].length > 0
      ? normalizedFields[doiFieldName]
      : null;
  const requestYear =
    typeof logicalDateValue === "string" && logicalDateValue
      ? extractYear(logicalDateValue)
      : null;
  const requestAuthor = requestFirstAuthorKey(normalizedCreators);
  const basis = {
    doi: requestDoi !== null,
    title: !!titleKey,
    year: requestYear !== null,
    firstAuthor: requestAuthor !== null,
  };
  let dedupe: Json;
  if (!titleKey && !requestDoi) {
    dedupe = skippedDedupe(basis);
    warnings.add("dedupe_skipped");
  } else {
    const dedupeRequest: DedupeRequest = {
      itemType: itemType.name,
      doi: requestDoi,
      titleKey: titleKey || null,
      year: requestYear,
      firstAuthorKey: requestAuthor,
      titleField: baseTitleName,
      dateField: baseDateName,
      doiField: doiFieldName,
      basis,
    };
    dedupe = options?.dedupeProvider
      ? await options.dedupeProvider({ libraryID, request: dedupeRequest })
      : await scanLibrary(libraryID, dedupeRequest);
    if (dedupe.status === "incomplete") {
      warnings.add("dedupe_incomplete");
    }
    if (dedupe.exact.active.totalCount > 0) {
      warnings.add("exact_doi_match_found");
    }
    if (dedupe.exact.active.totalCount > 1) {
      warnings.add("multiple_exact_doi_matches");
    }
    if (dedupe.exact.trashed.totalCount > 0) {
      warnings.add("trashed_exact_doi_match_found");
    }
    if (dedupe.weak.active.totalCount > 0) {
      warnings.add("weak_title_candidates_found");
    }
    if (
      dedupe.risk.reasons.includes(
        "conference_journal_version_candidates",
      )
    ) {
      warnings.add("conference_journal_versions_found");
    }
    if (
      dedupe.risk.reasons.includes("same_title_conflict_candidates")
    ) {
      warnings.add("same_title_conflicts_found");
    }
    if (dedupe.weak.trashed.totalCount > 0) {
      warnings.add("trashed_weak_candidates_found");
    }
    if (dedupe.malformedCandidateDoiCount > 0) {
      warnings.add("malformed_candidate_doi_present");
    }
  }

  const differencesSorted = [...differences].sort((a, b) => {
    const ka = String(a.path) + "\u0000" + String(a.change);
    const kb = String(b.path) + "\u0000" + String(b.change);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const blockers = sortBlockers([...recordBlockers, ...targetBlockers]);
  const recordValid = recordBlockers.length === 0;
  const targetValid = targetBlockers.length === 0;
  const status =
    blockers.length > 0
      ? "blocked"
      : dedupe.status === "incomplete"
        ? "preview_incomplete"
        : "preview_ready";

  const result: Json = {
    previewImportVersion: PREVIEW_IMPORT_VERSION,
    tool: "preview_import",
    readOnly: true,
    executed: false,
    imported: false,
    executionAvailable: false,
    status,
    record: {
      itemType: itemType.name,
      itemTypeID: itemType.id,
      valid: recordValid,
      fields: normalizedFields,
      creators: normalizedCreators,
      tags: normalizedTags,
      collectionKeys: normalizedCollectionKeys,
      differences: differencesSorted,
    },
    target: {
      libraryID,
      libraryType,
      exists: true,
      deleted: targetDeleted,
      valid: targetValid,
      permissions,
      writeGate: { enabled: writeEnabled },
    },
    collections,
    permissions,
    writeGate: { enabled: writeEnabled },
    missing: { required: missingRequired, optional: missingOptional },
    dedupe,
    blockers,
    blockerCodes: [...new Set(blockers.map((b) => b.code))],
    warnings: [...warnings].sort(),
  };
  previewBasisMap.set(result, {
    itemType: itemType.name,
    doi: requestDoi,
    titleKey: titleKey || null,
    year: requestYear,
    firstAuthorKey: requestAuthor,
  });
  return result;
}

export function getPreviewMatchBasis(preview: Json): Json | null {
  if (!preview || typeof preview !== "object") return null;
  return previewBasisMap.get(preview) || null;
}

/**
 * Internal detailed entry point used by the protected manual-create service.
 * The returned `result` is byte-for-byte the same preview_import result;
 * `dedupeEvidence` describes the complete, pre-truncation match sets and is
 * never part of the preview_import response.
 */
export async function previewImportDetailed(
  raw: unknown,
  options?: PreviewImportOptions,
): Promise<{ result: Json; dedupeEvidence: Json | null }> {
  const result = await buildPreviewImport(raw, options);
  return { result, dedupeEvidence: getDedupeEvidence(result.dedupe) };
}

export async function previewImport(raw: unknown): Promise<Json> {
  return (await previewImportDetailed(raw)).result;
}
