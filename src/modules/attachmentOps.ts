/**
 * Parent-item and attachment operations for write_item.attachmentOps.
 *
 * Offline, two-step protected write path: every action except findPdf is a
 * read-only preview first and requires the fresh preview digest to execute.
 * Only native Zotero item/attachment APIs and local file inspection helpers
 * are used. No direct database access, explicit database transactions,
 * dynamic code evaluation or network access exist in this module. Web
 * snapshots are imported from local HTML files only and URL attachments are
 * metadata-only links; no download or page fetch is ever performed.
 */

type Json = Record<string, any>;

export type AttachmentOpsAction =
  | "importFile"
  | "linkFile"
  | "linkUrl"
  | "importSnapshot"
  | "findPdf"
  | "rename"
  | "relocate"
  | "reparent"
  | "detach"
  | "trash";

export interface ParsedAttachmentOpsRequest {
  action: AttachmentOpsAction;
  libraryID?: number;
  libraryRef?: string;
  execute: boolean;
  expectedDigest?: string;
  parentKey?: string;
  attachmentKey?: string;
  attachmentKeys?: string[];
  candidatePaths?: string[];
  filePath?: string;
  newPath?: string;
  newName?: string;
  url?: string;
  urlHost?: string;
  title?: string;
  updateTitle?: boolean;
}

export interface AttachmentOpsErrorDetails {
  [key: string]: any;
}

export class AttachmentOpsError extends Error {
  readonly code: string;
  readonly details: AttachmentOpsErrorDetails;

  constructor(
    code: string,
    message: string,
    details: AttachmentOpsErrorDetails = {},
  ) {
    super(message);
    this.name = "AttachmentOpsError";
    this.code = code;
    this.details = details;
  }
}

export function isAttachmentOpsError(
  error: unknown,
): error is AttachmentOpsError {
  return error instanceof AttachmentOpsError;
}

function fail(
  code: string,
  message: string,
  details: AttachmentOpsErrorDetails = {},
): never {
  throw new AttachmentOpsError(code, message, details);
}

const ACTIONS: AttachmentOpsAction[] = [
  "importFile",
  "linkFile",
  "linkUrl",
  "importSnapshot",
  "findPdf",
  "rename",
  "relocate",
  "reparent",
  "detach",
  "trash",
];

const COMMON_KEYS = ["action", "libraryID", "libraryRef"];
const EXEC_KEYS = ["execute", "expectedDigest"];
const ACTION_FIELDS: Record<AttachmentOpsAction, string[]> = {
  importFile: ["parentKey", "filePath", "title"],
  linkFile: ["parentKey", "filePath", "title"],
  linkUrl: ["parentKey", "url", "title"],
  importSnapshot: ["parentKey", "filePath", "url", "title"],
  findPdf: ["parentKey", "candidatePaths"],
  rename: ["attachmentKey", "newName", "updateTitle"],
  relocate: ["attachmentKey", "newPath"],
  reparent: ["attachmentKeys", "parentKey"],
  detach: ["attachmentKeys"],
  trash: ["attachmentKeys"],
};
const FILE_ACTIONS = new Set<AttachmentOpsAction>([
  "importFile",
  "linkFile",
  "importSnapshot",
  "rename",
  "relocate",
]);
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MAX_KEY_LENGTH = 128;
const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 2000;
const MAX_TITLE_LENGTH = 300;
const MAX_NAME_LENGTH = 255;
const MAX_BATCH = 100;
const MAX_CANDIDATES = 20;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const HEX32 = /^[0-9a-f]{32}$/;
const ASCII_CONTROL = /[\u0000-\u001f\u007f]/;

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

function parseKeyValue(raw: unknown, field: string): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_KEY_LENGTH ||
    raw.trim().length === 0 ||
    ASCII_CONTROL.test(raw)
  ) {
    fail("invalid_request", `${field} must be a non-empty bounded key string without control characters`);
  }
  return raw;
}

function validateAbsolutePathString(raw: string): void {
  if (
    raw.length < 1 ||
    raw.length > MAX_PATH_LENGTH ||
    raw.includes("\u0000") ||
    ASCII_CONTROL.test(raw)
  ) {
    fail("invalid_path", "Path must be a non-empty bounded absolute path without control characters");
  }
  const driveAbsolute = /^[A-Za-z]:[\\/]/.test(raw);
  const uncAbsolute = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(raw);
  if (!driveAbsolute && !uncAbsolute) {
    fail("invalid_path", "Path must be an absolute local path");
  }
}

function parsePathValue(raw: unknown, field: string): string {
  if (typeof raw !== "string") {
    fail("invalid_request", `${field} must be a string absolute path`);
  }
  validateAbsolutePathString(raw);
  return raw;
}

function parseTitleValue(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_TITLE_LENGTH ||
    raw.trim().length === 0 ||
    ASCII_CONTROL.test(raw)
  ) {
    fail("invalid_request", "title must be a non-empty bounded string without control characters");
  }
  return raw;
}

function parseUrlValue(raw: unknown): { url: string; host: string } {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > MAX_URL_LENGTH) {
    fail("invalid_url", "url must be a bounded http or https URL");
  }
  if (ASCII_CONTROL.test(raw) || /\s/.test(raw)) {
    fail("invalid_url", "url must not contain whitespace or control characters");
  }
  let scheme: string;
  if (raw.startsWith("http://")) scheme = "http://";
  else if (raw.startsWith("https://")) scheme = "https://";
  else fail("invalid_url", "url must use http or https");
  const rest = raw.slice(scheme.length);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (!authority || authority.includes("@")) {
    fail("invalid_url", "url must have a host and must not contain user credentials");
  }
  let host: string;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) fail("invalid_url", "url host is invalid");
    const suffix = authority.slice(close + 1);
    if (suffix && !/^:\d{1,5}$/.test(suffix)) {
      fail("invalid_url", "url host is invalid");
    }
    host = authority.slice(1, close);
    if (!host || !/^[0-9a-f:.]+$/i.test(host)) {
      fail("invalid_url", "url host is invalid");
    }
  } else {
    const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(authority);
    if (!match) fail("invalid_url", "url host is invalid");
    host = match[1];
    if (match[2] && Number(match[2]) > 65535) {
      fail("invalid_url", "url port is invalid");
    }
    if (
      !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host) ||
      host.includes("..")
    ) {
      fail("invalid_url", "url host is invalid");
    }
  }
  return { url: raw, host: host.toLowerCase() };
}

function parseFileNameValue(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("invalid_request", "newName must be a string");
  }
  if (
    raw.length < 1 ||
    raw.length > MAX_NAME_LENGTH ||
    raw.trim().length === 0 ||
    raw === "." ||
    raw === ".." ||
    raw.includes("/") ||
    raw.includes("\\") ||
    ASCII_CONTROL.test(raw) ||
    raw.toLowerCase().endsWith(".lnk")
  ) {
    fail("invalid_file_name", "newName must be a plain non-empty file name without path separators or control characters");
  }
  return raw;
}

/**
 * Strict structural validation for write_item.attachmentOps. Runs after the
 * unified write permission gate and before any library, object, file or
 * native method access.
 */
export function parseAttachmentOpsEnvelope(
  input: unknown,
): ParsedAttachmentOpsRequest {
  if (Array.isArray(input)) {
    fail("invalid_request", "attachmentOps accepts exactly one request object; batch arrays are not supported");
  }
  if (!isPlainObject(input)) {
    fail("invalid_request", "attachmentOps must be an object");
  }
  if (typeof input.action !== "string" || !ACTIONS.includes(input.action as AttachmentOpsAction)) {
    fail("invalid_request", "action must be a supported attachmentOps action");
  }
  const action = input.action as AttachmentOpsAction;
  const allowed = new Set<string>([
    ...COMMON_KEYS,
    ...(action === "findPdf" ? [] : EXEC_KEYS),
    ...ACTION_FIELDS[action],
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail("invalid_request", "attachmentOps request contains an unsupported property for this action");
    }
  }
  const parsed: ParsedAttachmentOpsRequest = { action, execute: false };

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
  if (action !== "findPdf") {
    if (hasOwn(input, "execute")) {
      if (typeof input.execute !== "boolean") {
        fail("invalid_request", "execute must be a boolean");
      }
      parsed.execute = input.execute;
    }
    if (hasOwn(input, "expectedDigest")) {
      if (
        typeof input.expectedDigest !== "string" ||
        !HEX32.test(input.expectedDigest)
      ) {
        fail("invalid_request", "expectedDigest must be a 32-character lowercase hexadecimal digest");
      }
      parsed.expectedDigest = input.expectedDigest;
    }
    if (!parsed.execute && parsed.expectedDigest !== undefined) {
      fail("invalid_request", "expectedDigest is only valid when execute is true");
    }
  }

  const needsParent = [
    "importFile",
    "linkFile",
    "linkUrl",
    "importSnapshot",
    "findPdf",
    "reparent",
  ].includes(action);
  if (needsParent) {
    if (!hasOwn(input, "parentKey")) {
      fail("invalid_request", "parentKey is required for this action");
    }
    parsed.parentKey = parseKeyValue(input.parentKey, "parentKey");
  }

  switch (action) {
    case "importFile":
    case "linkFile": {
      if (!hasOwn(input, "filePath")) {
        fail("invalid_request", "filePath is required for this action");
      }
      parsed.filePath = parsePathValue(input.filePath, "filePath");
      if (hasOwn(input, "title")) parsed.title = parseTitleValue(input.title);
      break;
    }
    case "linkUrl": {
      if (!hasOwn(input, "url")) {
        fail("invalid_request", "url is required for this action");
      }
      const url = parseUrlValue(input.url);
      parsed.url = url.url;
      parsed.urlHost = url.host;
      if (hasOwn(input, "title")) parsed.title = parseTitleValue(input.title);
      break;
    }
    case "importSnapshot": {
      if (!hasOwn(input, "filePath")) {
        fail("invalid_request", "filePath is required for this action");
      }
      parsed.filePath = parsePathValue(input.filePath, "filePath");
      if (!hasOwn(input, "url")) {
        fail("invalid_request", "url is required for this action");
      }
      const url = parseUrlValue(input.url);
      parsed.url = url.url;
      parsed.urlHost = url.host;
      if (hasOwn(input, "title")) parsed.title = parseTitleValue(input.title);
      break;
    }
    case "findPdf": {
      if (!hasOwn(input, "candidatePaths") || !Array.isArray(input.candidatePaths)) {
        fail("invalid_request", "findPdf requires candidatePaths");
      }
      const raw = input.candidatePaths as unknown[];
      if (raw.length < 1 || raw.length > MAX_CANDIDATES) {
        fail("invalid_request", "candidatePaths must contain between 1 and 20 paths");
      }
      const paths: string[] = [];
      for (const item of raw) {
        if (typeof item !== "string") {
          fail("invalid_request", "candidatePaths must contain absolute path strings");
        }
        validateAbsolutePathString(item);
        paths.push(item);
      }
      parsed.candidatePaths = paths;
      break;
    }
    case "rename": {
      if (!hasOwn(input, "attachmentKey")) {
        fail("invalid_request", "attachmentKey is required for this action");
      }
      parsed.attachmentKey = parseKeyValue(input.attachmentKey, "attachmentKey");
      if (!hasOwn(input, "newName")) {
        fail("invalid_request", "newName is required for this action");
      }
      parsed.newName = parseFileNameValue(input.newName);
      if (hasOwn(input, "updateTitle")) {
        if (typeof input.updateTitle !== "boolean") {
          fail("invalid_request", "updateTitle must be a boolean");
        }
        parsed.updateTitle = input.updateTitle;
      } else {
        parsed.updateTitle = false;
      }
      break;
    }
    case "relocate": {
      if (!hasOwn(input, "attachmentKey")) {
        fail("invalid_request", "attachmentKey is required for this action");
      }
      parsed.attachmentKey = parseKeyValue(input.attachmentKey, "attachmentKey");
      if (!hasOwn(input, "newPath")) {
        fail("invalid_request", "newPath is required for this action");
      }
      parsed.newPath = parsePathValue(input.newPath, "newPath");
      break;
    }
    case "reparent":
    case "detach":
    case "trash": {
      if (!hasOwn(input, "attachmentKeys") || !Array.isArray(input.attachmentKeys)) {
        fail("invalid_request", "attachmentKeys must be an array for this action");
      }
      const raw = input.attachmentKeys as unknown[];
      if (raw.length < 1 || raw.length > MAX_BATCH) {
        fail("invalid_request", "attachmentKeys must contain between 1 and 100 keys");
      }
      const keys: string[] = [];
      const seen = new Set<string>();
      for (const item of raw) {
        const key = parseKeyValue(item, "attachmentKeys");
        if (seen.has(key)) {
          fail("duplicate_target", "attachmentKeys must not contain duplicate keys");
        }
        seen.add(key);
        keys.push(key);
      }
      parsed.attachmentKeys = keys;
      break;
    }
  }
  return parsed;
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

function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length
    ) {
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

function hashText(value: string): string {
  return md5HexString(value);
}

function hashOrNull(value: unknown): string | null {
  return typeof value === "string" ? md5HexString(value) : null;
}

function buildDigest(payload: any): string {
  return cyrb128Text(canonicalString(payload));
}

// ---------------------------------------------------------------------------
// Path and native API helpers
// ---------------------------------------------------------------------------

function isCallableObject(value: unknown): boolean {
  return (
    !!value && (typeof value === "object" || typeof value === "function")
  );
}

function getZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Zotero attachment API is unavailable");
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
    fail("native_api_unavailable", "Required native attachment API is unavailable");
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
    fail("native_api_unavailable", "Required native attachment API is unavailable");
  }
  return value;
}

function pathFilename(path: string): string {
  try {
    const api = (globalThis as any).PathUtils;
    if (api && typeof api.filename === "function") {
      const value = api.filename(path);
      if (typeof value === "string" && value.length > 0) return value;
    }
  } catch {
    // fall through to a separator-based fallback
  }
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function pathParent(path: string): string {
  try {
    const api = (globalThis as any).PathUtils;
    if (api && typeof api.parent === "function") {
      const value = api.parent(path);
      if (typeof value === "string") return value;
    }
  } catch {
    // fall through to a separator-based fallback
  }
  const normalized = String(path).replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  if (index < 0) return "";
  if (index === 0) return "/";
  return normalized.slice(0, index);
}

function pathJoin(dir: string, name: string): string {
  try {
    const api = (globalThis as any).PathUtils;
    if (api && typeof api.join === "function") {
      const value = api.join(dir, name);
      if (typeof value === "string") return value;
    }
  } catch {
    // fall through to OS.Path
  }
  try {
    const osPath = (globalThis as any).OS?.Path;
    if (osPath && typeof osPath.join === "function") {
      const value = osPath.join(dir, name);
      if (typeof value === "string") return value;
    }
  } catch {
    // fall through to a simple join
  }
  const separator = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + separator + name;
}

function normalizePath(path: string): string {
  let value = String(path);
  try {
    const api = (globalThis as any).PathUtils;
    if (api && typeof api.normalize === "function") {
      const normalized = api.normalize(value);
      if (typeof normalized === "string") value = normalized;
    } else {
      const osPath = (globalThis as any).OS?.Path;
      if (osPath && typeof osPath.normalize === "function") {
        const normalized = osPath.normalize(value);
        if (typeof normalized === "string") value = normalized;
      }
    }
  } catch {
    // Keep the original path; comparison below still normalizes separators.
  }
  value = value.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (value.length > 1 && value.endsWith("/") && !/^[A-Za-z]:\/$/.test(value)) {
    value = value.slice(0, -1);
  }
  return value;
}

function pathKey(path: string): string {
  return normalizePath(path).toLowerCase();
}

function isPathInside(parentPath: string, childPath: string): boolean {
  const parent = pathKey(parentPath);
  const child = pathKey(childPath);
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : parent + "/");
}

function endpointPath(value: any): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object") {
    const read = safeGet(value, "path");
    if (read.ok && typeof read.value === "string" && read.value.length > 0) {
      return read.value;
    }
  }
  return null;
}

function safeExtension(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  const ext = name.slice(index + 1);
  if (/^[A-Za-z0-9]{1,16}$/.test(ext)) return ext.toLowerCase();
  return "other";
}

function rawExtension(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  return name.slice(index).toLowerCase();
}

async function statRaw(path: string): Promise<{ status: "ok" | "missing" | "error"; stat?: any }> {
  const io = (globalThis as any).IOUtils;
  if (!io || typeof io.stat !== "function") {
    fail("native_api_unavailable", "IOUtils.stat is unavailable");
  }
  try {
    const stat = await io.stat(path);
    if (!stat || typeof stat !== "object") {
      return { status: "missing" };
    }
    return { status: "ok", stat };
  } catch (error: any) {
    const name = error && typeof error === "object" ? error.name : "";
    if (name === "NotFoundError" || name === "FileNotFoundError") {
      return { status: "missing" };
    }
    return { status: "error" };
  }
}

