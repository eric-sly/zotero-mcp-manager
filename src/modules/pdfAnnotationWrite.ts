/**
 * Protected PDF annotation update and reader open tools (annotate_pdf,
 * reader_open).
 *
 * annotate_pdf updates the comment and/or color of an existing highlight,
 * underline or note annotation located either directly by annotationKey or by
 * attachmentKey + type + 0-based physical pageIndex + exact quoted text /
 * occurrence. It never creates annotations, never deletes annotations and
 * never guesses coordinates, text positions or sort indices.
 *
 * reader_open opens or navigates the PDF reader by attachment key (default
 * position, 0-based pageIndex or printed pageLabel) or by annotation key. It
 * is registered as a write/action tool because the native open call may
 * trigger native annotation import and changes reader tab UI state.
 *
 * Only native Zotero item/annotation property APIs and Zotero.Reader.open are
 * used. No direct database access, explicit database transactions, dynamic
 * code evaluation or network access exist in this module.
 */

type Json = Record<string, any>;

export type AnnotationTargetType = "highlight" | "underline" | "note";
export type AnyAnnotationType =
  | AnnotationTargetType
  | "text"
  | "image"
  | "ink";

export interface ParsedAnnotatePdfRequest {
  action: "update";
  hasComment: boolean;
  comment?: string;
  hasColor: boolean;
  color?: string;
  mode: "direct" | "locator";
  annotationKey?: string;
  attachmentKey?: string;
  type?: AnnotationTargetType;
  pageIndex?: number;
  pageLabel?: string;
  text?: string;
  occurrence?: number;
  execute: boolean;
  expectedDigest?: string;
  libraryID?: number;
  libraryRef?: string;
}

export interface ParsedReaderOpenRequest {
  mode: "annotation" | "attachment";
  annotationKey?: string;
  attachmentKey?: string;
  pageIndex?: number;
  pageLabel?: string;
  libraryID?: number;
  libraryRef?: string;
}

export interface PdfAnnotationErrorDetails {
  [key: string]: any;
}

export class PdfAnnotationError extends Error {
  readonly code: string;
  readonly details: PdfAnnotationErrorDetails;

  constructor(code: string, message: string, details: PdfAnnotationErrorDetails = {}) {
    super(message);
    this.name = "PdfAnnotationError";
    this.code = code;
    this.details = details;
  }
}

export function isPdfAnnotationError(error: unknown): error is PdfAnnotationError {
  return error instanceof PdfAnnotationError;
}

function fail(
  code: string,
  message: string,
  details: PdfAnnotationErrorDetails = {},
): never {
  throw new PdfAnnotationError(code, message, details);
}

const MAX_KEY_LENGTH = 128;
const MAX_COMMENT_LENGTH = 10000;
const MAX_TEXT_LENGTH = 10000;
const MAX_PAGE_INDEX = 1000000;
const MAX_PAGE_LABEL_LENGTH = 64;
const MAX_OCCURRENCE = 10000;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const HEX32 = /^[0-9a-f]{32}$/;
const COLOR_PATTERN = /^#[0-9a-f]{6}$/;
const KEY_CONTROL = /[\u0000-\u001f\u007f]/;
// Comment allows horizontal tab U+0009 and line feed U+000A inside the text;
// other C0 controls and DEL are rejected. Leading/trailing whitespace is
// rejected separately by the trim equality rule.
const COMMENT_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// Quoted annotation text and printed page labels reject every C0 control.
const TEXT_CONTROL = /[\u0000-\u001F\u007F]/;
const UPDATABLE_TYPES: AnnotationTargetType[] = ["highlight", "underline", "note"];
const ALL_ANNOTATION_TYPES: AnyAnnotationType[] = [
  "highlight",
  "underline",
  "note",
  "text",
  "image",
  "ink",
];
const ANNOTATE_KEYS = new Set([
  "action",
  "comment",
  "color",
  "annotationKey",
  "attachmentKey",
  "type",
  "pageIndex",
  "pageLabel",
  "text",
  "occurrence",
  "execute",
  "expectedDigest",
  "libraryID",
  "libraryRef",
]);
const READER_KEYS = new Set([
  "attachmentKey",
  "annotationKey",
  "pageIndex",
  "pageLabel",
  "libraryID",
  "libraryRef",
]);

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

function isPageIndex(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_PAGE_INDEX;
}

function isOccurrence(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_OCCURRENCE;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertAllowedKeys(input: Json, allowed: Set<string>): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail("invalid_request", "Request contains an unsupported property");
    }
  }
}

function parseKeyValue(raw: unknown, field: string): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_KEY_LENGTH ||
    raw.trim() !== raw ||
    KEY_CONTROL.test(raw)
  ) {
    fail(
      "invalid_request",
      `${field} must be a non-empty bounded key string without control characters or surrounding whitespace`,
    );
  }
  return raw;
}

function parseLibraryFields(
  input: Json,
  target: { libraryID?: number; libraryRef?: string },
): void {
  if (hasOwn(input, "libraryID")) {
    const id = positiveSafeInteger(input.libraryID);
    if (id === null) {
      fail("invalid_request", "libraryID must be a positive safe integer");
    }
    target.libraryID = id;
  }
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "libraryRef must be user or group/<groupID>");
    }
    target.libraryRef = input.libraryRef;
  }
}

function parsePageLabel(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_PAGE_LABEL_LENGTH ||
    raw.trim() !== raw ||
    TEXT_CONTROL.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    fail(
      "invalid_request",
      "pageLabel must be a non-empty printed page label string without surrounding whitespace or control characters",
    );
  }
  return raw;
}

function parseAnnotateComment(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("invalid_request", "comment must be a string");
  }
  if (
    raw.length > MAX_COMMENT_LENGTH ||
    COMMENT_CONTROL.test(raw) ||
    hasLoneSurrogate(raw) ||
    raw !== raw.normalize("NFC") ||
    raw !== raw.trim()
  ) {
    fail(
      "invalid_content",
      "comment must be at most 10000 characters, NFC normalized, without leading or trailing whitespace, disallowed control characters or lone surrogates",
    );
  }
  return raw;
}

function parseAnnotateColor(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("invalid_request", "color must be a string");
  }
  if (!COLOR_PATTERN.test(raw)) {
    fail("invalid_color", "color must be a lowercase #rrggbb hexadecimal color");
  }
  return raw;
}

function parseAnnotateText(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_TEXT_LENGTH ||
    raw.trim().length === 0 ||
    TEXT_CONTROL.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    fail(
      "invalid_request",
      "text must be a non-empty bounded exact quote string without control characters or lone surrogates",
    );
  }
  return raw;
}

function parseExecuteGatedFields(
  input: Json,
  target: { execute: boolean; expectedDigest?: string },
): void {
  if (hasOwn(input, "execute")) {
    if (typeof input.execute !== "boolean") {
      fail("invalid_request", "execute must be a boolean");
    }
    target.execute = input.execute;
  }
  if (hasOwn(input, "expectedDigest")) {
    if (
      typeof input.expectedDigest !== "string" ||
      !HEX32.test(input.expectedDigest)
    ) {
      fail(
        "invalid_request",
        "expectedDigest must be a 32-character lowercase hexadecimal digest",
      );
    }
    target.expectedDigest = input.expectedDigest;
  }
  if (!target.execute && target.expectedDigest !== undefined) {
    fail("invalid_request", "expectedDigest is only valid when execute is true");
  }
}

