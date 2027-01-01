/**
 * Shared helpers for the 2.3 personal research tool integrations
 * (parse_resources, papervault, papervault_export, citation_keys,
 * handoff_candidates, research_status).
 *
 * The module never touches Zotero globals at import time and never performs
 * network, download, billing or library writes by itself.
 */

import {
  LibraryStatisticsError,
  resolveLibrary,
} from "./libraryStatistics";

export type Json = Record<string, any>;

export const RESEARCH_TOOL_VERSION = "3.0.0";

export const ITEM_KEY_PATTERN = /^[A-Z0-9]{8}$/;
export const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
export const DIGEST_PATTERN = /^[0-9a-f]{32}$/;

export class ResearchToolError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Json;

  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; details?: Json } = {},
  ) {
    super(message);
    this.name = "ResearchToolError";
    this.code = code;
    this.retryable = options.retryable === true;
    if (options.details && typeof options.details === "object") {
      this.details = options.details;
    }
  }
}

export function isResearchToolError(
  error: unknown,
): error is ResearchToolError {
  return error instanceof ResearchToolError;
}

export function researchFail(
  code: string,
  message: string,
  retryable = false,
  details?: Json,
): never {
  throw new ResearchToolError(code, message, { retryable, details });
}

export function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/**
 * Rejects non-objects, non-strict objects and any property outside `allowed`.
 * Unknown fields are never ignored: the caller gets invalid_request before
 * any library or filesystem access.
 */
export function assertStrictObject(
  input: unknown,
  allowed: readonly string[],
): Json {
  if (!isPlainObject(input)) {
    researchFail("invalid_request", "A strict JSON object is required");
  }
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) {
      researchFail("invalid_request", "Unsupported property");
    }
    if ((input as Json)[key] === undefined) {
      researchFail("invalid_request", "Unsupported property value");
    }
  }
  return input as Json;
}

export function normalizeItemKey(value: unknown, field = "itemKey"): string {
  if (typeof value !== "string" || !ITEM_KEY_PATTERN.test(value)) {
    researchFail("invalid_request", `${field} must be 8 uppercase letters or digits`);
  }
  return value;
}

/**
 * Validates an array of Zotero item keys, removes exact duplicates while
 * preserving first-seen order and enforces inclusive bounds.
 */
export function parseKeyList(
  value: unknown,
  field: string,
  min: number,
  max: number,
): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    researchFail("invalid_request", `${field} must contain ${min}-${max} keys`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const key = normalizeItemKey(raw, field);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

export function parseLibraryFields(input: Json): {
  libraryID?: number;
  libraryRef?: string;
} {
  const out: { libraryID?: number; libraryRef?: string } = {};
  if (hasOwn(input, "libraryID")) {
    const value = input.libraryID;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      researchFail("invalid_request", "libraryID must be a positive integer");
    }
    out.libraryID = value;
  }
  if (hasOwn(input, "libraryRef")) {
    const value = input.libraryRef;
    if (typeof value !== "string" || !LIBRARY_REF_PATTERN.test(value)) {
      researchFail("invalid_request", "libraryRef must be user or group/<id>");
    }
    if (value !== "user") {
      const groupID = Number(value.slice(6));
      if (!Number.isSafeInteger(groupID) || groupID < 1) {
        researchFail("invalid_request", "libraryRef must be user or group/<id>");
      }
    }
    out.libraryRef = value;
  }
  return out;
}

export function resolveResearchLibrary(input: Json): number {
  const fields = parseLibraryFields(input);
  try {
    const libraryID = resolveLibrary(fields);
    if (typeof libraryID !== "number" || !Number.isSafeInteger(libraryID) || libraryID < 1) {
      researchFail("unknown_library", "Library not found");
    }
    return libraryID;
  } catch (error) {
    if (error instanceof LibraryStatisticsError) {
      researchFail(error.code, "Library could not be resolved");
    }
    throw error;
  }
}

export function readZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!z || typeof z !== "object") {
    researchFail("native_api_unavailable", "Zotero API is unavailable");
  }
  return z;
}

export function boundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    researchFail("invalid_request", `${field} is out of range`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Pure JS SHA-256 (synchronous, runtime independent, no native dependency).
// ---------------------------------------------------------------------------

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(input: string | Uint8Array): string {
  const data =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const bitLength = data.length * 8;
  const paddedLength = (((data.length + 9 + 63) >> 6) << 6) >>> 0;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  view.setUint32(paddedLength - 8, high, false);
  view.setUint32(paddedLength - 4, low, false);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K256[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += h[i].toString(16).padStart(8, "0");
  }
  return out;
}

/** Deterministic 32-hex digest over any JSON-serialisable value. */
export function jsonDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value)).slice(0, 32);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((row) => canonicalJson(row)).join(",") + "]";
  }
  const record = value as Json;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return (
    "{" +
    keys
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key]))
      .join(",") +
    "}"
  );
}

export function randomHex(bytes = 8): string {
  const out = new Uint8Array(bytes);
  const cryptoApi = (globalThis as any).crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    cryptoApi.getRandomValues(out);
  } else {
    for (let i = 0; i < out.length; i++) {
      out[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(out)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function getAllActiveItems(z: any, libraryID: number): Promise<any[]> {
  const itemsApi = z.Items;
  if (!itemsApi || typeof itemsApi.getAll !== "function") {
    researchFail("native_api_unavailable", "Zotero.Items.getAll is unavailable");
  }
  let rows: any;
  try {
    rows = await itemsApi.getAll(libraryID, false, false, false);
  } catch {
    researchFail("lookup_failed", "Library items could not be read", true);
  }
  if (!Array.isArray(rows)) {
    researchFail("native_api_unavailable", "Unexpected native item list");
  }
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (
      !row ||
      row.libraryID !== libraryID ||
      typeof row.key !== "string" ||
      !ITEM_KEY_PATTERN.test(row.key) ||
      seen.has(row.key)
    ) {
      researchFail("native_api_unavailable", "Unexpected native item identity");
    }
    seen.add(row.key);
    return !row.deleted;
  });
}

export function itemTags(item: any): string[] {
  try {
    const tags = typeof item.getTags === "function" ? item.getTags() : [];
    if (!Array.isArray(tags)) return [];
    return tags
      .map((row: any) => (row && typeof row.tag === "string" ? row.tag : null))
      .filter((tag: string | null): tag is string => tag !== null);
  } catch {
    return [];
  }
}

export function itemHasTag(item: any, tag: string): boolean {
  return itemTags(item).includes(tag);
}

export async function ensureItemLoaded(item: any): Promise<void> {
  if (item && typeof item.loadAllData === "function") {
    await item.loadAllData();
  }
}
