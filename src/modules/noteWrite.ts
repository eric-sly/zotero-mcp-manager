/**
 * Protected note write tools: note_write and note_write_batch (M08).
 *
 * Strict, offline, preview-gated note operations that use only native Zotero
 * item/collection APIs. Native HTML is stored verbatim; markdown input is
 * converted by a deterministic, fully escaping converter. requestId-based
 * idempotency is kept in process memory only and is shared by both tools.
 * No direct database access, explicit database transactions, dynamic code
 * evaluation or network access exist in this module.
 */

type Json = Record<string, any>;

export type NoteWriteAction = "create" | "update" | "append";
export type NoteWriteContentFormat = "html" | "markdown";

export interface ParsedNoteWriteItem {
  tool: "note_write" | "note_write_batch";
  action: NoteWriteAction;
  requestId: string;
  requestIdHash: string;
  contentFormat: NoteWriteContentFormat;
  content: string;
  /** Converted HTML fragment or verbatim HTML from content. */
  html: string;
  htmlDigest: string;
  htmlLength: number;
  parentKey?: string;
  collectionKeys?: string[];
  noteKey?: string;
}

export interface ParsedNoteWriteRequest extends ParsedNoteWriteItem {
  libraryID?: number;
  libraryRef?: string;
  execute: boolean;
  expectedDigest?: string;
}

export interface ParsedNoteWriteBatchRequest {
  items: ParsedNoteWriteItem[];
  libraryID?: number;
  libraryRef?: string;
  execute: boolean;
  expectedDigest?: string;
  totalContentChars: number;
}

export interface NoteWriteErrorDetails {
  [key: string]: any;
}

export class NoteWriteError extends Error {
  readonly code: string;
  readonly details: NoteWriteErrorDetails;

  constructor(code: string, message: string, details: NoteWriteErrorDetails = {}) {
    super(message);
    this.name = "NoteWriteError";
    this.code = code;
    this.details = details;
  }
}

export function isNoteWriteError(error: unknown): error is NoteWriteError {
  return error instanceof NoteWriteError;
}

function fail(
  code: string,
  message: string,
  details: NoteWriteErrorDetails = {},
): never {
  throw new NoteWriteError(code, message, details);
}

export const MAX_KEY_LENGTH = 128;
export const MAX_CONTENT_LENGTH = 500000;
export const MAX_TOTAL_CONTENT_LENGTH = 2000000;
export const MAX_FINAL_HTML_LENGTH = 1000000;
export const MAX_COLLECTIONS = 10;
export const MAX_BATCH_ITEMS = 50;
export const MAX_IDEMPOTENCY_RECORDS = 256;

const ACTIONS: NoteWriteAction[] = ["create", "update", "append"];
const FORMATS: NoteWriteContentFormat[] = ["html", "markdown"];
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const KEY_CONTROL = /[\u0000-\u001f\u007f]/;
const CONTENT_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const HTML_TAG_PATTERN = /<[A-Za-z][^<>]*>/;
const LIBRARY_REF_KEYS = ["libraryID", "libraryRef"] as const;
const EXEC_KEYS = ["execute", "expectedDigest"] as const;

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

function parseExecuteFields(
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

function requireExecuteGate(req: {
  execute: boolean;
  expectedDigest?: string;
}): void {
  if (req.execute && req.expectedDigest === undefined) {
    fail("preview_required", "execute requires expectedDigest from a fresh preview");
  }
}

// ---------------------------------------------------------------------------
// Deterministic markdown converter (no passthrough HTML)
// ---------------------------------------------------------------------------

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeHtmlAttribute(text: string): string {
  return escapeHtmlText(text);
}

function isSafeLinkUrl(url: string): boolean {
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return false;
  if (/[\u0000-\u0020\u007f]/.test(url)) return false;
  return url.length > 0;
}

function renderInline(raw: string, allowLinks: boolean): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "`") {
      const close = raw.indexOf("`", i + 1);
      if (close > i + 1) {
        out += "<code>" + escapeHtmlText(raw.slice(i + 1, close)) + "</code>";
        i = close + 1;
        continue;
      }
    }
    if (allowLinks && ch === "[") {
      const rest = raw.slice(i);
      const m = /^\[([^\]\n]+)\]\(([^()\s\n]+)\)/.exec(rest);
      if (m) {
        if (isSafeLinkUrl(m[2])) {
          out +=
            '<a href="' +
            escapeHtmlAttribute(m[2]) +
            '">' +
            escapeHtmlText(m[1]) +
            "</a>";
        } else {
          out += escapeHtmlText(m[0]);
        }
        i += m[0].length;
        continue;
      }
    }
    if (ch === "*") {
      if (raw.startsWith("***", i)) {
        const close = raw.indexOf("***", i + 3);
        if (close > i + 3) {
          out +=
            "<strong><em>" +
            renderInline(raw.slice(i + 3, close), false) +
            "</em></strong>";
          i = close + 3;
          continue;
        }
      }
      if (raw.startsWith("**", i)) {
        const close = raw.indexOf("**", i + 2);
        if (close > i + 2) {
          out +=
            "<strong>" +
            renderInline(raw.slice(i + 2, close), false) +
            "</strong>";
          i = close + 2;
          continue;
        }
      }
      const close = raw.indexOf("*", i + 1);
      if (close > i + 1) {
        out +=
          "<em>" + renderInline(raw.slice(i + 1, close), false) + "</em>";
        i = close + 1;
        continue;
      }
    }
    out += escapeHtmlText(ch);
    i++;
  }
  return out;
}