export function parseAnnotatePdfRequest(input: unknown): ParsedAnnotatePdfRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "annotate_pdf expects a single strict request object");
  }
  assertAllowedKeys(input, ANNOTATE_KEYS);
  if (!hasOwn(input, "action") || input.action !== "update") {
    fail("invalid_request", "action must be update");
  }
  const req: ParsedAnnotatePdfRequest = {
    action: "update",
    hasComment: false,
    hasColor: false,
    mode: "direct",
    execute: false,
  };
  if (hasOwn(input, "comment")) {
    req.hasComment = true;
    req.comment = parseAnnotateComment(input.comment);
  }
  if (hasOwn(input, "color")) {
    req.hasColor = true;
    req.color = parseAnnotateColor(input.color);
  }
  if (!req.hasComment && !req.hasColor) {
    fail("invalid_request", "at least one of comment or color is required");
  }
  if (hasOwn(input, "annotationKey")) {
    for (const field of [
      "attachmentKey",
      "type",
      "pageIndex",
      "pageLabel",
      "text",
      "occurrence",
    ]) {
      if (hasOwn(input, field)) {
        fail(
          "invalid_request",
          "annotationKey cannot be combined with locator fields",
        );
      }
    }
    req.mode = "direct";
    req.annotationKey = parseKeyValue(input.annotationKey, "annotationKey");
  } else {
    if (
      !hasOwn(input, "attachmentKey") ||
      !hasOwn(input, "type") ||
      !hasOwn(input, "pageIndex")
    ) {
      fail(
        "invalid_request",
        "provide either annotationKey or attachmentKey, type and pageIndex",
      );
    }
    req.mode = "locator";
    req.attachmentKey = parseKeyValue(input.attachmentKey, "attachmentKey");
    if (
      typeof input.type !== "string" ||
      !UPDATABLE_TYPES.includes(input.type as AnnotationTargetType)
    ) {
      fail("invalid_request", "type must be highlight, underline or note");
    }
    req.type = input.type as AnnotationTargetType;
    if (!isPageIndex(input.pageIndex)) {
      fail("invalid_request", "pageIndex must be an integer between 0 and 1000000");
    }
    req.pageIndex = input.pageIndex;
    if (hasOwn(input, "pageLabel")) {
      req.pageLabel = parsePageLabel(input.pageLabel);
    }
    if (req.type === "note") {
      if (hasOwn(input, "text")) {
        fail("invalid_request", "text must not be provided for note annotations");
      }
    } else {
      if (!hasOwn(input, "text")) {
        fail("invalid_request", "text is required for highlight and underline annotations");
      }
      req.text = parseAnnotateText(input.text);
    }
    if (hasOwn(input, "occurrence")) {
      if (!isOccurrence(input.occurrence)) {
        fail("invalid_request", "occurrence must be an integer between 1 and 10000");
      }
      req.occurrence = input.occurrence;
    }
  }
  parseLibraryFields(input, req);
  parseExecuteGatedFields(input, req);
  return req;
}

export function parseReaderOpenRequest(input: unknown): ParsedReaderOpenRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "reader_open expects a single strict request object");
  }
  assertAllowedKeys(input, READER_KEYS);
  const hasAnnotationKey = hasOwn(input, "annotationKey");
  const hasAttachmentKey = hasOwn(input, "attachmentKey");
  if (hasAnnotationKey === hasAttachmentKey) {
    fail(
      "invalid_request",
      "provide exactly one of annotationKey or attachmentKey",
    );
  }
  const req: ParsedReaderOpenRequest = {
    mode: hasAnnotationKey ? "annotation" : "attachment",
  };
  if (hasAnnotationKey) {
    if (hasOwn(input, "pageIndex") || hasOwn(input, "pageLabel")) {
      fail(
        "invalid_request",
        "pageIndex and pageLabel are not allowed with annotationKey",
      );
    }
    req.annotationKey = parseKeyValue(input.annotationKey, "annotationKey");
  } else {
    req.attachmentKey = parseKeyValue(input.attachmentKey, "attachmentKey");
    if (hasOwn(input, "pageIndex") && hasOwn(input, "pageLabel")) {
      fail("invalid_request", "pageIndex and pageLabel are mutually exclusive");
    }
    if (hasOwn(input, "pageIndex")) {
      if (!isPageIndex(input.pageIndex)) {
        fail("invalid_request", "pageIndex must be an integer between 0 and 1000000");
      }
      req.pageIndex = input.pageIndex;
    }
    if (hasOwn(input, "pageLabel")) {
      req.pageLabel = parsePageLabel(input.pageLabel);
    }
  }
  parseLibraryFields(input, req);
  return req;
}

// ---------------------------------------------------------------------------
// Hashing and canonical formatting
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

function buildDigest(payload: any): string {
  return cyrb128Text(canonicalString(payload));
}

function domainDigest(domain: string, value: string): string {
  return cyrb128Text(domain + "\u0000" + value);
}

export function annotationCommentDigest(comment: string): string {
  return domainDigest("annotation-comment", comment);
}

function annotationTextDigest(text: string): string {
  return domainDigest("annotation-text", text);
}

function annotationPositionDigest(position: string | null): string {
  return domainDigest("annotation-position", position ?? "");
}

// ---------------------------------------------------------------------------
// Native helpers
// ---------------------------------------------------------------------------

interface LibraryContext {
  libraryID: number;
}

interface ParentRef {
  parentItemID: number | null;
}

interface RawAnnotationState {
  type: string;
  text: string | null;
  comment: string;
  color: string;
  pageLabel: string | null;
  sortIndex: string | null;
  position: string | null;
  isExternal: boolean;
  deleted: boolean;
  parentItemID: number | null;
}

interface ResolvedTarget {
  annotation: any;
  annotationId: number;
  annotationKey: string;
  attachment: any;
  attachmentId: number;
  attachmentKey: string;
  type: AnyAnnotationType;
  state: RawAnnotationState;
  attachmentState: ParentRef;
  matchedBy: "annotationKey" | "locator";
  occurrence: number | null;
  matchCount: number | null;
}

interface AnnotationPlan {
  libraryID: number;
  annotation: any;
  target: Json;
  state: RawAnnotationState;
  beforeComment: string;
  afterComment: string;
  beforeColor: string;
  afterColor: string;
  wouldChange: boolean;
  before: Json;
  after: Json;
  previewDigest: string;
}

function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Zotero annotation API is unavailable");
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

function requireFunction(target: any, method: string): void {
  let value: any;
  try {
    value = target?.[method];
  } catch {
    value = undefined;
  }
  if (typeof value !== "function") {
    fail("native_api_unavailable", "Required native annotation API is unavailable");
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
    fail("native_api_unavailable", "Required native annotation API is unavailable");
  }
  return value;
}

function checkItemLoadApi(z: any): void {
  let proto: any;
  try {
    const ItemCtor = z?.Item;
    proto = typeof ItemCtor === "function" ? ItemCtor.prototype : undefined;
  } catch {
    proto = undefined;
  }
  let fn: any;
  try {
    fn = proto?.loadAllData;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Native item data loading API is unavailable");
  }
}

function checkCommonApi(z: any, needFreshReadback: boolean): void {
  const items = requireObject(z, "Items");
  requireFunction(items, "getByLibraryAndKeyAsync");
  requireFunction(items, "getAsync");
  if (needFreshReadback) {
    requireFunction(items, "unload");
    requireFunction(items, "registerObject");
  }
  const libraries = requireObject(z, "Libraries");
  requireFunction(libraries, "get");
  const userRead = safeGet(libraries, "userLibraryID");
  if (!userRead.ok || positiveSafeInteger(userRead.value) === null) {
    fail("native_api_unavailable", "Zotero user library is unavailable");
  }
  checkItemLoadApi(z);
}