function requireMd5Api(z: any): void {
  const internal = z.Utilities?.Internal;
  if (!internal || typeof internal.md5Async !== "function") {
    fail("native_api_unavailable", "Native file checksum API is unavailable");
  }
}

async function readContentMd5(z: any, path: string): Promise<string> {
  requireMd5Api(z);
  let value: any;
  try {
    value = await z.Utilities.Internal.md5Async(path);
  } catch {
    fail("file_unreadable", "File could not be read for checksum");
  }
  if (typeof value !== "string" || !/^[0-9a-fA-F]{32}$/.test(value)) {
    fail("file_unreadable", "File could not be read for checksum");
  }
  return value.toLowerCase();
}

interface CheckedFile {
  path: string;
  key: string;
  filename: string;
  size: number;
  contentMd5: string;
}

async function checkRegularFile(z: any, path: string): Promise<CheckedFile> {
  const filename = pathFilename(path);
  if (filename.toLowerCase().endsWith(".lnk")) {
    fail("invalid_file_name", "Windows shortcut files are not supported");
  }
  requireMd5Api(z);
  const statResult = await statRaw(path);
  if (statResult.status === "missing") {
    fail("file_not_found", "File does not exist");
  }
  if (statResult.status === "error") {
    fail("file_unreadable", "File could not be inspected");
  }
  const stat = statResult.stat;
  if (!stat || typeof stat !== "object") {
    fail("file_unreadable", "File could not be inspected");
  }
  if (stat.type !== "regular") {
    fail("not_regular_file", "Path is not a regular file");
  }
  const size = stat.size;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
    fail("file_unreadable", "File size is unavailable");
  }
  if (size > MAX_FILE_SIZE) {
    fail("file_too_large", "File exceeds the 100 MiB limit");
  }
  const contentMd5 = await readContentMd5(z, path);
  return {
    path,
    key: pathKey(path),
    filename,
    size,
    contentMd5,
  };
}

function requireStorageApi(z: any): void {
  requireFunction(z, "getStorageDirectory");
  const attachments = requireObject(z, "Attachments");
  requireFunction(attachments, "getStorageDirectory");
}

function storageRootPath(z: any): string {
  requireStorageApi(z);
  let value: any;
  try {
    value = z.getStorageDirectory();
  } catch {
    fail("native_api_shape_unexpected", "Storage directory could not be resolved");
  }
  const path = endpointPath(value);
  if (!path) {
    fail("native_api_shape_unexpected", "Storage directory could not be resolved");
  }
  return path;
}

function attachmentStorageDirectory(z: any, item: any): string {
  requireStorageApi(z);
  let value: any;
  try {
    value = z.Attachments.getStorageDirectory(item);
  } catch {
    fail("native_api_shape_unexpected", "Attachment storage directory could not be resolved");
  }
  const path = endpointPath(value);
  if (!path) {
    fail("native_api_shape_unexpected", "Attachment storage directory could not be resolved");
  }
  return path;
}

// ---------------------------------------------------------------------------
// Native object validation and lookup
// ---------------------------------------------------------------------------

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
  const libraries = requireObject(z, "Libraries");
  requireFunction(libraries, "get");
  const userRead = safeGet(libraries, "userLibraryID");
  if (!userRead.ok || positiveSafeInteger(userRead.value) === null) {
    fail("native_api_unavailable", "Zotero user library is unavailable");
  }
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
    fail("native_api_unavailable", "Native item removal API is unavailable for recovery");
  }
}

interface LibraryContext {
  libraryID: number;
  library: any;
  editable: boolean;
  filesEditable: boolean;
}

