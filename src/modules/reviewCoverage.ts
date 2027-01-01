/**
 * Review coverage (read-only) and paper decision records (write, hidden by
 * default) for explicit review scopes (review management part).
 *
 * Design decisions:
 * - A review scope is the pair (libraryID, scope). Decisions are recorded
 *   only by the caller through record_paper_decisions; the plugin never
 *   infers a reviewed state from attachment presence, parse tags or index
 *   state.
 * - Plugin-verified facts are limited to read-only native lookups:
 *   availability, regularity, trash state and child attachment counts.
 * - Decision records live in exactly one fixed, non-whitelisted plugin
 *   preference key as a strict JSON array. No library records, files,
 *   databases, network or dynamic code paths are used here.
 */

type Json = Record<string, any>;

export const REVIEW_DECISIONS_PREF_KEY =
  "extensions.zotero.zotero-mcp-manager.reviewDecisions.records.v1";

export const REVIEW_PRIMARY_STATES: readonly string[] = [
  "checked",
  "excluded",
  "blocked_missing_attachment",
  "blocked_parse_failed",
  "blocked_other",
  "not_processed",
  "unavailable",
];

export const EXCLUDED_REASON_CODES: readonly string[] = [
  "duplicate",
  "out_of_scope",
  "not_relevant",
  "unavailable",
  "language",
  "other",
];

export const BLOCKED_REASON_CODES: readonly string[] = [
  "missing_attachment",
  "parse_failed",
  "other",
];

export const UNAVAILABLE_REASON_CODES: readonly string[] = [
  "not_found",
  "lookup_failed",
  "in_trash",
  "not_regular_item",
];

export const DECISION_KINDS: readonly string[] = [
  "checked",
  "excluded",
  "blocked",
];

export const MAX_REVIEW_TARGETS = 200;
export const MAX_DECISION_ITEMS = 100;
export const MAX_DECISION_RECORDS = 500;

const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ITEM_KEY_PATTERN = /^[A-Za-z0-9]{8}$/;
const DIGEST_PATTERN = /^[0-9a-f]{32}$/;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const EXCLUDED_SET = new Set<string>(EXCLUDED_REASON_CODES);
const BLOCKED_SET = new Set<string>(BLOCKED_REASON_CODES);
const DECISION_SET = new Set<string>(DECISION_KINDS);

const COVERAGE_TOP_KEYS = new Set(["scope", "itemKeys", "libraryRef", "libraryID"]);
const RECORD_TOP_KEYS = new Set([
  "scope",
  "decisions",
  "libraryRef",
  "libraryID",
  "execute",
  "expectedDigest",
]);
const DECISION_ITEM_KEYS = new Set(["itemKey", "decision", "reasonCode"]);
const STORED_RECORD_KEYS = [
  "version",
  "libraryID",
  "scope",
  "itemKey",
  "decision",
  "reasonCode",
  "revision",
  "recordedAt",
  "updatedAt",
];

export class ReviewCoverageError extends Error {
  readonly code: string;
  readonly details?: Json;

  constructor(code: string, message: string, details?: Json) {
    super(message);
    this.name = "ReviewCoverageError";
    this.code = code;
    if (details && typeof details === "object") this.details = details;
  }
}

export function isReviewCoverageError(
  error: unknown,
): error is ReviewCoverageError {
  return error instanceof ReviewCoverageError;
}

function fail(code: string, message: string, details?: Json): never {
  throw new ReviewCoverageError(code, message, details);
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

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function safeRead(target: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: target[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

// Real plugin runtimes expose callable objects (typeof "function") for
// globalThis.Zotero and several native sub-APIs.
function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

function sortUTF16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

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
    .map((v) => (v >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// Request parsing (strict, never echoes input)
// ---------------------------------------------------------------------------

export interface ParsedReviewCoverageRequest {
  scope: string;
  itemKeys: string[];
  uniqueKeys: string[];
  duplicateCount: number;
  libraryID?: number;
  libraryRef?: string;
}

export interface NormalizedDecision {
  itemKey: string;
  decision: string;
  reasonCode: string | null;
}

export interface ParsedRecordPaperDecisionsRequest {
  scope: string;
  decisions: NormalizedDecision[];
  libraryID?: number;
  libraryRef?: string;
  execute: boolean;
  expectedDigest?: string;
}

function parseLibraryFields(input: Json): {
  libraryID?: number;
  libraryRef?: string;
} {
  const out: { libraryID?: number; libraryRef?: string } = {};
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "libraryRef must be user or group/<groupID>");
    }
    out.libraryRef = input.libraryRef;
  }
  if (hasOwn(input, "libraryID")) {
    if (!isPositiveSafeInteger(input.libraryID)) {
      fail("invalid_request", "libraryID must be a positive safe integer");
    }
    out.libraryID = input.libraryID;
  }
  return out;
}

function parseScope(input: Json): string {
  if (!hasOwn(input, "scope")) {
    fail("invalid_request", "scope is required");
  }
  const scope = input.scope;
  if (typeof scope !== "string" || !SCOPE_PATTERN.test(scope)) {
    fail(
      "invalid_request",
      "scope must be 1-64 characters A-Z a-z 0-9 . _ - starting with a letter or digit",
    );
  }
  return scope;
}

export function parseReviewCoverageRequest(
  input: unknown,
): ParsedReviewCoverageRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "review_coverage expects a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!COVERAGE_TOP_KEYS.has(key)) {
      fail("invalid_request", "review_coverage contains an unsupported property");
    }
  }
  const scope = parseScope(input);
  if (!hasOwn(input, "itemKeys") || !Array.isArray(input.itemKeys)) {
    fail("invalid_request", "itemKeys must be an array of Zotero item keys");
  }
  const rawKeys = input.itemKeys as unknown[];
  if (rawKeys.length < 1 || rawKeys.length > MAX_REVIEW_TARGETS) {
    fail(
      "invalid_request",
      `itemKeys must contain between 1 and ${MAX_REVIEW_TARGETS} keys`,
    );
  }
  const uniqueKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of rawKeys) {
    if (typeof key !== "string" || !ITEM_KEY_PATTERN.test(key)) {
      fail("invalid_request", "itemKeys must be 8-character Zotero item keys");
    }
    if (!seen.has(key)) {
      seen.add(key);
      uniqueKeys.push(key);
    }
  }
  const library = parseLibraryFields(input);
  return {
    scope,
    itemKeys: (rawKeys as string[]).slice(),
    uniqueKeys,
    duplicateCount: rawKeys.length - uniqueKeys.length,
    ...library,
  };
}