function resolveLibraryContext(
  z: any,
  req: { libraryID?: number; libraryRef?: string },
  requireEditable: boolean,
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
  if (requireEditable) {
    const editableRead = safeGet(library, "editable");
    if (!editableRead.ok || typeof editableRead.value !== "boolean") {
      fail("library_permission_unknown", "Library permissions could not be determined");
    }
    if (editableRead.value !== true) {
      fail("library_not_editable", "Selected library is not editable");
    }
  }
  return { libraryID: resolved };
}

async function requireLoadedItem(item: any): Promise<void> {
  let fn: any;
  try {
    fn = item?.loadAllData;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Native item data loading API is unavailable");
  }
  try {
    await fn.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item data could not be loaded");
  }
}

function readIdentity(
  item: any,
  libraryID: number,
): { id: number; key: string } {
  const idRead = safeGet(item, "id");
  const keyRead = safeGet(item, "key");
  const libRead = safeGet(item, "libraryID");
  if (!idRead.ok || !keyRead.ok || !libRead.ok) {
    fail("native_api_shape_unexpected", "Item identity could not be read");
  }
  const id = positiveSafeInteger(idRead.value);
  if (
    id === null ||
    typeof keyRead.value !== "string" ||
    keyRead.value.length === 0 ||
    libRead.value !== libraryID
  ) {
    fail("identity_mismatch", "Item identity did not match the selected library");
  }
  return { id, key: keyRead.value };
}

function itemIdentityEquals(
  item: any,
  id: number,
  key: string,
  libraryID: number,
): boolean {
  const idRead = safeGet(item, "id");
  const keyRead = safeGet(item, "key");
  const libRead = safeGet(item, "libraryID");
  return (
    idRead.ok &&
    keyRead.ok &&
    libRead.ok &&
    positiveSafeInteger(idRead.value) === id &&
    keyRead.value === key &&
    libRead.value === libraryID
  );
}

function readFlag(item: any, method: string): boolean {
  let fn: any;
  try {
    fn = item?.[method];
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Required native annotation API is unavailable");
  }
  let value: unknown;
  try {
    value = fn.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Annotation state could not be determined");
  }
  if (typeof value !== "boolean") {
    fail("native_api_shape_unexpected", "Annotation state could not be determined");
  }
  return value;
}

function safeBooleanFlag(item: any, method: string): boolean | null {
  try {
    const fn = item?.[method];
    if (typeof fn !== "function") return null;
    const value = fn.call(item);
    return typeof value === "boolean" ? value : null;
  } catch {
    return null;
  }
}

function readDeleted(item: any): boolean {
  const read = safeGet(item, "deleted");
  if (!read.ok || typeof read.value !== "boolean") {
    fail("native_api_shape_unexpected", "Deletion state could not be determined");
  }
  return read.value;
}