function resolveLibraryContext(
  z: any,
  req: ParsedAttachmentOpsRequest,
  isFileAction: boolean,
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
  const filesRead = safeGet(library, "filesEditable");
  if (
    !editableRead.ok ||
    typeof editableRead.value !== "boolean" ||
    !filesRead.ok ||
    typeof filesRead.value !== "boolean"
  ) {
    fail("library_permission_unknown", "Library permissions could not be determined");
  }
  if (editableRead.value !== true) {
    fail("library_not_editable", "Selected library is not editable");
  }
  if (isFileAction && filesRead.value !== true) {
    fail("library_files_not_editable", "Selected library does not allow file changes");
  }
  return {
    libraryID: resolved,
    library,
    editable: true,
    filesEditable: filesRead.value === true,
  };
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

async function lookupItemByKey(
  z: any,
  libraryID: number,
  key: string,
  kind: "parent" | "item",
): Promise<any> {
  const items = requireObject(z, "Items");
  requireFunction(items, "getByLibraryAndKeyAsync");
  let item: any;
  try {
    item = await items.getByLibraryAndKeyAsync(libraryID, key);
  } catch {
    fail("native_api_shape_unexpected", "Item lookup failed");
  }
  if (!item) {
    fail(
      kind === "parent" ? "parent_not_found" : "item_not_found",
      kind === "parent"
        ? "Parent item was not found in the selected library"
        : "Item was not found in the selected library",
    );
  }
  const idRead = safeGet(item, "id");
  const keyRead = safeGet(item, "key");
  const libRead = safeGet(item, "libraryID");
  if (!idRead.ok || !keyRead.ok || !libRead.ok) {
    fail("native_api_shape_unexpected", "Item lookup returned an unexpected shape");
  }
  const id = positiveSafeInteger(idRead.value);
  if (
    id === null ||
    typeof keyRead.value !== "string" ||
    keyRead.value !== key ||
    libRead.value !== libraryID
  ) {
    fail("identity_mismatch", "Item lookup returned a mismatched identity");
  }
  await requireLoadedItem(item);
  if (!itemIdentityEquals(item, id, key, libraryID)) {
    fail("native_api_shape_unexpected", "Item identity changed while loading item data");
  }
  return item;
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

function readParentRefs(item: any): { parentID: number | null; parentKey: string | null } {
  const pid = safeGet(item, "parentID");
  const pkey = safeGet(item, "parentKey");
  if (!pid.ok || !pkey.ok) {
    fail("native_api_shape_unexpected", "Parent reference could not be read");
  }
  return {
    parentID: normalizeParentID(pid.value),
    parentKey: normalizeParentKey(pkey.value),
  };
}

function readField(item: any, field: string): any {
  const fn = (() => {
    try {
      return item?.getField;
    } catch {
      return undefined;
    }
  })();
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Required native item field API is unavailable");
  }
  try {
    return fn.call(item, field);
  } catch {
    fail("native_api_shape_unexpected", "Item field could not be read");
  }
}

function readOptionalField(item: any, field: string): any {
  try {
    const fn = item?.getField;
    if (typeof fn !== "function") return null;
    return fn.call(item, field);
  } catch {
    return null;
  }
}

async function acquireParent(
  z: any,
  libraryID: number,
  key: string,
): Promise<{ item: any; id: number; key: string }> {
  const item = await lookupItemByKey(z, libraryID, key, "parent");
  const identity = readIdentity(item, libraryID);
  if (identity.key !== key) {
    fail("identity_mismatch", "Parent identity did not match the requested key");
  }
  if (!readFlag(item, "isRegularItem")) {
    fail("parent_not_regular", "Parent item is not a regular item");
  }
  if (readDeleted(item) === true) {
    fail("parent_in_trash", "Parent item is in the trash");
  }
  return { item, id: identity.id, key: identity.key };
}

async function acquireAttachment(
  z: any,
  libraryID: number,
  key: string,
  options: {
    nonAttachmentCode?: string;
    trashedCode?: string;
    allowedLinkModes?: number[];
  } = {},
): Promise<{
  item: any;
  id: number;
  key: string;
  linkMode: number;
  parentID: number | null;
  parentKey: string | null;
}> {
  const item = await lookupItemByKey(z, libraryID, key, "item");
  const identity = readIdentity(item, libraryID);
  if (identity.key !== key) {
    fail("identity_mismatch", "Attachment identity did not match the requested key");
  }
  if (!readFlag(item, "isAttachment")) {
    fail(
      options.nonAttachmentCode || "not_attachment",
      "Selected item is not an attachment",
    );
  }
  if (readDeleted(item) === true) {
    fail(
      options.trashedCode || "attachment_in_trash",
      "Attachment is in the trash",
    );
  }
  const linkMode = readLinkMode(item);
  if (
    options.allowedLinkModes &&
    !options.allowedLinkModes.includes(linkMode)
  ) {
    fail("unsupported_link_mode", "Attachment link mode is not supported for this action");
  }
  const refs = readParentRefs(item);
  return {
    item,
    id: identity.id,
    key: identity.key,
    linkMode,
    parentID: refs.parentID,
    parentKey: refs.parentKey,
  };
}

async function readFreshItem(z: any, id: number): Promise<any | null> {
  const items = requireObject(z, "Items");
  for (const method of ["unload", "registerObject", "getAsync"]) {
    requireFunction(items, method);
  }
  try {
    items.unload(id);
  } catch {
    fail("native_api_shape_unexpected", "Fresh item read-back failed");
  }
  let fresh: any;
  try {
    fresh = await items.getAsync(id, { noCache: true });
  } catch {
    fail("native_api_shape_unexpected", "Fresh item read-back failed");
  }
  if (!fresh || typeof fresh !== "object") return null;
  try {
    items.registerObject(fresh);
  } catch {
    fail("native_api_shape_unexpected", "Fresh item read-back failed");
  }
  await requireLoadedItem(fresh);
  return fresh;
}

async function attachmentFilePath(
  item: any,
  failOnError: boolean,
): Promise<string | null> {
  let fn: any;
  try {
    fn = item?.getFilePathAsync;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Native attachment path API is unavailable");
  }
  let value: unknown;
  try {
    value = await fn.call(item);
  } catch {
    if (failOnError) {
      fail("native_api_shape_unexpected", "Attachment file path could not be resolved");
    }
    return null;
  }
  if (typeof value === "string" && value.length > 0) return value;
  if (value === false || value === null || value === undefined || value === "") {
    return null;
  }
  if (failOnError) {
    fail("native_api_shape_unexpected", "Attachment file path had an unexpected shape");
  }
  return null;
}

function fallbackAttachmentPath(item: any): string | null {
  const read = safeGet(item, "attachmentPath");
  if (!read.ok || typeof read.value !== "string" || read.value.length === 0) {
    return null;
  }
  return read.value;
}

interface ChildInfo {
  item: any;
  id: number;
  key: string;
  linkMode: number;
  parentID: number | null;
  parentKey: string | null;
}

async function listParentChildren(
  z: any,
  libraryID: number,
  parent: any,
  parentId: number,
  parentKey: string,
): Promise<ChildInfo[]> {
  let fn: any;
  try {
    fn = parent?.getAttachments;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") {
    fail("native_api_unavailable", "Native parent attachment list API is unavailable");
  }
  await requireLoadedItem(parent);
  if (!itemIdentityEquals(parent, parentId, parentKey, libraryID)) {
    fail("attachment_relation_invalid", "Parent attachment relation is invalid");
  }
  let ids: unknown;
  try {
    ids = fn.call(parent);
  } catch {
    fail("attachment_relation_invalid", "Parent attachment list could not be read");
  }
  if (!Array.isArray(ids)) {
    fail("attachment_relation_invalid", "Parent attachment list had an unexpected shape");
  }
  const seen = new Set<number>();
  const result: ChildInfo[] = [];
  for (const rawId of ids) {
    const id = positiveSafeInteger(rawId);
    if (id === null || seen.has(id)) {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    seen.add(id);
    let item: any;
    try {
      item = await z.Items.getAsync(id);
    } catch {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    if (!item || typeof item !== "object") {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    const itemId = safeGet(item, "id");
    const itemKey = safeGet(item, "key");
    const itemLib = safeGet(item, "libraryID");
    if (
      !itemId.ok ||
      !itemKey.ok ||
      !itemLib.ok ||
      itemId.value !== id ||
      typeof itemKey.value !== "string" ||
      itemKey.value.length === 0 ||
      itemLib.value !== libraryID
    ) {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    let isAttachment = false;
    try {
      const typeFn = item.isAttachment;
      if (typeof typeFn !== "function") {
        fail("attachment_relation_invalid", "Parent attachment relation is invalid");
      }
      isAttachment = typeFn.call(item) === true;
    } catch (error) {
      if (isAttachmentOpsError(error)) throw error;
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    let deleted: boolean;
    try {
      deleted = readDeleted(item);
    } catch {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    if (!isAttachment || deleted !== false) {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    await requireLoadedItem(item);
    if (!itemIdentityEquals(item, id, itemKey.value as string, libraryID)) {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    let linkMode: number;
    let refs: { parentID: number | null; parentKey: string | null };
    try {
      linkMode = readLinkMode(item);
      refs = readParentRefs(item);
    } catch {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    if (refs.parentID !== parentId || refs.parentKey !== parentKey) {
      fail("attachment_relation_invalid", "Parent attachment relation is invalid");
    }
    result.push({
      item,
      id,
      key: itemKey.value as string,
      linkMode,
      parentID: refs.parentID,
      parentKey: refs.parentKey,
    });
  }
  result.sort((a, b) => a.id - b.id);
  return result;
}

interface LiveAttachment {
  item: any;
  id: number;
  key: string;
  linkMode: number;
  path: string | null;
}

async function listLiveAttachments(
  z: any,
  libraryID: number,
): Promise<LiveAttachment[]> {
  const items = requireObject(z, "Items");
  requireFunction(items, "getAll");
  let raw: unknown;
  try {
    raw = await items.getAll(libraryID, false, false, false);
  } catch {
    fail("native_api_shape_unexpected", "Library attachment list could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Library attachment list had an unexpected shape");
  }
  const result: LiveAttachment[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      fail("native_api_shape_unexpected", "Library attachment list had an unexpected shape");
    }
    // getAll() items only guarantee primary data; this path reads only item
    // type/deleted/linkMode/path accessors available on unloaded entries.
    const identity = readIdentity(item, libraryID);
    if (seen.has(identity.id)) {
      fail("native_api_shape_unexpected", "Library attachment list contained duplicate identity");
    }
    seen.add(identity.id);
    const isAttachment = readFlag(item, "isAttachment");
    const deleted = readDeleted(item);
    if (!isAttachment) continue;
    if (deleted === true) continue;
    const linkMode = readLinkMode(item);
    let path = await attachmentFilePath(item, true);
    if (!path) path = fallbackAttachmentPath(item);
    result.push({ item, id: identity.id, key: identity.key, linkMode, path });
  }
  result.sort((a, b) => a.id - b.id);
  return result;
}

interface ChildSummary {
  key: string;
  id: number;
  linkMode: number;
  filename: string | null;
  filenameHash: string | null;
  size: number | null;
  contentMd5: string | null;
  titleHash: string | null;
  urlHash: string | null;
}

async function summarizeChild(z: any, child: ChildInfo): Promise<{
  summary: ChildSummary;
  contentKey: string | null;
  nameKey: string | null;
}> {
  let path: string | null = null;
  try {
    path = await attachmentFilePath(child.item, false);
  } catch {
    path = null;
  }
  let filename: string | null = null;
  if (path) filename = pathFilename(path);
  if (!filename) {
    const fallback = safeGet(child.item, "attachmentFilename");
    if (fallback.ok && typeof fallback.value === "string" && fallback.value.length > 0) {
      filename = fallback.value;
    }
  }
  let size: number | null = null;
  let contentMd5: string | null = null;
  let contentKey: string | null = null;
  if (path) {
    try {
      const statResult = await statRaw(path);
      if (
        statResult.status === "ok" &&
        statResult.stat &&
        statResult.stat.type === "regular" &&
        typeof statResult.stat.size === "number" &&
        statResult.stat.size >= 0 &&
        statResult.stat.size <= MAX_FILE_SIZE
      ) {
        size = statResult.stat.size;
        const internal = z.Utilities?.Internal;
        if (internal && typeof internal.md5Async === "function") {
          const md5 = await internal.md5Async(path);
          if (typeof md5 === "string" && /^[0-9a-fA-F]{32}$/.test(md5)) {
            contentMd5 = md5.toLowerCase();
            contentKey = contentMd5 + ":" + String(size);
          }
        }
      } else if (statResult.status === "ok" && statResult.stat) {
        size =
          typeof statResult.stat.size === "number" && statResult.stat.size >= 0
            ? statResult.stat.size
            : null;
      }
    } catch {
      contentMd5 = null;
      contentKey = null;
    }
  }
  const title = readOptionalField(child.item, "title");
  const url = readOptionalField(child.item, "url");
  return {
    summary: {
      key: child.key,
      id: child.id,
      linkMode: child.linkMode,
      filename,
      filenameHash: filename ? hashText(filename) : null,
      size,
      contentMd5,
      titleHash: hashOrNull(title),
      urlHash: hashOrNull(url),
    },
    contentKey,
    nameKey: filename ? filename.toLowerCase() : null,
  };
}

async function describeChildren(
  z: any,
  children: ChildInfo[],
): Promise<{
  summaries: ChildSummary[];
  sameNameKeys: string[] | null;
  identicalKeys: string[] | null;
  entries: Array<{ summary: ChildSummary; contentKey: string | null; nameKey: string | null }>;
}> {
  const entries = [];
  for (const child of children) {
    entries.push(await summarizeChild(z, child));
  }
  const summaries = entries.map((entry) => entry.summary);
  return { summaries, sameNameKeys: null, identicalKeys: null, entries };
}

async function collectParentState(
  z: any,
  parent: { item: any; id: number; key: string },
  children: ChildInfo[],
): Promise<Json> {
  const described = await describeChildren(z, children);
  return {
    key: parent.key,
    id: parent.id,
    deleted: false,
    childCount: children.length,
    children: described.summaries.map((summary) => ({
      key: summary.key,
      id: summary.id,
      linkMode: summary.linkMode,
      filenameHash: summary.filenameHash,
      size: summary.size,
      contentMd5: summary.contentMd5,
      titleHash: summary.titleHash,
      urlHash: summary.urlHash,
    })),
  };
}

function parentWarnings(described: Awaited<ReturnType<typeof describeChildren>>, file: CheckedFile): {
  warnings: string[];
  sameNameKeys: string[];
  identicalKeys: string[];
  sameNameCount: number;
  identicalCount: number;
} {
  const allSameName: string[] = [];
  const allIdentical: string[] = [];
  for (const entry of described.entries) {
    const { summary, contentKey, nameKey } = entry;
    if (nameKey && nameKey === file.filename.toLowerCase()) {
      const sameContent =
        contentKey !== null &&
        summary.contentMd5 === file.contentMd5 &&
        summary.size === file.size;
      if (!sameContent) allSameName.push(summary.key);
    }
    if (
      contentKey !== null &&
      summary.contentMd5 === file.contentMd5 &&
      summary.size === file.size
    ) {
      allIdentical.push(summary.key);
    }
  }
  const sortKeys = (keys: string[]) =>
    [...new Set(keys)].sort(sortUTF16).slice(0, MAX_BATCH);
  const sameNameKeys = sortKeys(allSameName);
  const identicalKeys = sortKeys(allIdentical);
  const warnings: string[] = [];
  if (sameNameKeys.length) warnings.push("same_name_existing_attachment");
  if (identicalKeys.length) warnings.push("identical_content_existing_attachment");
  return {
    warnings,
    sameNameKeys,
    identicalKeys,
    sameNameCount: allSameName.length,
    identicalCount: allIdentical.length,
  };
}

// ---------------------------------------------------------------------------
// Recovery helpers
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

async function verifyItemGone(
  z: any,
  id: number,
  filePath: string | null,
  storageDir: string | null,
): Promise<boolean> {
  try {
    const fresh = await readFreshItem(z, id);
    if (fresh) return false;
  } catch {
    return false;
  }
  for (const path of [filePath, storageDir]) {
    if (!path) continue;
    const statResult = await statRaw(path);
    if (statResult.status !== "missing") return false;
  }
  return true;
}

async function eraseCreatedAttachment(
  z: any,
  item: any,
  id: number,
  filePath: string | null,
  storageDir: string | null,
): Promise<{ attempted: boolean; recovered: boolean }> {
  if (positiveSafeInteger(id) === null) {
    return { attempted: false, recovered: false };
  }
  const erased = await eraseNative(z, item, id);
  if (!erased) return { attempted: true, recovered: false };
  const gone = await verifyItemGone(z, id, filePath, storageDir);
  return { attempted: true, recovered: gone };
}

async function findNewChildAfterFailure(
  z: any,
  libraryID: number,
  parent: { item: any; id: number; key: string },
  beforeIds: Set<number>,
  match: (child: ChildInfo) => Promise<boolean>,
): Promise<ChildInfo | null> {
  let children: ChildInfo[];
  try {
    children = await listParentChildren(z, libraryID, parent.item, parent.id, parent.key);
  } catch {
    return null;
  }
  const candidates: ChildInfo[] = [];
  for (const child of children) {
    if (beforeIds.has(child.id)) continue;
    try {
      if (await match(child)) candidates.push(child);
    } catch {
      // Unknown candidate; never erase unless identity clearly matches.
    }
  }
  return candidates.length === 1 ? candidates[0] : null;
}

async function recoverCreateFailure(
  z: any,
  libraryID: number,
  parent: { item: any; id: number; key: string },
  beforeIds: Set<number>,
  match: (child: ChildInfo) => Promise<boolean>,
): Promise<{ attempted: boolean; recovered: boolean }> {
  const candidate = await findNewChildAfterFailure(z, libraryID, parent, beforeIds, match);
  if (!candidate) return { attempted: false, recovered: false };
  let filePath: string | null = null;
  let storageDir: string | null = null;
  if (candidate.linkMode === 2 || candidate.linkMode === 3) {
    return await eraseCreatedAttachment(z, candidate.item, candidate.id, null, null);
  }
  try {
    filePath = await attachmentFilePath(candidate.item, false);
  } catch {
    filePath = null;
  }
  try {
    storageDir = attachmentStorageDirectory(z, candidate.item);
  } catch {
    storageDir = null;
  }
  return await eraseCreatedAttachment(
    z,
    candidate.item,
    candidate.id,
    filePath,
    storageDir,
  );
}

function errorDetailsForRecovery(
  cause: string,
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
    recoveryAttempted: recovery.attempted,
    recovered: recovery.recovered,
    cause,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Preview/execute plan scaffolding
// ---------------------------------------------------------------------------

interface PlanBase {
  req?: ParsedAttachmentOpsRequest;
  action: AttachmentOpsAction;
  libraryID: number;
  editable: boolean;
  wouldChange: boolean;
  warnings: string[];
  previewDigest: string;
  before: any;
  after: any;
  planned: any;
  safeCounts: Json;
  extraPreview?: Json;
}

function staleDetails(plan: PlanBase): Json {
  return {
    currentDigest: plan.previewDigest,
    wouldChange: plan.wouldChange,
    editable: plan.editable,
    ...plan.safeCounts,
  };
}

function previewResponse(plan: PlanBase): Json {
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    action: plan.action,
    libraryID: plan.libraryID,
    previewDigest: plan.previewDigest,
    wouldChange: plan.wouldChange,
    editable: plan.editable,
    warnings: plan.warnings,
    before: plan.before,
    after: plan.after,
    planned: plan.planned,
    ...(plan.extraPreview || {}),
  };
}

function requireExecuteDigest(req: ParsedAttachmentOpsRequest): void {
  if (req.execute && req.expectedDigest === undefined) {
    fail("preview_required", "execute requires expectedDigest from a fresh preview");
  }
}

// ---------------------------------------------------------------------------
// importFile
// ---------------------------------------------------------------------------

async function planImportFile(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  requireFunction(requireObject(z, "Attachments"), "importFromFile");
  checkEraseCapability(z);
  requireStorageApi(z);
  const parent = await acquireParent(z, ctx.libraryID, req.parentKey as string);
  const children = await listParentChildren(z, ctx.libraryID, parent.item, parent.id, parent.key);
  const file = await checkRegularFile(z, req.filePath as string);
  const described = await describeChildren(z, children);
  const warnInfo = parentWarnings(described, file);
  const warnings = warnInfo.warnings;
  const sourceNameHash = hashText(file.filename);
  const titleHash = req.title !== undefined ? hashText(req.title) : null;
  const planned = {
    parentKey: parent.key,
    parentId: parent.id,
    titleHash,
    sourceNameHash,
    size: file.size,
    contentMd5: file.contentMd5,
    linkMode: 0,
    existingSameNameChildCount: warnInfo.sameNameCount,
    identicalContentChildCount: warnInfo.identicalCount,
    existingSameNameKeys: warnInfo.sameNameKeys,
    existingIdenticalContentKeys: warnInfo.identicalKeys,
  };
  const before = await collectParentState(z, parent, children);
  const after = {
    parentKey: parent.key,
    parentId: parent.id,
    attachment: {
      linkMode: 0,
      parentKey: parent.key,
      size: file.size,
      contentMd5: file.contentMd5,
      titleHash,
      sourceNameHash,
    },
  };
  const digestInput = {
    v: 1,
    action: "importFile",
    libraryID: ctx.libraryID,
    params: {
      parentKey: req.parentKey,
      filePath: normalizePath(file.path),
      title: req.title ?? null,
    },
    parent: before,
    source: {
      normalizedPath: normalizePath(file.path),
      nameHash: sourceNameHash,
      size: file.size,
      contentMd5: file.contentMd5,
    },
    planned,
    warnings,
    wouldChange: true,
  };
  return {
    action: "importFile",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: true,
    warnings,
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    safeCounts: {
      existingSameNameChildCount: warnInfo.sameNameCount,
      identicalContentChildCount: warnInfo.identicalCount,
    },
    extraPreview: {
      existingSameNameKeys: warnInfo.sameNameKeys,
      identicalContentExistingKeys: warnInfo.identicalKeys,
    },
    parent,
    beforeChildren: children,
    beforeIds: new Set<number>(children.map((child) => child.id)),
    file,
    titleHash,
    sourceNameHash,
  };
}

async function executeImportFile(z: any, plan: any): Promise<Json> {
  const parent = plan.parent;
  const req = plan.req as ParsedAttachmentOpsRequest;
  const file: CheckedFile = plan.file;
  let created: any = null;
  try {
    const options: Json = {
      file: file.path,
      parentItemID: parent.id,
    };
    if (req.title !== undefined) options.title = req.title;
    created = await z.Attachments.importFromFile(options);
  } catch {
    const recovery = await recoverCreateFailure(
      z,
      plan.libraryID,
      parent,
      plan.beforeIds,
      async (child) => {
        if (child.linkMode !== 0) return false;
        const info = await summarizeChild(z, child);
        return (
          info.summary.size === file.size &&
          info.summary.contentMd5 === file.contentMd5
        );
      },
    );
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Native file import failed and the created attachment could not be confirmed as removed",
        errorDetailsForRecovery("write_failed", recovery),
      );
    }
    fail(
      "write_failed",
      recovery.attempted
        ? "Native file import failed; the partially created attachment was removed and verified"
        : "Native file import failed",
      errorDetailsForRecovery("write_failed", recovery),
    );
  }
  const createdIdRead = safeGet(created, "id");
  const createdKeyRead = safeGet(created, "key");
  const createdId = positiveSafeInteger(createdIdRead.value);
  let createdKey =
    createdKeyRead.ok && typeof createdKeyRead.value === "string" && createdKeyRead.value.length > 0
      ? (createdKeyRead.value as string)
      : null;
  let readbackOk = false;
  let filePath: string | null = null;
  let storageDir: string | null = null;
  try {
    if (createdId === null || createdKey === null) {
      fail("native_api_shape_unexpected", "Created attachment identity was incomplete");
    }
    const fresh = await readFreshItem(z, createdId);
    if (!fresh) fail("readback_mismatch", "Created attachment could not be read back");
    const identity = readIdentity(fresh, plan.libraryID);
    if (identity.id !== createdId || identity.key !== createdKey) {
      fail("readback_mismatch", "Created attachment identity changed");
    }
    if (!readFlag(fresh, "isAttachment")) {
      fail("readback_mismatch", "Created item is not an attachment");
    }
    if (readDeleted(fresh) !== false) {
      fail("readback_mismatch", "Created attachment is not active");
    }
    if (readLinkMode(fresh) !== 0) {
      fail("readback_mismatch", "Created attachment link mode is unexpected");
    }
    const refs = readParentRefs(fresh);
    if (refs.parentID !== parent.id || refs.parentKey !== parent.key) {
      fail("readback_mismatch", "Created attachment parent is unexpected");
    }
    const title = readField(fresh, "title");
    const url = readField(fresh, "url");
    const contentType = safeGet(fresh, "attachmentContentType");
    if (
      typeof title !== "string" ||
      title.length === 0 ||
      (req.title !== undefined && title !== req.title) ||
      (typeof url !== "string" && url !== false && url !== null && url !== undefined) ||
      !contentType.ok ||
      typeof contentType.value !== "string"
    ) {
      fail("readback_mismatch", "Created attachment fields are unexpected");
    }
    filePath = await attachmentFilePath(fresh, true);
    if (!filePath) fail("readback_mismatch", "Created attachment file is missing");
    storageDir = attachmentStorageDirectory(z, fresh);
    if (!isPathInside(storageDir, filePath)) {
      fail("readback_mismatch", "Created attachment file is outside its storage directory");
    }
    const statResult = await statRaw(filePath);
    if (
      statResult.status !== "ok" ||
      !statResult.stat ||
      statResult.stat.type !== "regular"
    ) {
      fail("readback_mismatch", "Created attachment file is not a regular file");
    }
    const copyMd5 = await readContentMd5(z, filePath);
    const copySize = statResult.stat.size;
    if (copyMd5 !== file.contentMd5 || copySize !== file.size) {
      fail("readback_mismatch", "Created attachment copy does not match the source");
    }
    const sourceStat = await statRaw(file.path);
    if (
      sourceStat.status !== "ok" ||
      !sourceStat.stat ||
      sourceStat.stat.type !== "regular" ||
      sourceStat.stat.size !== file.size
    ) {
      fail("readback_mismatch", "Source file changed during import");
    }
    const sourceMd5 = await readContentMd5(z, file.path);
    if (sourceMd5 !== file.contentMd5) {
      fail("readback_mismatch", "Source file content changed during import");
    }
    readbackOk = true;
  } catch (error) {
    if (!isAttachmentOpsError(error)) {
      // treated as readback mismatch below
    }
  }
  if (!readbackOk) {
    const recovery = await eraseCreatedAttachment(
      z,
      created,
      createdId as number,
      filePath,
      storageDir,
    );
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Imported attachment could not be verified and could not be confirmed as removed",
        errorDetailsForRecovery("readback_mismatch", recovery),
      );
    }
    fail(
      "readback_mismatch",
      recovery.attempted
        ? "Imported attachment could not be verified; the created attachment was removed and verified"
        : "Imported attachment could not be verified",
      errorDetailsForRecovery("readback_mismatch", recovery),
    );
  }
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "importFile",
    libraryID: plan.libraryID,
    parent: { key: parent.key, id: parent.id },
    attachment: {
      key: createdKey,
      id: createdId,
      linkMode: 0,
      exists: true,
      size: file.size,
      contentMd5: file.contentMd5,
    },
    warnings: plan.warnings,
    changed: true,
    verified: true,
    readback: true,
    recoverable: false,
    recovery: { attempted: false, recovered: false },
  };
}

// ---------------------------------------------------------------------------
// linkFile
// ---------------------------------------------------------------------------

async function planLinkFile(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  requireFunction(requireObject(z, "Attachments"), "linkFromFile");
  checkEraseCapability(z);
  requireStorageApi(z);
  const parent = await acquireParent(z, ctx.libraryID, req.parentKey as string);
  const children = await listParentChildren(z, ctx.libraryID, parent.item, parent.id, parent.key);
  const file = await checkRegularFile(z, req.filePath as string);
  const storageRoot = storageRootPath(z);
  if (isPathInside(storageRoot, file.path)) {
    fail("target_inside_storage", "Target file is inside the Zotero storage directory");
  }
  const live = await listLiveAttachments(z, ctx.libraryID);
  for (const other of live) {
    if (other.linkMode === 2 && other.path && pathKey(other.path) === file.key) {
      fail("path_conflict", "Another live attachment already links this exact path");
    }
  }
  const described = await describeChildren(z, children);
  const warnInfo = parentWarnings(described, file);
  const identicalOtherKeys: string[] = [];
  for (const other of live) {
    if (!other.path) continue;
    await (async () => {
      try {
        const statResult = await statRaw(other.path as string);
        if (
          statResult.status !== "ok" ||
          !statResult.stat ||
          statResult.stat.type !== "regular" ||
          statResult.stat.size !== file.size ||
          statResult.stat.size > MAX_FILE_SIZE
        ) {
          return;
        }
        const md5 = await readContentMd5(z, other.path as string);
        if (md5 === file.contentMd5) identicalOtherKeys.push(other.key);
      } catch {
        // Unreadable unrelated attachment content does not block linking.
      }
    })();
  }
  const identicalOther = [...new Set(identicalOtherKeys)].sort(sortUTF16).slice(0, MAX_BATCH);
  const warnings = [...warnInfo.warnings];
  if (identicalOther.length) warnings.push("identical_content_other_attachment");
  const sourceNameHash = hashText(file.filename);
  const titleHash = req.title !== undefined ? hashText(req.title) : null;
  const planned = {
    linkMode: 2,
    parentKey: parent.key,
    parentId: parent.id,
    titleHash,
    sourceNameHash,
    size: file.size,
    contentMd5: file.contentMd5,
    exists: true,
    existingSameNameChildCount: warnInfo.sameNameCount,
    identicalContentChildCount: warnInfo.identicalCount,
    identicalContentOtherCount: identicalOther.length,
  };
  const before = await collectParentState(z, parent, children);
  const after = {
    parentKey: parent.key,
    parentId: parent.id,
    attachment: {
      linkMode: 2,
      parentKey: parent.key,
      size: file.size,
      contentMd5: file.contentMd5,
      pathHash: hashText(pathKey(file.path)),
      titleHash,
      sourceNameHash,
    },
  };
  const digestInput = {
    v: 1,
    action: "linkFile",
    libraryID: ctx.libraryID,
    params: {
      parentKey: req.parentKey,
      filePath: normalizePath(file.path),
      title: req.title ?? null,
    },
    parent: before,
    source: {
      normalizedPath: normalizePath(file.path),
      nameHash: sourceNameHash,
      size: file.size,
      contentMd5: file.contentMd5,
    },
    conflicts: { storageRoot: pathKey(storageRoot), liveLinkedPaths: live.filter((x) => x.linkMode === 2 && x.path).map((x) => pathKey(x.path as string)).sort(sortUTF16) },
    identicalOtherKeys: identicalOther,
    planned,
    warnings,
    wouldChange: true,
  };
  return {
    action: "linkFile",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: true,
    warnings,
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    safeCounts: {
      existingSameNameChildCount: warnInfo.sameNameCount,
      identicalContentOtherCount: identicalOther.length,
    },
    extraPreview: {
      existingSameNameKeys: warnInfo.sameNameKeys,
      identicalContentOtherKeys: identicalOther,
    },
    parent,
    beforeIds: new Set<number>(children.map((child) => child.id)),
    file,
    titleHash,
    sourceNameHash,
  };
}

async function executeLinkFile(z: any, plan: any): Promise<Json> {
  const parent = plan.parent;
  const req = plan.req as ParsedAttachmentOpsRequest;
  const file: CheckedFile = plan.file;
  let created: any = null;
  try {
    const options: Json = {
      file: file.path,
      parentItemID: parent.id,
    };
    if (req.title !== undefined) options.title = req.title;
    created = await z.Attachments.linkFromFile(options);
  } catch {
    const recovery = await recoverCreateFailure(
      z,
      plan.libraryID,
      parent,
      plan.beforeIds,
      async (child) => {
        if (child.linkMode !== 2) return false;
        const path = await attachmentFilePath(child.item, false);
        return !!path && pathKey(path) === file.key;
      },
    );
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Native file link failed and the created attachment could not be confirmed as removed",
        errorDetailsForRecovery("write_failed", recovery),
      );
    }
    fail(
      "write_failed",
      recovery.attempted
        ? "Native file link failed; the partially created attachment was removed and verified"
        : "Native file link failed",
      errorDetailsForRecovery("write_failed", recovery),
    );
  }
  const createdIdRead = safeGet(created, "id");
  const createdKeyRead = safeGet(created, "key");
  const createdId = positiveSafeInteger(createdIdRead.value);
  const createdKey =
    createdKeyRead.ok && typeof createdKeyRead.value === "string" && createdKeyRead.value.length > 0
      ? (createdKeyRead.value as string)
      : null;
  let readbackFailure: "item" | "source" | null = null;
  let filePath: string | null = null;
  let storageDir: string | null = null;
  try {
    if (createdId === null || createdKey === null) {
      readbackFailure = "item";
      fail("native_api_shape_unexpected", "Created attachment identity was incomplete");
    }
    const fresh = await readFreshItem(z, createdId as number);
    if (!fresh) {
      readbackFailure = "item";
      fail("readback_mismatch", "Created attachment could not be read back");
    }
    const identity = readIdentity(fresh, plan.libraryID);
    if (identity.id !== createdId || identity.key !== createdKey) {
      readbackFailure = "item";
      fail("readback_mismatch", "Created attachment identity changed");
    }
    if (!readFlag(fresh, "isAttachment")) {
      readbackFailure = "item";
      fail("readback_mismatch", "Created item is not an attachment");
    }
    if (readDeleted(fresh) !== false) {
      readbackFailure = "item";
      fail("readback_mismatch", "Created attachment is not active");
    }
    if (readLinkMode(fresh) !== 2) {
      readbackFailure = "item";
      fail("readback_mismatch", "Created attachment link mode is unexpected");
    }
    const refs = readParentRefs(fresh);
    if (refs.parentID !== parent.id || refs.parentKey !== parent.key) {
      readbackFailure = "item";
      fail("readback_mismatch", "Created attachment parent is unexpected");
    }
    filePath = await attachmentFilePath(fresh, true);
    let statResult = await statRaw(file.path);
    if (
      statResult.status !== "ok" ||
      !statResult.stat ||
      statResult.stat.type !== "regular" ||
      statResult.stat.size !== file.size
    ) {
      readbackFailure = "source";
      fail("readback_mismatch", "Source file changed after linking");
    }
    const md5 = await readContentMd5(z, file.path);
    if (md5 !== file.contentMd5) {
      readbackFailure = "source";
      fail("readback_mismatch", "Source file content changed after linking");
    }
    if (!filePath || pathKey(filePath) !== file.key) {
      readbackFailure = "item";
      fail("readback_mismatch", "Linked attachment path does not match the source");
    }
    const storageRoot = storageRootPath(z);
    storageDir = attachmentStorageDirectory(z, fresh);
    if (isPathInside(storageRoot, filePath)) {
      readbackFailure = "item";
      fail("readback_mismatch", "Linked attachment points inside the storage directory");
    }
  } catch (error) {
    if (!readbackFailure) readbackFailure = "item";
  }
  if (readbackFailure) {
    // Linked files keep their source in place; only the created item is removed.
    const recovery = await eraseCreatedAttachment(
      z,
      created,
      createdId as number,
      null,
      null,
    );
    if (readbackFailure === "source") {
      fail(
        "recovery_failed",
        "Linked attachment could not be verified because the source file changed; the created attachment was handled without touching the source",
        errorDetailsForRecovery("readback_mismatch", {
          attempted: recovery.attempted,
          recovered: recovery.recovered,
        }, { sourceFileIntact: false }),
      );
    }
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Linked attachment could not be verified and could not be confirmed as removed",
        errorDetailsForRecovery("readback_mismatch", recovery),
      );
    }
    fail(
      "readback_mismatch",
      recovery.attempted
        ? "Linked attachment could not be verified; the created attachment was removed and verified"
        : "Linked attachment could not be verified",
      errorDetailsForRecovery("readback_mismatch", recovery),
    );
  }
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "linkFile",
    libraryID: plan.libraryID,
    parent: { key: parent.key, id: parent.id },
    attachment: {
      key: createdKey,
      id: createdId,
      linkMode: 2,
      exists: true,
      size: file.size,
      contentMd5: file.contentMd5,
      pathHash: hashText(pathKey(file.path)),
    },
    warnings: plan.warnings,
    changed: true,
    verified: true,
    readback: true,
    recoverable: false,
    recovery: { attempted: false, recovered: false },
  };
}