export function markdownToNoteHtmlStrict(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let i = 0;
  const isBlank = (line: string) => line.trim() === "";
  const isFence = (line: string) => /^\s*```/.test(line);
  const isHeading = (line: string) => /^#{1,6}\s+/.test(line);
  const isHr = (line: string) => /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line);
  const isQuote = (line: string) => /^\s*>/.test(line);
  const isUl = (line: string) => /^\s*[-*+]\s+/.test(line);
  const isOl = (line: string) => /^\s*\d+\.\s+/.test(line);
  const isBlockStart = (line: string) =>
    isFence(line) ||
    isHeading(line) ||
    isHr(line) ||
    isQuote(line) ||
    isUl(line) ||
    isOl(line);

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    if (isFence(line)) {
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        "<pre><code>" + escapeHtmlText(codeLines.join("\n")) + "</code></pre>",
      );
      continue;
    }
    if (isHeading(line)) {
      const m = /^(#{1,6})\s+(.*?)\s*$/.exec(line.trim());
      if (m) {
        const level = m[1].length;
        blocks.push("<h" + level + ">" + renderInline(m[2], true) + "</h" + level + ">");
      }
      i++;
      continue;
    }
    if (isHr(line)) {
      blocks.push("<hr/>");
      i++;
      continue;
    }
    if (isQuote(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && isQuote(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, "").trim());
        i++;
      }
      blocks.push(
        "<blockquote><p>" +
          quoteLines.map((q) => renderInline(q, true)).join("<br/>") +
          "</p></blockquote>",
      );
      continue;
    }
    if (isUl(line)) {
      const items: string[] = [];
      while (i < lines.length && isUl(lines[i])) {
        items.push(
          "<li>" +
            renderInline(lines[i].replace(/^\s*[-*+]\s+/, "").trim(), true) +
            "</li>",
        );
        i++;
      }
      blocks.push("<ul>" + items.join("") + "</ul>");
      continue;
    }
    if (isOl(line)) {
      const items: string[] = [];
      while (i < lines.length && isOl(lines[i])) {
        items.push(
          "<li>" +
            renderInline(lines[i].replace(/^\s*\d+\.\s+/, "").trim(), true) +
            "</li>",
        );
        i++;
      }
      blocks.push("<ol>" + items.join("") + "</ol>");
      continue;
    }
    const paragraphLines: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && !isBlockStart(lines[i])) {
      paragraphLines.push(lines[i].trim());
      i++;
    }
    if (paragraphLines.length) {
      blocks.push(
        "<p>" +
          paragraphLines.map((p) => renderInline(p, true)).join("<br/>") +
          "</p>",
      );
    } else {
      // Defensive progress for any unexpected line shape.
      blocks.push("<p>" + renderInline(line.trim(), true) + "</p>");
      i++;
    }
  }
  return blocks.join("\n");
}

// ---------------------------------------------------------------------------
// Hashing, canonical formatting and embedded resource scanning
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

function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0,
);

function md5HexString(input: string): string {
  const bytes = utf8Bytes(input);
  const len = bytes.length;
  const bitLen = len * 8;
  const paddedLen = (((len + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLen);
  buffer.set(bytes);
  buffer[len] = 0x80;
  const low = bitLen % 0x100000000;
  const high = Math.floor(bitLen / 0x100000000);
  buffer[paddedLen - 8] = low & 0xff;
  buffer[paddedLen - 7] = (low >>> 8) & 0xff;
  buffer[paddedLen - 6] = (low >>> 16) & 0xff;
  buffer[paddedLen - 5] = (low >>> 24) & 0xff;
  buffer[paddedLen - 4] = high & 0xff;
  buffer[paddedLen - 3] = (high >>> 8) & 0xff;
  buffer[paddedLen - 2] = (high >>> 16) & 0xff;
  buffer[paddedLen - 1] = (high >>> 24) & 0xff;
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      words[i] =
        (buffer[j] |
          (buffer[j + 1] << 8) |
          (buffer[j + 2] << 16) |
          (buffer[j + 3] << 24)) >>> 0;
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + words[g]) >>> 0;
      const rotated =
        ((sum << MD5_SHIFTS[i]) | (sum >>> (32 - MD5_SHIFTS[i]))) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const hex = (value: number) =>
    [0, 8, 16, 24]
      .map((shift) => ((value >>> shift) & 0xff).toString(16).padStart(2, "0"))
      .join("");
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

function digestText(text: string): string {
  return md5HexString(text);
}

function buildDigest(payload: any): string {
  return cyrb128Text(canonicalString(payload));
}

function scanAttachmentKeys(html: string): {
  present: boolean;
  values: string[];
} {
  const re =
    /\bdata-attachment-key\b(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;
  const values: string[] = [];
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    found = true;
    const value = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : "";
    values.push(value);
  }
  return { present: found, values };
}

// ---------------------------------------------------------------------------
// Parsing and structural validation
// ---------------------------------------------------------------------------

function parseContent(
  raw: unknown,
  format: NoteWriteContentFormat,
  batchUniformCode: boolean,
): { html: string } {
  if (typeof raw !== "string") {
    fail("invalid_request", "content must be a string");
  }
  const contentError = batchUniformCode ? "invalid_request" : "invalid_content";
  if (
    raw.length < 1 ||
    raw.length > MAX_CONTENT_LENGTH ||
    raw.trim().length === 0 ||
    CONTENT_CONTROL.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    fail(
      contentError,
      "content must be a non-empty bounded string without control characters or lone surrogates",
    );
  }
  if (format === "html") {
    if (raw !== raw.trim() || !HTML_TAG_PATTERN.test(raw)) {
      fail(
        contentError,
        "html content must be trimmed and contain at least one html tag",
      );
    }
    if (NATIVE_NOTE_WRAPPER_PATTERN.test(raw)) {
      fail(
        contentError,
        "html content must be note body html without the native zotero-note outer wrapper",
      );
    }
    return { html: raw };
  }
  const html = markdownToNoteHtmlStrict(raw);
  if (!html) {
    fail(contentError, "markdown content could not be converted");
  }
  return { html };
}

function parseItemRequest(
  input: unknown,
  options: { tool: "note_write" | "note_write_batch"; batch: boolean },
): ParsedNoteWriteItem {
  if (Array.isArray(input) || !isPlainObject(input)) {
    fail("invalid_request", "note write request must be a single strict object");
  }
  const actionRaw = input.action;
  if (
    typeof actionRaw !== "string" ||
    !ACTIONS.includes(actionRaw as NoteWriteAction)
  ) {
    fail("invalid_request", "action must be create, update or append");
  }
  const action = actionRaw as NoteWriteAction;
  const allowed = new Set<string>([
    "action",
    "requestId",
    "contentFormat",
    "content",
  ]);
  if (!options.batch) {
    for (const key of [...EXEC_KEYS, ...LIBRARY_REF_KEYS]) allowed.add(key);
  }
  if (action === "create") {
    allowed.add("parentKey");
    allowed.add("collectionKeys");
  } else {
    allowed.add("noteKey");
  }
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail(
        "invalid_request",
        "note write request contains an unsupported property for this action",
      );
    }
  }
  if (
    typeof input.requestId !== "string" ||
    !REQUEST_ID_PATTERN.test(input.requestId)
  ) {
    fail(
      "invalid_request",
      "requestId must be 8-128 characters matching the bounded id pattern",
    );
  }
  if (
    typeof input.contentFormat !== "string" ||
    !FORMATS.includes(input.contentFormat as NoteWriteContentFormat)
  ) {
    fail("invalid_request", "contentFormat must be html or markdown");
  }
  const contentFormat = input.contentFormat as NoteWriteContentFormat;
  if (!hasOwn(input, "content")) {
    fail("invalid_request", "content is required");
  }
  const parsedContent = parseContent(input.content, contentFormat, options.batch);
  const item: ParsedNoteWriteItem = {
    tool: options.tool,
    action,
    requestId: input.requestId,
    requestIdHash: digestText(input.requestId),
    contentFormat,
    content: input.content as string,
    html: parsedContent.html,
    htmlDigest: digestText(parsedContent.html),
    htmlLength: parsedContent.html.length,
  };
  if (action === "create") {
    if (hasOwn(input, "noteKey")) {
      fail("invalid_request", "noteKey is not valid for create");
    }
    if (hasOwn(input, "parentKey")) {
      item.parentKey = parseKeyValue(input.parentKey, "parentKey");
    }
    if (hasOwn(input, "collectionKeys")) {
      if (!Array.isArray(input.collectionKeys)) {
        fail("invalid_request", "collectionKeys must be an array of keys");
      }
      const raw = input.collectionKeys as unknown[];
      if (raw.length < 1 || raw.length > MAX_COLLECTIONS) {
        fail("invalid_request", "collectionKeys must contain between 1 and 10 keys");
      }
      item.collectionKeys = raw.map((key) => parseKeyValue(key, "collectionKeys"));
    }
  } else {
    if (!hasOwn(input, "noteKey")) {
      fail("invalid_request", "noteKey is required for update and append");
    }
    item.noteKey = parseKeyValue(input.noteKey, "noteKey");
  }
  return item;
}

export function parseNoteWriteRequest(input: unknown): ParsedNoteWriteRequest {
  const base = parseItemRequest(input, { tool: "note_write", batch: false });
  const obj = input as Json;
  const req: ParsedNoteWriteRequest = { ...base, execute: false };
  parseExecuteFields(obj, req);
  parseLibraryFields(obj, req);
  return req;
}

export function parseNoteWriteBatchRequest(
  input: unknown,
): ParsedNoteWriteBatchRequest {
  if (Array.isArray(input) || !isPlainObject(input)) {
    fail("invalid_request", "note_write_batch request must be a single strict object");
  }
  const allowed = new Set([
    "items",
    ...EXEC_KEYS,
    ...LIBRARY_REF_KEYS,
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail("invalid_request", "note_write_batch request contains an unsupported property");
    }
  }
  if (!hasOwn(input, "items") || !Array.isArray(input.items)) {
    fail("invalid_request", "items must be an array of 1 to 50 requests");
  }
  if (input.items.length < 1 || input.items.length > MAX_BATCH_ITEMS) {
    fail("invalid_request", "items must contain between 1 and 50 requests");
  }
  const req: ParsedNoteWriteBatchRequest = {
    items: [],
    execute: false,
    totalContentChars: 0,
  };
  parseExecuteFields(input, req);
  parseLibraryFields(input, req);
  const seenRequestIds = new Set<string>();
  const seenHashes = new Set<string>();
  const items: ParsedNoteWriteItem[] = [];
  let total = 0;
  for (const raw of input.items as unknown[]) {
    const item = parseItemRequest(raw, { tool: "note_write_batch", batch: true });
    if (seenRequestIds.has(item.requestId) || seenHashes.has(item.requestIdHash)) {
      fail("duplicate_request_id", "items must not contain duplicate requestId values");
    }
    seenRequestIds.add(item.requestId);
    seenHashes.add(item.requestIdHash);
    total += item.content.length;
    if (total > MAX_TOTAL_CONTENT_LENGTH) {
      fail("content_too_large", "batch content exceeds the total character limit");
    }
    items.push(item);
  }
  req.items = items;
  req.totalContentChars = total;
  return req;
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
    fail("native_api_unavailable", "Zotero note API is unavailable");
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
    fail("native_api_unavailable", "Required native note API is unavailable");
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
    fail("native_api_unavailable", "Required native note API is unavailable");
  }
  return value;
}

// Native Zotero Item._saveNote/Items._loadNotes handle the DB outer note
// wrapper internally: setNote()/getNote() operate on the inner note body html.
// Input matching this exact outer wrapper regex cannot round-trip through the
// native load stripping, so parseContent rejects it as invalid_content. The
// inner html is never parsed, reserialized, escaped or normalized here.
const NATIVE_NOTE_WRAPPER_PATTERN = /^<div class="zotero-note znv[0-9]+">[\s\S]*<\/div>$/;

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

function checkCommonApi(z: any): void {
  const items = requireObject(z, "Items");
  for (const method of [
    "getByLibraryAndKeyAsync",
    "getAsync",
    "unload",
    "registerObject",
  ]) {
    requireFunction(items, method);
  }
  const collections = requireObject(z, "Collections");
  if (
    typeof collections.getByLibraryAndKeyAsync !== "function" &&
    typeof collections.getByLibraryAndKey !== "function"
  ) {
    fail("native_api_unavailable", "Required native collection API is unavailable");
  }
  const libraries = requireObject(z, "Libraries");
  requireFunction(libraries, "get");
  const userRead = safeGet(libraries, "userLibraryID");
  if (!userRead.ok || positiveSafeInteger(userRead.value) === null) {
    fail("native_api_unavailable", "Zotero user library is unavailable");
  }
  checkItemLoadApi(z);
}

function checkEraseCapability(z: any): void {
  let ok = false;
  try {
    if (typeof z.Items?.erase === "function") ok = true;
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const proto = z.Item?.prototype;
      if (
        proto &&
        (typeof proto.eraseTx === "function" || typeof proto.erase === "function")
      ) {
        ok = true;
      }
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    fail("native_api_unavailable", "Native note removal API is unavailable for recovery");
  }
}

interface LibraryContext {
  libraryID: number;
}

function resolveLibraryContext(
  z: any,
  req: { libraryID?: number; libraryRef?: string },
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
  const editableRead = safeGet(library, "editable");
  if (
    !editableRead.ok ||
    typeof editableRead.value !== "boolean"
  ) {
    fail("library_permission_unknown", "Library permissions could not be determined");
  }
  if (editableRead.value !== true) {
    fail("library_not_editable", "Selected library is not editable");
  }
  return { libraryID: resolved };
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

// Native Zotero objects returned by getAsync / getByLibraryAndKeyAsync (and
// other lookups) may be identified with only primaryData loaded; reading note
// content, collections, child attachments, deletion state and other data
// types then throws UnloadedDataException. Load every acquired object through
// native loadAllData() and fail closed without leaking native error text.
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
    fail("native_api_unavailable", "Required native item type API is unavailable");
  }
  let value: unknown;
  try {
    value = fn.call(item);
  } catch {
    fail("native_api_shape_unexpected", "Item type could not be determined");
  }
  if (typeof value !== "boolean") {
    fail("native_api_shape_unexpected", "Item type could not be determined");
  }
  return value;
}

function readDeleted(item: any): boolean {
  const read = safeGet(item, "deleted");
  if (!read.ok || typeof read.value !== "boolean") {
    fail("native_api_shape_unexpected", "Item deletion state could not be determined");
  }
  return read.value;
}

function readLinkMode(item: any): number {
  const read = safeGet(item, "attachmentLinkMode");
  if (
    !read.ok ||
    typeof read.value !== "number" ||
    !Number.isInteger(read.value) ||
    read.value < 0 ||
    read.value > 4
  ) {
    fail("native_api_shape_unexpected", "Attachment link mode could not be determined");
  }
  return read.value;
}

function normalizeParentID(value: any): number | null {
  if (value === null || value === undefined || value === false || value === 0) {
    return null;
  }
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  ) {
    return value;
  }
  fail("native_api_shape_unexpected", "Parent item identity could not be determined");
}

function normalizeParentKey(value: any): string | null {
  if (value === null || value === undefined || value === false || value === "") {
    return null;
  }
  if (typeof value === "string" && value.length > 0) return value;
  fail("native_api_shape_unexpected", "Parent item key could not be determined");
}

function readParentRefs(item: any): {
  parentID: number | null;
  parentKey: string | null;
} {
  const pid = safeGet(item, "parentItemID");
  const pkey = safeGet(item, "parentKey");
  if (!pid.ok || !pkey.ok) {
    fail("native_api_shape_unexpected", "Parent reference could not be read");
  }
  return {
    parentID: normalizeParentID(pid.value),
    parentKey: normalizeParentKey(pkey.value),
  };
}

function getNoteText(note: any): string {
  let fn: any;
  try {
    fn = note?.getNote;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Required native note content API is unavailable");
  }
  let value: unknown;
  try {
    value = fn.call(note);
  } catch {
    fail("native_api_shape_unexpected", "Note content could not be read");
  }
  if (typeof value !== "string") {
    fail("native_api_shape_unexpected", "Note content had an unexpected shape");
  }
  return value;
}

function readActiveCollectionIds(note: any): number[] {
  let fn: any;
  try {
    fn = note?.getCollections;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Required native collection membership API is unavailable");
  }
  let value: unknown;
  try {
    value = fn.call(note);
  } catch {
    fail("native_api_shape_unexpected", "Note collection membership could not be read");
  }
  if (!Array.isArray(value)) {
    fail("native_api_shape_unexpected", "Note collection membership had an unexpected shape");
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const raw of value) {
    const id = positiveSafeInteger(raw);
    if (id === null || seen.has(id)) {
      fail("native_api_shape_unexpected", "Note collection membership had an unexpected shape");
    }
    seen.add(id);
    ids.push(id);
  }
  ids.sort((a, b) => a - b);
  return ids;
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

async function readFreshItem(z: any, id: number): Promise<any | null> {
  const items = requireObject(z, "Items");
  for (const method of ["unload", "registerObject", "getAsync"]) {
    requireFunction(items, method);
  }
  try {
    items.unload(id);
  } catch {
    fail("native_api_shape_unexpected", "Fresh note read-back failed");
  }
  let fresh: any;
  try {
    fresh = await items.getAsync(id, { noCache: true });
  } catch {
    fail("native_api_shape_unexpected", "Fresh note read-back failed");
  }
  if (!fresh || typeof fresh !== "object") return null;
  try {
    items.registerObject(fresh);
  } catch {
    fail("native_api_shape_unexpected", "Fresh note read-back failed");
  }
  await requireLoadedItem(fresh);
  return fresh;
}

async function acquireParent(
  z: any,
  libraryID: number,
  key: string,
): Promise<{ item: any; id: number; key: string }> {
  const found = await lookupItemByKey(z, libraryID, key, "parent_not_found");
  const isRegular = readFlag(found.item, "isRegularItem");
  if (!isRegular) {
    fail("parent_not_regular", "Parent item is not a regular item");
  }
  if (readDeleted(found.item) === true) {
    fail("parent_in_trash", "Parent item is in the trash");
  }
  return found;
}

async function lookupCollectionByKey(
  z: any,
  libraryID: number,
  key: string,
): Promise<{ id: number; key: string; deleted: boolean }> {
  const collections = requireObject(z, "Collections");
  let raw: any;
  try {
    if (typeof collections.getByLibraryAndKeyAsync === "function") {
      raw = await collections.getByLibraryAndKeyAsync(libraryID, key);
    } else if (typeof collections.getByLibraryAndKey === "function") {
      raw = collections.getByLibraryAndKey(libraryID, key);
    } else {
      fail("native_api_unavailable", "Required native collection API is unavailable");
    }
  } catch (error) {
    if (isNoteWriteError(error)) throw error;
    fail("native_api_shape_unexpected", "Collection lookup failed");
  }
  if (!raw) {
    fail("collection_not_found", "Collection was not found in the selected library");
  }
  const idRead = safeGet(raw, "id");
  const keyRead = safeGet(raw, "key");
  const libRead = safeGet(raw, "libraryID");
  if (!idRead.ok || !keyRead.ok || !libRead.ok) {
    fail("native_api_shape_unexpected", "Collection lookup returned an unexpected shape");
  }
  const id = positiveSafeInteger(idRead.value);
  if (
    id === null ||
    typeof keyRead.value !== "string" ||
    keyRead.value !== key ||
    libRead.value !== libraryID
  ) {
    fail("identity_mismatch", "Collection lookup returned a mismatched identity");
  }
  await requireLoadedItem(raw);
  const idAfter = safeGet(raw, "id");
  const keyAfter = safeGet(raw, "key");
  const libAfter = safeGet(raw, "libraryID");
  if (
    !idAfter.ok ||
    !keyAfter.ok ||
    !libAfter.ok ||
    positiveSafeInteger(idAfter.value) !== id ||
    keyAfter.value !== key ||
    libAfter.value !== libraryID
  ) {
    fail("native_api_shape_unexpected", "Collection identity changed while loading collection data");
  }
  const deletedRead = safeGet(raw, "deleted");
  if (!deletedRead.ok || typeof deletedRead.value !== "boolean") {
    fail("native_api_shape_unexpected", "Collection deletion state could not be determined");
  }
  if (deletedRead.value === true) {
    fail("collection_in_trash", "Collection is in the trash");
  }
  return { id, key: keyRead.value, deleted: false };
}

interface EmbeddedImageInfo {
  key: string;
  id: number;
  linkMode: number;
}

async function listEmbeddedImages(
  z: any,
  note: any,
  noteId: number,
  noteKey: string,
  libraryID: number,
): Promise<EmbeddedImageInfo[]> {
  let fn: any;
  try {
    fn = note?.getAttachments;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Native note attachment list API is unavailable");
  }
  let ids: unknown;
  try {
    ids = fn.call(note);
  } catch {
    fail("native_api_shape_unexpected", "Note attachment list could not be read");
  }
  if (!Array.isArray(ids)) {
    fail("native_api_shape_unexpected", "Note attachment list had an unexpected shape");
  }
  const items = requireObject(z, "Items");
  requireFunction(items, "getAsync");
  const result: EmbeddedImageInfo[] = [];
  const seen = new Set<number>();
  for (const rawId of ids) {
    const id = positiveSafeInteger(rawId);
    if (id === null || seen.has(id)) {
      fail("native_api_shape_unexpected", "Note attachment list had an unexpected shape");
    }
    seen.add(id);
    let child: any;
    try {
      child = await items.getAsync(id);
    } catch {
      fail("native_api_shape_unexpected", "Note attachment could not be read");
    }
    if (!child || typeof child !== "object") {
      fail("native_api_shape_unexpected", "Note attachment could not be read");
    }
    await requireLoadedItem(child);
    let childIdentity: { id: number; key: string };
    try {
      childIdentity = readIdentity(child, libraryID);
    } catch {
      fail("native_api_shape_unexpected", "Note attachment identity is invalid");
    }
    if (childIdentity.id !== id) {
      fail("native_api_shape_unexpected", "Note attachment identity is invalid");
    }
    if (!readFlag(child, "isAttachment")) {
      fail("native_api_shape_unexpected", "Note attachment relation is invalid");
    }
    const linkMode = readLinkMode(child);
    const deleted = readDeleted(child);
    if (deleted === true) continue;
    if (linkMode !== 4) continue;
    const refs = readParentRefs(child);
    if (refs.parentID !== noteId) {
      fail("native_api_shape_unexpected", "Note attachment relation is invalid");
    }
    if (refs.parentKey !== null && refs.parentKey !== noteKey) {
      fail("native_api_shape_unexpected", "Note attachment relation is invalid");
    }
    result.push({ key: childIdentity.key, id, linkMode });
  }
  result.sort((a, b) => a.id - b.id);
  return result;
}

interface NoteState {
  item: any;
  id: number;
  key: string;
  parentId: number | null;
  parentKey: string | null;
  collectionIds: number[];
  collectionCount: number;
  embedded: EmbeddedImageInfo[];
  html: string;
}

async function acquireNoteState(
  z: any,
  libraryID: number,
  key: string,
  fresh: boolean,
): Promise<NoteState> {
  const found = await lookupItemByKey(z, libraryID, key, "note_not_found");
  let item = found.item;
  let id = found.id;
  if (fresh) {
    const freshItem = await readFreshItem(z, id);
    if (!freshItem) {
      fail("note_not_found", "Note was not found in the selected library");
    }
    const freshIdentity = readIdentity(freshItem, libraryID);
    if (freshIdentity.key !== key) {
      fail("identity_mismatch", "Note lookup returned a mismatched identity");
    }
    id = freshIdentity.id;
    item = freshItem;
  }
  if (!readFlag(item, "isNote")) {
    fail("not_a_note", "Selected item is not a note");
  }
  if (readDeleted(item) === true) {
    fail("note_in_trash", "Note is in the trash");
  }
  const html = getNoteText(item);
  const refs = readParentRefs(item);
  const collectionIds = readActiveCollectionIds(item);
  const embedded = await listEmbeddedImages(z, item, id, key, libraryID);
  return {
    item,
    id,
    key,
    parentId: refs.parentID,
    parentKey: refs.parentKey,
    collectionIds,
    collectionCount: collectionIds.length,
    embedded,
    html,
  };
}

function embeddedKeySet(list: EmbeddedImageInfo[]): Set<string> {
  return new Set(list.map((entry) => entry.key));
}

function validateEmbeddedKeys(
  scans: Array<{ present: boolean; values: string[] }>,
  allowed: Set<string>,
): void {
  for (const scan of scans) {
    if (!scan.present) continue;
    for (const value of scan.values) {
      if (!value || !allowed.has(value)) {
        fail(
          "embedded_resource_invalid",
          "data-attachment-key must reference an existing embedded image child attachment of this note",
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Idempotency records and fingerprints
// ---------------------------------------------------------------------------

interface IdempotencyRecord {
  requestIdHash: string;
  fingerprint: string;
  tool: string;
  action: NoteWriteAction;
  libraryID: number;
  status: "applied" | "unchanged";
  noteKey: string;
  noteId: number;
  noteType?: "standalone" | "child";
  parentKey?: string | null;
  parentId?: number | null;
  collectionKeys?: string[];
  collectionIds?: number[];
  embeddedKeys?: string[];
  contentFormat: NoteWriteContentFormat;
  postHtmlDigest: string;
  postHtmlLength: number;
  seq: number;
  createdAt: string;
}

function sortedKeys(keys: string[] | undefined): string[] {
  return keys ? [...keys].sort(sortUTF16) : [];
}

function requestFingerprint(
  item: ParsedNoteWriteItem,
  libraryID: number,
): string {
  return buildDigest({
    v: 1,
    tool: item.tool,
    libraryID,
    action: item.action,
    requestId: item.requestId,
    target: {
      noteKey: item.noteKey ?? null,
      parentKey: item.parentKey ?? null,
      collectionKeys: sortedKeys(item.collectionKeys),
    },
    contentFormat: item.contentFormat,
    htmlDigest: item.htmlDigest,
    htmlLength: item.htmlLength,
  });
}

function insertRecord(
  records: Map<string, IdempotencyRecord>,
  record: IdempotencyRecord,
): void {
  if (records.has(record.requestIdHash)) {
    records.delete(record.requestIdHash);
  }
  while (records.size >= MAX_IDEMPOTENCY_RECORDS) {
    const oldest = records.keys().next().value;
    if (oldest === undefined) break;
    records.delete(oldest);
  }
  records.set(record.requestIdHash, record);
}

interface RecordVerification {
  matched: boolean;
  note: any | null;
  noteId: number | null;
  noteKey: string | null;
}

async function verifyRecordPostState(
  z: any,
  record: IdempotencyRecord,
  latest: boolean,
): Promise<RecordVerification> {
  let fresh: any;
  try {
    fresh = await readFreshItem(z, record.noteId);
  } catch (error) {
    if (!latest) throw error;
    return { matched: false, note: null, noteId: null, noteKey: null };
  }
  if (!fresh) return { matched: false, note: null, noteId: null, noteKey: null };
  if (!itemIdentityEquals(fresh, record.noteId, record.noteKey, record.libraryID)) {
    return { matched: false, note: null, noteId: null, noteKey: null };
  }
  if (!readFlag(fresh, "isNote") || readDeleted(fresh) !== false) {
    return { matched: false, note: null, noteId: null, noteKey: null };
  }
  const html = getNoteText(fresh);
  if (
    digestText(html) !== record.postHtmlDigest ||
    html.length !== record.postHtmlLength
  ) {
    return { matched: false, note: null, noteId: null, noteKey: null };
  }
  if (record.action === "create") {
    const refs = readParentRefs(fresh);
    if (record.noteType === "child") {
      if (
        refs.parentID !== record.parentId ||
        refs.parentKey !== record.parentKey
      ) {
        return { matched: false, note: null, noteId: null, noteKey: null };
      }
    } else if (refs.parentID !== null || refs.parentKey !== null) {
      return { matched: false, note: null, noteId: null, noteKey: null };
    }
    const collectionIds = readActiveCollectionIds(fresh);
    const expectedIds = [...(record.collectionIds || [])].sort((a, b) => a - b);
    if (JSON.stringify(collectionIds) !== JSON.stringify(expectedIds)) {
      return { matched: false, note: null, noteId: null, noteKey: null };
    }
    const embedded = await listEmbeddedImages(
      z,
      fresh,
      record.noteId,
      record.noteKey,
      record.libraryID,
    );
    const embeddedKeys = embedded.map((e) => e.key).sort(sortUTF16);
    const expectedEmbedded = [...(record.embeddedKeys || [])].sort(sortUTF16);
    if (JSON.stringify(embeddedKeys) !== JSON.stringify(expectedEmbedded)) {
      return { matched: false, note: null, noteId: null, noteKey: null };
    }
  }
  return {
    matched: true,
    note: fresh,
    noteId: record.noteId,
    noteKey: record.noteKey,
  };
}

// ---------------------------------------------------------------------------
// Plan building
// ---------------------------------------------------------------------------

interface ItemPlan {
  tool: "note_write" | "note_write_batch";
  action: NoteWriteAction;
  libraryID: number;
  requestIdHash: string;
  fingerprint: string;
  contentFormat: NoteWriteContentFormat;
  parsed: ParsedNoteWriteItem;
  alreadyApplied: boolean;
  wouldChange: boolean;
  previewDigest: string;
  planned: Json;
  warnings: string[];
  safeCounts: Json;
  record?: IdempotencyRecord;
  // create-specific
  noteType?: "standalone" | "child";
  parent?: { item: any; id: number; key: string } | null;
  collections?: Array<{ id: number; key: string }>;
  html?: string;
  htmlDigest?: string;
  htmlLength?: number;
  // update/append-specific
  note?: NoteState;
  currentHtml?: string;
  nextHtml?: string;
  nextHtmlDigest?: string;
  nextHtmlLength?: number;
  chunkHtmlDigest?: string;
  chunkHtmlLength?: number;
  before?: { htmlLength: number; htmlDigest: string };
  append?: { htmlLength: number; htmlDigest: string };
  embeddedKeys?: string[];
}

function staleDetails(plan: ItemPlan): Json {
  return {
    currentDigest: plan.previewDigest,
    wouldChange: plan.wouldChange,
    alreadyApplied: plan.alreadyApplied,
    editable: true,
    ...plan.safeCounts,
  };
}

function previewResponse(plan: ItemPlan): Json {
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    action: plan.action,
    libraryID: plan.libraryID,
    requestIdHash: plan.requestIdHash,
    previewDigest: plan.previewDigest,
    wouldChange: plan.wouldChange,
    alreadyApplied: plan.alreadyApplied,
    editable: true,
    warnings: plan.warnings,
    planned: plan.planned,
  };
}

function bodyDigest(html: string): string {
  return digestText(html);
}

function makeAlreadyAppliedPlan(
  z: any,
  ctx: LibraryContext,
  item: ParsedNoteWriteItem,
  record: IdempotencyRecord,
): Promise<ItemPlan> {
  const stateNote = {
    noteKey: record.noteKey,
    noteId: record.noteId,
    parentKey: record.parentKey ?? null,
    parentId: record.parentId ?? null,
    collectionKeys: record.collectionKeys ?? [],
    collectionIds: record.collectionIds ?? [],
    embeddedKeys: record.embeddedKeys ?? [],
  };
  const digestPayload = {
    v: 1,
    tool: item.tool,
    action: item.action,
    libraryID: ctx.libraryID,
    requestIdHash: item.requestIdHash,
    contentFormat: item.contentFormat,
    wouldChange: false,
    alreadyApplied: true,
    planned: { alreadyApplied: true },
    record: {
      ...stateNote,
      postHtmlDigest: record.postHtmlDigest,
      postHtmlLength: record.postHtmlLength,
      status: record.status,
    },
  };
  return Promise.resolve({
    tool: item.tool,
    action: item.action,
    libraryID: ctx.libraryID,
    requestIdHash: item.requestIdHash,
    fingerprint: record.fingerprint,
    contentFormat: item.contentFormat,
    parsed: item,
    alreadyApplied: true,
    wouldChange: false,
    previewDigest: buildDigest(digestPayload),
    planned: { alreadyApplied: true },
    warnings: [],
    safeCounts: {
      noteId: record.noteId,
      htmlLength: record.postHtmlLength,
      collectionCount: (record.collectionIds || []).length,
      embeddedImageAttachmentCount: (record.embeddedKeys || []).length,
    },
    record,
  });
}

async function buildCreatePlan(
  z: any,
  ctx: LibraryContext,
  item: ParsedNoteWriteItem,
): Promise<ItemPlan> {
  const libraryID = ctx.libraryID;
  if (item.parentKey !== undefined && item.collectionKeys && item.collectionKeys.length > 0) {
    fail(
      "collection_not_allowed_for_child_note",
      "collectionKeys is only allowed for standalone notes",
    );
  }
  if (item.collectionKeys) {
    const seen = new Set<string>();
    for (const key of item.collectionKeys) {
      if (seen.has(key)) {
        fail("duplicate_collection", "collectionKeys must not contain duplicate keys");
      }
      seen.add(key);
    }
  }
  const innerHtml = item.html;
  const innerDigest = digestText(innerHtml);
  const scan = scanAttachmentKeys(innerHtml);
  if (scan.present) {
    fail(
      "embedded_resource_invalid",
      "create must not contain data-attachment-key attributes",
    );
  }
  if (innerHtml.length > MAX_FINAL_HTML_LENGTH) {
    fail("content_too_large", "final note html exceeds the character limit");
  }
  let parent: { item: any; id: number; key: string } | null = null;
  if (item.parentKey !== undefined) {
    parent = await acquireParent(z, libraryID, item.parentKey);
  }
  let collections: Array<{ id: number; key: string }> = [];
  const collectionKeys = sortedKeys(item.collectionKeys);
  if (collectionKeys.length) {
    collections = [];
    for (const key of collectionKeys) {
      const col = await lookupCollectionByKey(z, libraryID, key);
      collections.push({ id: col.id, key: col.key });
    }
    collections.sort((a, b) => sortUTF16(a.key, b.key));
  }
  const noteType: "standalone" | "child" = parent ? "child" : "standalone";
  const collectionIds = collections.map((c) => c.id).sort((a, b) => a - b);
  const planned = {
    noteType,
    parentKey: parent ? parent.key : null,
    parentId: parent ? parent.id : null,
    collectionKeys,
    contentFormat: item.contentFormat,
    htmlLength: innerHtml.length,
    htmlDigest: innerDigest,
  };
  const state = {
    parent: parent ? { key: parent.key, id: parent.id } : null,
    collections: collections.map((c) => ({ key: c.key, id: c.id })),
    embedded: [],
  };
  const digestPayload = {
    v: 1,
    tool: item.tool,
    action: "create",
    libraryID,
    requestIdHash: item.requestIdHash,
    contentFormat: item.contentFormat,
    wouldChange: true,
    alreadyApplied: false,
    planned,
    state,
    htmlDigest: innerDigest,
    htmlLength: innerHtml.length,
  };
  return {
    tool: item.tool,
    action: "create",
    libraryID,
    requestIdHash: item.requestIdHash,
    fingerprint: requestFingerprint(item, libraryID),
    contentFormat: item.contentFormat,
    parsed: item,
    alreadyApplied: false,
    wouldChange: true,
    previewDigest: buildDigest(digestPayload),
    planned,
    warnings: [],
    safeCounts: {
      parentId: planned.parentId,
      collectionCount: collections.length,
      htmlLength: innerHtml.length,
    },
    noteType,
    parent,
    collections,
    html: innerHtml,
    htmlDigest: innerDigest,
    htmlLength: innerHtml.length,
    embeddedKeys: [],
  };
}

async function buildNotePlan(
  z: any,
  ctx: LibraryContext,
  item: ParsedNoteWriteItem,
  fresh: boolean,
): Promise<ItemPlan> {
  if (item.action === "create") {
    return buildCreatePlan(z, ctx, item);
  }
  const libraryID = ctx.libraryID;
  const note = await acquireNoteState(z, libraryID, item.noteKey as string, fresh);
  const currentHtml = note.html;
  const currentDigest = bodyDigest(currentHtml);
  const chunkHtml = item.html;
  const chunkDigest = bodyDigest(chunkHtml);
  let nextHtml: string;
  let wouldChange: boolean;
  if (item.action === "update") {
    nextHtml = chunkHtml;
    wouldChange = nextHtml !== currentHtml;
  } else {
    wouldChange = true;
    nextHtml = currentHtml + chunkHtml;
  }
  if (nextHtml.length > MAX_FINAL_HTML_LENGTH) {
    fail("content_too_large", "final note html exceeds the character limit");
  }
  const allowedKeys = embeddedKeySet(note.embedded);
  if (item.action === "update") {
    validateEmbeddedKeys([scanAttachmentKeys(nextHtml)], allowedKeys);
  } else {
    validateEmbeddedKeys(
      [scanAttachmentKeys(chunkHtml), scanAttachmentKeys(nextHtml)],
      allowedKeys,
    );
  }
  const nextDigest = bodyDigest(nextHtml);
  const embeddedImageAttachmentCount = note.embedded.length;
  let planned: Json;
  if (item.action === "update") {
    planned = {
      noteKey: note.key,
      noteId: note.id,
      contentFormat: item.contentFormat,
      currentHtmlLength: currentHtml.length,
      currentHtmlDigest: currentDigest,
      nextHtmlLength: nextHtml.length,
      nextHtmlDigest: nextDigest,
      wouldChange,
      embeddedImageAttachmentCount,
      parentKey: note.parentKey,
      collectionCount: note.collectionCount,
    };
  } else {
    planned = {
      noteKey: note.key,
      noteId: note.id,
      contentFormat: item.contentFormat,
      before: { htmlLength: currentHtml.length, htmlDigest: currentDigest },
      append: { htmlLength: chunkHtml.length, htmlDigest: chunkDigest },
      after: { htmlLength: nextHtml.length, htmlDigest: nextDigest },
      embeddedImageAttachmentCount,
      parentKey: note.parentKey,
      collectionCount: note.collectionCount,
    };
  }
  const state = {
    note: {
      id: note.id,
      key: note.key,
      libraryID,
      parentId: note.parentId,
      parentKey: note.parentKey,
      deleted: false,
      collectionIds: note.collectionIds,
      collectionCount: note.collectionCount,
      embedded: note.embedded,
      embeddedCount: embeddedImageAttachmentCount,
      currentHtmlDigest: currentDigest,
      currentHtmlLength: currentHtml.length,
    },
  };
  const digestPayload = {
    v: 1,
    tool: item.tool,
    action: item.action,
    libraryID,
    requestIdHash: item.requestIdHash,
    contentFormat: item.contentFormat,
    wouldChange,
    alreadyApplied: false,
    planned,
    state,
    chunkHtmlDigest: chunkDigest,
    chunkHtmlLength: chunkHtml.length,
    nextHtmlDigest: nextDigest,
    nextHtmlLength: nextHtml.length,
  };
  const embeddedKeys = note.embedded.map((e) => e.key).sort(sortUTF16);
  return {
    tool: item.tool,
    action: item.action,
    libraryID,
    requestIdHash: item.requestIdHash,
    fingerprint: requestFingerprint(item, libraryID),
    contentFormat: item.contentFormat,
    parsed: item,
    alreadyApplied: false,
    wouldChange,
    previewDigest: buildDigest(digestPayload),
    planned,
    warnings: [],
    safeCounts: {
      noteId: note.id,
      currentHtmlLength: currentHtml.length,
      nextHtmlLength: nextHtml.length,
      collectionCount: note.collectionCount,
      embeddedImageAttachmentCount,
    },
    note,
    currentHtml,
    nextHtml,
    nextHtmlDigest: nextDigest,
    nextHtmlLength: nextHtml.length,
    chunkHtmlDigest: chunkDigest,
    chunkHtmlLength: chunkHtml.length,
    before: { htmlLength: currentHtml.length, htmlDigest: currentDigest },
    append: { htmlLength: chunkHtml.length, htmlDigest: chunkDigest },
    embeddedKeys,
  };
}

async function planWithIdempotency(
  z: any,
  ctx: LibraryContext,
  item: ParsedNoteWriteItem,
  records: Map<string, IdempotencyRecord>,
  fresh: boolean,
): Promise<ItemPlan> {
  const fingerprint = requestFingerprint(item, ctx.libraryID);
  const existing = records.get(item.requestIdHash);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      fail(
        "idempotency_conflict",
        "requestId was already used with a different request payload",
      );
    }
    const verified = await verifyRecordPostState(z, existing, false);
    if (!verified.matched) {
      fail(
        "idempotency_state_changed",
        "the previously applied note state no longer matches the idempotency record",
      );
    }
    return await makeAlreadyAppliedPlan(z, ctx, item, existing);
  }
  return await buildNotePlan(z, ctx, item, fresh);
}

// ---------------------------------------------------------------------------
// Native mutation and recovery
// ---------------------------------------------------------------------------

async function eraseNative(z: any, item: any, id: number): Promise<boolean> {
  try {
    let fn: any;
    try {
      fn = item?.eraseTx;
    } catch {
      fn = undefined;
    }
    if (typeof fn === "function") {
      await fn.call(item);
      return true;
    }
    try {
      fn = item?.erase;
    } catch {
      fn = undefined;
    }
    if (typeof fn === "function") {
      await fn.call(item);
      return true;
    }
    if (typeof z.Items?.erase === "function") {
      await z.Items.erase([id]);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function verifyNoteGone(
  z: any,
  id: number,
  libraryID: number,
  key: string,
): Promise<boolean> {
  try {
    const fresh = await readFreshItem(z, id);
    if (fresh) return false;
  } catch {
    return false;
  }
  try {
    const items = z.Items;
    if (typeof items.getByLibraryAndKeyAsync === "function") {
      const byKey = await items.getByLibraryAndKeyAsync(libraryID, key);
      if (byKey) {
        await requireLoadedItem(byKey);
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

async function eraseCreatedNote(
  z: any,
  item: any,
  id: number,
  libraryID: number,
  key: string,
): Promise<{ attempted: boolean; recovered: boolean }> {
  if (positiveSafeInteger(id) === null || typeof key !== "string" || key.length === 0) {
    return { attempted: false, recovered: false };
  }
  const erased = await eraseNative(z, item, id);
  if (!erased) return { attempted: true, recovered: false };
  const gone = await verifyNoteGone(z, id, libraryID, key);
  return { attempted: true, recovered: gone };
}

function failureDetails(
  recovery: { attempted: boolean; recovered: boolean },
  extra: Json = {},
): Json {
  return {
    success: false,
    verified: false,
    readback: false,
    changed: false,
    executed: true,
    recovery,
    ...extra,
  };
}

async function detectPersistedCreate(
  z: any,
  note: any,
  libraryID: number,
  key: string,
  id: number,
): Promise<boolean> {
  try {
    const fresh = await readFreshItem(z, id);
    if (
      fresh &&
      itemIdentityEquals(fresh, id, key, libraryID) &&
      typeof fresh.getNote === "function"
    ) {
      return true;
    }
  } catch {
    // fall through to a key lookup attempt
  }
  try {
    const items = z.Items;
    if (typeof items.getByLibraryAndKeyAsync === "function") {
      const byKey = await items.getByLibraryAndKeyAsync(libraryID, key);
      if (byKey) {
        await requireLoadedItem(byKey);
        if (itemIdentityEquals(byKey, id, key, libraryID)) return true;
      }
    }
  } catch {
    // unknown persistence; report not confirmed
  }
  return false;
}

async function performCreate(
  z: any,
  plan: ItemPlan,
  records: Map<string, IdempotencyRecord>,
  seqRef: { value: number },
): Promise<Json> {
  const item = plan.parsed;
  const libraryID = plan.libraryID;
  checkEraseCapability(z);
  let ItemCtor: any;
  try {
    ItemCtor = z.Item;
  } catch {
    ItemCtor = undefined;
  }
  if (typeof ItemCtor !== "function") {
    fail("native_api_unavailable", "Native note item constructor is unavailable");
  }
  let note: any;
  try {
    note = new ItemCtor("note");
  } catch {
    fail("write_failed", "Note item could not be created", failureDetails({
      attempted: false,
      recovered: false,
    }));
  }
  if (!note || typeof note !== "object") {
    fail("native_api_shape_unexpected", "Native note item constructor returned an unexpected shape");
  }
  requireFunction(note, "setNote");
  requireFunction(note, "saveTx");
  if (plan.collections && plan.collections.length) {
    requireFunction(note, "addToCollection");
  }
  try {
    note.libraryID = libraryID;
    if (plan.noteType === "child" && plan.parent) {
      note.parentKey = plan.parent.key;
    }
  } catch {
    fail("write_failed", "Note item could not be prepared", failureDetails({
      attempted: false,
      recovered: false,
    }));
  }
  let setOk: unknown;
  try {
    setOk = note.setNote(plan.html);
  } catch {
    fail("write_failed", "Note content could not be set", failureDetails({
      attempted: false,
      recovered: false,
    }));
  }
  if (setOk !== true) {
    fail("write_failed", "Note content could not be set", failureDetails({
      attempted: false,
      recovered: false,
    }));
  }
  if (plan.collections) {
    for (const col of plan.collections) {
      try {
        note.addToCollection(col.id);
      } catch {
        fail("write_failed", "Note collection membership could not be set", failureDetails({
          attempted: false,
          recovered: false,
        }));
      }
    }
  }
  try {
    await note.saveTx();
  } catch {
    const idRead = safeGet(note, "id");
    const keyRead = safeGet(note, "key");
    const id = positiveSafeInteger(idRead.value) ?? 0;
    const key = typeof keyRead.value === "string" ? keyRead.value : "";
    let persisted = false;
    if (id > 0 && key) {
      persisted = await detectPersistedCreate(z, note, libraryID, key, id);
    }
    if (!persisted) {
      fail("write_failed", "Native note save failed", failureDetails({
        attempted: false,
        recovered: false,
      }));
    }
    const recovery = await eraseCreatedNote(z, note, id, libraryID, key);
    if (recovery.attempted && recovery.recovered) {
      fail("write_failed", "Native note save failed; the partial note was removed and verified", failureDetails(recovery));
    }
    fail(
      "recovery_failed",
      "Native note save failed and the partial note could not be confirmed as removed",
      failureDetails(recovery, { changed: true }),
    );
  }
  const idRead = safeGet(note, "id");
  const keyRead = safeGet(note, "key");
  const id = positiveSafeInteger(idRead.value);
  const key = typeof keyRead.value === "string" && keyRead.value.length > 0 ? keyRead.value : null;
  let readbackOk = false;
  let readbackError = false;
  let fresh: any = null;
  if (id !== null) {
    try {
      fresh = await readFreshItem(z, id);
    } catch {
      readbackError = true;
    }
  }
  if (!readbackError && fresh && key && itemIdentityEquals(fresh, id as number, key, libraryID)) {
    try {
      const isNote = readFlag(fresh, "isNote");
      const deleted = readDeleted(fresh);
      const html = getNoteText(fresh);
      const refs = readParentRefs(fresh);
      const collectionIds = readActiveCollectionIds(fresh);
      const embedded = await listEmbeddedImages(z, fresh, id as number, key, libraryID);
      const expectedIds = (plan.collections || [])
        .map((c) => c.id)
        .sort((a, b) => a - b);
      let parentOk: boolean;
      if (plan.noteType === "child" && plan.parent) {
        parentOk =
          refs.parentID === plan.parent.id && refs.parentKey === plan.parent.key;
      } else {
        parentOk = refs.parentID === null && refs.parentKey === null;
      }
      readbackOk =
        isNote === true &&
        deleted === false &&
        html === plan.html &&
        parentOk &&
        JSON.stringify(collectionIds) === JSON.stringify(expectedIds) &&
        embedded.length === 0;
    } catch {
      readbackOk = false;
    }
  }
  if (!readbackOk) {
    let recovery = { attempted: false, recovered: false };
    if (id !== null && key) {
      recovery = await eraseCreatedNote(z, fresh || note, id, libraryID, key);
    }
    if (recovery.attempted && recovery.recovered) {
      fail(
        "readback_mismatch",
        "Created note read-back did not match the request; the note was removed and verified",
        failureDetails(recovery),
      );
    }
    fail(
      "recovery_failed",
      "Created note read-back did not match the request and cleanup could not be confirmed",
      failureDetails(recovery, { changed: true }),
    );
  }
  const collectionKeys = (plan.collections || [])
    .map((c) => c.key)
    .sort(sortUTF16);
  const collectionIds = (plan.collections || [])
    .map((c) => c.id)
    .sort((a, b) => a - b);
  const noteSummary = {
    key: key as string,
    id: id as number,
    noteType: plan.noteType,
    parentKey: plan.parent ? plan.parent.key : null,
    parentId: plan.parent ? plan.parent.id : null,
    collectionKeys,
    contentFormat: plan.contentFormat,
    htmlLength: (plan.html as string).length,
    htmlDigest: plan.htmlDigest,
  };
  const record: IdempotencyRecord = {
    requestIdHash: plan.requestIdHash,
    fingerprint: plan.fingerprint,
    tool: plan.tool,
    action: "create",
    libraryID,
    status: "applied",
    noteKey: key as string,
    noteId: id as number,
    noteType: plan.noteType,
    parentKey: plan.parent ? plan.parent.key : null,
    parentId: plan.parent ? plan.parent.id : null,
    collectionKeys,
    collectionIds,
    embeddedKeys: [],
    contentFormat: plan.contentFormat,
    postHtmlDigest: plan.htmlDigest as string,
    postHtmlLength: (plan.html as string).length,
    seq: ++seqRef.value,
    createdAt: new Date().toISOString(),
  };
  insertRecord(records, record);
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "create",
    libraryID,
    requestIdHash: plan.requestIdHash,
    alreadyApplied: false,
    wouldChange: true,
    changed: true,
    verified: true,
    readback: true,
    recovery: { attempted: false, recovered: false },
    note: noteSummary,
    warnings: [],
  };
}

async function noteStateMatches(
  z: any,
  fresh: any,
  plan: ItemPlan,
  expectedHtml: string,
): Promise<boolean> {
  try {
    const note = plan.note as NoteState;
    if (!fresh || !itemIdentityEquals(fresh, note.id, note.key, plan.libraryID)) {
      return false;
    }
    if (!readFlag(fresh, "isNote") || readDeleted(fresh) !== false) return false;
    const html = getNoteText(fresh);
    if (html !== expectedHtml) return false;
    const refs = readParentRefs(fresh);
    if (refs.parentID !== note.parentId || refs.parentKey !== note.parentKey) {
      return false;
    }
    const collectionIds = readActiveCollectionIds(fresh);
    if (JSON.stringify(collectionIds) !== JSON.stringify(note.collectionIds)) {
      return false;
    }
    const embedded = await listEmbeddedImages(
      z,
      fresh,
      note.id,
      note.key,
      plan.libraryID,
    );
    const keys = embedded.map((e) => `${e.key}:${e.id}:${e.linkMode}`);
    const expected = note.embedded.map((e) => `${e.key}:${e.id}:${e.linkMode}`);
    return JSON.stringify(keys) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

async function recoverNoteHtml(
  z: any,
  plan: ItemPlan,
  oldHtml: string,
): Promise<boolean> {
  try {
    const note = plan.note as NoteState;
    let fresh: any;
    try {
      fresh = await readFreshItem(z, note.id);
    } catch {
      return false;
    }
    if (!fresh) return false;
    if (!itemIdentityEquals(fresh, note.id, note.key, plan.libraryID)) return false;
    if (!readFlag(fresh, "isNote") || readDeleted(fresh) !== false) return false;
    let current = "";
    try {
      current = getNoteText(fresh);
    } catch {
      return false;
    }
    if (current !== oldHtml) {
      let fn: any;
      try {
        fn = fresh?.setNote;
      } catch {
        fn = undefined;
      }
      if (typeof fn !== "function") return false;
      let setOk: unknown;
      try {
        setOk = fn.call(fresh, oldHtml);
      } catch {
        return false;
      }
      if (setOk !== true && current !== oldHtml) return false;
      let saveTx: any;
      try {
        saveTx = fresh?.saveTx;
      } catch {
        saveTx = undefined;
      }
      if (typeof saveTx !== "function") return false;
      try {
        await saveTx.call(fresh);
      } catch {
        return false;
      }
    }
    let verify: any;
    try {
      verify = await readFreshItem(z, note.id);
    } catch {
      return false;
    }
    if (!verify) return false;
    return (await noteStateMatches(z, verify, plan, oldHtml)) === true;
  } catch {
    return false;
  }
}

async function performNoteChange(
  z: any,
  plan: ItemPlan,
  records: Map<string, IdempotencyRecord>,
  seqRef: { value: number },
): Promise<Json> {
  const item = plan.parsed;
  const note = plan.note as NoteState;
  const oldHtml = plan.currentHtml as string;
  const nextHtml = plan.nextHtml as string;
  const libraryID = plan.libraryID;
  const makeResult = (changed: boolean, status: "applied" | "unchanged"): Json => {
    const noteSummary: Json = {
      key: note.key,
      id: note.id,
      noteKey: note.key,
      noteId: note.id,
      contentFormat: plan.contentFormat,
      before: plan.before,
      after: { htmlLength: nextHtml.length, htmlDigest: plan.nextHtmlDigest },
      changed,
      embeddedImageAttachmentCount: note.embedded.length,
      parentKey: note.parentKey,
      collectionCount: note.collectionCount,
    };
    if (plan.action === "append") noteSummary.append = plan.append;
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: plan.action,
      libraryID,
      requestIdHash: plan.requestIdHash,
      alreadyApplied: false,
      wouldChange: plan.wouldChange,
      changed,
      verified: true,
      readback: true,
      recovery: { attempted: false, recovered: false },
      note: noteSummary,
      warnings: [],
    };
  };
  if (!plan.wouldChange) {
    let fresh: any;
    try {
      fresh = await readFreshItem(z, note.id);
    } catch {
      fail("preview_stale", "Note state changed before execution", staleDetails(plan));
    }
    if (!fresh || !(await noteStateMatches(z, fresh, plan, nextHtml))) {
      fail("preview_stale", "Note state changed before execution", staleDetails(plan));
    }
    const record: IdempotencyRecord = {
      requestIdHash: plan.requestIdHash,
      fingerprint: plan.fingerprint,
      tool: plan.tool,
      action: plan.action,
      libraryID,
      status: "unchanged",
      noteKey: note.key,
      noteId: note.id,
      parentKey: note.parentKey,
      parentId: note.parentId,
      collectionIds: note.collectionIds,
      contentFormat: plan.contentFormat,
      postHtmlDigest: plan.nextHtmlDigest as string,
      postHtmlLength: nextHtml.length,
      seq: ++seqRef.value,
      createdAt: new Date().toISOString(),
    };
    insertRecord(records, record);
    return makeResult(false, "unchanged");
  }
  const freshNote = note.item;
  requireFunction(freshNote, "setNote");
  requireFunction(freshNote, "saveTx");
  let setOk: unknown;
  try {
    setOk = freshNote.setNote(nextHtml);
  } catch {
    fail("write_failed", "Note content could not be set", failureDetails({
      attempted: false,
      recovered: false,
    }));
  }
  if (setOk !== true) {
    fail("write_failed", "Note content could not be set", failureDetails({
      attempted: false,
      recovered: false,
    }));
  }
  try {
    await freshNote.saveTx();
  } catch {
    const recovered = await recoverNoteHtml(z, plan, oldHtml);
    if (recovered) {
      fail("write_failed", "Native note save failed; the original content was restored and verified", failureDetails({
        attempted: true,
        recovered: true,
      }));
    }
    fail(
      "recovery_failed",
      "Native note save failed and the original content could not be restored",
      failureDetails({ attempted: true, recovered: false }, { changed: true }),
    );
  }
  let readback = false;
  let fresh: any = null;
  try {
    fresh = await readFreshItem(z, note.id);
    if (fresh) {
      readback = (await noteStateMatches(z, fresh, plan, nextHtml)) === true;
      if (readback && plan.action === "append") {
        const freshHtml = getNoteText(fresh);
        readback = freshHtml === nextHtml && freshHtml.startsWith(oldHtml);
      }
    }
  } catch {
    readback = false;
  }
  if (!readback) {
    const recovered = await recoverNoteHtml(z, plan, oldHtml);
    if (recovered) {
      fail(
        "readback_mismatch",
        "Note read-back did not match the requested content; the original content was restored and verified",
        failureDetails({ attempted: true, recovered: true }),
      );
    }
    fail(
      "recovery_failed",
      "Note read-back did not match and the original content could not be restored",
      failureDetails({ attempted: true, recovered: false }, { changed: true }),
    );
  }
  const record: IdempotencyRecord = {
    requestIdHash: plan.requestIdHash,
    fingerprint: plan.fingerprint,
    tool: plan.tool,
    action: plan.action,
    libraryID,
    status: "applied",
    noteKey: note.key,
    noteId: note.id,
    parentKey: note.parentKey,
    parentId: note.parentId,
    collectionIds: note.collectionIds,
    contentFormat: plan.contentFormat,
    postHtmlDigest: plan.nextHtmlDigest as string,
    postHtmlLength: nextHtml.length,
    seq: ++seqRef.value,
    createdAt: new Date().toISOString(),
  };
  insertRecord(records, record);
  return makeResult(true, "applied");
}

async function executePlan(
  z: any,
  plan: ItemPlan,
  records: Map<string, IdempotencyRecord>,
  seqRef: { value: number },
): Promise<Json> {
  if (plan.action === "create") {
    return await performCreate(z, plan, records, seqRef);
  }
  return await performNoteChange(z, plan, records, seqRef);
}

// ---------------------------------------------------------------------------
// Batch support
// ---------------------------------------------------------------------------

interface BatchItemPreview {
  index: number;
  requestIdHash: string;
  action: NoteWriteAction;
  wouldChange: boolean;
  alreadyApplied: boolean;
  eligible: boolean;
  errorCode: string | null;
  planned?: Json;
  plan?: ItemPlan | null;
}

interface BatchPlan {
  libraryID: number;
  items: BatchItemPreview[];
  summary: Json;
  warnings: string[];
  wouldChange: boolean;
  previewDigest: string;
}

function summarizeBatchItems(
  items: BatchItemPreview[],
  totalContentChars: number,
): Json {
  let eligible = 0;
  let ineligible = 0;
  let alreadyApplied = 0;
  let wouldCreate = 0;
  let wouldUpdate = 0;
  let wouldAppend = 0;
  let unchanged = 0;
  for (const item of items) {
    if (!item.eligible) {
      ineligible++;
      continue;
    }
    eligible++;
    if (item.alreadyApplied) {
      alreadyApplied++;
      continue;
    }
    if (item.wouldChange) {
      if (item.action === "create") wouldCreate++;
      else if (item.action === "update") wouldUpdate++;
      else wouldAppend++;
    } else if (item.action !== "create") {
      unchanged++;
    }
  }
  return {
    total: items.length,
    eligible,
    ineligible,
    alreadyApplied,
    wouldCreate,
    wouldUpdate,
    wouldAppend,
    unchanged,
    totalContentChars,
  };
}

function batchRequestHash(req: ParsedNoteWriteBatchRequest, libraryID: number): string {
  const digest = buildDigest({
    v: 1,
    tool: "note_write_batch",
    libraryID,
    items: req.items.map((item) => ({
      action: item.action,
      requestIdHash: item.requestIdHash,
      fingerprint: requestFingerprint(item, libraryID),
    })),
  });
  return "batch:" + digest;
}

function errorToIneligible(
  index: number,
  item: ParsedNoteWriteItem,
  error: unknown,
): BatchItemPreview {
  let code = "internal_error";
  if (isNoteWriteError(error)) code = error.code;
  return {
    index,
    requestIdHash: item.requestIdHash,
    action: item.action,
    wouldChange: false,
    alreadyApplied: false,
    eligible: false,
    errorCode: code,
    plan: null,
  };
}

async function buildBatchPlan(
  z: any,
  ctx: LibraryContext,
  req: ParsedNoteWriteBatchRequest,
  records: Map<string, IdempotencyRecord>,
  fresh: boolean,
): Promise<BatchPlan> {
  const items: BatchItemPreview[] = [];
  for (let index = 0; index < req.items.length; index++) {
    const item = req.items[index];
    try {
      const plan = await planWithIdempotency(z, ctx, item, records, fresh);
      items.push({
        index,
        requestIdHash: item.requestIdHash,
        action: item.action,
        wouldChange: plan.wouldChange,
        alreadyApplied: plan.alreadyApplied,
        eligible: true,
        errorCode: null,
        planned: plan.planned,
        plan,
      });
    } catch (error) {
      if (isNoteWriteError(error)) {
        items.push(errorToIneligible(index, item, error));
      } else {
        fail("internal_error", "Note write batch planning failed");
      }
    }
  }
  const summary = summarizeBatchItems(items, req.totalContentChars);
  const wouldChange = items.some((item) => item.eligible && item.wouldChange);
  const previewDigest = buildDigest({
    v: 1,
    tool: "note_write_batch",
    action: "batch",
    libraryID: ctx.libraryID,
    items: items.map((item) => ({
      index: item.index,
      requestIdHash: item.requestIdHash,
      action: item.action,
      eligible: item.eligible,
      wouldChange: item.wouldChange,
      alreadyApplied: item.alreadyApplied,
      errorCode: item.errorCode,
      planDigest: item.plan ? item.plan.previewDigest : null,
    })),
    summary,
    warnings: [],
    wouldChange,
  });
  return {
    libraryID: ctx.libraryID,
    items,
    summary,
    warnings: [],
    wouldChange,
    previewDigest,
  };
}

function batchPublicItems(plan: BatchPlan): Json[] {
  return plan.items.map((item) => {
    const row: Json = {
      index: item.index,
      requestIdHash: item.requestIdHash,
      action: item.action,
      wouldChange: item.wouldChange,
      alreadyApplied: item.alreadyApplied,
      eligible: item.eligible,
      errorCode: item.errorCode,
    };
    if (item.eligible) {
      row.planned = item.alreadyApplied ? { alreadyApplied: true } : item.planned;
    }
    return row;
  });
}

function batchPreviewResponse(plan: BatchPlan): Json {
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    action: "batch",
    libraryID: plan.libraryID,
    previewDigest: plan.previewDigest,
    wouldChange: plan.wouldChange,
    items: batchPublicItems(plan),
    summary: plan.summary,
    warnings: plan.warnings,
  };
}

function alreadyAppliedNoteSummary(record: IdempotencyRecord): Json {
  if (record.action === "create") {
    return {
      key: record.noteKey,
      id: record.noteId,
      noteType: record.noteType,
      parentKey: record.parentKey ?? null,
      parentId: record.parentId ?? null,
      collectionKeys: record.collectionKeys ?? [],
      contentFormat: record.contentFormat,
      htmlLength: record.postHtmlLength,
      htmlDigest: record.postHtmlDigest,
    };
  }
  return {
    key: record.noteKey,
    id: record.noteId,
    noteKey: record.noteKey,
    noteId: record.noteId,
    contentFormat: record.contentFormat,
    after: { htmlLength: record.postHtmlLength, htmlDigest: record.postHtmlDigest },
    changed: false,
  };
}

function itemNoteSummaryFromResult(result: Json): Json | undefined {
  if (!result || typeof result !== "object") return undefined;
  if (result.note && typeof result.note === "object") return result.note;
  return undefined;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class NoteWriteService {
  private records = new Map<string, IdempotencyRecord>();
  private seqRef = { value: 0 };

  private async verifyExistingForSingle(
    z: any,
    item: ParsedNoteWriteItem,
    ctx: LibraryContext,
    record: IdempotencyRecord,
    freshForSingle: boolean,
  ): Promise<RecordVerification> {
    const fingerprint = requestFingerprint(item, ctx.libraryID);
    if (record.fingerprint !== fingerprint) {
      fail(
        "idempotency_conflict",
        "requestId was already used with a different request payload",
      );
    }
    void freshForSingle;
    const verified = await verifyRecordPostState(z, record, false);
    if (!verified.matched) {
      fail(
        "idempotency_state_changed",
        "the previously applied note state no longer matches the idempotency record",
      );
    }
    return verified;
  }

  private async alreadyAppliedSingle(
    z: any,
    ctx: LibraryContext,
    item: ParsedNoteWriteItem,
    record: IdempotencyRecord,
    execute: boolean,
  ): Promise<Json> {
    const plan = await makeAlreadyAppliedPlan(z, ctx, item, record);
    if (!execute) return previewResponse(plan);
    return {
      success: true,
      readOnly: false,
      executed: false,
      mode: "executed",
      action: item.action,
      libraryID: ctx.libraryID,
      requestIdHash: item.requestIdHash,
      alreadyApplied: true,
      wouldChange: false,
      changed: false,
      duplicatePrevented: true,
      verified: true,
      readback: true,
      recovery: { attempted: false, recovered: false },
      note: alreadyAppliedNoteSummary(record),
      warnings: [],
    };
  }

  async handleNoteWrite(input: unknown): Promise<Json> {
    const req = parseNoteWriteRequest(input);
    requireExecuteGate(req);
    const z = getZotero();
    checkCommonApi(z);
    const ctx = resolveLibraryContext(z, req);
    const existing = this.records.get(req.requestIdHash);
    if (existing) {
      await this.verifyExistingForSingle(z, req, ctx, existing, req.execute);
      return await this.alreadyAppliedSingle(z, ctx, req, existing, req.execute);
    }
    if (!req.execute) {
      const plan = await buildNotePlan(z, ctx, req, false);
      return previewResponse(plan);
    }
    let plan: ItemPlan;
    try {
      plan = await buildNotePlan(z, ctx, req, true);
    } catch (error) {
      const stateChangeCodes = new Set([
        "parent_not_found",
        "parent_in_trash",
        "parent_not_regular",
        "note_not_found",
        "note_in_trash",
        "not_a_note",
        "collection_not_found",
        "collection_in_trash",
        "identity_mismatch",
        "embedded_resource_invalid",
        "content_too_large",
      ]);
      if (isNoteWriteError(error) && stateChangeCodes.has(error.code)) {
        fail(
          "preview_stale",
          "Note state changed since the preview; request a new preview before executing",
          {
            currentDigest: null,
            wouldChange: true,
            editable: true,
            causeCode: error.code,
          },
        );
      }
      throw error;
    }
    if (req.expectedDigest !== plan.previewDigest) {
      fail(
        "preview_stale",
        "Note state changed since the preview; request a new preview before executing",
        staleDetails(plan),
      );
    }
    return await executePlan(z, plan, this.records, this.seqRef);
  }

  async handleNoteWriteBatch(input: unknown): Promise<Json> {
    const req = parseNoteWriteBatchRequest(input);
    requireExecuteGate(req);
    const z = getZotero();
    checkCommonApi(z);
    const ctx = resolveLibraryContext(z, req);
    const batchHash = batchRequestHash(req, ctx.libraryID);
    if (!req.execute) {
      const plan = await buildBatchPlan(z, ctx, req, this.records, false);
      return batchPreviewResponse(plan);
    }
    // Step 1: all items already recorded with matching fingerprint and post-state.
    let allApplied = true;
    const appliedRecords: IdempotencyRecord[] = [];
    for (const item of req.items) {
      const record = this.records.get(item.requestIdHash);
      if (!record) {
        allApplied = false;
        break;
      }
      const fp = requestFingerprint(item, ctx.libraryID);
      if (record.fingerprint !== fp) {
        allApplied = false;
        break;
      }
      const verified = await verifyRecordPostState(z, record, true);
      if (!verified.matched) {
        allApplied = false;
        break;
      }
      appliedRecords.push(record);
    }
    if (allApplied && appliedRecords.length === req.items.length) {
      const items = req.items.map((item, index) => ({
        index,
        requestIdHash: item.requestIdHash,
        action: item.action,
        status: "already_applied",
        changed: false,
        verified: true,
        readback: true,
        errorCode: null,
        recovery: { attempted: false, recovered: false },
        note: alreadyAppliedNoteSummary(appliedRecords[index]),
      }));
      return {
        success: true,
        readOnly: false,
        executed: false,
        mode: "executed",
        action: "batch",
        libraryID: ctx.libraryID,
        requestIdHash: batchHash,
        changed: false,
        partial: false,
        allAlreadyApplied: true,
        allVerified: true,
        items,
        summary: {
          total: items.length,
          applied: 0,
          alreadyApplied: items.length,
          unchanged: 0,
          failed: 0,
          changedCount: 0,
          failedErrorCodes: [],
          totalContentChars: req.totalContentChars,
        },
        recovery: { attempted: false, recovered: false },
        warnings: [],
      };
    }
    // Step 2: recompute fresh batch preview and compare with expected digest.
    const plan = await buildBatchPlan(z, ctx, req, this.records, true);
    if (req.expectedDigest !== plan.previewDigest) {
      fail(
        "preview_stale",
        "Note batch state changed since the preview; request a new preview before executing",
        {
          currentDigest: plan.previewDigest,
          wouldChange: plan.wouldChange,
          editable: true,
          ...plan.summary,
        },
      );
    }
    // Step 3: execute items sequentially in order.
    const results: Json[] = [];
    let anyChanged = false;
    for (let index = 0; index < req.items.length; index++) {
      const item = req.items[index];
      const plannedItem = plan.items[index];
      const base = {
        index,
        requestIdHash: item.requestIdHash,
        action: item.action,
      };
      const existing = this.records.get(item.requestIdHash);
      if (existing) {
        const fp = requestFingerprint(item, ctx.libraryID);
        if (existing.fingerprint !== fp) {
          results.push({
            ...base,
            status: "failed",
            changed: false,
            verified: false,
            readback: false,
            errorCode: "idempotency_conflict",
            recovery: { attempted: false, recovered: false },
          });
          continue;
        }
        let verified: RecordVerification;
        try {
          verified = await verifyRecordPostState(z, existing, false);
        } catch {
          verified = { matched: false, note: null, noteId: null, noteKey: null };
        }
        if (!verified.matched) {
          results.push({
            ...base,
            status: "failed",
            changed: false,
            verified: false,
            readback: false,
            errorCode: "idempotency_state_changed",
            recovery: { attempted: false, recovered: false },
          });
          continue;
        }
        results.push({
          ...base,
          status: "already_applied",
          changed: false,
          verified: true,
          readback: true,
          errorCode: null,
          recovery: { attempted: false, recovered: false },
          note: alreadyAppliedNoteSummary(existing),
        });
        continue;
      }
      if (!plannedItem || !plannedItem.eligible || !plannedItem.plan) {
        const code = plannedItem?.errorCode || "preview_stale";
        results.push({
          ...base,
          status: "failed",
          changed: false,
          verified: false,
          readback: false,
          errorCode: code,
          recovery: { attempted: false, recovered: false },
        });
        continue;
      }
      if (plannedItem.alreadyApplied) {
        // Record disappeared or was removed from the shared log.
        results.push({
          ...base,
          status: "failed",
          changed: false,
          verified: false,
          readback: false,
          errorCode: "idempotency_state_changed",
          recovery: { attempted: false, recovered: false },
        });
        continue;
      }
      let freshPlan: ItemPlan;
      try {
        freshPlan = await buildNotePlan(z, ctx, item, true);
      } catch (error) {
        const code = isNoteWriteError(error) ? "preview_stale" : "internal_error";
        results.push({
          ...base,
          status: "failed",
          changed: false,
          verified: false,
          readback: false,
          errorCode: code,
          recovery: { attempted: false, recovered: false },
        });
        continue;
      }
      if (freshPlan.previewDigest !== plannedItem.plan.previewDigest) {
        results.push({
          ...base,
          status: "failed",
          changed: false,
          verified: false,
          readback: false,
          errorCode: "preview_stale",
          recovery: { attempted: false, recovered: false },
        });
        continue;
      }
      try {
        const result = await executePlan(z, freshPlan, this.records, this.seqRef);
        const status = result.changed ? "applied" : "unchanged";
        if (result.changed) anyChanged = true;
        const row: Json = {
          ...base,
          status,
          changed: result.changed === true,
          verified: true,
          readback: true,
          errorCode: null,
          recovery: result.recovery || { attempted: false, recovered: false },
        };
        const noteSummary = itemNoteSummaryFromResult(result);
        if (noteSummary) row.note = noteSummary;
        results.push(row);
      } catch (error) {
        if (!isNoteWriteError(error)) {
          results.push({
            ...base,
            status: "failed",
            changed: false,
            verified: false,
            readback: false,
            errorCode: "internal_error",
            recovery: { attempted: false, recovered: false },
          });
          continue;
        }
        const details = error.details || {};
        const row: Json = {
          ...base,
          status: "failed",
          changed: details.changed === true,
          verified: details.verified === true,
          readback: details.readback === true,
          errorCode: error.code,
          recovery: details.recovery || { attempted: false, recovered: false },
        };
        if (details.changed === true) anyChanged = true;
        results.push(row);
      }
    }
    const applied = results.filter((r) => r.status === "applied").length;
    const alreadyApplied = results.filter((r) => r.status === "already_applied").length;
    const unchanged = results.filter((r) => r.status === "unchanged").length;
    const failedItems = results.filter((r) => r.status === "failed");
    const failed = failedItems.length;
    const failedCodes: string[] = [];
    for (const row of failedItems) {
      if (typeof row.errorCode === "string" && !failedCodes.includes(row.errorCode)) {
        failedCodes.push(row.errorCode);
      }
    }
    const verificationItems = results.filter((r) => r.status !== "failed");
    const attemptedRows = results.filter(
      (r) => r.recovery && r.recovery.attempted === true,
    );
    const attempted = attemptedRows.length > 0;
    const recovered = attempted
      ? attemptedRows.every((r) => r.recovery.recovered === true)
      : false;
    const changedCount = results.filter((r) => r.changed === true).length;
    return {
      success: failed === 0,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "batch",
      libraryID: ctx.libraryID,
      requestIdHash: batchHash,
      changed: anyChanged,
      partial: failed > 0 && applied + alreadyApplied + unchanged > 0,
      allVerified: verificationItems.every((r) => r.verified === true),
      items: results,
      summary: {
        total: results.length,
        applied,
        alreadyApplied,
        unchanged,
        failed,
        changedCount,
        failedErrorCodes: failedCodes,
        totalContentChars: req.totalContentChars,
      },
      recovery: { attempted, recovered },
      warnings: [],
    };
  }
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
const REQUEST_ID_SCHEMA = {
  type: "string",
  minLength: 8,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$",
};
const CONTENT_FORMAT_SCHEMA = {
  type: "string",
  enum: ["html", "markdown"],
};
const CONTENT_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: MAX_CONTENT_LENGTH,
};
const COLLECTION_KEYS_SCHEMA = {
  type: "array",
  minItems: 1,
  maxItems: MAX_COLLECTIONS,
  uniqueItems: true,
  items: KEY_SCHEMA,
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
const EXECUTE_SCHEMA = { type: "boolean" };
const DIGEST_SCHEMA = {
  type: "string",
  pattern: "^[0-9a-f]{32}$",
};

function itemActionBranches(): any[] {
  return [
    {
      properties: { action: { const: "create" } },
      required: ["action", "requestId", "contentFormat", "content"],
      not: { required: ["noteKey"] },
    },
    {
      properties: { action: { const: "update" } },
      required: ["action", "requestId", "contentFormat", "content", "noteKey"],
      not: {
        anyOf: [{ required: ["parentKey"] }, { required: ["collectionKeys"] }],
      },
    },
    {
      properties: { action: { const: "append" } },
      required: ["action", "requestId", "contentFormat", "content", "noteKey"],
      not: {
        anyOf: [{ required: ["parentKey"] }, { required: ["collectionKeys"] }],
      },
    },
  ];
}

export function buildNoteWriteInputSchema(): Json {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["create", "update", "append"] },
      requestId: REQUEST_ID_SCHEMA,
      contentFormat: CONTENT_FORMAT_SCHEMA,
      content: CONTENT_SCHEMA,
      parentKey: KEY_SCHEMA,
      collectionKeys: COLLECTION_KEYS_SCHEMA,
      noteKey: KEY_SCHEMA,
      execute: EXECUTE_SCHEMA,
      expectedDigest: DIGEST_SCHEMA,
      libraryID: LIBRARY_ID_SCHEMA,
      libraryRef: LIBRARY_REF_SCHEMA,
    },
    required: ["action", "requestId", "contentFormat", "content"],
    oneOf: itemActionBranches(),
    allOf: [
      {
        if: { required: ["expectedDigest"] },
        then: { properties: { execute: { const: true } }, required: ["execute"] },
      },
    ],
  };
}

export function buildNoteWriteBatchInputSchema(): Json {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      items: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BATCH_ITEMS,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            action: { type: "string", enum: ["create", "update", "append"] },
            requestId: REQUEST_ID_SCHEMA,
            contentFormat: CONTENT_FORMAT_SCHEMA,
            content: CONTENT_SCHEMA,
            parentKey: KEY_SCHEMA,
            collectionKeys: COLLECTION_KEYS_SCHEMA,
            noteKey: KEY_SCHEMA,
          },
          required: ["action", "requestId", "contentFormat", "content"],
          oneOf: itemActionBranches(),
        },
      },
      libraryID: LIBRARY_ID_SCHEMA,
      libraryRef: LIBRARY_REF_SCHEMA,
      execute: EXECUTE_SCHEMA,
      expectedDigest: DIGEST_SCHEMA,
    },
    required: ["items"],
    allOf: [
      {
        if: { required: ["expectedDigest"] },
        then: { properties: { execute: { const: true } }, required: ["execute"] },
      },
    ],
  };
}

export const NOTE_WRITE_TOOL_DESCRIPTION =
  "Protected strict note write (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or object access). Accepts exactly one strict object (additionalProperties false, no batch arrays) with action create, update or append; requestId (8-128 chars, required for every action), contentFormat html or markdown (required, never auto-detected) and content (1-500000 chars, no C0 control characters or lone surrogates) are required. create makes a standalone note or a child note when parentKey is a live regular item in the same library; optional collectionKeys (1-10 unique live collections) are only allowed for standalone notes. update replaces note content; append concatenates the converted chunk to the current note body (nextHtml = currentHtml + chunkHtml, no extra separator). Zotero API setNote()/getNote() operate on the inner note body html: the outer <div class=\"zotero-note znvN\"> wrapper in the database is written internally by native Item._saveNote and stripped by native Items._loadNotes on read, and is not part of the API note text. html content matching the exact native outer wrapper regex /^<div class=\"zotero-note znv[0-9]+\">[\\s\\S]*<\\/div>$/ is rejected with invalid_content because native load stripping would prevent a byte-exact round-trip (markdown output is always escaped and can never match). Every acquired Zotero note, parent, embedded child attachment or collection object (including fresh read-back objects and uncached lookups) is loaded via native loadAllData() before reading note/collections/attachments/deleted data; missing or non-function loadAllData fails closed with native_api_unavailable and a throwing load fails closed with native_api_shape_unexpected without leaking native error text. create writes the input inner html and requires fresh getNote() read-back equality; update compares inner html, so identical inner html is a zero-change no-op; append writes currentHtml + chunkHtml and requires fresh getNote() === nextHtml and startsWith(currentHtml). htmlLength/htmlDigest in planned, note, before and after always describe that API inner note html; append.append describes the appended fragment; request fingerprints use the request input. Inner html is never parsed, reserialized, escaped or normalized: entities, attribute order, whitespace, comments, data-citation, data-annotation and data-schema-version are preserved byte for byte; data-attachment-key must reference an existing live embedded image child attachment of that note and is rejected on create. markdown is converted deterministically with full HTML escaping and no passthrough HTML (headings, paragraphs, fenced code, inline code, emphasis, single-level lists, blockquotes, horizontal rules and http/https/mailto links only; other schemes degrade to escaped text). The selected library must be editable. Without execute:true the call is a read-only preview (readOnly:true, executed:false, mode:preview, previewDigest, wouldChange, planned, zero native mutations). execute:true requires expectedDigest (32 lowercase hex) from a fresh preview; missing gives preview_required, changed state gives preview_stale, malformed usage gives invalid_request. Execution independently reads back a fresh native note and compensates with native restore or erase on failure, reporting verified/readback/changed/recovery honestly. requestId idempotency is kept only in process memory (shared with note_write_batch; max 256 records): exact retries return alreadyApplied:true, duplicatePrevented:true without repeating create/update/append; different payloads are idempotency_conflict; later state changes are idempotency_state_changed; restart clears the log. Responses expose only keys, ids, hashes, lengths, booleans and stable categories, never note content or titles; errors are -32603 stable codes without echoing input or native error text. Legacy write_note is unchanged.";

export const NOTE_WRITE_BATCH_TOOL_DESCRIPTION =
  "Protected strict batch note write (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or object access). Accepts exactly one strict object (additionalProperties false) with items (1-50 strict note_write item objects, each with action create/update/append, unique requestId, contentFormat html/markdown and content; items must not carry execute, expectedDigest, libraryID or libraryRef) plus optional libraryID, libraryRef, execute and expectedDigest. Any structural error, duplicate requestId (duplicate_request_id) or total content over 2000000 characters (content_too_large) rejects the whole batch as -32603 with zero side effects and no object lookups. Preview (execute omitted/false) independently plans each item and reports per-item eligible/errorCode/planned/wouldChange/alreadyApplied plus summary counts; target validation failures mark only that item ineligible. Every item follows the same note_write API inner html semantics: Zotero setNote()/getNote() operate on the inner note body html (the database outer <div class=\"zotero-note znvN\"> wrapper is written internally by native Item._saveNote and stripped by native Items._loadNotes on read, a native storage detail), html input matching the native outer wrapper regex /^<div class=\"zotero-note znv[0-9]+\">[\\s\\S]*<\\/div>$/ is rejected with invalid_content (batch content errors reject the whole batch with invalid_request as before), every acquired note, parent, embedded child attachment or collection object is loaded via native loadAllData() (missing/non-function throws native_api_unavailable, throwing load throws native_api_shape_unexpected without leaking native error text), htmlLength/htmlDigest in planned/note/before/after describe the API inner note html, append.append is the fragment, update compares inner html, and append writes currentHtml + chunkHtml. execute:true requires expectedDigest (preview_required when missing, preview_stale when the recomputed batch digest differs; stale means zero new changes and replay after a fresh preview resumes remaining items). If every item is already recorded with a matching fingerprint and post-state, execution returns executed:false, mode:executed, allAlreadyApplied:true without repeating changes. Otherwise items execute in order with per-item idempotency checks and fresh pre-write rechecks: single item failures (validation, write_failed, readback_mismatch, recovery_failed, preview_stale, idempotency_state_changed) do not stop later items and are reported as normal per-item results with stable errorCode; only structure, library, permission and digest gate errors are thrown as -32603 tool errors. Failed items are not recorded, so after a fresh preview they can be retried with the same requestId (transient failures) or a new requestId (corrected payload) while already applied items return already_applied; every item is applied at most once. Responses contain only keys, ids, hashes, lengths, booleans and stable codes, never note content or titles; idempotency is in-memory only for this plugin instance and is lost on restart. Legacy write_note is unchanged.";