function readParentItemID(item: any): number | null {
  const read = safeGet(item, "parentItemID");
  if (!read.ok) {
    fail("native_api_shape_unexpected", "Parent reference could not be read");
  }
  const value = read.value;
  if (value === null || value === undefined || value === false || value === 0) {
    return null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  fail("native_api_shape_unexpected", "Parent reference could not be read");
}

async function lookupItemByKey(
  z: any,
  libraryID: number,
  key: string,
  missingCode: string,
): Promise<{ item: any; id: number; key: string }> {
  const items = requireObject(z, "Items");
  requireFunction(items, "getByLibraryAndKeyAsync");
  let item: any;
  try {
    item = await items.getByLibraryAndKeyAsync(libraryID, key);
  } catch {
    fail("native_api_shape_unexpected", "Item lookup failed");
  }
  if (!item) {
    fail(missingCode, "Requested item was not found in the selected library");
  }
  const identity = readIdentity(item, libraryID);
  if (identity.key !== key) {
    fail("identity_mismatch", "Item lookup returned a mismatched identity");
  }
  await requireLoadedItem(item);
  if (!itemIdentityEquals(item, identity.id, identity.key, libraryID)) {
    fail("native_api_shape_unexpected", "Item identity changed while loading item data");
  }
  return { item, id: identity.id, key: identity.key };
}

async function validatePdfAttachment(
  z: any,
  libraryID: number,
  attachment: any,
  nonAttachmentCode: string,
): Promise<ParentRef> {
  if (!readFlag(attachment, "isAttachment")) {
    fail(nonAttachmentCode, "Target item is not an attachment");
  }
  if (!readFlag(attachment, "isPDFAttachment")) {
    fail("not_a_pdf_attachment", "Attachment is not a PDF attachment");
  }
  if (readDeleted(attachment)) {
    fail("attachment_in_trash", "Attachment is in the trash");
  }
  const parentItemID = readParentItemID(attachment);
  if (parentItemID !== null) {
    const items = requireObject(z, "Items");
    requireFunction(items, "getAsync");
    let parent: any;
    try {
      parent = await items.getAsync(parentItemID);
    } catch {
      fail("native_api_shape_unexpected", "Attachment parent lookup failed");
    }
    if (!parent || typeof parent !== "object") {
      fail("attachment_in_trash", "Attachment parent is not available");
    }
    const idRead = safeGet(parent, "id");
    const keyRead = safeGet(parent, "key");
    const libRead = safeGet(parent, "libraryID");
    if (!idRead.ok || !keyRead.ok || !libRead.ok) {
      fail("native_api_shape_unexpected", "Attachment parent identity could not be read");
    }
    if (
      positiveSafeInteger(idRead.value) !== parentItemID ||
      typeof keyRead.value !== "string" ||
      keyRead.value.length === 0 ||
      libRead.value !== libraryID
    ) {
      fail("identity_mismatch", "Attachment parent identity did not match");
    }
    await requireLoadedItem(parent);
    if (!itemIdentityEquals(parent, parentItemID, keyRead.value, libraryID)) {
      fail(
        "native_api_shape_unexpected",
        "Attachment parent identity changed while loading data",
      );
    }
    if (readDeleted(parent)) {
      fail("attachment_in_trash", "Attachment parent is in the trash");
    }
  }
  return { parentItemID };
}

async function loadParentAttachment(
  z: any,
  libraryID: number,
  annotation: any,
): Promise<{ attachment: any; id: number; key: string; attachmentState: ParentRef }> {
  const parentItemID = readParentItemID(annotation);
  if (parentItemID === null) {
    fail("attachment_not_found", "Annotation parent attachment was not found");
  }
  const items = requireObject(z, "Items");
  requireFunction(items, "getAsync");
  let attachment: any;
  try {
    attachment = await items.getAsync(parentItemID);
  } catch {
    fail("native_api_shape_unexpected", "Attachment lookup failed");
  }
  if (!attachment || typeof attachment !== "object") {
    fail("attachment_not_found", "Annotation parent attachment was not found");
  }
  const idRead = safeGet(attachment, "id");
  const keyRead = safeGet(attachment, "key");
  const libRead = safeGet(attachment, "libraryID");
  if (!idRead.ok || !keyRead.ok || !libRead.ok) {
    fail("native_api_shape_unexpected", "Attachment identity could not be read");
  }
  if (positiveSafeInteger(idRead.value) !== parentItemID) {
    fail("identity_mismatch", "Attachment identity did not match the annotation parent");
  }
  if (libRead.value !== libraryID) {
    fail("attachment_not_found", "Annotation parent attachment was not found in the selected library");
  }
  if (typeof keyRead.value !== "string" || keyRead.value.length === 0) {
    fail("native_api_shape_unexpected", "Attachment identity could not be read");
  }
  await requireLoadedItem(attachment);
  if (!itemIdentityEquals(attachment, parentItemID, keyRead.value, libraryID)) {
    fail("native_api_shape_unexpected", "Attachment identity changed while loading data");
  }
  const attachmentState = await validatePdfAttachment(
    z,
    libraryID,
    attachment,
    "not_a_pdf_attachment",
  );
  return {
    attachment,
    id: parentItemID,
    key: keyRead.value,
    attachmentState,
  };
}

function readAnnotationType(annotation: any): AnyAnnotationType {
  const read = safeGet(annotation, "annotationType");
  if (
    !read.ok ||
    typeof read.value !== "string" ||
    !ALL_ANNOTATION_TYPES.includes(read.value as AnyAnnotationType)
  ) {
    fail("native_api_shape_unexpected", "Annotation type could not be read");
  }
  return read.value as AnyAnnotationType;
}

function readNullableStringField(annotation: any, field: string): string | null {
  const read = safeGet(annotation, field);
  if (!read.ok) {
    fail("native_api_shape_unexpected", "Annotation properties could not be read");
  }
  const value = read.value;
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  fail("native_api_shape_unexpected", "Annotation property had an unexpected shape");
}

function readAnnotationState(annotation: any): RawAnnotationState {
  const type = readAnnotationType(annotation);
  const text = readNullableStringField(annotation, "annotationText");
  const commentRead = safeGet(annotation, "annotationComment");
  if (!commentRead.ok) {
    fail("native_api_shape_unexpected", "Annotation comment could not be read");
  }
  let comment = "";
  if (commentRead.value !== null && commentRead.value !== undefined) {
    if (typeof commentRead.value !== "string") {
      fail("native_api_shape_unexpected", "Annotation comment had an unexpected shape");
    }
    comment = commentRead.value;
  }
  const colorRead = safeGet(annotation, "annotationColor");
  if (
    !colorRead.ok ||
    typeof colorRead.value !== "string" ||
    !COLOR_PATTERN.test(colorRead.value)
  ) {
    fail("native_api_shape_unexpected", "Annotation color had an unexpected shape");
  }
  const pageLabel = readNullableStringField(annotation, "annotationPageLabel");
  const sortIndex = readNullableStringField(annotation, "annotationSortIndex");
  const position = readNullableStringField(annotation, "annotationPosition");
  const externalRead = safeGet(annotation, "annotationIsExternal");
  if (!externalRead.ok || typeof externalRead.value !== "boolean") {
    fail("native_api_shape_unexpected", "Annotation read-only state could not be read");
  }
  const deleted = readDeleted(annotation);
  const parentItemID = readParentItemID(annotation);
  return {
    type,
    text,
    comment,
    color: colorRead.value,
    pageLabel,
    sortIndex,
    position,
    isExternal: externalRead.value,
    deleted,
    parentItemID,
  };
}

function assertTargetEditable(annotation: any): void {
  const externalRead = safeGet(annotation, "annotationIsExternal");
  if (!externalRead.ok || typeof externalRead.value !== "boolean") {
    fail("native_api_shape_unexpected", "Annotation read-only state could not be read");
  }
  if (externalRead.value === true) {
    fail("annotation_read_only", "External annotations are read-only");
  }
  const editableRead = safeGet(annotation, "isEditable");
  if (!editableRead.ok || typeof editableRead.value !== "function") {
    fail("native_api_unavailable", "Native annotation editability API is unavailable");
  }
  let editable: unknown;
  try {
    editable = editableRead.value.call(annotation, "edit");
  } catch {
    fail("native_api_shape_unexpected", "Annotation editability could not be determined");
  }
  if (typeof editable !== "boolean") {
    fail("native_api_shape_unexpected", "Annotation editability could not be determined");
  }
  if (editable !== true) {
    fail("annotation_read_only", "Annotation is read-only");
  }
}

function parsePositionPageIndex(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const pageIndex = parsed.pageIndex;
  if (
    typeof pageIndex !== "number" ||
    !Number.isInteger(pageIndex) ||
    pageIndex < 0
  ) {
    return null;
  }
  return pageIndex;
}

export function extractAnnotationPageIndex(position: unknown): number | null {
  return parsePositionPageIndex(position);
}

function pageLabelOrNull(value: string | null): string | null {
  return value !== null && value.length > 0 ? value : null;
}

async function resolveDirectTarget(
  z: any,
  libraryID: number,
  req: ParsedAnnotatePdfRequest,
): Promise<ResolvedTarget> {
  const found = await lookupItemByKey(
    z,
    libraryID,
    req.annotationKey as string,
    "annotation_not_found",
  );
  const annotation = found.item;
  if (!readFlag(annotation, "isAnnotation")) {
    fail("not_an_annotation", "Target item is not an annotation");
  }
  if (readDeleted(annotation)) {
    fail("annotation_in_trash", "Annotation is in the trash");
  }
  const type = readAnnotationType(annotation);
  if (!UPDATABLE_TYPES.includes(type as AnnotationTargetType)) {
    fail(
      "unsupported_annotation_type",
      "Only highlight, underline and note annotations can be updated",
    );
  }
  const parent = await loadParentAttachment(z, libraryID, annotation);
  assertTargetEditable(annotation);
  const state = readAnnotationState(annotation);
  if (state.deleted) {
    fail("annotation_in_trash", "Annotation is in the trash");
  }
  if (state.isExternal) {
    fail("annotation_read_only", "External annotations are read-only");
  }
  if (state.parentItemID !== parent.id) {
    fail("identity_mismatch", "Annotation parent did not match the attachment");
  }
  return {
    annotation,
    annotationId: found.id,
    annotationKey: found.key,
    attachment: parent.attachment,
    attachmentId: parent.id,
    attachmentKey: parent.key,
    type,
    state,
    attachmentState: parent.attachmentState,
    matchedBy: "annotationKey",
    occurrence: null,
    matchCount: null,
  };
}

interface Candidate {
  annotation: any;
  id: number;
  key: string;
  sortIndex: string | null;
}

function compareCandidates(left: Candidate, right: Candidate): number {
  const lKey =
    left.sortIndex === null || left.sortIndex === "" ? null : left.sortIndex;
  const rKey =
    right.sortIndex === null || right.sortIndex === "" ? null : right.sortIndex;
  if (lKey !== null && rKey !== null && lKey !== rKey) {
    return lKey < rKey ? -1 : 1;
  }
  if (lKey === null && rKey !== null) return 1;
  if (lKey !== null && rKey === null) return -1;
  if (left.key !== right.key) return left.key < right.key ? -1 : 1;
  return left.id - right.id;
}

async function resolveLocatorTarget(
  z: any,
  libraryID: number,
  req: ParsedAnnotatePdfRequest,
): Promise<ResolvedTarget> {
  const found = await lookupItemByKey(
    z,
    libraryID,
    req.attachmentKey as string,
    "attachment_not_found",
  );
  const attachment = found.item;
  const attachmentState = await validatePdfAttachment(
    z,
    libraryID,
    attachment,
    "not_an_attachment",
  );
  const listRead = safeGet(attachment, "getAnnotations");
  if (!listRead.ok || typeof listRead.value !== "function") {
    fail("native_api_unavailable", "Native annotation list API is unavailable");
  }
  let list: unknown;
  try {
    list = listRead.value.call(attachment, false);
  } catch {
    fail("native_api_shape_unexpected", "Attachment annotations could not be read");
  }
  if (!Array.isArray(list)) {
    fail("native_api_shape_unexpected", "Attachment annotations had an unexpected shape");
  }
  const candidates: Candidate[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") {
      fail("native_api_shape_unexpected", "Attachment annotations had an unexpected shape");
    }
    const identity = readIdentity(raw, libraryID);
    await requireLoadedItem(raw);
    if (!itemIdentityEquals(raw, identity.id, identity.key, libraryID)) {
      fail(
        "native_api_shape_unexpected",
        "Annotation identity changed while loading annotation data",
      );
    }
    if (!readFlag(raw, "isAnnotation")) {
      fail("native_api_shape_unexpected", "Attachment child is not an annotation");
    }
    if (readDeleted(raw)) continue;
    const parentItemID = readParentItemID(raw);
    if (parentItemID !== found.id) {
      fail("identity_mismatch", "Annotation parent did not match the attachment");
    }
    const type = readAnnotationType(raw);
    if (type !== req.type) continue;
    const position = readNullableStringField(raw, "annotationPosition");
    const pageIndex = parsePositionPageIndex(position);
    if (pageIndex === null || pageIndex !== req.pageIndex) continue;
    if (req.type !== "note") {
      const textRead = safeGet(raw, "annotationText");
      if (!textRead.ok) {
        fail("native_api_shape_unexpected", "Annotation properties could not be read");
      }
      if (typeof textRead.value !== "string" || textRead.value !== req.text) {
        continue;
      }
    }
    const sortIndex = readNullableStringField(raw, "annotationSortIndex");
    candidates.push({
      annotation: raw,
      id: identity.id,
      key: identity.key,
      sortIndex,
    });
  }
  candidates.sort(compareCandidates);
  const matchCount = candidates.length;
  if (matchCount === 0) {
    fail("target_not_found", "No annotation matched the locator", { matchCount: 0 });
  }
  let selectedIndex: number;
  if (req.occurrence === undefined) {
    if (matchCount > 1) {
      fail(
        "ambiguous_target",
        "Multiple annotations matched the locator; provide occurrence to disambiguate",
        { matchCount },
      );
    }
    selectedIndex = 0;
  } else {
    if (req.occurrence > matchCount) {
      fail(
        "occurrence_out_of_range",
        "occurrence exceeds the number of matching annotations",
        { matchCount },
      );
    }
    selectedIndex = req.occurrence - 1;
  }
  const picked = candidates[selectedIndex];
  const annotation = picked.annotation;
  assertTargetEditable(annotation);
  const state = readAnnotationState(annotation);
  if (state.deleted) {
    fail("annotation_in_trash", "Annotation is in the trash");
  }
  if (state.isExternal) {
    fail("annotation_read_only", "External annotations are read-only");
  }
  if (state.parentItemID !== found.id) {
    fail("identity_mismatch", "Annotation parent did not match the attachment");
  }
  if (!UPDATABLE_TYPES.includes(state.type as AnnotationTargetType)) {
    fail(
      "unsupported_annotation_type",
      "Only highlight, underline and note annotations can be updated",
    );
  }
  if (req.pageLabel !== undefined) {
    if (pageLabelOrNull(state.pageLabel) !== req.pageLabel) {
      fail(
        "page_label_mismatch",
        "Selected annotation printed page label did not match the pageLabel assertion",
        { matchCount },
      );
    }
  }
  return {
    annotation,
    annotationId: picked.id,
    annotationKey: picked.key,
    attachment,
    attachmentId: found.id,
    attachmentKey: found.key,
    type: state.type as AnyAnnotationType,
    state,
    attachmentState,
    matchedBy: "locator",
    occurrence: selectedIndex + 1,
    matchCount,
  };
}