// ---------------------------------------------------------------------------
// linkUrl
// ---------------------------------------------------------------------------

async function planLinkUrl(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  requireFunction(requireObject(z, "Attachments"), "linkFromURL");
  checkEraseCapability(z);
  const parent = await acquireParent(z, ctx.libraryID, req.parentKey as string);
  const children = await listParentChildren(z, ctx.libraryID, parent.item, parent.id, parent.key);
  const url = req.url as string;
  const host = req.urlHost as string;
  const urlMd5 = hashText(url);
  const hostHash = hashText(host);
  const titleHash = req.title !== undefined ? hashText(req.title) : null;
  const planned = {
    linkMode: 3,
    parentKey: parent.key,
    parentId: parent.id,
    urlMd5,
    hostHash,
    titleHash,
  };
  const before = await collectParentState(z, parent, children);
  const after = {
    parentKey: parent.key,
    parentId: parent.id,
    attachment: {
      linkMode: 3,
      parentKey: parent.key,
      urlMd5,
      hostHash,
      titleHash,
    },
  };
  const digestInput = {
    v: 1,
    action: "linkUrl",
    libraryID: ctx.libraryID,
    params: {
      parentKey: req.parentKey,
      url,
      title: req.title ?? null,
    },
    parent: before,
    planned,
    warnings: [],
    wouldChange: true,
  };
  return {
    action: "linkUrl",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: true,
    warnings: [],
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    safeCounts: { childCount: children.length },
    parent,
    beforeIds: new Set<number>(children.map((child) => child.id)),
    urlMd5,
    hostHash,
    titleHash,
  };
}

async function executeLinkUrl(z: any, plan: any): Promise<Json> {
  const parent = plan.parent;
  const req = plan.req as ParsedAttachmentOpsRequest;
  const url = req.url as string;
  let created: any = null;
  try {
    created = await z.Attachments.linkFromURL({
      url,
      parentItemID: parent.id,
    });
  } catch {
    const recovery = await recoverCreateFailure(
      z,
      plan.libraryID,
      parent,
      plan.beforeIds,
      async (child) => {
        if (child.linkMode !== 3) return false;
        return readOptionalField(child.item, "url") === url;
      },
    );
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Native URL link failed and the created attachment could not be confirmed as removed",
        errorDetailsForRecovery("write_failed", recovery),
      );
    }
    fail(
      "write_failed",
      recovery.attempted
        ? "Native URL link failed; the partially created attachment was removed and verified"
        : "Native URL link failed",
      errorDetailsForRecovery("write_failed", recovery),
    );
  }
  const createdIdRead = safeGet(created, "id");
  const createdKeyRead = safeGet(created, "key");
  const createdId = positiveSafeInteger(createdIdRead.value);
  const createdKey =
    createdKeyRead.ok && typeof createdKeyRead.value === "string" && createdKeyRead.value.length > 0
      ? (createdKeyRead.value as string)
      : null;
  let readbackOk = false;
  let titleHash = null as string | null;
  try {
    if (createdId === null || createdKey === null) {
      fail("native_api_shape_unexpected", "Created attachment identity was incomplete");
    }
    const fresh = await readFreshItem(z, createdId as number);
    if (!fresh) fail("readback_mismatch", "Created attachment could not be read back");
    const identity = readIdentity(fresh, plan.libraryID);
    if (identity.id !== createdId || identity.key !== createdKey) {
      fail("readback_mismatch", "Created attachment identity changed");
    }
    if (!readFlag(fresh, "isAttachment")) {
      fail("readback_mismatch", "Created item is not an attachment");
    }
    if (readDeleted(fresh) !== false) {
      fail("readback_mismatch", "Created attachment is not active");
    }
    if (readLinkMode(fresh) !== 3) {
      fail("readback_mismatch", "Created attachment link mode is unexpected");
    }
    const refs = readParentRefs(fresh);
    if (refs.parentID !== parent.id || refs.parentKey !== parent.key) {
      fail("readback_mismatch", "Created attachment parent is unexpected");
    }
    const storedUrl = readField(fresh, "url");
    if (storedUrl !== url) {
      fail("readback_mismatch", "Created URL attachment does not match the requested URL");
    }
    const title = readField(fresh, "title");
    if (typeof title !== "string" || title.trim().length === 0) {
      fail("readback_mismatch", "Created URL attachment title is missing");
    }
    titleHash = hashText(title);
    readbackOk = true;
  } catch (error) {
    if (!isAttachmentOpsError(error)) {
      // treated as readback mismatch below
    }
  }
  if (!readbackOk) {
    const recovery = await eraseCreatedAttachment(z, created, createdId as number, null, null);
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "URL attachment could not be verified and could not be confirmed as removed",
        errorDetailsForRecovery("readback_mismatch", recovery),
      );
    }
    fail(
      "readback_mismatch",
      recovery.attempted
        ? "URL attachment could not be verified; the created attachment was removed and verified"
        : "URL attachment could not be verified",
      errorDetailsForRecovery("readback_mismatch", recovery),
    );
  }
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "linkUrl",
    libraryID: plan.libraryID,
    parent: { key: parent.key, id: parent.id },
    attachment: {
      key: createdKey,
      id: createdId,
      linkMode: 3,
      exists: true,
      urlMd5: plan.urlMd5,
      hostHash: plan.hostHash,
      titleHash,
    },
    warnings: plan.warnings,
    changed: true,
    verified: true,
    readback: true,
    recoverable: false,
    recovery: { attempted: false, recovered: false },
    networkUsed: false,
  };
}

// ---------------------------------------------------------------------------
// importSnapshot
// ---------------------------------------------------------------------------

async function planImportSnapshot(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  requireFunction(requireObject(z, "Attachments"), "importSnapshotFromFile");
  checkEraseCapability(z);
  requireStorageApi(z);
  const parent = await acquireParent(z, ctx.libraryID, req.parentKey as string);
  const children = await listParentChildren(z, ctx.libraryID, parent.item, parent.id, parent.key);
  const file = await checkRegularFile(z, req.filePath as string);
  const ext = safeExtension(file.filename);
  if (ext !== "html" && ext !== "htm") {
    fail("invalid_file_name", "Snapshot source must be a local .html or .htm file");
  }
  const described = await describeChildren(z, children);
  const warnInfo = parentWarnings(described, file);
  const warnings: string[] = [];
  if (warnInfo.sameNameKeys.length) warnings.push("same_name_existing_attachment");
  const titleOrFileName = req.title !== undefined ? req.title : file.filename;
  const titleHash = hashText(titleOrFileName);
  const urlMd5 = hashText(req.url as string);
  const planned = {
    linkMode: 1,
    parentKey: parent.key,
    parentId: parent.id,
    titleHash,
    sourceNameHash: hashText(file.filename),
    size: file.size,
    contentMd5: file.contentMd5,
    urlMd5,
    existingSameNameChildCount: warnInfo.sameNameCount,
    existingSameNameKeys: warnInfo.sameNameKeys,
  };
  const before = await collectParentState(z, parent, children);
  const after = {
    parentKey: parent.key,
    parentId: parent.id,
    attachment: {
      linkMode: 1,
      parentKey: parent.key,
      size: file.size,
      contentMd5: file.contentMd5,
      titleHash,
      urlMd5,
    },
  };
  const digestInput = {
    v: 1,
    action: "importSnapshot",
    libraryID: ctx.libraryID,
    params: {
      parentKey: req.parentKey,
      filePath: normalizePath(file.path),
      url: req.url,
      title: req.title ?? null,
    },
    parent: before,
    source: {
      normalizedPath: normalizePath(file.path),
      nameHash: hashText(file.filename),
      size: file.size,
      contentMd5: file.contentMd5,
    },
    planned,
    warnings,
    wouldChange: true,
  };
  return {
    action: "importSnapshot",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: true,
    warnings,
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    safeCounts: { existingSameNameChildCount: warnInfo.sameNameCount },
    extraPreview: { existingSameNameKeys: warnInfo.sameNameKeys },
    parent,
    beforeIds: new Set<number>(children.map((child) => child.id)),
    file,
    titleOrFileName,
    titleHash,
    urlMd5,
  };
}