function normalizeDecisionEntry(entry: unknown): NormalizedDecision {
  if (!isPlainObject(entry)) {
    fail("invalid_request", "Each decision must be a strict object");
  }
  for (const key of Object.keys(entry)) {
    if (!DECISION_ITEM_KEYS.has(key)) {
      fail("invalid_request", "A decision contains an unsupported property");
    }
  }
  if (
    !hasOwn(entry, "itemKey") ||
    typeof entry.itemKey !== "string" ||
    !ITEM_KEY_PATTERN.test(entry.itemKey)
  ) {
    fail("invalid_request", "A decision itemKey must be an 8-character Zotero item key");
  }
  if (
    !hasOwn(entry, "decision") ||
    typeof entry.decision !== "string" ||
    !DECISION_SET.has(entry.decision)
  ) {
    fail("invalid_request", "decision must be checked, excluded or blocked");
  }
  const hasReason = hasOwn(entry, "reasonCode") && entry.reasonCode !== undefined;
  const reason = hasReason ? entry.reasonCode : null;
  let reasonCode: string | null = null;
  if (entry.decision === "checked") {
    if (hasReason) {
      fail("invalid_request", "checked decisions must not carry a reasonCode");
    }
  } else if (entry.decision === "excluded") {
    if (typeof reason !== "string" || !EXCLUDED_SET.has(reason)) {
      fail("invalid_request", "excluded decisions require a valid excluded reasonCode");
    }
    reasonCode = reason;
  } else {
    if (typeof reason !== "string" || !BLOCKED_SET.has(reason)) {
      fail("invalid_request", "blocked decisions require a valid blocked reasonCode");
    }
    reasonCode = reason;
  }
  return { itemKey: entry.itemKey, decision: entry.decision, reasonCode };
}

export function parseRecordPaperDecisionsRequest(
  input: unknown,
): ParsedRecordPaperDecisionsRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "record_paper_decisions expects a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!RECORD_TOP_KEYS.has(key)) {
      fail(
        "invalid_request",
        "record_paper_decisions contains an unsupported property",
      );
    }
  }
  const scope = parseScope(input);
  if (!hasOwn(input, "decisions") || !Array.isArray(input.decisions)) {
    fail("invalid_request", "decisions must be an array");
  }
  const rawDecisions = input.decisions as unknown[];
  if (rawDecisions.length < 1 || rawDecisions.length > MAX_DECISION_ITEMS) {
    fail(
      "invalid_request",
      `decisions must contain between 1 and ${MAX_DECISION_ITEMS} entries`,
    );
  }
  const decisions: NormalizedDecision[] = [];
  const seen = new Set<string>();
  for (const raw of rawDecisions) {
    const normalized = normalizeDecisionEntry(raw);
    if (seen.has(normalized.itemKey)) {
      fail("invalid_request", "Duplicate itemKey within one decisions request");
    }
    seen.add(normalized.itemKey);
    decisions.push(normalized);
  }
  const library = parseLibraryFields(input);
  let execute = false;
  if (hasOwn(input, "execute")) {
    if (typeof input.execute !== "boolean") {
      fail("invalid_request", "execute must be a boolean");
    }
    execute = input.execute;
  }
  let expectedDigest: string | undefined;
  if (hasOwn(input, "expectedDigest")) {
    if (execute !== true) {
      fail("invalid_request", "expectedDigest requires execute true");
    }
    if (
      typeof input.expectedDigest !== "string" ||
      !DIGEST_PATTERN.test(input.expectedDigest)
    ) {
      fail(
        "invalid_request",
        "expectedDigest must be a 32-character lowercase hexadecimal digest",
      );
    }
    expectedDigest = input.expectedDigest;
  }
  if (execute === true && expectedDigest === undefined) {
    fail("preview_required", "Preview is required before execution");
  }
  return {
    scope,
    decisions,
    ...library,
    execute,
    ...(expectedDigest !== undefined ? { expectedDigest } : {}),
  };
}