function resolveTarget(
  z: any,
  libraryID: number,
  req: ParsedAnnotatePdfRequest,
): Promise<ResolvedTarget> {
  return req.mode === "direct"
    ? resolveDirectTarget(z, libraryID, req)
    : resolveLocatorTarget(z, libraryID, req);
}

const ANNOTATE_STATE_CHANGE_CODES = new Set([
  "annotation_not_found",
  "annotation_in_trash",
  "not_an_annotation",
  "unsupported_annotation_type",
  "annotation_read_only",
  "attachment_not_found",
  "attachment_in_trash",
  "not_an_attachment",
  "not_a_pdf_attachment",
  "target_not_found",
  "ambiguous_target",
  "occurrence_out_of_range",
  "page_label_mismatch",
  "identity_mismatch",
]);

function buildPlan(
  req: ParsedAnnotatePdfRequest,
  libraryID: number,
  resolved: ResolvedTarget,
): AnnotationPlan {
  const state = resolved.state;
  const text = state.text ?? "";
  const pageIndex = parsePositionPageIndex(state.position);
  const printedLabel = pageLabelOrNull(state.pageLabel);
  const beforeComment = state.comment;
  const beforeColor = state.color;
  const afterComment = req.hasComment ? (req.comment as string) : beforeComment;
  const afterColor = req.hasColor ? (req.color as string) : beforeColor;
  const wouldChange = afterComment !== beforeComment || afterColor !== beforeColor;
  const target: Json = {
    annotationKey: resolved.annotationKey,
    annotationId: resolved.annotationId,
    attachmentKey: resolved.attachmentKey,
    attachmentId: resolved.attachmentId,
    type: state.type,
    pageIndex,
    pageLabel: printedLabel,
    matchedBy: resolved.matchedBy,
    occurrence: resolved.matchedBy === "locator" ? resolved.occurrence : null,
    matchCount: resolved.matchedBy === "locator" ? resolved.matchCount : null,
  };
  const before: Json = {
    commentLength: beforeComment.length,
    commentDigest: annotationCommentDigest(beforeComment),
    color: beforeColor,
    isExternal: false,
  };
  const after: Json = {
    commentLength: afterComment.length,
    commentDigest: annotationCommentDigest(afterComment),
    color: afterColor,
  };
  const locatorPayload =
    req.mode === "direct"
      ? { mode: "direct", annotationKey: req.annotationKey }
      : {
          mode: "locator",
          attachmentKey: req.attachmentKey,
          type: req.type,
          pageIndex: req.pageIndex,
          textDigest: annotationTextDigest(req.text ?? ""),
          textLength: (req.text ?? "").length,
          occurrence: req.occurrence ?? null,
          pageLabel: req.pageLabel ?? null,
        };
  const payload = {
    tool: "annotate_pdf",
    action: "update",
    libraryID,
    locator: locatorPayload,
    target: {
      annotationKey: resolved.annotationKey,
      annotationId: resolved.annotationId,
      attachmentKey: resolved.attachmentKey,
      attachmentId: resolved.attachmentId,
      type: state.type,
      pageIndex,
      pageLabel: printedLabel,
      matchedBy: resolved.matchedBy,
      occurrence: target.occurrence,
      matchCount: target.matchCount,
    },
    targetState: {
      commentDigest: annotationCommentDigest(beforeComment),
      commentLength: beforeComment.length,
      color: beforeColor,
      textDigest: annotationTextDigest(text),
      textLength: text.length,
      pageLabel: state.pageLabel,
      sortIndex: state.sortIndex,
      positionDigest: annotationPositionDigest(state.position),
      positionPageIndex: pageIndex,
      deleted: false,
      isExternal: false,
      parentItemID: state.parentItemID,
      attachmentDeleted: false,
      attachmentIsPdf: true,
      attachmentParentItemID: resolved.attachmentState.parentItemID ?? null,
    },
    request: {
      commentProvided: req.hasComment,
      commentDigest: req.hasComment
        ? annotationCommentDigest(req.comment as string)
        : null,
      commentLength: req.hasComment ? (req.comment as string).length : null,
      colorProvided: req.hasColor,
      color: req.hasColor ? (req.color as string) : null,
    },
    before,
    after,
    wouldChange,
  };
  return {
    libraryID,
    annotation: resolved.annotation,
    target,
    state,
    beforeComment,
    afterComment,
    beforeColor,
    afterColor,
    wouldChange,
    before,
    after,
    previewDigest: buildDigest(payload),
  };
}