async function executeImportSnapshot(z: any, plan: any): Promise<Json> {
  const parent = plan.parent;
  const req = plan.req as ParsedAttachmentOpsRequest;
  const file: CheckedFile = plan.file;
  const titleOrFileName: string = plan.titleOrFileName;
  const url = req.url as string;
  let created: any = null;
  try {
    created = await z.Attachments.importSnapshotFromFile({
      file: file.path,
      url,
      title: titleOrFileName,
      contentType: "text/html",
      singleFile: true,
      parentItemID: parent.id,
    });
  } catch {
    const recovery = await recoverCreateFailure(
      z,
      plan.libraryID,
      parent,
      plan.beforeIds,
      async (child) => {
        if (child.linkMode !== 1) return false;
        const info = await summarizeChild(z, child);
        return (
          info.summary.size === file.size &&
          info.summary.contentMd5 === file.contentMd5 &&
          readOptionalField(child.item, "url") === url
        );
      },
    );
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Native snapshot import failed and the created attachment could not be confirmed as removed",
        errorDetailsForRecovery("write_failed", recovery),
      );
    }
    fail(
      "write_failed",
      recovery.attempted
        ? "Native snapshot import failed; the partially created attachment was removed and verified"
        : "Native snapshot import failed",
      errorDetailsForRecovery("write_failed", recovery),
    );
  }
  const createdIdRead = safeGet(created, "id");
  const createdKeyRead = safeGet(created, "key");
  const createdId = positiveSafeInteger(createdIdRead.value);
  const createdKey =
    createdKeyRead.ok && typeof createdKeyRead.value === "string" && createdKeyRead.value.length > 0
      ? (createdKeyRead.value as string)
      : null;
  let readbackOk = false;
  let filePath: string | null = null;
  let storageDir: string | null = null;
  try {
    if (createdId === null || createdKey === null) {
      fail("native_api_shape_unexpected", "Created attachment identity was incomplete");
    }
    const fresh = await readFreshItem(z, createdId as number);
    if (!fresh) fail("readback_mismatch", "Created attachment could not be read back");
    const identity = readIdentity(fresh, plan.libraryID);
    if (identity.id !== createdId || identity.key !== createdKey) {
      fail("readback_mismatch", "Created attachment identity changed");
    }
    if (!readFlag(fresh, "isAttachment")) {
      fail("readback_mismatch", "Created item is not an attachment");
    }
    if (readDeleted(fresh) !== false) {
      fail("readback_mismatch", "Created attachment is not active");
    }
    if (readLinkMode(fresh) !== 1) {
      fail("readback_mismatch", "Created attachment link mode is unexpected");
    }
    const refs = readParentRefs(fresh);
    if (refs.parentID !== parent.id || refs.parentKey !== parent.key) {
      fail("readback_mismatch", "Created attachment parent is unexpected");
    }
    const storedUrl = readField(fresh, "url");
    if (storedUrl !== url) {
      fail("readback_mismatch", "Created snapshot does not match the requested URL");
    }
    const title = readField(fresh, "title");
    if (title !== titleOrFileName) {
      fail("readback_mismatch", "Created snapshot title is unexpected");
    }
    const contentType = safeGet(fresh, "attachmentContentType");
    if (
      !contentType.ok ||
      typeof contentType.value !== "string" ||
      !contentType.value.toLowerCase().includes("html")
    ) {
      fail("readback_mismatch", "Created snapshot content type is unexpected");
    }
    filePath = await attachmentFilePath(fresh, true);
    if (!filePath) fail("readback_mismatch", "Created snapshot file is missing");
    storageDir = attachmentStorageDirectory(z, fresh);
    if (!isPathInside(storageDir, filePath)) {
      fail("readback_mismatch", "Created snapshot file is outside its storage directory");
    }
    const statResult = await statRaw(filePath);
    if (
      statResult.status !== "ok" ||
      !statResult.stat ||
      statResult.stat.type !== "regular"
    ) {
      fail("readback_mismatch", "Created snapshot file is not a regular file");
    }
    if (statResult.stat.size !== file.size) {
      fail("readback_mismatch", "Created snapshot copy size is unexpected");
    }
    const copyMd5 = await readContentMd5(z, filePath);
    if (copyMd5 !== file.contentMd5) {
      fail("readback_mismatch", "Created snapshot copy does not match the source");
    }
    const sourceStat = await statRaw(file.path);
    if (
      sourceStat.status !== "ok" ||
      !sourceStat.stat ||
      sourceStat.stat.type !== "regular" ||
      sourceStat.stat.size !== file.size
    ) {
      fail("readback_mismatch", "Source file changed during snapshot import");
    }
    const sourceMd5 = await readContentMd5(z, file.path);
    if (sourceMd5 !== file.contentMd5) {
      fail("readback_mismatch", "Source file content changed during snapshot import");
    }
    readbackOk = true;
  } catch (error) {
    if (!isAttachmentOpsError(error)) {
      // treated as readback mismatch below
    }
  }
  if (!readbackOk) {
    const recovery = await eraseCreatedAttachment(
      z,
      created,
      createdId as number,
      filePath,
      storageDir,
    );
    if (recovery.attempted && !recovery.recovered) {
      fail(
        "recovery_failed",
        "Imported snapshot could not be verified and could not be confirmed as removed",
        errorDetailsForRecovery("readback_mismatch", recovery),
      );
    }
    fail(
      "readback_mismatch",
      recovery.attempted
        ? "Imported snapshot could not be verified; the created attachment was removed and verified"
        : "Imported snapshot could not be verified",
      errorDetailsForRecovery("readback_mismatch", recovery),
    );
  }
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "importSnapshot",
    libraryID: plan.libraryID,
    parent: { key: parent.key, id: parent.id },
    attachment: {
      key: createdKey,
      id: createdId,
      linkMode: 1,
      exists: true,
      size: file.size,
      contentMd5: file.contentMd5,
      urlMd5: plan.urlMd5,
      titleHash: plan.titleHash,
    },
    warnings: plan.warnings,
    changed: true,
    verified: true,
    readback: true,
    recoverable: false,
    recovery: { attempted: false, recovered: false },
    networkUsed: false,
  };
}

// ---------------------------------------------------------------------------
// findPdf (read-only offline lookup)
// ---------------------------------------------------------------------------

const PDF_HEADER_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d];

// IOUtils.read() may return byte arrays created in another sandbox
// compartment, where `bytes instanceof Uint8Array` is false. Accept plain
// array-like byte sequences and validate every compared byte individually.
function isByteSequenceLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return true;
  if (Object.prototype.toString.call(value) === "[object Uint8Array]") {
    return true;
  }
  return typeof (value as { length?: unknown }).length === "number";
}