// ---------------------------------------------------------------------------
// Native read-only access helpers
// ---------------------------------------------------------------------------

function readZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return z;
}

function readApiObject(z: any, property: string): any {
  const read = safeRead(z, property);
  if (!read.ok || !isCallableObject(read.value)) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return read.value;
}

function requireFunction(target: any, property: string): (...args: any[]) => any {
  const read = safeRead(target, property);
  if (!read.ok || typeof read.value !== "function") {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return read.value;
}

function readUserLibraryID(libraries: any): number {
  const read = safeRead(libraries, "userLibraryID");
  if (!read.ok) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  if (!isPositiveSafeInteger(read.value)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  return read.value;
}

function resolveLibrary(
  z: any,
  library: { libraryID?: number; libraryRef?: string },
): { libraryID: number; libraryRef: string | null } {
  const libraries = readApiObject(z, "Libraries");
  let resolved: number | undefined;
  if (library.libraryRef !== undefined) {
    if (library.libraryRef === "user") {
      resolved = readUserLibraryID(libraries);
    } else {
      const groupID = Number(library.libraryRef.slice("group/".length));
      const groups = readApiObject(z, "Groups");
      const getLibraryIDFromGroupID = requireFunction(
        groups,
        "getLibraryIDFromGroupID",
      );
      let mapped: any;
      try {
        mapped = getLibraryIDFromGroupID.call(groups, groupID);
      } catch {
        fail("native_api_unavailable", "Required native API is unavailable");
      }
      if (mapped === false || mapped === undefined || mapped === null) {
        if (library.libraryID !== undefined) {
          fail("conflicting_library", "Conflicting library identifiers");
        }
        fail("unknown_library", "Library not found");
      }
      if (!isPositiveSafeInteger(mapped)) {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      resolved = mapped;
    }
  }
  if (library.libraryID !== undefined) {
    if (resolved !== undefined && resolved !== library.libraryID) {
      fail("conflicting_library", "Conflicting library identifiers");
    }
    resolved = library.libraryID;
  }
  if (resolved === undefined) resolved = readUserLibraryID(libraries);
  const getLibrary = requireFunction(libraries, "get");
  let nativeLibrary: any;
  try {
    nativeLibrary = getLibrary.call(libraries, resolved);
  } catch {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  if (nativeLibrary === false || nativeLibrary === undefined || nativeLibrary === null) {
    fail("unknown_library", "Library not found");
  }
  if (!isCallableObject(nativeLibrary) || Array.isArray(nativeLibrary)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  const identity = safeRead(nativeLibrary, "libraryID");
  if (
    !identity.ok ||
    !isPositiveSafeInteger(identity.value) ||
    identity.value !== resolved
  ) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  const libraryID = resolved as number;
  let libraryRef: string | null = null;
  try {
    const userID = safeRead(libraries, "userLibraryID");
    if (userID.ok && userID.value === libraryID) {
      libraryRef = "user";
    } else {
      const groups = safeRead(z, "Groups");
      const mapper = groups.ok ? safeRead(groups.value, "getGroupIDFromLibraryID") : null;
      if (mapper && mapper.ok && typeof mapper.value === "function") {
        const groupID = mapper.value.call(groups.value, libraryID);
        if (isPositiveSafeInteger(groupID)) libraryRef = `group/${groupID}`;
      }
    }
  } catch {
    libraryRef = null;
  }
  if (libraryRef === null && library.libraryRef !== undefined) {
    libraryRef = library.libraryRef;
  }
  return { libraryID, libraryRef };
}

interface DecisionStore {
  raw: string | null;
  records: ReviewDecisionRecord[];
}

export interface ReviewDecisionRecord {
  version: 1;
  libraryID: number;
  scope: string;
  itemKey: string;
  decision: string;
  reasonCode: string | null;
  revision: number;
  recordedAt: string;
  updatedAt: string;
}

function decisionIdentity(libraryID: number, scope: string, itemKey: string): string {
  return `${libraryID}\u0000${scope}\u0000${itemKey}`;
}

function validReasonForDecision(decision: string, reasonCode: string | null): boolean {
  if (decision === "checked") return reasonCode === null;
  if (decision === "excluded") {
    return typeof reasonCode === "string" && EXCLUDED_SET.has(reasonCode);
  }
  if (decision === "blocked") {
    return typeof reasonCode === "string" && BLOCKED_SET.has(reasonCode);
  }
  return false;
}

function sanitizeStoredRecord(raw: unknown): ReviewDecisionRecord | null {
  if (!isPlainObject(raw)) return null;
  if (Object.keys(raw).sort(sortUTF16).join(",") !== STORED_RECORD_KEYS.slice().sort(sortUTF16).join(",")) {
    return null;
  }
  if (raw.version !== 1) return null;
  if (!isPositiveSafeInteger(raw.libraryID)) return null;
  if (typeof raw.scope !== "string" || !SCOPE_PATTERN.test(raw.scope)) return null;
  if (typeof raw.itemKey !== "string" || !ITEM_KEY_PATTERN.test(raw.itemKey)) return null;
  if (typeof raw.decision !== "string" || !DECISION_SET.has(raw.decision)) return null;
  const reasonCode = raw.reasonCode === null ? null : raw.reasonCode;
  if (reasonCode !== null && typeof reasonCode !== "string") return null;
  if (!validReasonForDecision(raw.decision, reasonCode)) return null;
  if (
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 1 ||
    raw.revision > 1000000
  ) {
    return null;
  }
  if (typeof raw.recordedAt !== "string" || !ISO_TIMESTAMP.test(raw.recordedAt)) {
    return null;
  }
  if (typeof raw.updatedAt !== "string" || !ISO_TIMESTAMP.test(raw.updatedAt)) {
    return null;
  }
  return {
    version: 1,
    libraryID: raw.libraryID,
    scope: raw.scope,
    itemKey: raw.itemKey,
    decision: raw.decision,
    reasonCode,
    revision: raw.revision,
    recordedAt: raw.recordedAt,
    updatedAt: raw.updatedAt,
  };
}

function parseStoredRecords(raw: unknown): ReviewDecisionRecord[] {
  if (raw === undefined || raw === null || raw === "") return [];
  if (typeof raw !== "string") {
    fail("store_corrupt", "Decision store has an unexpected type");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("store_corrupt", "Decision store is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    fail("store_corrupt", "Decision store is not an array");
  }
  const records: ReviewDecisionRecord[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    const record = sanitizeStoredRecord(entry);
    if (!record) {
      fail("store_corrupt", "Decision store contains an invalid record");
    }
    const id = decisionIdentity(record.libraryID, record.scope, record.itemKey);
    if (seen.has(id)) {
      fail("store_corrupt", "Decision store contains duplicate identities");
    }
    seen.add(id);
    records.push(record);
  }
  return records;
}

function readDecisionStore(z: any): DecisionStore {
  const prefs = readApiObject(z, "Prefs");
  const getFn = requireFunction(prefs, "get");
  let raw: unknown;
  try {
    raw = getFn.call(prefs, REVIEW_DECISIONS_PREF_KEY, true);
  } catch {
    fail("store_unavailable", "Decision store could not be read");
  }
  if (raw === undefined || raw === null || raw === "") {
    return { raw: null, records: [] };
  }
  const records = parseStoredRecords(raw);
  return { raw: raw as string, records };
}

// ---------------------------------------------------------------------------
// Plugin-verified target facts (read-only)
// ---------------------------------------------------------------------------

interface TargetFacts {
  found: boolean;
  unavailableReason: string | null;
  regularItem: boolean | null;
  deleted: boolean | null;
  attachmentCount: number | null;
  pdfAttachmentCount: number | null;
}

function unavailableFacts(
  reason: string,
  found: boolean,
  extra?: Partial<TargetFacts>,
): TargetFacts {
  return {
    found,
    unavailableReason: reason,
    regularItem: null,
    deleted: null,
    attachmentCount: null,
    pdfAttachmentCount: null,
    ...(extra || {}),
  };
}

async function lookupTargetFacts(
  z: any,
  libraryID: number,
  itemKey: string,
): Promise<TargetFacts> {
  let itemsApi: any;
  try {
    itemsApi = readApiObject(z, "Items");
  } catch {
    return unavailableFacts("lookup_failed", false);
  }
  let lookup: any;
  try {
    const read = safeRead(itemsApi, "getByLibraryAndKeyAsync");
    lookup = read.ok ? read.value : undefined;
  } catch {
    lookup = undefined;
  }
  if (typeof lookup !== "function") {
    return unavailableFacts("lookup_failed", false);
  }
  let item: any;
  try {
    item = await lookup.call(itemsApi, libraryID, itemKey);
  } catch {
    return unavailableFacts("lookup_failed", false);
  }
  if (!item || !isCallableObject(item)) {
    return unavailableFacts("not_found", false);
  }
  const keyRead = safeRead(item, "key");
  const libRead = safeRead(item, "libraryID");
  if (
    !keyRead.ok ||
    !libRead.ok ||
    keyRead.value !== itemKey ||
    libRead.value !== libraryID
  ) {
    return unavailableFacts("lookup_failed", false);
  }
  const deletedRead = safeRead(item, "deleted");
  if (!deletedRead.ok) {
    return unavailableFacts("lookup_failed", true);
  }
  const isTrashed = deletedRead.value === true;
  if (isTrashed) {
    return unavailableFacts("in_trash", true, { deleted: true });
  }
  let isRegular: any;
  try {
    const read = safeRead(item, "isRegularItem");
    isRegular = read.ok ? read.value : undefined;
  } catch {
    isRegular = undefined;
  }
  if (typeof isRegular !== "function") {
    return unavailableFacts("lookup_failed", true, { deleted: false });
  }
  let regular = false;
  try {
    regular = isRegular.call(item) === true;
  } catch {
    return unavailableFacts("lookup_failed", true, { deleted: false });
  }
  if (!regular) {
    return unavailableFacts("not_regular_item", true, {
      regularItem: false,
      deleted: false,
    });
  }
  let attachmentCount: number | null = null;
  let pdfAttachmentCount: number | null = null;
  try {
    // Loading item data only reads the database into the native object cache.
    const loadRead = safeRead(item, "loadAllData");
    if (loadRead.ok && typeof loadRead.value === "function") {
      await loadRead.value.call(item);
    }
    const listRead = safeRead(item, "getAttachments");
    let ids: any;
    if (listRead.ok && typeof listRead.value === "function") {
      ids = await listRead.value.call(item);
    }
    if (Array.isArray(ids)) {
      let count = 0;
      let pdf = 0;
      let unknown = false;
      const getAsyncRead = safeRead(itemsApi, "getAsync");
      const getSyncRead = safeRead(itemsApi, "get");
      for (const id of ids) {
        if (!isPositiveSafeInteger(id)) {
          unknown = true;
          continue;
        }
        let attachment: any = null;
        try {
          if (getAsyncRead.ok && typeof getAsyncRead.value === "function") {
            attachment = await getAsyncRead.value.call(itemsApi, id);
          } else if (getSyncRead.ok && typeof getSyncRead.value === "function") {
            attachment = getSyncRead.value.call(itemsApi, id);
          } else {
            unknown = true;
            continue;
          }
        } catch {
          unknown = true;
          continue;
        }
        if (!attachment || !isCallableObject(attachment)) {
          unknown = true;
          continue;
        }
        const childDeleted = safeRead(attachment, "deleted");
        if (!childDeleted.ok) {
          unknown = true;
          continue;
        }
        if (childDeleted.value === true) continue;
        count += 1;
        const contentType = safeRead(attachment, "attachmentContentType");
        if (contentType.ok && contentType.value === "application/pdf") pdf += 1;
      }
      if (!unknown) {
        attachmentCount = count;
        pdfAttachmentCount = pdf;
      }
    }
  } catch {
    attachmentCount = null;
    pdfAttachmentCount = null;
  }
  return {
    found: true,
    unavailableReason: null,
    regularItem: true,
    deleted: false,
    attachmentCount,
    pdfAttachmentCount,
  };
}

// ---------------------------------------------------------------------------
// review_coverage (read-only)
// ---------------------------------------------------------------------------

function zeroCounts(codes: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const code of codes) out[code] = 0;
  return out;
}

function blockedStatusFor(reasonCode: string): string {
  if (reasonCode === "missing_attachment") return "blocked_missing_attachment";
  if (reasonCode === "parse_failed") return "blocked_parse_failed";
  return "blocked_other";
}

export async function handleReviewCoverage(input: unknown): Promise<Json> {
  const parsed = parseReviewCoverageRequest(input);
  const z = readZotero();
  const library = resolveLibrary(z, parsed);
  const store = readDecisionStore(z);
  const scopeRecords = store.records.filter(
    (record) => record.libraryID === library.libraryID && record.scope === parsed.scope,
  );
  const byKey = new Map<string, ReviewDecisionRecord>();
  for (const record of scopeRecords) byKey.set(record.itemKey, record);

  const counts = zeroCounts(REVIEW_PRIMARY_STATES);
  const reasons = {
    excluded: zeroCounts(EXCLUDED_REASON_CODES),
    blocked: zeroCounts(BLOCKED_REASON_CODES),
    unavailable: zeroCounts(UNAVAILABLE_REASON_CODES),
  };
  const items: Json[] = [];
  let applied = 0;
  for (const key of parsed.uniqueKeys) {
    const decision = byKey.get(key) || null;
    const facts = await lookupTargetFacts(z, library.libraryID, key);
    let status: string;
    let reasonCode: string | null = null;
    let source: "caller" | "plugin";
    if (facts.unavailableReason !== null) {
      status = "unavailable";
      reasonCode = facts.unavailableReason;
      source = "plugin";
    } else if (decision) {
      applied += 1;
      source = "caller";
      if (decision.decision === "checked") {
        status = "checked";
      } else if (decision.decision === "excluded") {
        status = "excluded";
        reasonCode = decision.reasonCode;
      } else {
        status = blockedStatusFor(decision.reasonCode as string);
        reasonCode = decision.reasonCode;
      }
    } else if (facts.attachmentCount === 0) {
      status = "blocked_missing_attachment";
      reasonCode = "missing_attachment";
      source = "plugin";
    } else {
      status = "not_processed";
      source = "plugin";
    }
    counts[status] += 1;
    if (status === "excluded" && reasonCode && hasOwn(reasons.excluded, reasonCode)) {
      reasons.excluded[reasonCode] += 1;
    } else if (
      status.startsWith("blocked_") &&
      reasonCode &&
      hasOwn(reasons.blocked, reasonCode)
    ) {
      reasons.blocked[reasonCode] += 1;
    } else if (
      status === "unavailable" &&
      reasonCode &&
      hasOwn(reasons.unavailable, reasonCode)
    ) {
      reasons.unavailable[reasonCode] += 1;
    }
    items.push({
      key,
      status,
      reasonCode,
      source,
      decision: decision
        ? {
            decision: decision.decision,
            reasonCode: decision.reasonCode,
            revision: decision.revision,
            updatedAt: decision.updatedAt,
          }
        : null,
      verified: {
        found: facts.found,
        regularItem: facts.regularItem,
        deleted: facts.deleted,
        attachmentCount: facts.attachmentCount,
        pdfAttachmentCount: facts.pdfAttachmentCount,
      },
    });
  }
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "review_coverage",
    version: 1,
    scope: parsed.scope,
    library: { libraryID: library.libraryID, libraryRef: library.libraryRef },
    targets: {
      inputCount: parsed.itemKeys.length,
      uniqueCount: parsed.uniqueKeys.length,
      duplicateCount: parsed.duplicateCount,
    },
    targetCount: parsed.uniqueKeys.length,
    statusModel: [...REVIEW_PRIMARY_STATES],
    counts,
    reasons,
    decisions: { scopeTotal: scopeRecords.length, applied },
    items,
  };
}

// ---------------------------------------------------------------------------
// record_paper_decisions (write; default hidden by the shared gate)
// ---------------------------------------------------------------------------

interface PlannedEntry {
  itemKey: string;
  decision: string;
  reasonCode: string | null;
  change: "create" | "update" | "unchanged";
  before: { decision: string; reasonCode: string | null; revision: number } | null;
  after: { decision: string; reasonCode: string | null; revision: number };
  updatedAt: string;
}

function existingSummary(record: ReviewDecisionRecord | undefined): {
  decision: string;
  reasonCode: string | null;
  revision: number;
} | null {
  if (!record) return null;
  return {
    decision: record.decision,
    reasonCode: record.reasonCode,
    revision: record.revision,
  };
}

function computePreviewDigest(
  parsed: ParsedRecordPaperDecisionsRequest,
  libraryID: number,
  records: readonly ReviewDecisionRecord[],
): string {
  const byKey = new Map<string, ReviewDecisionRecord>();
  for (const record of records) {
    if (record.libraryID === libraryID && record.scope === parsed.scope) {
      byKey.set(record.itemKey, record);
    }
  }
  const keys = parsed.decisions.map((d) => d.itemKey).slice().sort(sortUTF16);
  const state = keys.map((key) => {
    const record = byKey.get(key);
    return record
      ? [key, record.decision, record.reasonCode, record.revision]
      : [key, null];
  });
  const payload = {
    tool: "record_paper_decisions",
    version: 1,
    scope: parsed.scope,
    libraryID,
    decisions: parsed.decisions.map((d) => [d.itemKey, d.decision, d.reasonCode]),
    state,
  };
  return cyrb128Text(JSON.stringify(payload));
}

function buildPlan(
  parsed: ParsedRecordPaperDecisionsRequest,
  libraryID: number,
  records: readonly ReviewDecisionRecord[],
  now: string,
): PlannedEntry[] {
  const byKey = new Map<string, ReviewDecisionRecord>();
  for (const record of records) {
    if (record.libraryID === libraryID && record.scope === parsed.scope) {
      byKey.set(record.itemKey, record);
    }
  }
  const planned: PlannedEntry[] = [];
  for (const decision of parsed.decisions) {
    const existing = byKey.get(decision.itemKey);
    if (!existing) {
      planned.push({
        itemKey: decision.itemKey,
        decision: decision.decision,
        reasonCode: decision.reasonCode,
        change: "create",
        before: null,
        after: {
          decision: decision.decision,
          reasonCode: decision.reasonCode,
          revision: 1,
        },
        updatedAt: now,
      });
    } else if (
      existing.decision === decision.decision &&
      existing.reasonCode === decision.reasonCode
    ) {
      planned.push({
        itemKey: decision.itemKey,
        decision: decision.decision,
        reasonCode: decision.reasonCode,
        change: "unchanged",
        before: existingSummary(existing),
        after: existingSummary(existing) as {
          decision: string;
          reasonCode: string | null;
          revision: number;
        },
        updatedAt: existing.updatedAt,
    });
    } else {
      planned.push({
        itemKey: decision.itemKey,
        decision: decision.decision,
        reasonCode: decision.reasonCode,
        change: "update",
        before: existingSummary(existing),
        after: {
          decision: decision.decision,
          reasonCode: decision.reasonCode,
          revision: existing.revision + 1,
        },
        updatedAt: now,
      });
    }
  }
  return planned;
}

function applyPlan(
  parsed: ParsedRecordPaperDecisionsRequest,
  libraryID: number,
  records: readonly ReviewDecisionRecord[],
  plan: readonly PlannedEntry[],
  now: string,
): ReviewDecisionRecord[] {
  const next = records.map((record) => ({ ...record }));
  const indexByIdentity = new Map<string, number>();
  next.forEach((record, index) => {
    indexByIdentity.set(
      decisionIdentity(record.libraryID, record.scope, record.itemKey),
      index,
    );
  });
  for (const entry of plan) {
    const id = decisionIdentity(libraryID, parsed.scope, entry.itemKey);
    const at = indexByIdentity.get(id);
    if (entry.change === "unchanged") continue;
    if (entry.change === "create") {
      const record: ReviewDecisionRecord = {
        version: 1,
        libraryID,
        scope: parsed.scope,
        itemKey: entry.itemKey,
        decision: entry.decision,
        reasonCode: entry.reasonCode,
        revision: 1,
        recordedAt: now,
        updatedAt: now,
      };
      indexByIdentity.set(id, next.length);
      next.push(record);
    } else if (at !== undefined) {
      const record = next[at];
      record.decision = entry.decision;
      record.reasonCode = entry.reasonCode;
      record.revision = entry.after.revision;
      record.updatedAt = now;
    }
  }
  return next;
}

function verifyRecords(
  parsed: ParsedRecordPaperDecisionsRequest,
  libraryID: number,
  plan: readonly PlannedEntry[],
  freshRecords: readonly ReviewDecisionRecord[],
  expectedTotal: number,
): {
  allVerified: boolean;
  entries: Array<{
    itemKey: string;
    decision: string;
    reasonCode: string | null;
    change: "created" | "updated" | "unchanged";
    revision: number;
    updatedAt: string;
    verified: boolean;
  }>;
} {
  const byKey = new Map<string, ReviewDecisionRecord>();
  for (const record of freshRecords) {
    if (record.libraryID === libraryID && record.scope === parsed.scope) {
      byKey.set(record.itemKey, record);
    }
  }
  const totalOk = freshRecords.length === expectedTotal;
  const entries = plan.map((entry) => {
    const stored = byKey.get(entry.itemKey);
    const verified =
      totalOk &&
      !!stored &&
      stored.decision === entry.decision &&
      stored.reasonCode === entry.reasonCode &&
      stored.revision === entry.after.revision;
    return {
      itemKey: entry.itemKey,
      decision: entry.decision,
      reasonCode: entry.reasonCode,
      change:
        entry.change === "create"
          ? ("created" as const)
          : entry.change === "update"
            ? ("updated" as const)
            : ("unchanged" as const),
      revision: entry.after.revision,
      updatedAt: stored ? stored.updatedAt : entry.updatedAt,
      verified,
    };
  });
  return { allVerified: entries.every((entry) => entry.verified), entries };
}

function restoreDecisionStore(
  prefs: any,
  getFn: (...args: any[]) => any,
  setFn: (...args: any[]) => any,
  clearFn: ((...args: any[]) => any) | null,
  snapshotRaw: string | null,
): boolean {
  try {
    if (snapshotRaw === null) {
      if (!clearFn) return false;
      clearFn.call(prefs, REVIEW_DECISIONS_PREF_KEY, true);
    } else {
      setFn.call(prefs, REVIEW_DECISIONS_PREF_KEY, snapshotRaw, true);
    }
  } catch {
    return false;
  }
  let current: unknown;
  try {
    current = getFn.call(prefs, REVIEW_DECISIONS_PREF_KEY, true);
  } catch {
    return false;
  }
  if (snapshotRaw === null) return current === undefined || current === null;
  return current === snapshotRaw;
}

export async function handleRecordPaperDecisions(input: unknown): Promise<Json> {
  const parsed = parseRecordPaperDecisionsRequest(input);
  const z = readZotero();
  const library = resolveLibrary(z, parsed);
  // Every target must resolve to an active regular item before any write.
  for (const decision of parsed.decisions) {
    const facts = await lookupTargetFacts(z, library.libraryID, decision.itemKey);
    if (facts.unavailableReason !== null) {
      fail("target_unavailable", "A decision target is unavailable in the selected library");
    }
  }
  const store = readDecisionStore(z);
  const now = new Date().toISOString();
  const plan = buildPlan(parsed, library.libraryID, store.records, now);
  const recomputedDigest = computePreviewDigest(parsed, library.libraryID, store.records);
  const createCount = plan.filter((entry) => entry.change === "create").length;
  const updateCount = plan.filter((entry) => entry.change === "update").length;
  const unchangedCount = plan.filter((entry) => entry.change === "unchanged").length;
  const changedCount = createCount + updateCount;
  const afterCount = store.records.length + createCount;
  const capacity = {
    limit: MAX_DECISION_RECORDS,
    current: store.records.length,
    after: afterCount,
    exceeded: afterCount > MAX_DECISION_RECORDS,
  };
  const libraryInfo = {
    libraryID: library.libraryID,
    libraryRef: library.libraryRef,
  };

  if (parsed.execute !== true) {
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      action: "record",
      version: 1,
      scope: parsed.scope,
      library: libraryInfo,
      wouldChange: changedCount > 0,
      previewDigest: recomputedDigest,
      counts: {
        targets: parsed.decisions.length,
        create: createCount,
        update: updateCount,
        unchanged: unchangedCount,
        changed: changedCount,
      },
      capacity,
      decisions: plan.map((entry) => ({
        itemKey: entry.itemKey,
        decision: entry.decision,
        reasonCode: entry.reasonCode,
        change: entry.change,
        before: entry.before,
        after: entry.after,
      })),
      warnings: capacity.exceeded ? ["capacity_exceeded"] : [],
    };
  }

  if (parsed.expectedDigest !== recomputedDigest) {
    // Idempotent replay: the exact batch is already stored. Only a fresh
    // read-only verification decides; anything else is a stale preview.
    if (changedCount === 0) {
      const fresh = readDecisionStore(z);
      const verification = verifyRecords(
        parsed,
        library.libraryID,
        plan,
        fresh.records,
        store.records.length,
      );
      if (verification.allVerified) {
        return {
          success: true,
          readOnly: false,
          executed: true,
          mode: "executed",
          action: "record",
          version: 1,
          scope: parsed.scope,
          library: libraryInfo,
          changed: false,
          alreadyApplied: true,
          verified: true,
          readback: true,
          previewDigest: recomputedDigest,
          expectedDigest: parsed.expectedDigest,
          counts: {
            targets: parsed.decisions.length,
            created: 0,
            updated: 0,
            unchanged: unchangedCount,
            changed: 0,
            verified: verification.entries.filter((entry) => entry.verified).length,
          },
          capacity,
          decisions: verification.entries,
          recovery: { attempted: false, recovered: false },
          warnings: [],
        };
      }
    }
    fail("preview_stale", "Preview digest is stale", {
      currentDigest: recomputedDigest,
    });
  }

  if (capacity.exceeded) {
    fail("capacity_exceeded", "Decision store capacity would be exceeded");
  }

  const prefs = readApiObject(z, "Prefs");
  const getFn = requireFunction(prefs, "get");
  const setFn = requireFunction(prefs, "set");
  let clearFn: ((...args: any[]) => any) | null = null;
  try {
    const read = safeRead(prefs, "clear");
    if (read.ok && typeof read.value === "function") clearFn = read.value;
  } catch {
    clearFn = null;
  }

  if (changedCount === 0) {
    const fresh = readDecisionStore(z);
    const verification = verifyRecords(
      parsed,
      library.libraryID,
      plan,
      fresh.records,
      store.records.length,
    );
    if (!verification.allVerified) {
      fail("readback_mismatch", "Decision read-back did not match");
    }
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "record",
      version: 1,
      scope: parsed.scope,
      library: libraryInfo,
      changed: false,
      alreadyApplied: true,
      verified: true,
      readback: true,
      previewDigest: recomputedDigest,
      expectedDigest: parsed.expectedDigest,
      counts: {
        targets: parsed.decisions.length,
        created: 0,
        updated: 0,
        unchanged: unchangedCount,
        changed: 0,
        verified: verification.entries.filter((entry) => entry.verified).length,
      },
      capacity,
      decisions: verification.entries,
      recovery: { attempted: false, recovered: false },
      warnings: [],
    };
  }

  const nextRecords = applyPlan(parsed, library.libraryID, store.records, plan, now);
  const serialized = JSON.stringify(nextRecords);
  let setFailed = false;
  try {
    setFn.call(prefs, REVIEW_DECISIONS_PREF_KEY, serialized, true);
  } catch {
    setFailed = true;
  }
  if (setFailed) {
    const recovered = restoreDecisionStore(prefs, getFn, setFn, clearFn, store.raw);
    const recovery = { attempted: true, recovered };
    if (recovered) fail("write_failed", "Decision write failed", { recovery });
    fail("recovery_failed", "Decision recovery failed", { recovery });
  }
  let freshRecords: ReviewDecisionRecord[] | null = null;
  try {
    freshRecords = readDecisionStore(z).records;
  } catch {
    freshRecords = null;
  }
  const verification = freshRecords
    ? verifyRecords(
        parsed,
        library.libraryID,
        plan,
        freshRecords,
        nextRecords.length,
      )
    : { allVerified: false, entries: [] };
  if (!verification.allVerified) {
    const recovered = restoreDecisionStore(prefs, getFn, setFn, clearFn, store.raw);
    const recovery = { attempted: true, recovered };
    if (recovered) {
      fail("readback_mismatch", "Decision read-back did not match", { recovery });
    }
    fail("recovery_failed", "Decision recovery failed", { recovery });
  }
  const entries = verification.entries;
  const verifiedCount = entries.filter((entry) => entry.verified).length;
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "record",
    version: 1,
    scope: parsed.scope,
    library: libraryInfo,
    changed: true,
    alreadyApplied: false,
    verified: true,
    readback: true,
    previewDigest: recomputedDigest,
    expectedDigest: parsed.expectedDigest,
    counts: {
      targets: parsed.decisions.length,
      created: createCount,
      updated: updateCount,
      unchanged: unchangedCount,
      changed: changedCount,
      verified: verifiedCount,
    },
    capacity: {
      limit: MAX_DECISION_RECORDS,
      current: store.records.length,
      after: nextRecords.length,
      exceeded: false,
    },
    decisions: entries,
    recovery: { attempted: false, recovered: false },
    warnings: [],
  };
}