// ---------------------------------------------------------------------------
// annotate_pdf execution, fresh read-back and native recovery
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
    if (descriptor) {
      return typeof descriptor.set === "function";
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      return false;
    }
  }
  return false;
}

function requireAnnotationWriteApi(annotation: any, fields: string[]): any {
  for (const field of fields) {
    if (!hasPropertySetter(annotation, field)) {
      fail("native_api_unavailable", "Native annotation update API is unavailable");
    }
  }
  const saveRead = safeGet(annotation, "saveTx");
  if (!saveRead.ok || typeof saveRead.value !== "function") {
    fail("native_api_unavailable", "Native annotation save API is unavailable");
  }
  return saveRead.value;
}

async function readFreshAnnotation(z: any, id: number): Promise<any | null> {
  const items = requireObject(z, "Items");
  for (const method of ["unload", "registerObject", "getAsync"]) {
    requireFunction(items, method);
  }
  try {
    items.unload(id);
  } catch {
    fail("native_api_shape_unexpected", "Fresh annotation read-back failed");
  }
  let fresh: any;
  try {
    fresh = await items.getAsync(id, { noCache: true });
  } catch {
    fail("native_api_shape_unexpected", "Fresh annotation read-back failed");
  }
  if (!fresh || typeof fresh !== "object") return null;
  try {
    items.registerObject(fresh);
  } catch {
    fail("native_api_shape_unexpected", "Fresh annotation read-back failed");
  }
  await requireLoadedItem(fresh);
  return fresh;
}

function basicFreshIdentityMatches(fresh: any, plan: AnnotationPlan): boolean {
  const idRead = safeGet(fresh, "id");
  const keyRead = safeGet(fresh, "key");
  const libRead = safeGet(fresh, "libraryID");
  if (
    !idRead.ok ||
    !keyRead.ok ||
    !libRead.ok ||
    positiveSafeInteger(idRead.value) !== plan.target.annotationId ||
    keyRead.value !== plan.target.annotationKey ||
    libRead.value !== plan.libraryID
  ) {
    return false;
  }
  if (safeBooleanFlag(fresh, "isAnnotation") !== true) return false;
  const deletedRead = safeGet(fresh, "deleted");
  if (!deletedRead.ok || deletedRead.value !== false) return false;
  let parentItemID: number | null;
  try {
    parentItemID = readParentItemID(fresh);
  } catch {
    return false;
  }
  return parentItemID === plan.target.attachmentId;
}

function readImmutableState(fresh: any, plan: AnnotationPlan): RawAnnotationState | null {
  let state: RawAnnotationState;
  try {
    state = readAnnotationState(fresh);
  } catch {
    return null;
  }
  if (state.deleted || state.isExternal) return null;
  if (state.parentItemID !== plan.target.attachmentId) return null;
  if (state.type !== plan.state.type) return null;
  if (state.text !== plan.state.text) return null;
  if (state.sortIndex !== plan.state.sortIndex) return null;
  if (state.position !== plan.state.position) return null;
  if (state.pageLabel !== plan.state.pageLabel) return null;
  return state;
}

function verifyPostSave(fresh: any, plan: AnnotationPlan): boolean {
  if (!fresh) return false;
  if (!basicFreshIdentityMatches(fresh, plan)) return false;
  const state = readImmutableState(fresh, plan);
  if (!state) return false;
  if (state.comment !== plan.afterComment) return false;
  if (state.color !== plan.afterColor) return false;
  return true;
}

function verifyRestored(fresh: any, plan: AnnotationPlan): boolean {
  if (!fresh) return false;
  if (!basicFreshIdentityMatches(fresh, plan)) return false;
  const state = readImmutableState(fresh, plan);
  if (!state) return false;
  if (state.comment !== plan.beforeComment) return false;
  if (state.color !== plan.beforeColor) return false;
  return true;
}

async function attemptRestore(z: any, plan: AnnotationPlan): Promise<boolean> {
  try {
    const fresh = await readFreshAnnotation(z, plan.target.annotationId);
    if (!fresh || !basicFreshIdentityMatches(fresh, plan)) return false;
    const saveFn = requireAnnotationWriteApi(fresh, [
      "annotationComment",
      "annotationColor",
    ]);
    try {
      fresh.annotationComment = plan.beforeComment;
      fresh.annotationColor = plan.beforeColor;
      await saveFn.call(fresh);
    } catch {
      return false;
    }
    const checked = await readFreshAnnotation(z, plan.target.annotationId);
    return verifyRestored(checked, plan);
  } catch {
    return false;
  }
}

function executionResponse(plan: AnnotationPlan, changed: boolean): Json {
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "update",
    libraryID: plan.libraryID,
    changed,
    wouldChange: plan.wouldChange,
    verified: true,
    readback: true,
    recovery: { attempted: false, recovered: false },
    target: plan.target,
    before: plan.before,
    after: plan.after,
  };
}

async function executePlan(
  z: any,
  plan: AnnotationPlan,
  _req: ParsedAnnotatePdfRequest,
): Promise<Json> {
  const annotation = plan.annotation;
  const fields: string[] = [];
  if (plan.afterComment !== plan.beforeComment) fields.push("annotationComment");
  if (plan.afterColor !== plan.beforeColor) fields.push("annotationColor");
  const saveFn = requireAnnotationWriteApi(annotation, fields);
  let threw = false;
  try {
    if (fields.includes("annotationComment")) {
      annotation.annotationComment = plan.afterComment;
    }
    if (fields.includes("annotationColor")) {
      annotation.annotationColor = plan.afterColor;
    }
    await saveFn.call(annotation);
  } catch {
    threw = true;
  }
  if (threw) {
    const recovered = await attemptRestore(z, plan);
    const recovery = { attempted: true, recovered };
    if (recovered) {
      fail(
        "write_failed",
        "Annotation update failed; previous comment and color were restored",
        { recovery, changed: false, verified: false, readback: false },
      );
    }
    fail(
      "recovery_failed",
      "Annotation update failed and previous values could not be restored",
      { recovery, changed: false, verified: false, readback: false },
    );
  }
  let fresh: any = null;
  let matched = false;
  try {
    fresh = await readFreshAnnotation(z, plan.target.annotationId);
    matched = verifyPostSave(fresh, plan);
  } catch {
    matched = false;
  }
  if (matched) {
    return executionResponse(plan, true);
  }
  const recovered = await attemptRestore(z, plan);
  const recovery = { attempted: true, recovered };
  if (recovered) {
    fail(
      "readback_mismatch",
      "Annotation read-back did not match the requested state; previous comment and color were restored",
      { recovery, changed: false, verified: false, readback: false },
    );
  }
  fail(
    "recovery_failed",
    "Annotation read-back did not match and previous values could not be restored",
    { recovery, changed: false, verified: false, readback: false },
  );
}