async function candidatePdfHeader(z: any, path: string): Promise<boolean> {
  try {
    const io = (globalThis as any).IOUtils;
    if (!io || typeof io.read !== "function") return false;
    const bytes = await io.read(path, { maxBytes: 5 });
    if (!isByteSequenceLike(bytes)) return false;
    const length = (bytes as { length?: unknown }).length;
    if (
      typeof length !== "number" ||
      !Number.isInteger(length) ||
      length < PDF_HEADER_BYTES.length
    ) {
      return false;
    }
    for (let i = 0; i < PDF_HEADER_BYTES.length; i++) {
      const value: unknown = (bytes as Record<number, unknown>)[i];
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > 255 ||
        value !== PDF_HEADER_BYTES[i]
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function lookupFindPdf(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<Json> {
  const parent = await acquireParent(z, ctx.libraryID, req.parentKey as string);
  const children = await listParentChildren(z, ctx.libraryID, parent.item, parent.id, parent.key);
  const described = await describeChildren(z, children);
  const childEntries = described.entries;

  const candidates: Json[] = [];
  for (let index = 0; index < (req.candidatePaths as string[]).length; index++) {
    const rawPath = (req.candidatePaths as string[])[index];
    const basename = pathFilename(rawPath);
    const nameHash = hashText(basename);
    const extension = safeExtension(basename);
    const pdfExtension = extension === "pdf";
    let exists = false;
    let regularFile = false;
    let isSymlink = false;
    let size: number | null = null;
    let contentMd5: string | null = null;
    let readable = false;
    let pdfHeaderValid = false;
    const warnings: string[] = [];
    const statResult = await statRaw(rawPath);
    if (statResult.status === "ok" && statResult.stat) {
      exists = true;
      const stat = statResult.stat;
      isSymlink = stat.type === "symbolic";
      regularFile = stat.type === "regular";
      if (typeof stat.size === "number" && Number.isFinite(stat.size) && stat.size >= 0) {
        size = stat.size;
      }
      if (regularFile && size !== null && size <= MAX_FILE_SIZE) {
        try {
          const md5 = await readContentMd5(z, rawPath);
          readable = true;
          contentMd5 = md5;
        } catch {
          readable = false;
          contentMd5 = null;
        }
      }
      if (regularFile && readable && size !== null && size > 0) {
        pdfHeaderValid = await candidatePdfHeader(z, rawPath);
        if (pdfExtension && pdfHeaderValid !== true) {
          warnings.push("pdf_header_mismatch");
        }
      } else if (pdfExtension && regularFile && readable && size === 0) {
        warnings.push("pdf_header_mismatch");
      }
    }
    const pdfCandidate =
      exists &&
      regularFile &&
      readable &&
      pdfExtension &&
      pdfHeaderValid === true;
    const contentKey =
      contentMd5 !== null && size !== null ? contentMd5 + ":" + String(size) : null;
    let alreadyAttachedSameContent = false;
    let alreadyAttachedSameName = false;
    const matchingAttachmentKeys: string[] = [];
    for (const entry of childEntries) {
      const sameContent =
        contentKey !== null &&
        entry.contentKey !== null &&
        entry.contentKey === contentKey;
      if (sameContent) {
        alreadyAttachedSameContent = true;
        matchingAttachmentKeys.push(entry.summary.key);
      }
      if (
        entry.nameKey !== null &&
        entry.nameKey === basename.toLowerCase()
      ) {
        alreadyAttachedSameName = true;
      }
    }
    const uniqueKeys = [...new Set(matchingAttachmentKeys)].sort(sortUTF16).slice(0, MAX_BATCH);
    candidates.push({
      index,
      nameHash,
      extension,
      exists,
      regularFile,
      isSymlink,
      readable,
      size,
      contentMd5,
      pdfExtension,
      pdfHeaderValid,
      pdfCandidate,
      alreadyAttachedSameContent,
      matchingAttachmentKeys: uniqueKeys,
      alreadyAttachedSameName,
      warnings,
    });
  }

  const byName = new Map<string, number[]>();
  for (const candidate of candidates) {
    const list = byName.get(candidate.nameHash);
    if (list) list.push(candidate.index);
    else byName.set(candidate.nameHash, [candidate.index]);
  }
  const sameNameGroups: Json[] = [];
  const ambiguousNameHashes = new Set<string>();
  for (const [nameHash, indexes] of byName) {
    if (indexes.length < 2) continue;
    const contents = indexes.map((index) => {
      const c = candidates[index];
      return c.contentMd5 !== null && c.size !== null
        ? c.contentMd5 + ":" + String(c.size)
        : null;
    });
    const nonNull = contents.filter((value) => value !== null);
    const identicalContent =
      nonNull.length === contents.length &&
      new Set(nonNull).size === 1;
    const sameNameDifferentContent =
      nonNull.length === 0
        ? false
        : nonNull.length !== contents.length || new Set(nonNull).size > 1;
    if (sameNameDifferentContent) ambiguousNameHashes.add(nameHash);
    sameNameGroups.push({
      nameHash,
      indexes: [...indexes].sort((a, b) => a - b),
      identicalContent,
      sameNameDifferentContent,
    });
  }
  sameNameGroups.sort((a, b) => a.indexes[0] - b.indexes[0]);

  const byContent = new Map<string, number[]>();
  for (const candidate of candidates) {
    if (candidate.contentMd5 === null || candidate.size === null) continue;
    const key = candidate.contentMd5 + ":" + String(candidate.size);
    const list = byContent.get(key);
    if (list) list.push(candidate.index);
    else byContent.set(key, [candidate.index]);
  }
  const identicalContentGroups: Json[] = [];
  for (const [key, indexes] of byContent) {
    if (indexes.length < 2) continue;
    const colon = key.lastIndexOf(":");
    identicalContentGroups.push({
      contentMd5: key.slice(0, colon),
      size: Number(key.slice(colon + 1)),
      indexes: [...indexes].sort((a, b) => a - b),
    });
  }
  identicalContentGroups.sort((a, b) => a.indexes[0] - b.indexes[0]);

  const pdfCandidates = candidates.filter((c) => c.pdfCandidate === true);
  const ambiguousCandidates = pdfCandidates.filter((c) => {
    const group = sameNameGroups.find((g) =>
      g.indexes.includes(c.index) && g.sameNameDifferentContent === true,
    );
    return !!group;
  });
  const summary = {
    candidateCount: candidates.length,
    pdfCandidateCount: pdfCandidates.length,
    existingMatchCount: candidates.filter((c) => c.alreadyAttachedSameContent === true).length,
    sameNameDifferentContent: sameNameGroups.some((g) => g.sameNameDifferentContent === true),
    identicalContentDuplicateCount: identicalContentGroups.length > 0,
    missingCount: candidates.filter((c) => c.exists === false).length,
    unreadableCount: candidates.filter((c) => c.exists === true && c.readable === false).length,
    ambiguousCount: ambiguousCandidates.length,
  };
  const rootWarnings: string[] = [];
  if (candidates.some((c) => (c.warnings as string[]).includes("pdf_header_mismatch"))) {
    rootWarnings.push("pdf_header_mismatch");
  }
  if (summary.sameNameDifferentContent) rootWarnings.push("ambiguous_same_name_different_content");
  if (summary.identicalContentDuplicateCount) rootWarnings.push("identical_content_duplicates");
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "lookup",
    action: "findPdf",
    libraryID: ctx.libraryID,
    editable: true,
    parent: { key: parent.key, id: parent.id },
    noNetwork: true,
    downloaded: 0,
    networkUsed: false,
    warnings: rootWarnings,
    summary,
    candidates,
    sameNameGroups,
    identicalContentGroups,
  };
}

// ---------------------------------------------------------------------------
// rename
// ---------------------------------------------------------------------------

async function planRename(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  const fileApi = requireObject(z, "File");
  requireFunction(fileApi, "getValidFileName");
  requireMd5Api(z);
  requireStorageApi(z);
  let validName: unknown;
  try {
    validName = fileApi.getValidFileName(req.newName as string);
  } catch {
    fail("native_api_shape_unexpected", "Native file name validation failed");
  }
  if (typeof validName !== "string" || validName !== req.newName) {
    fail("invalid_file_name", "newName would be changed by native file name sanitization");
  }
  const att = await acquireAttachment(z, ctx.libraryID, req.attachmentKey as string, {
    nonAttachmentCode: "not_attachment",
    trashedCode: "attachment_in_trash",
    allowedLinkModes: [0, 1, 2],
  });
  for (const method of ["renameAttachmentFile", "relinkAttachmentFile", "getFilePathAsync", "saveTx"]) {
    requireFunction(att.item, method);
  }
  const oldPath = await attachmentFilePath(att.item, true);
  if (!oldPath) {
    fail("file_not_found", "Attachment file does not exist");
  }
  const file = await checkRegularFile(z, oldPath);
  const oldName = file.filename;
  const newName = req.newName as string;
  if (oldName.toLowerCase().endsWith(".lnk")) {
    fail("invalid_file_name", "Windows shortcut files are not supported");
  }
  if (rawExtension(oldName) !== rawExtension(newName)) {
    fail("extension_change_unsupported", "Changing the file extension is not supported");
  }
  const oldPathNormalized = normalizePath(oldPath);
  const oldKey = pathKey(oldPath);
  const exactSame = newName === oldName;
  const newPath = pathJoin(pathParent(oldPath), newName);
  const newKey = pathKey(newPath);
  const caseOnly = newKey === oldKey;
  const targetStat = await statRaw(newPath);
  if (targetStat.status === "error") {
    fail("file_unreadable", "Target path could not be inspected");
  }
  if (!exactSame && !caseOnly && targetStat.status === "ok") {
    fail("path_conflict", "Target file name already exists next to the attachment");
  }
  const live = await listLiveAttachments(z, ctx.libraryID);
  for (const other of live) {
    if (other.id === att.id) continue;
    if (other.linkMode === 2 && other.path && pathKey(other.path) === newKey) {
      fail("path_conflict", "Another live linked attachment already references the target path");
    }
  }
  const updateTitle = req.updateTitle === true;
  const oldTitle = readField(att.item, "title");
  const extOld = rawExtension(oldName);
  const oldTitleStr = typeof oldTitle === "string" ? oldTitle : "";
  let oldNameNoExt = oldName;
  if (extOld.length && oldName.endsWith(extOld)) {
    oldNameNoExt = oldName.slice(0, oldName.length - extOld.length);
  }
  const titleWillUpdate =
    updateTitle && (oldTitleStr === oldName || oldTitleStr === oldNameNoExt);
  const oldNameHash = hashText(oldName);
  const newNameHash = hashText(newName);
  const extension = safeExtension(oldName);
  const wouldChange = !exactSame;
  const before = {
    attachment: {
      key: att.key,
      id: att.id,
      linkMode: att.linkMode,
      parentID: att.parentID,
      parentKey: att.parentKey,
      deleted: false,
      nameHash: oldNameHash,
      pathHash: hashText(oldKey),
      size: file.size,
      contentMd5: file.contentMd5,
      titleHash: hashText(oldTitleStr),
    },
  };
  const after = {
    attachment: {
      key: att.key,
      id: att.id,
      linkMode: att.linkMode,
      parentID: att.parentID,
      parentKey: att.parentKey,
      deleted: false,
      nameHash: newNameHash,
      pathHash: hashText(newKey),
      size: file.size,
      contentMd5: file.contentMd5,
      titleHash: titleWillUpdate ? hashText(newName) : hashText(oldTitleStr),
    },
    titleWillUpdate,
  };
  const planned = {
    newNameHash,
    oldNameHash,
    sameName: exactSame,
    targetExists: false,
    extension,
    linkMode: att.linkMode,
    fileSize: file.size,
    contentMd5: file.contentMd5,
    updateTitle,
    titleWillUpdate,
  };
  const digestInput = {
    v: 1,
    action: "rename",
    libraryID: ctx.libraryID,
    params: {
      attachmentKey: req.attachmentKey,
      newName,
      updateTitle,
    },
    attachment: before.attachment,
    file: {
      normalizedPath: oldPathNormalized,
      filenameHash: oldNameHash,
      size: file.size,
      contentMd5: file.contentMd5,
    },
    target: {
      normalizedPath: normalizePath(newPath),
      nameHash: newNameHash,
      caseOnly,
    },
    conflicts: { targetExists: false, liveLinkedPaths: live.filter((x) => x.id !== att.id && x.linkMode === 2 && x.path).map((x) => pathKey(x.path as string)).sort(sortUTF16) },
    warnings: [],
    wouldChange,
  };
  return {
    action: "rename",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange,
    warnings: [],
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    safeCounts: { willChange: wouldChange, titleWillUpdate },
    extraPreview: { titleWillUpdate },
    att,
    oldPath,
    oldPathNormalized,
    oldKey,
    newPath,
    newKey,
    caseOnly,
    oldName,
    newName,
    oldNameHash,
    newNameHash,
    oldTitle: oldTitleStr,
    titleWillUpdate,
    file,
    updateTitle,
  };
}

async function restoreTitleIfNeeded(
  item: any,
  plan: any,
): Promise<void> {
  try {
    if (typeof item.setField !== "function" || typeof item.saveTx !== "function") return;
    const current = item.getField("title");
    if (plan.titleWillUpdate && current !== plan.oldTitle) {
      item.setField("title", plan.oldTitle);
      await item.saveTx();
    }
  } catch {
    // Verification below decides whether recovery succeeded.
  }
}

async function verifyRenameState(
  z: any,
  plan: any,
  mode: "after" | "restored",
): Promise<{ ok: boolean; actualNameHash?: string; titleUpdated?: boolean }> {
  const fresh = await readFreshItem(z, plan.att.id);
  if (!fresh) return { ok: false };
  const identity = readIdentity(fresh, plan.libraryID);
  if (identity.id !== plan.att.id || identity.key !== plan.att.key) return { ok: false };
  if (!readFlag(fresh, "isAttachment") || readDeleted(fresh) !== false) return { ok: false };
  if (readLinkMode(fresh) !== plan.att.linkMode) return { ok: false };
  const path = await attachmentFilePath(fresh, true);
  if (!path) return { ok: false };
  const actualName = pathFilename(path);
  const actualNameHash = hashText(actualName);
  const pathIsNew = pathKey(path) === plan.newKey;
  const pathIsOld = pathKey(path) === plan.oldKey;
  if (mode === "after") {
    if (!pathIsNew || actualNameHash !== plan.newNameHash) return { ok: false, actualNameHash };
  } else {
    if (!pathIsOld || actualNameHash !== plan.oldNameHash) return { ok: false, actualNameHash };
  }
  const statResult = await statRaw(path);
  if (
    statResult.status !== "ok" ||
    !statResult.stat ||
    statResult.stat.type !== "regular" ||
    statResult.stat.size !== plan.file.size
  ) {
    return { ok: false, actualNameHash };
  }
  const md5 = await readContentMd5(z, path);
  if (md5 !== plan.file.contentMd5) return { ok: false, actualNameHash };
  if (mode === "after") {
    const targetKey = plan.newPath;
    const oldStat = await statRaw(plan.oldPath);
    if (!plan.caseOnly) {
      if (oldStat.status !== "missing") return { ok: false, actualNameHash };
    } else {
      if (oldStat.status === "ok" && plan.oldKey !== pathKey(targetKey)) {
        return { ok: false, actualNameHash };
      }
    }
    const targetStat = await statRaw(plan.newPath);
    if (
      targetStat.status !== "ok" ||
      !targetStat.stat ||
      targetStat.stat.type !== "regular"
    ) {
      return { ok: false, actualNameHash };
    }
    const attachmentPath = safeGet(fresh, "attachmentPath");
    if (
      !attachmentPath.ok ||
      typeof attachmentPath.value !== "string" ||
      attachmentPath.value.length === 0
    ) {
      return { ok: false, actualNameHash };
    }
    const title = readField(fresh, "title");
    if (typeof title !== "string") return { ok: false, actualNameHash };
    if (plan.titleWillUpdate) {
      if (title !== plan.newName) return { ok: false, actualNameHash };
    } else if (title !== plan.oldTitle) {
      return { ok: false, actualNameHash };
    }
  } else {
    const oldStat = await statRaw(plan.oldPath);
    if (
      oldStat.status !== "ok" ||
      !oldStat.stat ||
      oldStat.stat.type !== "regular" ||
      oldStat.stat.size !== plan.file.size
    ) {
      return { ok: false, actualNameHash };
    }
    if (!plan.caseOnly) {
      const targetStat = await statRaw(plan.newPath);
      if (targetStat.status !== "missing") return { ok: false, actualNameHash };
    }
    const title = readField(fresh, "title");
    if (typeof title !== "string" || title !== plan.oldTitle) {
      return { ok: false, actualNameHash };
    }
  }
  return { ok: true, actualNameHash, titleUpdated: plan.titleWillUpdate && mode === "after" };
}

async function attemptRenameRecovery(
  z: any,
  plan: any,
  item: any,
): Promise<{ attempted: boolean; recovered: boolean }> {
  let attempted = false;
  try {
    const current = await verifyRenameState(z, plan, "restored");
    if (current.ok) return { attempted: false, recovered: true };
  } catch {
    // continue attempting native recovery
  }
  try {
    let fresh = await readFreshItem(z, plan.att.id);
    if (!fresh) return { attempted: true, recovered: false };
    let path = await attachmentFilePath(fresh, false);
    if (path) {
      const key = pathKey(path);
      if (key === plan.newKey && plan.newName !== plan.oldName) {
        attempted = true;
        const out: Json = {};
        let result: any = undefined;
        try {
          if (typeof fresh.renameAttachmentFile !== "function") return { attempted, recovered: false };
          result = await fresh.renameAttachmentFile(plan.oldName, {
            overwrite: false,
            unique: false,
            updateTitle: false,
            out,
          });
        } catch {
          result = false;
        }
        if (result !== true) {
          // For linked files, try relinking to the original path.
          if (typeof fresh.relinkAttachmentFile === "function") {
            try {
              await fresh.relinkAttachmentFile(plan.oldPath);
            } catch {
              // final verification below is authoritative
            }
          }
        }
      } else if (key === plan.oldKey && plan.newPath && plan.newPath !== plan.oldPath) {
        // Stored file may have been moved without path update; try relink to
        // the new target first, then rename back.
        const targetStat = await statRaw(plan.newPath);
        const oldStat = await statRaw(plan.oldPath);
        if (targetStat.status === "ok" && oldStat.status === "missing") {
          attempted = true;
          try {
            if (typeof fresh.relinkAttachmentFile === "function") {
              await fresh.relinkAttachmentFile(plan.newPath);
              fresh = await readFreshItem(z, plan.att.id);
              if (fresh && typeof fresh.renameAttachmentFile === "function") {
                await fresh.renameAttachmentFile(plan.oldName, {
                  overwrite: false,
                  unique: false,
                  updateTitle: false,
                  out: {},
                });
              }
            }
          } catch {
            // final verification below is authoritative
          }
        }
      }
    }
    fresh = await readFreshItem(z, plan.att.id);
    if (fresh) await restoreTitleIfNeeded(fresh, plan);
    const verified = await verifyRenameState(z, plan, "restored");
    return { attempted: attempted || true, recovered: verified.ok };
  } catch {
    return { attempted: true, recovered: false };
  }
}

async function executeRename(z: any, plan: any): Promise<Json> {
  if (!plan.wouldChange) {
    let verified = false;
    try {
      const fresh = await readFreshItem(z, plan.att.id);
      if (fresh) {
        const identity = readIdentity(fresh, plan.libraryID);
        if (
          identity.id === plan.att.id &&
          identity.key === plan.att.key &&
          readFlag(fresh, "isAttachment") &&
          readDeleted(fresh) === false &&
          readLinkMode(fresh) === plan.att.linkMode
        ) {
          const path = await attachmentFilePath(fresh, true);
          const statResult = path ? await statRaw(path) : { status: "missing" as const };
          verified =
            !!path &&
            pathKey(path) === plan.oldKey &&
            hashText(pathFilename(path)) === plan.oldNameHash &&
            statResult.status === "ok" &&
            !!statResult.stat &&
            statResult.stat.type === "regular" &&
            statResult.stat.size === plan.file.size &&
            (await readContentMd5(z, path)) === plan.file.contentMd5;
        }
      }
    } catch {
      verified = false;
    }
    if (!verified) {
      fail(
        "readback_mismatch",
        "Attachment state could not be verified without a change",
        {
          success: false,
          verified: false,
          readback: false,
          changed: false,
          recovery: { attempted: false, recovered: false },
        },
      );
    }
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "rename",
      libraryID: plan.libraryID,
      attachment: {
        key: plan.att.key,
        id: plan.att.id,
        linkMode: plan.att.linkMode,
        nameHash: plan.oldNameHash,
        oldNameHash: plan.oldNameHash,
        exists: true,
        size: plan.file.size,
        contentMd5: plan.file.contentMd5,
        titleUpdated: false,
      },
      changed: false,
      verified: true,
      readback: true,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }
  const out: Json = {};
  let result: any = undefined;
  let threw = false;
  try {
    result = await plan.att.item.renameAttachmentFile(plan.newName, {
      overwrite: false,
      unique: false,
      updateTitle: plan.updateTitle,
      out,
    });
  } catch {
    threw = true;
  }
  let verified = false;
  let actualNameHash: string | undefined;
  if (!threw && result === true) {
    try {
      const check = await verifyRenameState(z, plan, "after");
      const outTitleUpdated = out.titleUpdated === true;
      if (check.ok && outTitleUpdated === plan.titleWillUpdate) {
        verified = true;
        actualNameHash = check.actualNameHash;
      }
    } catch {
      verified = false;
    }
  }
  if (verified) {
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "rename",
      libraryID: plan.libraryID,
      attachment: {
        key: plan.att.key,
        id: plan.att.id,
        linkMode: plan.att.linkMode,
        nameHash: plan.newNameHash,
        oldNameHash: plan.oldNameHash,
        exists: true,
        size: plan.file.size,
        contentMd5: plan.file.contentMd5,
        titleUpdated: plan.titleWillUpdate === true,
      },
      changed: true,
      verified: true,
      readback: true,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }
  const cause = threw || result !== true ? "write_failed" : "readback_mismatch";
  const recovery = await attemptRenameRecovery(z, plan, plan.att.item);
  if (!recovery.recovered) {
    fail(
      "recovery_failed",
      "Attachment rename failed and the original attachment state could not be confirmed as restored",
      errorDetailsForRecovery(cause, recovery, {
        originalNameHash: plan.oldNameHash,
        requestedNameHash: plan.newNameHash,
      }),
    );
  }
  fail(
    cause,
    cause === "write_failed"
      ? "Native attachment rename failed; the original attachment state was restored and verified"
      : "Attachment rename could not be verified; the original attachment state was restored and verified",
    errorDetailsForRecovery(cause, recovery),
  );
}

// ---------------------------------------------------------------------------
// relocate
// ---------------------------------------------------------------------------

async function readOldRelocateInfo(
  z: any,
  oldPath: string | null,
): Promise<{ info: Json | null; exists: boolean }> {
  if (!oldPath) return { info: null, exists: false };
  try {
    const filename = pathFilename(oldPath);
    if (filename.toLowerCase().endsWith(".lnk")) return { info: null, exists: false };
    const statResult = await statRaw(oldPath);
    if (
      statResult.status !== "ok" ||
      !statResult.stat ||
      statResult.stat.type !== "regular" ||
      typeof statResult.stat.size !== "number" ||
      statResult.stat.size < 0 ||
      statResult.stat.size > MAX_FILE_SIZE
    ) {
      return { info: null, exists: false };
    }
    const md5 = await readContentMd5(z, oldPath);
    return {
      info: {
        exists: true,
        size: statResult.stat.size,
        contentMd5: md5,
        nameHash: hashText(filename),
      },
      exists: true,
    };
  } catch {
    return { info: null, exists: false };
  }
}

async function planRelocate(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  requireMd5Api(z);
  requireStorageApi(z);
  const att = await acquireAttachment(z, ctx.libraryID, req.attachmentKey as string, {
    nonAttachmentCode: "not_attachment",
    trashedCode: "attachment_in_trash",
    allowedLinkModes: [2],
  });
  requireFunction(att.item, "relinkAttachmentFile");
  requireFunction(att.item, "getFilePathAsync");
  const newPath = req.newPath as string;
  const newFile = await checkRegularFile(z, newPath);
  const storageRoot = storageRootPath(z);
  if (isPathInside(storageRoot, newPath)) {
    fail("target_inside_storage", "Relocation target is inside the Zotero storage directory");
  }
  const oldPath = await attachmentFilePath(att.item, false);
  const oldState = await readOldRelocateInfo(z, oldPath);
  const oldInfo = oldState.info;
  const oldKey = oldPath ? pathKey(oldPath) : null;
  const newKey = pathKey(newPath);
  const samePath = oldKey !== null && oldKey === newKey;
  const live = await listLiveAttachments(z, ctx.libraryID);
  const identicalOther: string[] = [];
  for (const other of live) {
    if (other.id === att.id) continue;
    const otherKey = other.path ? pathKey(other.path) : null;
    if (other.linkMode === 2 && otherKey === newKey) {
      fail("path_conflict", "Another live attachment already links the relocation target");
    }
    if (oldKey !== null && oldState.exists && otherKey === oldKey) {
      fail("path_conflict", "Current attachment path is also referenced by another live attachment");
    }
    if (!other.path || otherKey === newKey) continue;
    try {
      const statResult = await statRaw(other.path);
      if (
        statResult.status !== "ok" ||
        !statResult.stat ||
        statResult.stat.type !== "regular" ||
        statResult.stat.size !== newFile.size ||
        statResult.stat.size > MAX_FILE_SIZE
      ) {
        continue;
      }
      const md5 = await readContentMd5(z, other.path);
      if (md5 === newFile.contentMd5) identicalOther.push(other.key);
    } catch {
      // Unreadable unrelated attachment does not block relocation.
    }
  }
  const uniqueIdentical = [...new Set(identicalOther)].sort(sortUTF16).slice(0, MAX_BATCH);
  const warnings: string[] = [];
  if (uniqueIdentical.length) warnings.push("identical_content_other_attachment");
  const brokenBefore = oldInfo === null;
  const oldPlanned = oldInfo
    ? {
        exists: true,
        size: oldInfo.size,
        contentMd5: oldInfo.contentMd5,
        nameHash: oldInfo.nameHash,
      }
    : null;
  const newPlanned = {
    exists: true,
    size: newFile.size,
    contentMd5: newFile.contentMd5,
    nameHash: hashText(newFile.filename),
  };
  const planned = {
    linkMode: 2,
    old: oldPlanned,
    new: newPlanned,
    brokenBefore,
  };
  const before = {
    attachment: {
      key: att.key,
      id: att.id,
      linkMode: 2,
      parentID: att.parentID,
      parentKey: att.parentKey,
      deleted: false,
      pathHash: oldKey !== null ? hashText(oldKey) : null,
      oldFile: oldPlanned,
    },
  };
  const after = {
    attachment: {
      key: att.key,
      id: att.id,
      linkMode: 2,
      parentID: att.parentID,
      parentKey: att.parentKey,
      deleted: false,
      pathHash: hashText(newKey),
      newFile: newPlanned,
    },
  };
  const digestInput = {
    v: 1,
    action: "relocate",
    libraryID: ctx.libraryID,
    params: {
      attachmentKey: req.attachmentKey,
      newPath: normalizePath(newPath),
    },
    attachment: before.attachment,
    old: oldPath
      ? {
          normalizedPath: normalizePath(oldPath),
          pathHash: hashText(pathKey(oldPath)),
          info: oldPlanned,
        }
      : null,
    target: {
      normalizedPath: normalizePath(newPath),
      pathHash: hashText(newKey),
      size: newFile.size,
      contentMd5: newFile.contentMd5,
    },
    conflicts: {
      storageRoot: pathKey(storageRoot),
      liveLinkedPaths: live.filter((x) => x.id !== att.id && x.linkMode === 2 && x.path).map((x) => pathKey(x.path as string)).sort(sortUTF16),
    },
    identicalOtherKeys: uniqueIdentical,
    warnings,
    wouldChange: !samePath,
  };
  return {
    action: "relocate",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: !samePath,
    warnings,
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    safeCounts: { brokenBefore, willChange: !samePath },
    extraPreview: {
      identicalContentOtherKeys: uniqueIdentical,
      brokenBefore,
    },
    att,
    oldPath,
    oldKey,
    oldInfo,
    oldState,
    newPath,
    newKey,
    newFile,
    brokenBefore,
    samePath,
    warningsList: warnings,
  };
}

async function readActualRelinkTarget(z: any, newPath: string): Promise<string> {
  const fileApi = z.File;
  let filename = pathFilename(newPath);
  if (fileApi && typeof fileApi.getValidFileName === "function") {
    const valid = fileApi.getValidFileName(filename);
    if (typeof valid === "string" && valid.length > 0) filename = valid;
  }
  return pathJoin(pathParent(newPath), filename);
}

async function verifyRelocateState(
  z: any,
  plan: any,
  mode: "after" | "restored",
): Promise<{ ok: boolean; actualPath?: string }> {
  const fresh = await readFreshItem(z, plan.att.id);
  if (!fresh) return { ok: false };
  const identity = readIdentity(fresh, plan.libraryID);
  if (identity.id !== plan.att.id || identity.key !== plan.att.key) return { ok: false };
  if (!readFlag(fresh, "isAttachment") || readDeleted(fresh) !== false) return { ok: false };
  if (readLinkMode(fresh) !== 2) return { ok: false };
  const path = await attachmentFilePath(fresh, true);
  if (!path) return { ok: false };
  if (mode === "after") {
    const expected = await readActualRelinkTarget(z, plan.newPath);
    if (pathKey(path) !== pathKey(expected)) return { ok: false, actualPath: path };
    const statResult = await statRaw(path);
    if (
      statResult.status !== "ok" ||
      !statResult.stat ||
      statResult.stat.type !== "regular" ||
      statResult.stat.size !== plan.newFile.size
    ) {
      return { ok: false, actualPath: path };
    }
    const md5 = await readContentMd5(z, path);
    if (md5 !== plan.newFile.contentMd5) return { ok: false, actualPath: path };
    if (plan.oldState.exists && plan.oldPath) {
      const oldStat = await statRaw(plan.oldPath);
      if (
        oldStat.status !== "ok" ||
        !oldStat.stat ||
        oldStat.stat.type !== "regular" ||
        oldStat.stat.size !== plan.oldInfo.size
      ) {
        return { ok: false, actualPath: path };
      }
      const oldMd5 = await readContentMd5(z, plan.oldPath);
      if (oldMd5 !== plan.oldInfo.contentMd5) return { ok: false, actualPath: path };
    }
  } else {
    if (!plan.oldPath) return { ok: false };
    if (pathKey(path) !== plan.oldKey) return { ok: false, actualPath: path };
    if (plan.oldState.exists) {
      const oldStat = await statRaw(plan.oldPath);
      if (
        oldStat.status !== "ok" ||
        !oldStat.stat ||
        oldStat.stat.type !== "regular" ||
        oldStat.stat.size !== plan.oldInfo.size
      ) {
        return { ok: false, actualPath: path };
      }
      const oldMd5 = await readContentMd5(z, plan.oldPath);
      if (oldMd5 !== plan.oldInfo.contentMd5) return { ok: false, actualPath: path };
    }
  }
  return { ok: true, actualPath: path };
}

async function attemptRelocateRecovery(
  z: any,
  plan: any,
): Promise<{ attempted: boolean; recovered: boolean }> {
  if (!plan.oldState.exists || !plan.oldPath) {
    return { attempted: false, recovered: false };
  }
  let attempted = false;
  try {
    const fresh = await readFreshItem(z, plan.att.id);
    if (!fresh) return { attempted: true, recovered: false };
    if (typeof fresh.relinkAttachmentFile !== "function") {
      return { attempted: true, recovered: false };
    }
    attempted = true;
    try {
      await fresh.relinkAttachmentFile(plan.oldPath);
    } catch {
      // verification below decides
    }
    const verified = await verifyRelocateState(z, plan, "restored");
    return { attempted, recovered: verified.ok };
  } catch {
    return { attempted: true, recovered: false };
  }
}

async function executeRelocate(z: any, plan: any): Promise<Json> {
  if (!plan.wouldChange) {
    let verified = false;
    let actualPath: string | undefined;
    try {
      const fresh = await readFreshItem(z, plan.att.id);
      if (fresh) {
        const identity = readIdentity(fresh, plan.libraryID);
        const path = await attachmentFilePath(fresh, true);
        if (
          identity.id === plan.att.id &&
          identity.key === plan.att.key &&
          path &&
          pathKey(path) === plan.oldKey &&
          readLinkMode(fresh) === 2 &&
          readFlag(fresh, "isAttachment") &&
          readDeleted(fresh) === false
        ) {
          const statResult = await statRaw(path);
          if (
            statResult.status === "ok" &&
            !!statResult.stat &&
            statResult.stat.type === "regular"
          ) {
            if (plan.oldInfo) {
              verified =
                statResult.stat.size === plan.oldInfo.size &&
                (await readContentMd5(z, path)) === plan.oldInfo.contentMd5;
            } else {
              verified = true;
            }
          }
          actualPath = path;
        }
      }
    } catch {
      verified = false;
    }
    if (!verified) {
      fail(
        "readback_mismatch",
        "Attachment relocation state could not be verified without a change",
        {
          success: false,
          verified: false,
          readback: false,
          changed: false,
          recovery: { attempted: false, recovered: false },
        },
      );
    }
    const path = actualPath as string;
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "relocate",
      libraryID: plan.libraryID,
      attachment: {
        key: plan.att.key,
        id: plan.att.id,
        linkMode: 2,
        pathHash: hashText(pathKey(path)),
        exists: true,
        size: plan.oldInfo?.size ?? null,
        contentMd5: plan.oldInfo?.contentMd5 ?? null,
        brokenBefore: plan.brokenBefore,
        relinked: false,
      },
      warnings: plan.warningsList || [],
      changed: false,
      verified: true,
      readback: true,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }
  let threw = false;
  try {
    await plan.att.item.relinkAttachmentFile(plan.newPath);
  } catch {
    threw = true;
  }
  let verified: { ok: boolean; actualPath?: string } = { ok: false };
  if (!threw) {
    try {
      verified = await verifyRelocateState(z, plan, "after");
    } catch {
      verified = { ok: false };
    }
  }
  if (verified.ok) {
    const actualPath = verified.actualPath as string;
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "relocate",
      libraryID: plan.libraryID,
      attachment: {
        key: plan.att.key,
        id: plan.att.id,
        linkMode: 2,
        pathHash: hashText(pathKey(actualPath)),
        exists: true,
        size: plan.newFile.size,
        contentMd5: plan.newFile.contentMd5,
        brokenBefore: plan.brokenBefore,
        relinked: true,
      },
      warnings: plan.warningsList || [],
      changed: true,
      verified: true,
      readback: true,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }
  const cause = threw ? "write_failed" : "readback_mismatch";
  if (plan.brokenBefore) {
    fail(
      "recovery_failed",
      "Relocation failed while repairing a broken link; the previous missing-link state cannot be restored and was left unverified",
      errorDetailsForRecovery(cause, { attempted: false, recovered: false }, {
        brokenBefore: true,
        relocationMayHaveApplied: !threw,
      }),
    );
  }
  const recovery = await attemptRelocateRecovery(z, plan);
  if (!recovery.recovered) {
    fail(
      "recovery_failed",
      "Relocation failed and the previous attachment path could not be confirmed as restored",
      errorDetailsForRecovery(cause, recovery, { brokenBefore: false }),
    );
  }
  fail(
    cause,
    cause === "write_failed"
      ? "Native attachment relocation failed; the previous path was restored and verified"
      : "Attachment relocation could not be verified; the previous path was restored and verified",
    errorDetailsForRecovery(cause, recovery, { brokenBefore: false }),
  );
}

// ---------------------------------------------------------------------------
// reparent
// ---------------------------------------------------------------------------

async function readParentExistence(
  z: any,
  libraryID: number,
  parentID: number | null,
  parentKey: string | null,
): Promise<{ exists: boolean; trashed: boolean; regular: boolean }> {
  if (parentKey === null && parentID === null) {
    return { exists: false, trashed: false, regular: false };
  }
  let parent: any = null;
  try {
    if (parentKey !== null) {
      parent = await z.Items.getByLibraryAndKeyAsync(libraryID, parentKey);
    } else if (parentID !== null) {
      parent = await z.Items.getAsync(parentID);
    }
  } catch {
    fail("native_api_shape_unexpected", "Parent item lookup failed");
  }
  if (!parent) return { exists: false, trashed: false, regular: false };
  let expectedID = parentID;
  if (parentKey !== null) {
    const identity = readIdentity(parent, libraryID);
    if (identity.key !== parentKey) {
      fail("native_api_shape_unexpected", "Parent item lookup returned a mismatched identity");
    }
    expectedID = identity.id;
  }
  await requireLoadedItem(parent);
  const loadedKeyRead = safeGet(parent, "key");
  if (
    expectedID === null ||
    !loadedKeyRead.ok ||
    typeof loadedKeyRead.value !== "string" ||
    !itemIdentityEquals(
      parent,
      expectedID,
      parentKey ?? loadedKeyRead.value,
      libraryID,
    )
  ) {
    fail("native_api_shape_unexpected", "Parent item lookup returned a mismatched identity");
  }
  const deleted = readDeleted(parent);
  const regular = readFlag(parent, "isRegularItem");
  return { exists: true, trashed: deleted === true, regular };
}

async function planReparent(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  const parent = await acquireParent(z, ctx.libraryID, req.parentKey as string);
  const keys = req.attachmentKeys as string[];
  const targets: any[] = [];
  let allAtTarget = true;
  let anyMissingOrTrashed = false;
  for (const key of keys) {
    const att = await acquireAttachment(z, ctx.libraryID, key, {
      nonAttachmentCode: "unsupported_item_type",
      trashedCode: "attachment_in_trash",
    });
    if (att.linkMode === 4) {
      fail("unsupported_link_mode", "Embedded image attachments cannot be reparented");
    }
    requireFunction(att.item, "saveTx");
    const parentState = await readParentExistence(
      z,
      ctx.libraryID,
      att.parentID,
      att.parentKey,
    );
    const missingOrTrashed =
      (att.parentKey !== null || att.parentID !== null) &&
      (!parentState.exists || parentState.trashed || !parentState.regular);
    if (missingOrTrashed) anyMissingOrTrashed = true;
    const atTarget =
      att.parentID === parent.id && att.parentKey === parent.key;
    if (!atTarget) allAtTarget = false;
    targets.push({
      key: att.key,
      id: att.id,
      linkMode: att.linkMode,
      parentID: att.parentID,
      parentKey: att.parentKey,
      atTarget,
      currentParentMissingOrTrashed: missingOrTrashed,
      item: att.item,
    });
  }
  const warnings: string[] = [];
  if (anyMissingOrTrashed) warnings.push("current_parent_missing_or_trashed");
  const before = targets.map((t) => ({
    key: t.key,
    id: t.id,
    linkMode: t.linkMode,
    parentKey: t.parentKey,
    parentId: t.parentID,
    deleted: false,
    currentParentMissingOrTrashed: t.currentParentMissingOrTrashed,
  }));
  const after = targets.map((t) => ({
    key: t.key,
    id: t.id,
    parentKey: parent.key,
    parentId: parent.id,
  }));
  const planned = {
    parent: { key: parent.key, id: parent.id },
    targets: targets.map((t) => ({
      key: t.key,
      id: t.id,
      fromParentKey: t.parentKey,
      fromParentId: t.parentID,
      toParentKey: parent.key,
      toParentId: parent.id,
      noOp: t.atTarget,
      currentParentMissingOrTrashed: t.currentParentMissingOrTrashed,
    })),
  };
  const affected = {
    total: keys.length,
    keys: [...keys],
    truncated: false,
  };
  const digestInput = {
    v: 1,
    action: "reparent",
    libraryID: ctx.libraryID,
    params: { attachmentKeys: keys, parentKey: req.parentKey },
    target: { key: parent.key, id: parent.id, deleted: false },
    targets: before,
    wouldChange: !allAtTarget,
    warnings,
  };
  return {
    action: "reparent",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: !allAtTarget,
    warnings,
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    affected,
    safeCounts: { affectedCount: keys.length, wouldChange: !allAtTarget },
    extraPreview: {
      affected,
      currentParentMissingOrTrashed: anyMissingOrTrashed,
      noOpKeys: targets.filter((t) => t.atTarget).map((t) => t.key),
    },
    parent,
    targets,
  };
}

async function verifyReparentItem(
  z: any,
  libraryID: number,
  target: { key: string; id: number; item?: any },
  expectedParent: { key: string; id: number } | null,
): Promise<boolean> {
  try {
    const fresh = await readFreshItem(z, target.id);
    if (!fresh) return false;
    const identity = readIdentity(fresh, libraryID);
    if (identity.id !== target.id || identity.key !== target.key) return false;
    if (!readFlag(fresh, "isAttachment") || readDeleted(fresh) !== false) return false;
    const refs = readParentRefs(fresh);
    if (expectedParent === null) {
      return refs.parentID === null && refs.parentKey === null;
    }
    return refs.parentID === expectedParent.id && refs.parentKey === expectedParent.key;
  } catch {
    return false;
  }
}

async function verifyParentChildList(
  parentItem: any,
  expectedIds: number[],
): Promise<boolean> {
  let fn: any;
  try {
    fn = parentItem?.getAttachments;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== "function") return true;
  try {
    await requireLoadedItem(parentItem);
    const ids = fn.call(parentItem);
    if (!Array.isArray(ids)) return false;
    const set = new Set(ids.map((value) => positiveSafeInteger(value)).filter((value) => value !== null));
    return expectedIds.every((id) => set.has(id));
  } catch {
    return false;
  }
}

async function restoreParents(
  z: any,
  libraryID: number,
  entries: Array<{
    key: string;
    id: number;
    oldParentID: number | null;
    oldParentKey: string | null;
  }>,
): Promise<{ attempted: boolean; recovered: boolean }> {
  let attempted = false;
  for (const entry of entries) {
    attempted = true;
    try {
      const fresh = await readFreshItem(z, entry.id);
      if (!fresh) continue;
      if (entry.oldParentID !== null) {
        fresh.parentID = entry.oldParentID;
        await fresh.saveTx();
      } else if (entry.oldParentKey === null) {
        fresh.parentID = null;
        await fresh.saveTx();
      } else {
        // Had a dangling parent key with no resolvable parent; cannot restore via save.
        continue;
      }
    } catch {
      // verification below decides
    }
  }
  for (const entry of entries) {
    if (
      entry.oldParentKey !== null &&
      entry.oldParentID === null
    ) {
      return { attempted, recovered: false };
    }
    const ok = await verifyReparentItem(
      z,
      libraryID,
      { key: entry.key, id: entry.id },
      entry.oldParentID !== null && entry.oldParentKey !== null
        ? { key: entry.oldParentKey, id: entry.oldParentID }
        : null,
    );
    if (!ok) return { attempted, recovered: false };
  }
  return { attempted, recovered: true };
}

async function executeReparent(z: any, plan: any): Promise<Json> {
  const parent = plan.parent;
  const targets = plan.targets as any[];
  const changeTargets = targets.filter((t) => !t.atTarget);
  if (!plan.wouldChange) {
    let verified = true;
    for (const target of targets) {
      const ok = await verifyReparentItem(
        z,
        plan.libraryID,
        target,
        { key: parent.key, id: parent.id },
      );
      if (!ok) {
        verified = false;
        break;
      }
    }
    if (verified) {
      verified = await verifyParentChildList(
        parent.item,
        targets.map((t) => t.id),
      );
    }
    if (!verified) {
      fail(
        "readback_mismatch",
        "Attachment parent state could not be verified without a change",
        {
          success: false,
          verified: false,
          readback: false,
          changed: false,
          recovery: { attempted: false, recovered: false },
        },
      );
    }
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "reparent",
      libraryID: plan.libraryID,
      parent: { key: parent.key, id: parent.id },
      affected: plan.affected,
      before: plan.before,
      after: plan.after,
      changed: { keys: [] },
      warnings: plan.warnings,
      currentParentMissingOrTrashed: plan.extraPreview.currentParentMissingOrTrashed,
      verified: true,
      readback: true,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }
  const changedKeys: string[] = [];
  let failed = false;
  let failureWasThrow = false;
  for (const target of changeTargets) {
    try {
      target.item.parentID = parent.id;
      await target.item.saveTx();
      changedKeys.push(target.key);
    } catch {
      failed = true;
      failureWasThrow = true;
      break;
    }
  }
  let verified = !failed;
  if (!failed) {
    for (const target of changeTargets) {
      const ok = await verifyReparentItem(
        z,
        plan.libraryID,
        target,
        { key: parent.key, id: parent.id },
      );
      if (!ok) {
        verified = false;
        break;
      }
    }
    if (verified) {
      verified = await verifyParentChildList(
        parent.item,
        targets.map((t) => t.id),
      );
    }
    if (!verified) failureWasThrow = false;
  }
  if (failed || !verified) {
    const entries = targets
      .filter((t) => !t.atTarget)
      .map((t) => ({
        key: t.key,
        id: t.id,
        oldParentID: t.parentID,
        oldParentKey: t.parentKey,
      }));
    const recovery = await restoreParents(z, plan.libraryID, entries);
    const partial = changedKeys.length > 0;
    const cause = failureWasThrow ? "write_failed" : "readback_mismatch";
    if (!recovery.recovered) {
      fail(
        "recovery_failed",
        "Attachment reparent failed and the previous parent references could not be confirmed as restored",
        errorDetailsForRecovery(cause, recovery, {
          partial,
          affectedCount: targets.length,
          changedCount: changedKeys.length,
        }),
      );
    }
    fail(
      cause,
      failureWasThrow
        ? "Native attachment reparent failed; the previous parent references were restored and verified"
        : "Attachment reparent could not be verified; the previous parent references were restored and verified",
      errorDetailsForRecovery(cause, recovery, {
        partial,
        affectedCount: targets.length,
        changedCount: changedKeys.length,
      }),
    );
  }
  const changedSet = new Set(changedKeys);
  const finalAfter = plan.after.map((entry: any) => {
    const target = targets.find((t) => t.key === entry.key);
    return {
      key: entry.key,
      id: entry.id,
      parentKey: parent.key,
      parentId: parent.id,
      changed: changedSet.has(entry.key) || (target ? !target.atTarget : false),
    };
  });
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "reparent",
    libraryID: plan.libraryID,
    parent: { key: parent.key, id: parent.id },
    affected: plan.affected,
    before: plan.before,
    after: finalAfter,
    changed: { keys: changedKeys },
    warnings: plan.warnings,
    currentParentMissingOrTrashed: plan.extraPreview.currentParentMissingOrTrashed,
    verified: true,
    readback: true,
    recoverable: false,
    recovery: { attempted: false, recovered: false },
  };
}

// ---------------------------------------------------------------------------
// detach
// ---------------------------------------------------------------------------

async function planDetach(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  const keys = req.attachmentKeys as string[];
  const targets: any[] = [];
  let anyWithParent = false;
  let anyParentMissing = false;
  for (const key of keys) {
    const att = await acquireAttachment(z, ctx.libraryID, key, {
      nonAttachmentCode: "unsupported_item_type",
      trashedCode: "attachment_in_trash",
    });
    if (att.linkMode === 4) {
      fail("unsupported_link_mode", "Embedded image attachments cannot be detached");
    }
    requireFunction(att.item, "saveTx");
    const hasParent = att.parentID !== null || att.parentKey !== null;
    let parentMissing = false;
    if (hasParent) {
      const state = await readParentExistence(
        z,
        ctx.libraryID,
        att.parentID,
        att.parentKey,
      );
      if (!state.exists) {
        parentMissing = true;
        anyParentMissing = true;
      } else if (state.trashed) {
        fail("parent_in_trash", "Attachment parent is in the trash");
      }
    }
    if (hasParent) anyWithParent = true;
    targets.push({
      key: att.key,
      id: att.id,
      linkMode: att.linkMode,
      parentID: att.parentID,
      parentKey: att.parentKey,
      hasParent,
      parentMissing,
      item: att.item,
    });
  }
  const warnings: string[] = [];
  if (anyParentMissing) warnings.push("current_parent_missing");
  const before = targets.map((t) => ({
    key: t.key,
    id: t.id,
    linkMode: t.linkMode,
    parentKey: t.parentKey,
    parentId: t.parentID,
    deleted: false,
    parentMissing: t.parentMissing,
    noOp: !t.hasParent,
  }));
  const after = targets.map((t) => ({
    key: t.key,
    id: t.id,
    parentKey: null,
    parentId: null,
    changed: t.hasParent,
  }));
  const planned = {
    targets: targets.map((t) => ({
      key: t.key,
      id: t.id,
      fromParentKey: t.parentKey,
      fromParentId: t.parentID,
      toParentKey: null,
      toParentId: null,
      noOp: !t.hasParent,
      parentMissing: t.parentMissing,
    })),
  };
  const affected = { total: keys.length, keys: [...keys], truncated: false };
  const digestInput = {
    v: 1,
    action: "detach",
    libraryID: ctx.libraryID,
    params: { attachmentKeys: keys },
    targets: before,
    wouldChange: anyWithParent,
    warnings,
  };
  return {
    action: "detach",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: anyWithParent,
    warnings,
    previewDigest: buildDigest(digestInput),
    before,
    after,
    planned,
    affected,
    safeCounts: { affectedCount: keys.length, wouldChange: anyWithParent },
    extraPreview: {
      affected,
      currentParentMissing: anyParentMissing,
      noOpKeys: targets.filter((t) => !t.hasParent).map((t) => t.key),
    },
    targets,
  };
}

async function executeDetach(z: any, plan: any): Promise<Json> {
  const targets = plan.targets as any[];
  const changeTargets = targets.filter((t) => t.hasParent);
  if (!plan.wouldChange) {
    let verified = true;
    for (const target of targets) {
      if (
        !(await verifyReparentItem(z, plan.libraryID, target, null))
      ) {
        verified = false;
        break;
      }
    }
    if (!verified) {
      fail(
        "readback_mismatch",
        "Standalone attachment state could not be verified without a change",
        {
          success: false,
          verified: false,
          readback: false,
          changed: false,
          recovery: { attempted: false, recovered: false },
        },
      );
    }
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "detach",
      libraryID: plan.libraryID,
      affected: plan.affected,
      before: plan.before,
      after: plan.after,
      changed: { keys: [] },
      warnings: plan.warnings,
      currentParentMissing: plan.extraPreview.currentParentMissing,
      verified: true,
      readback: true,
      recoverable: false,
      recovery: { attempted: false, recovered: false },
    };
  }
  const changedKeys: string[] = [];
  let failed = false;
  let failureWasThrow = false;
  for (const target of changeTargets) {
    try {
      target.item.parentID = null;
      await target.item.saveTx();
      changedKeys.push(target.key);
    } catch {
      failed = true;
      failureWasThrow = true;
      break;
    }
  }
  let verified = !failed;
  if (!failed) {
    for (const target of changeTargets) {
      if (!(await verifyReparentItem(z, plan.libraryID, target, null))) {
        verified = false;
        break;
      }
    }
    if (!verified) failureWasThrow = false;
  }
  if (failed || !verified) {
    const entries = changeTargets.map((t) => ({
      key: t.key,
      id: t.id,
      oldParentID: t.parentID,
      oldParentKey: t.parentKey,
    }));
    const recovery = await restoreParents(z, plan.libraryID, entries);
    const partial = changedKeys.length > 0;
    const cause = failureWasThrow ? "write_failed" : "readback_mismatch";
    if (!recovery.recovered) {
      fail(
        "recovery_failed",
        "Attachment detach failed and the previous parent references could not be confirmed as restored",
        errorDetailsForRecovery(cause, recovery, {
          partial,
          affectedCount: targets.length,
          changedCount: changedKeys.length,
        }),
      );
    }
    fail(
      cause,
      failureWasThrow
        ? "Native attachment detach failed; the previous parent references were restored and verified"
        : "Attachment detach could not be verified; the previous parent references were restored and verified",
      errorDetailsForRecovery(cause, recovery, {
        partial,
        affectedCount: targets.length,
        changedCount: changedKeys.length,
      }),
    );
  }
  const changedSet = new Set(changedKeys);
  const finalAfter = plan.after.map((entry: any) => ({
    ...entry,
    changed: changedSet.has(entry.key) || entry.changed === true,
  }));
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "detach",
    libraryID: plan.libraryID,
    affected: plan.affected,
    before: plan.before,
    after: finalAfter,
    changed: { keys: changedKeys },
    warnings: plan.warnings,
    currentParentMissing: plan.extraPreview.currentParentMissing,
    verified: true,
    readback: true,
    recoverable: false,
    recovery: { attempted: false, recovered: false },
  };
}

// ---------------------------------------------------------------------------
// trash
// ---------------------------------------------------------------------------

async function planTrash(
  z: any,
  req: ParsedAttachmentOpsRequest,
  ctx: LibraryContext,
): Promise<PlanBase & any> {
  const hasTrashRead = safeGet(ctx.library, "hasTrash");
  if (!hasTrashRead.ok || typeof hasTrashRead.value !== "boolean") {
    fail("native_api_shape_unexpected", "Library trash capability could not be determined");
  }
  if (hasTrashRead.value !== true) {
    fail("library_has_no_trash", "Selected library does not have a trash");
  }
  requireFunction(requireObject(z, "Items"), "trashTx");
  const keys = req.attachmentKeys as string[];
  const targets: any[] = [];
  for (const key of keys) {
    const att = await acquireAttachment(z, ctx.libraryID, key, {
      nonAttachmentCode: "unsupported_item_type",
      trashedCode: "already_trashed",
    });
    targets.push({
      key: att.key,
      id: att.id,
      linkMode: att.linkMode,
      parentID: att.parentID,
      parentKey: att.parentKey,
      item: att.item,
    });
  }
  const affected = { total: keys.length, keys: [...keys], truncated: false };
  const items = targets.map((t) => ({
    key: t.key,
    id: t.id,
    linkMode: t.linkMode,
    parentKey: t.parentKey,
    parentId: t.parentID,
    deleted: false,
  }));
  const planned = {
    ids: targets.map((t) => t.id),
    keys: [...keys],
    recoverable: true,
    permanent: false,
  };
  const digestInput = {
    v: 1,
    action: "trash",
    libraryID: ctx.libraryID,
    params: { attachmentKeys: keys },
    targets: items,
    libraryHasTrash: true,
    wouldChange: true,
    warnings: [],
  };
  return {
    action: "trash",
    libraryID: ctx.libraryID,
    editable: true,
    wouldChange: true,
    warnings: [],
    previewDigest: buildDigest(digestInput),
    before: { deleted: false },
    after: { deleted: true },
    planned,
    affected,
    safeCounts: { affectedCount: keys.length },
    extraPreview: {
      affected,
      items,
      recoverable: true,
      permanent: false,
    },
    targets,
  };
}