export async function handleAnnotatePdf(input: unknown): Promise<Json> {
  const req = parseAnnotatePdfRequest(input);
  if (req.execute && req.expectedDigest === undefined) {
    fail("preview_required", "execute requires expectedDigest from a fresh preview");
  }
  const z = getZotero();
  checkCommonApi(z, true);
  const ctx = resolveLibraryContext(z, req, true);
  if (!req.execute) {
    const resolved = await resolveTarget(z, ctx.libraryID, req);
    const plan = buildPlan(req, ctx.libraryID, resolved);
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      action: "update",
      libraryID: ctx.libraryID,
      previewDigest: plan.previewDigest,
      wouldChange: plan.wouldChange,
      target: plan.target,
      before: plan.before,
      after: plan.after,
      warnings: [],
    };
  }
  let resolved: ResolvedTarget;
  try {
    resolved = await resolveTarget(z, ctx.libraryID, req);
  } catch (error) {
    if (isPdfAnnotationError(error) && ANNOTATE_STATE_CHANGE_CODES.has(error.code)) {
      fail(
        "preview_stale",
        "Annotation state changed since the preview; request a new preview before executing",
        { currentDigest: null, wouldChange: true, causeCode: error.code },
      );
    }
    throw error;
  }
  const plan = buildPlan(req, ctx.libraryID, resolved);
  if (req.expectedDigest !== plan.previewDigest) {
    fail(
      "preview_stale",
      "Annotation state changed since the preview; request a new preview before executing",
      { currentDigest: plan.previewDigest, wouldChange: plan.wouldChange },
    );
  }
  if (!plan.wouldChange) {
    return executionResponse(plan, false);
  }
  return executePlan(z, plan, req);
}

// ---------------------------------------------------------------------------
// reader_open
// ---------------------------------------------------------------------------

export async function handleReaderOpen(input: unknown): Promise<Json> {
  const req = parseReaderOpenRequest(input);
  const z = getZotero();
  checkCommonApi(z, false);
  const ctx = resolveLibraryContext(z, req, false);
  let annotationKey: string | null = null;
  let annotationId: number | null = null;
  let attachmentId: number;
  let attachmentKey: string;
  let locationKind: "default" | "pageIndex" | "pageLabel" | "annotation";
  let pageIndex: number | null = null;
  let pageLabel: string | null = null;
  if (req.mode === "annotation") {
    const found = await lookupItemByKey(
      z,
      ctx.libraryID,
      req.annotationKey as string,
      "annotation_not_found",
    );
    const annotation = found.item;
    if (!readFlag(annotation, "isAnnotation")) {
      fail("not_an_annotation", "Target item is not an annotation");
    }
    if (readDeleted(annotation)) {
      fail("annotation_in_trash", "Annotation is in the trash");
    }
    readAnnotationType(annotation);
    const parent = await loadParentAttachment(z, ctx.libraryID, annotation);
    annotationKey = found.key;
    annotationId = found.id;
    attachmentId = parent.id;
    attachmentKey = parent.key;
    locationKind = "annotation";
  } else {
    const found = await lookupItemByKey(
      z,
      ctx.libraryID,
      req.attachmentKey as string,
      "attachment_not_found",
    );
    await validatePdfAttachment(z, ctx.libraryID, found.item, "not_an_attachment");
    attachmentId = found.id;
    attachmentKey = found.key;
    if (req.pageIndex !== undefined) {
      locationKind = "pageIndex";
      pageIndex = req.pageIndex;
    } else if (req.pageLabel !== undefined) {
      locationKind = "pageLabel";
      pageLabel = req.pageLabel;
    } else {
      locationKind = "default";
    }
  }
  const readerRead = safeGet(z, "Reader");
  if (!readerRead.ok || !isCallableObject(readerRead.value)) {
    fail("reader_api_unavailable", "Zotero reader API is unavailable");
  }
  const openRead = safeGet(readerRead.value, "open");
  if (!openRead.ok || typeof openRead.value !== "function") {
    fail("reader_api_unavailable", "Zotero reader open API is unavailable");
  }
  let nativeRaw: any;
  try {
    if (locationKind === "annotation") {
      nativeRaw = await openRead.value.call(readerRead.value, attachmentId, {
        annotationID: annotationKey,
      });
    } else if (locationKind === "pageIndex") {
      nativeRaw = await openRead.value.call(readerRead.value, attachmentId, {
        pageIndex,
      });
    } else if (locationKind === "pageLabel") {
      nativeRaw = await openRead.value.call(readerRead.value, attachmentId, {
        pageLabel,
      });
    } else {
      nativeRaw = await openRead.value.call(readerRead.value, attachmentId);
    }
  } catch {
    fail("reader_open_failed", "Reader could not be opened");
  }
  const nativeResult =
    nativeRaw === undefined
      ? "existingTabSelected"
      : nativeRaw !== null && typeof nativeRaw === "object"
        ? "reader"
        : "unknown";
  return {
    success: true,
    executed: true,
    mode: "executed",
    action: "open",
    libraryID: ctx.libraryID,
    attachmentKey,
    attachmentId,
    annotationKey: req.mode === "annotation" ? annotationKey : null,
    annotationId: req.mode === "annotation" ? annotationId : null,
    location: {
      kind: locationKind,
      pageIndex: locationKind === "pageIndex" ? pageIndex : null,
      pageLabel: locationKind === "pageLabel" ? pageLabel : null,
      annotationKey: locationKind === "annotation" ? annotationKey : null,
    },
    nativeResult,
  };
}

// ---------------------------------------------------------------------------
// JSON schemas and tool descriptions
// ---------------------------------------------------------------------------

const KEY_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: MAX_KEY_LENGTH,
  pattern: "^[^\\u0000-\\u001f\\u007f]+$",
};
const PAGE_INDEX_SCHEMA = {
  type: "integer",
  minimum: 0,
  maximum: MAX_PAGE_INDEX,
};
const PAGE_LABEL_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: MAX_PAGE_LABEL_LENGTH,
  pattern: "^[^\\u0000-\\u001f\\u007f]+$",
};
const TEXT_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: MAX_TEXT_LENGTH,
  pattern: "^[^\\u0000-\\u001f\\u007f]+$",
};
const COMMENT_SCHEMA = {
  type: "string",
  minLength: 0,
  maxLength: MAX_COMMENT_LENGTH,
  pattern: "^[^\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]*$",
};
const COLOR_SCHEMA = {
  type: "string",
  pattern: "^#[0-9a-f]{6}$",
};
const LIBRARY_ID_SCHEMA = {
  type: "integer",
  minimum: 1,
  maximum: 9007199254740991,
};
const LIBRARY_REF_SCHEMA = {
  type: "string",
  pattern: "^(user|group/[1-9][0-9]*)$",
};
const TARGET_TYPE_SCHEMA = {
  type: "string",
  enum: ["highlight", "underline", "note"],
};
const OCCURRENCE_SCHEMA = {
  type: "integer",
  minimum: 1,
  maximum: MAX_OCCURRENCE,
};
const EXECUTE_SCHEMA = { type: "boolean" };
const DIGEST_SCHEMA = { type: "string", pattern: "^[0-9a-f]{32}$" };