async function readTrashedStates(
  z: any,
  plan: any,
): Promise<{ allTrue: boolean; allFalse: boolean; trashedCount: number; unknown: boolean }> {
  let trashedCount = 0;
  let unknown = false;
  for (const target of plan.targets as any[]) {
    try {
      const fresh = await readFreshItem(z, target.id);
      if (!fresh) {
        unknown = true;
        continue;
      }
      const identity = readIdentity(fresh, plan.libraryID);
      if (identity.id !== target.id || identity.key !== target.key) {
        unknown = true;
        continue;
      }
      if (!readFlag(fresh, "isAttachment")) {
        unknown = true;
        continue;
      }
      const deleted = readDeleted(fresh);
      if (deleted === true) trashedCount += 1;
    } catch {
      unknown = true;
    }
  }
  const total = (plan.targets as any[]).length;
  return {
    allTrue: !unknown && trashedCount === total,
    allFalse: !unknown && trashedCount === 0,
    trashedCount,
    unknown,
  };
}

async function executeTrash(z: any, plan: any): Promise<Json> {
  const ids = (plan.targets as any[]).map((t) => t.id);
  let threw = false;
  try {
    await z.Items.trashTx(ids);
  } catch {
    threw = true;
  }
  let states: Awaited<ReturnType<typeof readTrashedStates>>;
  try {
    states = await readTrashedStates(z, plan);
  } catch {
    states = { allTrue: false, allFalse: false, trashedCount: 0, unknown: true };
  }
  if (threw) {
    const code = states.unknown || (!states.allFalse && !states.allTrue)
      ? "readback_mismatch"
      : "write_failed";
    fail(
      code,
      states.allTrue
        ? "Native trash operation reported an error; state was read back and is not retried"
        : "Native trash operation failed",
      {
        success: false,
        verified: false,
        readback: !states.unknown,
        changed: states.trashedCount > 0,
        executed: true,
        recovery: { attempted: false, recovered: false },
        recoveryAttempted: false,
        trashedCount: states.trashedCount,
        affectedCount: (plan.targets as any[]).length,
        readbackUnknown: states.unknown,
      },
    );
  }
  if (!states.allTrue) {
    fail(
      "readback_mismatch",
      "Attachment trash state could not be verified after the native operation",
      {
        success: false,
        verified: false,
        readback: !states.unknown,
        changed: states.trashedCount > 0,
        executed: true,
        recovery: { attempted: false, recovered: false },
        recoveryAttempted: false,
        trashedCount: states.trashedCount,
        affectedCount: (plan.targets as any[]).length,
        readbackUnknown: states.unknown,
      },
    );
  }
  const keys = (plan.targets as any[]).map((t) => t.key);
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "trash",
    libraryID: plan.libraryID,
    affected: plan.affected,
    before: { deleted: false },
    after: { deleted: true },
    trashed: { total: keys.length, keys, truncated: false },
    recoverable: true,
    permanent: false,
    changed: true,
    verified: true,
    readback: true,
    recovery: { attempted: false, recovered: false },
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const PLAN_BUILDERS: Record<
  Exclude<AttachmentOpsAction, "findPdf">,
  (z: any, req: ParsedAttachmentOpsRequest, ctx: LibraryContext) => Promise<PlanBase & any>
> = {
  importFile: planImportFile,
  linkFile: planLinkFile,
  linkUrl: planLinkUrl,
  importSnapshot: planImportSnapshot,
  rename: planRename,
  relocate: planRelocate,
  reparent: planReparent,
  detach: planDetach,
  trash: planTrash,
};

const PLAN_EXECUTORS: Record<
  Exclude<AttachmentOpsAction, "findPdf">,
  (z: any, plan: any) => Promise<Json>
> = {
  importFile: executeImportFile,
  linkFile: executeLinkFile,
  linkUrl: executeLinkUrl,
  importSnapshot: executeImportSnapshot,
  rename: executeRename,
  relocate: executeRelocate,
  reparent: executeReparent,
  detach: executeDetach,
  trash: executeTrash,
};

export async function executeAttachmentOps(
  req: ParsedAttachmentOpsRequest,
): Promise<Json> {
  const z = getZotero();
  checkCommonApi(z);
  requireExecuteDigest(req);
  const isFileAction = FILE_ACTIONS.has(req.action);
  const ctx = resolveLibraryContext(z, req, isFileAction);
  if (req.action === "findPdf") {
    // Lookup never executes a mutation and is gated by editability above.
    return await lookupFindPdf(z, req, ctx);
  }
  const builder = PLAN_BUILDERS[req.action];
  const executor = PLAN_EXECUTORS[req.action];
  if (!builder || !executor) {
    fail("internal_error", "Attachment operation is unavailable");
  }
  let plan: PlanBase & any;
  try {
    plan = await builder(z, req, ctx);
  } catch (error) {
    const stateChangeCodes = new Set([
      "file_not_found",
      "not_regular_file",
      "file_unreadable",
      "file_too_large",
      "path_conflict",
      "target_inside_storage",
    ]);
    if (
      req.execute &&
      isAttachmentOpsError(error) &&
      stateChangeCodes.has(error.code)
    ) {
      fail(
        "preview_stale",
        "Attachment operation state changed since the preview; request a new preview before executing",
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
  plan.req = req;
  if (!req.execute) {
    return previewResponse(plan);
  }
  if (req.expectedDigest !== plan.previewDigest) {
    fail(
      "preview_stale",
      "Attachment operation state changed since the preview; request a new preview before executing",
      staleDetails(plan),
    );
  }
  return await executor(z, plan);
}