export function buildAnnotatePdfInputSchema(): Json {
  const directBranch = {
    properties: { annotationKey: KEY_SCHEMA },
    required: ["annotationKey"],
    not: {
      anyOf: [
        "attachmentKey",
        "type",
        "pageIndex",
        "pageLabel",
        "text",
        "occurrence",
      ].map((field) => ({ required: [field] })),
    },
  };
  const locatorBranch = {
    properties: {
      attachmentKey: KEY_SCHEMA,
      type: TARGET_TYPE_SCHEMA,
      pageIndex: PAGE_INDEX_SCHEMA,
      pageLabel: PAGE_LABEL_SCHEMA,
      text: TEXT_SCHEMA,
      occurrence: OCCURRENCE_SCHEMA,
    },
    required: ["attachmentKey", "type", "pageIndex"],
    not: { required: ["annotationKey"] },
    allOf: [
      {
        if: {
          properties: { type: { enum: ["highlight", "underline"] } },
          required: ["type"],
        },
        then: { required: ["text"] },
      },
      {
        if: {
          properties: { type: { const: "note" } },
          required: ["type"],
        },
        then: { not: { required: ["text"] } },
      },
    ],
  };
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["update"] },
      comment: COMMENT_SCHEMA,
      color: COLOR_SCHEMA,
      annotationKey: KEY_SCHEMA,
      attachmentKey: KEY_SCHEMA,
      type: TARGET_TYPE_SCHEMA,
      pageIndex: PAGE_INDEX_SCHEMA,
      pageLabel: PAGE_LABEL_SCHEMA,
      text: TEXT_SCHEMA,
      occurrence: OCCURRENCE_SCHEMA,
      execute: EXECUTE_SCHEMA,
      expectedDigest: DIGEST_SCHEMA,
      libraryID: LIBRARY_ID_SCHEMA,
      libraryRef: LIBRARY_REF_SCHEMA,
    },
    required: ["action"],
    anyOf: [{ required: ["comment"] }, { required: ["color"] }],
    oneOf: [directBranch, locatorBranch],
    allOf: [
      {
        if: { required: ["expectedDigest"] },
        then: {
          required: ["execute"],
          properties: { execute: { const: true } },
        },
      },
    ],
  };
}

export function buildReaderOpenInputSchema(): Json {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      attachmentKey: KEY_SCHEMA,
      annotationKey: KEY_SCHEMA,
      pageIndex: PAGE_INDEX_SCHEMA,
      pageLabel: PAGE_LABEL_SCHEMA,
      libraryID: LIBRARY_ID_SCHEMA,
      libraryRef: LIBRARY_REF_SCHEMA,
    },
    oneOf: [
      {
        properties: { annotationKey: KEY_SCHEMA },
        required: ["annotationKey"],
        not: {
          anyOf: [
            { required: ["attachmentKey"] },
            { required: ["pageIndex"] },
            { required: ["pageLabel"] },
          ],
        },
      },
      {
        properties: { attachmentKey: KEY_SCHEMA },
        required: ["attachmentKey"],
        not: {
          anyOf: [
            { required: ["annotationKey"] },
            { required: ["pageIndex", "pageLabel"] },
          ],
        },
      },
    ],
  };
}

export const ANNOTATE_PDF_TOOL_DESCRIPTION =
  "Protected strict PDF annotation update (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or object access). Accepts exactly one strict object (additionalProperties false, no arrays) with action update; at least one of comment (string, 0-10000 characters, empty clears the comment, NFC normalized, no surrounding whitespace, no disallowed control characters or lone surrogates) or color (lowercase #rrggbb) is required, and comment/color must satisfy invalid_content/invalid_color rules. Target selection is exclusive: either annotationKey alone, or attachmentKey + type (highlight, underline or note) + pageIndex (0-based physical PDF page index taken from annotation position.pageIndex, 0..1000000) with exact text (required for highlight/underline, forbidden for note) and optional occurrence (1-based, 1..10000) and optional pageLabel (printed page label assertion only, never a page index). Duplicate matches on the same attachment, page, type and exact text are disambiguated by occurrence after sorting by annotationSortIndex ascending (empty last), annotationKey ascending and annotationId ascending; missing occurrence returns ambiguous_target with matchCount only, out-of-range occurrence returns occurrence_out_of_range, no match returns target_not_found with matchCount 0, and pageLabel mismatch on the selected target returns page_label_mismatch without changing occurrence counting. Annotations with missing, invalid or non-integer position.pageIndex never participate in locator matching and no coordinates, positions or text placements are guessed; only existing highlight, underline and note annotations are updated (no creation, no deletion, no type/text/position/sortIndex/pageLabel change). External annotations (annotationIsExternal true) and natively non-editable annotations are rejected with annotation_read_only. Every acquired annotation, attachment and parent object is loaded via native loadAllData(); missing or failing native APIs fail closed with native_api_unavailable or native_api_shape_unexpected. Without execute:true the call is a read-only preview (readOnly:true, executed:false, mode:preview, previewDigest as 32-character lowercase hex, wouldChange, target, before/after with commentLength/commentDigest/color only, warnings, zero native setters or saves). execute:true requires expectedDigest from a fresh preview; missing gives preview_required, changed state gives preview_stale with a safe currentDigest or causeCode. Execution calls only the changed native annotationComment/annotationColor setters and one saveTx, independently reads back a fresh native annotation, and on save failure or readback mismatch attempts native restore of the previous comment and color, reporting write_failed/readback_mismatch/recovery_failed with recovery {attempted, recovered} honestly. Responses contain only keys, ids, lengths, digests, colors, booleans and stable categories, never raw comment text or quoted annotation text; errors are -32603 stable codes without echoing input or native error text. Legacy read tools and all existing write tools are unchanged. The library-wide annotation update concept is provided by this dedicated tool rather than a separate generic update tool.";

export const READER_OPEN_TOOL_DESCRIPTION =
  "Protected strict PDF reader open action (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or object access). Classified as a write/action tool because native Zotero.Reader.open may trigger native annotation import on modified PDFs and changes reader tab UI state; it does not modify annotations, attachments, preferences or library data itself. Accepts exactly one strict object (additionalProperties false, no execute, expectedDigest or preview fields) with exactly one of annotationKey or attachmentKey. annotationKey opens and selects that annotation in its parent PDF attachment; all six annotation types are allowed and external annotations may be opened read-only; pageIndex/pageLabel are rejected with annotationKey. attachmentKey opens the PDF at its default or last position, or at pageIndex (0-based physical PDF page index, 0..1000000) or pageLabel (printed page label string assertion, never a page index); pageIndex and pageLabel are mutually exclusive. The selected library only needs to exist (read-only group libraries are allowed; editable is not required); conflicting or unknown libraries fail with conflicting_library/unknown_library. Targets must be live same-library annotations or live PDF attachments whose parent is also live, checked after native loadAllData(); stable codes include annotation_not_found, annotation_in_trash, not_an_annotation, attachment_not_found, attachment_in_trash, not_an_attachment, not_a_pdf_attachment, identity_mismatch, native_api_unavailable and native_api_shape_unexpected. Zotero.Reader/Reader.open absence returns reader_api_unavailable and native open failures return reader_open_failed without leaking native error text. The exact native call is Zotero.Reader.open(attachmentID) for the default location or Zotero.Reader.open(attachmentID, location) with exactly one of {annotationID}, {pageIndex} or {pageLabel}; no private reader fields or extra options are used. Success returns success:true, executed:true, mode:executed, action:open, libraryID, attachmentKey, attachmentId, annotationKey/annotationId or null, location {kind, pageIndex, pageLabel, annotationKey} and nativeResult reader (object), existingTabSelected (undefined) or unknown (other), never titles, paths, quotes or comments; UI state is not claimed to be verified.";
