/**
 * M04c offline bibliography and reference-list parsing preview.
 *
 * This module is a pure read-only preview over caller-supplied text or bytes.
 * It never reads files or paths, never creates a Zotero item, never calls a
 * setter/save/erase, never touches SQLite and never initiates network access.
 * Entry fields such as file pointers, URLs, LaTeX commands and external
 * references are untrusted data and are never followed or executed.
 */

import { isPreviewImportError, previewImportDetailed, createIndexedDedupeProvider, getPreviewMatchBasis } from "./previewImport";
import type { PreviewImportOptions } from "./previewImport";
import { isWriteEnabled } from "./toolAccess";

type Json = Record<string, any>;

export const BIBLIOGRAPHY_PREVIEW_VERSION = 1;
export const MAX_BIBLIOGRAPHY_INPUT_BYTES = 524288;
export const MAX_BIBLIOGRAPHY_INPUT_CHARS = 524288;
export const MAX_BIBLIOGRAPHY_RECORDS = 200;
export const MAX_BIBLIOGRAPHY_NESTING = 32;
export const MAX_BIBLIOGRAPHY_FIELD_LENGTH = 200000;
export const DEFAULT_BIBLIOGRAPHY_PAGE_LIMIT = 25;
export const MAX_BIBLIOGRAPHY_PAGE_LIMIT = 100;
export const MAX_BIBLIOGRAPHY_OUTPUT_CHARS = 2000000;
const MAX_UNMAPPED_VALUE_CHARS = 2000;
const MAX_CITATION_KEY_CHARS = 300;

export class BibliographyPreviewError extends Error {
  readonly code: string;

  constructor(code: string) {
    super("preview_bibliography_import rejected (" + code + ")");
    this.name = "BibliographyPreviewError";
    this.code = code;
  }
}

export function isBibliographyPreviewError(
  error: unknown,
): error is BibliographyPreviewError {
  return error instanceof BibliographyPreviewError;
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

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function clampString(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit);
}

function safeValue(value: unknown): Json {
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return { value };
  }
  if (typeof value === "string") {
    if (value.length > MAX_UNMAPPED_VALUE_CHARS) {
      return { value: value.slice(0, MAX_UNMAPPED_VALUE_CHARS), truncated: true };
    }
    return { value };
  }
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = "[unserializable]";
  }
  if (typeof text !== "string") text = "[unserializable]";
  if (text.length > MAX_UNMAPPED_VALUE_CHARS) {
    return { value: text.slice(0, MAX_UNMAPPED_VALUE_CHARS), truncated: true };
  }
  return { value: text };
}

export interface BibliographyPreviewRequest {
  libraryID?: number;
  format: "auto" | "ris" | "bibtex" | "csl-json" | "reference-list";
  text?: string;
  bytes?: number[];
  encoding: "auto" | "utf-8" | "utf-16le" | "utf-16be";
  offset: number;
  limit: number;
  collectionKeys: string[];
}

const ALLOWED_REQUEST_KEYS = new Set([
  "libraryID",
  "format",
  "text",
  "bytes",
  "encoding",
  "offset",
  "limit",
  "collectionKeys",
]);
const FORMAT_VALUES = new Set([
  "auto",
  "ris",
  "bibtex",
  "csl-json",
  "reference-list",
]);
const ENCODING_VALUES = new Set(["auto", "utf-8", "utf-16le", "utf-16be"]);

export function parseBibliographyPreviewRequest(
  raw: unknown,
): BibliographyPreviewRequest {
  if (!isPlainObject(raw)) {
    throw new BibliographyPreviewError("invalid_request");
  }
  const keys = Object.keys(raw);
  if (keys.some((key) => !ALLOWED_REQUEST_KEYS.has(key))) {
    throw new BibliographyPreviewError("unsupported_property");
  }
  if (raw.libraryID !== undefined && positiveInteger(raw.libraryID) === null) {
    throw new BibliographyPreviewError("invalid_library_id");
  }
  const format = raw.format === undefined ? "auto" : raw.format;
  if (typeof format !== "string" || !FORMAT_VALUES.has(format)) {
    throw new BibliographyPreviewError("invalid_format");
  }
  const encoding = raw.encoding === undefined ? "auto" : raw.encoding;
  if (typeof encoding !== "string" || !ENCODING_VALUES.has(encoding)) {
    throw new BibliographyPreviewError("invalid_encoding");
  }
  const hasText = raw.text !== undefined;
  const hasBytes = raw.bytes !== undefined;
  if (hasText === hasBytes) {
    throw new BibliographyPreviewError(
      hasText ? "ambiguous_input" : "input_required",
    );
  }
  let text: string | undefined;
  let bytes: number[] | undefined;
  if (hasText) {
    if (typeof raw.text !== "string") {
      throw new BibliographyPreviewError("invalid_text");
    }
    if (raw.text.length > MAX_BIBLIOGRAPHY_INPUT_CHARS) {
      throw new BibliographyPreviewError("input_too_large");
    }
    if (encoding !== "auto") {
      throw new BibliographyPreviewError("encoding_not_applicable");
    }
    text = raw.text;
  } else {
    if (!Array.isArray(raw.bytes)) {
      throw new BibliographyPreviewError("invalid_bytes");
    }
    if (raw.bytes.length > MAX_BIBLIOGRAPHY_INPUT_BYTES) {
      throw new BibliographyPreviewError("input_too_large");
    }
    const list: number[] = [];
    for (const entry of raw.bytes) {
      if (
        typeof entry !== "number" ||
        !Number.isInteger(entry) ||
        entry < 0 ||
        entry > 255
      ) {
        throw new BibliographyPreviewError("invalid_bytes");
      }
      list.push(entry);
    }
    bytes = list;
  }
  let offset = 0;
  if (raw.offset !== undefined) {
    const parsed = nonNegativeInteger(raw.offset);
    if (parsed === null) throw new BibliographyPreviewError("invalid_offset");
    offset = parsed;
  }
  let limit = DEFAULT_BIBLIOGRAPHY_PAGE_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = positiveInteger(raw.limit);
    if (parsed === null) throw new BibliographyPreviewError("invalid_limit");
    limit = Math.min(parsed, MAX_BIBLIOGRAPHY_PAGE_LIMIT);
  }
  let collectionKeys: string[] = [];
  if (raw.collectionKeys !== undefined) {
    if (!Array.isArray(raw.collectionKeys)) {
      throw new BibliographyPreviewError("invalid_collection_keys");
    }
    if (raw.collectionKeys.length > 100) {
      throw new BibliographyPreviewError("too_many_collection_keys");
    }
    for (const entry of raw.collectionKeys) {
      if (typeof entry !== "string" || entry.length === 0) {
        throw new BibliographyPreviewError("invalid_collection_keys");
      }
    }
    collectionKeys = [...raw.collectionKeys];
  }
  return {
    libraryID: raw.libraryID,
    format: format as BibliographyPreviewRequest["format"],
    text,
    bytes,
    encoding: encoding as BibliographyPreviewRequest["encoding"],
    offset,
    limit,
    collectionKeys,
  };
}

interface DecodedInput {
  ok: boolean;
  code?: string;
  detail?: string;
  text: string;
  encoding: "utf-8" | "utf-16le" | "utf-16be" | null;
  encodingRequested: string;
  bom: boolean;
  byteLength: number | null;
  charLength: number | null;
}

class DecodeFailure extends Error {
  readonly code: string;
  readonly detail: string;
  constructor(code: string, detail: string) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

function decodeStrictUtf8(bytes: number[], start: number): string {
  const out: string[] = [];
  let i = start;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out.push(String.fromCharCode(b0));
      i += 1;
      continue;
    }
    let needed: number;
    let cp: number;
    let min: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      needed = 1;
      cp = b0 & 0x1f;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      needed = 2;
      cp = b0 & 0x0f;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      needed = 3;
      cp = b0 & 0x07;
      min = 0x10000;
    } else {
      throw new DecodeFailure("invalid_encoding", "malformed_utf8_sequence");
    }
    if (i + needed >= bytes.length + 0 && i + needed > bytes.length - 1) {
      if (i + needed > bytes.length - 1) {
        throw new DecodeFailure("invalid_encoding", "truncated_utf8_sequence");
      }
    }
    for (let k = 0; k < needed; k += 1) {
      const b = bytes[i + 1 + k];
      if (b === undefined || (b & 0xc0) !== 0x80) {
        throw new DecodeFailure("invalid_encoding", "malformed_utf8_sequence");
      }
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min) {
      throw new DecodeFailure("invalid_encoding", "overlong_utf8_sequence");
    }
    if (cp > 0x10ffff) {
      throw new DecodeFailure("invalid_encoding", "utf8_out_of_range");
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw new DecodeFailure("invalid_encoding", "utf8_surrogate");
    }
    out.push(String.fromCodePoint(cp));
    i += needed + 1;
  }
  return out.join("");
}

function decodeStrictUtf16(bytes: number[], start: number, little: boolean): string {
  const unitCount = bytes.length - start;
  if (unitCount < 0 || unitCount % 2 !== 0) {
    throw new DecodeFailure("invalid_encoding", "truncated_utf16_input");
  }
  const units: number[] = [];
  for (let i = start; i < bytes.length; i += 2) {
    const a = bytes[i];
    const b = bytes[i + 1];
    units.push(little ? a | (b << 8) : (a << 8) | b);
  }
  let out = "";
  for (let i = 0; i < units.length; i += 1) {
    const u = units[i];
    if (u >= 0xd800 && u <= 0xdbff) {
      const next = units[i + 1];
      if (next === undefined || next < 0xdc00 || next > 0xdfff) {
        throw new DecodeFailure("invalid_encoding", "invalid_utf16_surrogate");
      }
      const cp = 0x10000 + ((u - 0xd800) << 10) + (next - 0xdc00);
      out += String.fromCodePoint(cp);
      i += 1;
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      throw new DecodeFailure("invalid_encoding", "invalid_utf16_surrogate");
    } else {
      out += String.fromCharCode(u);
    }
  }
  return out;
}

function stringSafetyError(text: string): string | null {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return "lone_surrogate";
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return "lone_surrogate";
    } else if (
      code === 0 ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f
    ) {
      return "control_character";
    }
  }
  return null;
}

function validateTextCharacters(text: string): void {
  const error = stringSafetyError(text);
  if (error === "lone_surrogate") {
    throw new DecodeFailure("invalid_unicode", "lone_surrogate");
  }
  if (error === "control_character") {
    throw new DecodeFailure("unsafe_input", "control_character");
  }
}

/**
 * Iterative post-JSON.parse validation of decoded strings and object keys.
 * Depth is bounded by the same nesting limit as the pre-parse text scan, and
 * no recursive copy of the parsed structure is made.
 */
function validateDecodedJsonValue(value: unknown): string | null {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    const current = item.value;
    if (typeof current === "string") {
      const error = stringSafetyError(current);
      if (error) return error;
      continue;
    }
    if (Array.isArray(current)) {
      if (item.depth > MAX_BIBLIOGRAPHY_NESTING) return "nesting_depth_exceeded";
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ value: current[i], depth: item.depth + 1 });
      }
      continue;
    }
    if (current !== null && typeof current === "object") {
      if (item.depth > MAX_BIBLIOGRAPHY_NESTING) return "nesting_depth_exceeded";
      for (const key of Object.keys(current)) {
        const keyError = stringSafetyError(key);
        if (keyError) return keyError;
        stack.push({
          value: (current as Record<string, unknown>)[key],
          depth: item.depth + 1,
        });
      }
    }
  }
  return null;
}

function decodedJsonErrorCode(error: string): string {
  if (error === "lone_surrogate") return "invalid_unicode";
  if (error === "control_character") return "invalid_control_character";
  if (error === "nesting_depth_exceeded") return "nesting_depth_exceeded";
  return "invalid_json_value";
}

function decodeInput(request: BibliographyPreviewRequest): DecodedInput {
  const base: DecodedInput = {
    ok: false,
    text: "",
    encoding: null,
    encodingRequested: request.encoding,
    bom: false,
    byteLength: request.bytes ? request.bytes.length : null,
    charLength: null,
  };
  try {
    let text = "";
    let encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8";
    let bom = false;
    if (request.text !== undefined) {
      text = request.text;
      if (text.charCodeAt(0) === 0xfeff) {
        bom = true;
        text = text.slice(1);
      }
      encoding = "utf-8";
    } else {
      const bytes = request.bytes || [];
      if (bytes.length === 0) {
        return { ...base, ok: false, code: "empty_input", detail: "no_bytes" };
      }
      let start = 0;
      let detected: "utf-8" | "utf-16le" | "utf-16be" | null = null;
      if (
        bytes.length >= 3 &&
        bytes[0] === 0xef &&
        bytes[1] === 0xbb &&
        bytes[2] === 0xbf
      ) {
        detected = "utf-8";
        start = 3;
      } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        detected = "utf-16le";
        start = 2;
      } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        detected = "utf-16be";
        start = 2;
      }
      bom = detected !== null;
      if (request.encoding === "auto") {
        encoding = detected || "utf-8";
      } else {
        encoding = request.encoding;
        if (detected !== null && detected !== encoding) {
          return {
            ...base,
            encoding,
            bom,
            code: "invalid_encoding",
            detail: "encoding_bom_mismatch",
          };
        }
        if (detected === encoding) start = encoding === "utf-8" ? 3 : 2;
        else start = 0;
      }
      if (encoding === "utf-8") text = decodeStrictUtf8(bytes, start);
      else if (encoding === "utf-16le") text = decodeStrictUtf16(bytes, start, true);
      else text = decodeStrictUtf16(bytes, start, false);
    }
    validateTextCharacters(text);
    if (text.trim() === "") {
      return {
        ...base,
        text: "",
        encoding,
        bom,
        charLength: text.length,
        code: "empty_input",
        detail: "whitespace_only",
      };
    }
    return {
      ok: true,
      text,
      encoding,
      encodingRequested: request.encoding,
      bom,
      byteLength: base.byteLength,
      charLength: text.length,
    };
  } catch (error) {
    if (error instanceof DecodeFailure) {
      return { ...base, ok: false, code: error.code, detail: error.detail };
    }
    return { ...base, ok: false, code: "invalid_encoding", detail: "decode_failed" };
  }
}

interface MappingBuilder {
  format: string;
  itemType: string | null;
  fields: Json;
  creators: Json[];
  tags: string[];
  fieldSources: Record<string, Json[]>;
  primarySources: Record<string, Json>;
  sourceConflicts: Json[];
  unmapped: Json[];
  blockers: Json[];
  warnings: string[];
  differences: Json[];
  locationSourceId?: string;
  locationCitationKey?: string;
}

function createBuilder(format: string): MappingBuilder {
  return {
    format,
    itemType: null,
    fields: {},
    creators: [],
    tags: [],
    fieldSources: {},
    primarySources: {},
    sourceConflicts: [],
    unmapped: [],
    blockers: [],
    warnings: [],
    differences: [],
  };
}

function addWarning(builder: MappingBuilder, warning: string): void {
  if (!builder.warnings.includes(warning)) builder.warnings.push(warning);
}

function addBlocker(builder: MappingBuilder, code: string, extra: Json = {}): void {
  builder.blockers.push({ code, ...extra });
}

function addDifference(builder: MappingBuilder, field: string, change: string): void {
  if (
    builder.differences.some(
      (entry) => entry.field === field && entry.change === change,
    )
  ) {
    return;
  }
  builder.differences.push({ stage: "parse", field, change });
}

function noteSource(builder: MappingBuilder, field: string, ref: Json): void {
  if (!hasOwn(builder.fieldSources, field)) builder.fieldSources[field] = [];
  builder.fieldSources[field].push(ref);
}

function addUnmapped(
  builder: MappingBuilder,
  key: string,
  value: unknown,
  options: { reason?: string; redacted?: boolean; field?: string } = {},
): void {
  const entry: Json = {
    source: builder.format,
    key: clampString(String(key), 120),
  };
  if (options.field) entry.field = options.field;
  if (options.reason) entry.reason = options.reason;
  if (options.redacted) {
    entry.redacted = true;
    entry.value = "[redacted]";
  } else {
    Object.assign(entry, safeValue(value));
  }
  builder.unmapped.push(entry);
}

function sourceRef(format: string, key: string, kind: "tag" | "key"): Json {
  return kind === "tag" ? { format, tag: key } : { format, key };
}

function setField(
  builder: MappingBuilder,
  field: string,
  value: unknown,
  ref: Json,
): void {
  if (typeof value !== "string") {
    addBlocker(builder, "invalid_field_type", { field });
    return;
  }
  if (value === "") return;
  if (!hasOwn(builder.fieldSources, field)) builder.fieldSources[field] = [];
  builder.fieldSources[field].push(ref);
  if (hasOwn(builder.fields, field)) {
    if (builder.fields[field] === value) return;
    builder.sourceConflicts.push({
      field,
      chosen: builder.primarySources[field],
      ignored: [ref],
      reason: "conflicting_values",
    });
    addUnmapped(builder, ref.tag || ref.key || field, value, {
      reason: "conflicting_source_value",
      field,
    });
    return;
  }
  builder.fields[field] = value;
  builder.primarySources[field] = ref;
}

function addTagValue(builder: MappingBuilder, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed === "") return;
  builder.tags.push(trimmed);
}

function addCreatorValue(
  builder: MappingBuilder,
  role: string,
  creator: Json,
): void {
  if (creator.kind === "organization") {
    const name = typeof creator.name === "string" ? creator.name.trim() : "";
    if (!name) {
      addBlocker(builder, "invalid_creator", { detail: "empty_organization_name" });
      return;
    }
    builder.creators.push({ creatorType: role, name });
    return;
  }
  const firstName = typeof creator.firstName === "string" ? creator.firstName.trim() : "";
  const lastName = typeof creator.lastName === "string" ? creator.lastName.trim() : "";
  if (!lastName) {
    addBlocker(builder, "invalid_creator", { detail: "empty_person_family_name" });
    return;
  }
  builder.creators.push({ creatorType: role, firstName, lastName });
}

function splitTopLevel(
  input: string,
  separators: string[],
  options: { caseInsensitive?: boolean; trim?: boolean } = {},
): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  const insensitive = options.caseInsensitive === true;
  const hay = insensitive ? input.toLowerCase() : input;
  const seps = separators.map((s) => (insensitive ? s.toLowerCase() : s));
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0) {
      let matched = "";
      for (const sep of seps) {
        if (hay.slice(i, i + sep.length) === sep) {
          matched = sep;
          break;
        }
      }
      if (matched) {
        const piece = input.slice(start, i);
        out.push(options.trim === false ? piece : piece.trim());
        i += matched.length;
        start = i;
        continue;
      }
    }
    i += 1;
  }
  const tail = input.slice(start);
  out.push(options.trim === false ? tail : tail.trim());
  return out;
}

function splitWhitespaceTopLevel(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "\\") {
      current += ch;
      if (i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      current += ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

function trimOuterBraces(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return trimmed;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && i < trimmed.length - 1) return trimmed;
    }
  }
  return trimmed.slice(1, -1);
}

function containerFieldFor(itemType: string | null): string | null {
  if (
    itemType === "journalArticle" ||
    itemType === "magazineArticle" ||
    itemType === "newspaperArticle"
  ) {
    return "publicationTitle";
  }
  if (itemType === "bookSection") return "bookTitle";
  if (itemType === "conferencePaper") return "proceedingsTitle";
  return null;
}

const CSL_TYPE_MAP: Record<string, string> = {
  "article-journal": "journalArticle",
  "article-magazine": "magazineArticle",
  "article-newspaper": "newspaperArticle",
  article: "journalArticle",
  "journal-article": "journalArticle",
  journalArticle: "journalArticle",
  magazineArticle: "magazineArticle",
  newspaperArticle: "newspaperArticle",
  book: "book",
  chapter: "bookSection",
  bookSection: "bookSection",
  "paper-conference": "conferencePaper",
  conferencePaper: "conferencePaper",
  thesis: "thesis",
  report: "report",
  patent: "patent",
  "legal_case": "case",
  case: "case",
  legislation: "statute",
  statute: "statute",
  webpage: "webpage",
  "post-weblog": "blogPost",
  manuscript: "manuscript",
  dataset: "dataset",
  document: "document",
  email: "email",
  letter: "letter",
  interview: "interview",
  map: "map",
  "musical-score": "audioRecording",
  software: "computerProgram",
  computerProgram: "computerProgram",
};

function mapTypeValue(rawType: unknown, allowed: Record<string, string>): string | null {
  if (typeof rawType !== "string") return null;
  return hasOwn(allowed, rawType) ? allowed[rawType] : null;
}

function yearRange(value: string): boolean {
  return /^\d{4}$/.test(value) && Number(value) >= 1 && Number(value) <= 9999;
}

interface LineIndex {
  lineStarts: number[];
  lineAt(offset: number): number;
}

function buildLineIndex(text: string): LineIndex {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const lineAt = (offset: number): number => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineStarts[mid] <= clamped) {
        if (mid === lineStarts.length - 1 || lineStarts[mid + 1] > clamped) {
          return mid + 1;
        }
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return 1;
  };
  return { lineStarts, lineAt };
}

interface RawParsedRecord {
  format: string;
  parseOk: boolean;
  parseError?: { code: string; detail?: string; line?: number };
  needsReview?: boolean;
  review?: Json;
  location: Json;
  mapped?: MappingBuilder;
}

function parseErrorRecord(
  format: string,
  code: string,
  location: Json,
  detail?: string,
): RawParsedRecord {
  const error: { code: string; detail?: string; line?: number } = { code };
  if (detail) error.detail = detail;
  if (typeof location.startLine === "number") error.line = location.startLine;
  return {
    format,
    parseOk: false,
    parseError: error,
    location,
  };
}

function parseRisAuthorName(
  builder: MappingBuilder,
  raw: string,
  role: string,
  ref: Json,
): void {
  const trimmed = raw.trim();
  if (!trimmed) {
    addBlocker(builder, "invalid_creator", { detail: "empty_author" });
    return;
  }
  const braced = wholeBraceContent(trimmed);
  if (braced !== null) {
    addCreatorValue(builder, role, {
      kind: "organization",
      name: decodeBibValue(braced, builder, "creators"),
    });
    return;
  }
  const commas = splitTopLevel(trimmed, [","], { trim: true });
  if (commas.length >= 2) {
    const lastName = commas[0];
    const firstName = commas.slice(1).join(", ");
    addCreatorValue(builder, role, { kind: "person", firstName, lastName });
    if (commas.length > 2) {
      addWarning(builder, "creator_name_component_preserved");
    }
    return;
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    addCreatorValue(builder, role, {
      kind: "person",
      firstName: "",
      lastName: tokens[0],
    });
    return;
  }
  addCreatorValue(builder, role, {
    kind: "person",
    firstName: tokens.slice(0, -1).join(" "),
    lastName: tokens[tokens.length - 1],
  });
}

function wholeBraceContent(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        if (i === trimmed.length - 1) return trimmed.slice(1, -1);
        return null;
      }
    }
  }
  return null;
}

const RIS_TYPE_MAP: Record<string, string> = {
  JOUR: "journalArticle",
  BOOK: "book",
  CHAP: "bookSection",
  EBOOK: "book",
  CONF: "conferencePaper",
  CPAPER: "conferencePaper",
  THES: "thesis",
  RPRT: "report",
  MGZN: "magazineArticle",
  NEWS: "newspaperArticle",
  ELEC: "webpage",
  UNPB: "manuscript",
  PAT: "patent",
  CASE: "case",
  STAT: "statute",
  DATA: "dataset",
  COMP: "computerProgram",
};

const RIS_POINTER_TAGS = new Set(["L1", "L2", "L4"]);

function mapRisRecord(
  tags: { tag: string; value: string }[],
): MappingBuilder {
  const builder = createBuilder("ris");
  let rawType: string | null = null;
  for (const entry of tags) {
    if (entry.tag === "TY") {
      rawType = entry.value.trim();
      break;
    }
  }
  if (!rawType) {
    addBlocker(builder, "missing_item_type");
    builder.itemType = null;
  } else {
    const mapped = mapTypeValue(rawType, RIS_TYPE_MAP);
    builder.itemType = mapped;
    if (!mapped) {
      addBlocker(builder, "unsupported_item_type", { detail: rawType });
    }
  }
  const dateCandidates: { tag: string; value: string; ref: Json }[] = [];
  const pageEntries: { tag: string; value: string; ref: Json }[] = [];
  const containerField = containerFieldFor(builder.itemType);
  for (const entry of tags) {
    const tag = entry.tag;
    const value = entry.value;
    if (tag === "TY" || tag === "ER") continue;
    const ref = sourceRef("ris", tag, "tag");
    if (RIS_POINTER_TAGS.has(tag)) {
      addUnmapped(builder, tag, value, {
        redacted: true,
        reason: "untrusted_local_pointer",
      });
      addWarning(builder, "untrusted_pointer_redacted");
      continue;
    }
    if (tag === "TI" || tag === "T1") {
      setField(builder, "title", value, ref);
      continue;
    }
    if (tag === "T2") {
      if (containerField) setField(builder, containerField, value, ref);
      else addUnmapped(builder, tag, value, { reason: "unmapped_for_item_type" });
      continue;
    }
    if (tag === "JO") {
      if (builder.itemType === "journalArticle") {
        setField(builder, "publicationTitle", value, ref);
      } else if (builder.itemType === null) {
        setField(builder, "publicationTitle", value, ref);
      } else {
        addUnmapped(builder, tag, value, { reason: "unmapped_for_item_type" });
      }
      continue;
    }
    if (tag === "JF") {
      if (builder.itemType === "journalArticle") {
        setField(builder, "journalAbbreviation", value, ref);
      } else if (builder.itemType === null) {
        setField(builder, "journalAbbreviation", value, ref);
      } else {
        addUnmapped(builder, tag, value, { reason: "unmapped_for_item_type" });
      }
      continue;
    }
    if (tag === "PY" || tag === "DA" || tag === "Y1") {
      dateCandidates.push({ tag, value, ref });
      continue;
    }
    if (tag === "SP" || tag === "EP") {
      pageEntries.push({ tag, value, ref });
      continue;
    }
    if (tag === "AU" || tag === "A1") {
      noteSource(builder, "creators", ref);
      parseRisAuthorName(builder, value, "author", ref);
      continue;
    }
    if (tag === "A2" || tag === "A3" || tag === "A4" || tag === "ED") {
      noteSource(builder, "creators", ref);
      parseRisAuthorName(builder, value, "editor", ref);
      continue;
    }
    if (tag === "DO") {
      setField(builder, "DOI", value, ref);
      continue;
    }
    if (tag === "SN") {
      const isbnType = builder.itemType === "book" || builder.itemType === "bookSection";
      setField(builder, isbnType ? "ISBN" : "ISSN", value, ref);
      continue;
    }
    if (tag === "UR") {
      setField(builder, "url", value, ref);
      continue;
    }
    if (tag === "AB") {
      setField(builder, "abstractNote", value, ref);
      continue;
    }
    if (tag === "LA") {
      setField(builder, "language", value, ref);
      continue;
    }
    if (tag === "KW") {
      addTagValue(builder, value);
      noteSource(builder, "tags", ref);
      continue;
    }
    if (tag === "PB") {
      setField(builder, "publisher", value, ref);
      continue;
    }
    if (tag === "CY") {
      setField(builder, "place", value, ref);
      continue;
    }
    if (tag === "ET") {
      setField(builder, "edition", value, ref);
      continue;
    }
    if (tag === "VL") {
      setField(builder, "volume", value, ref);
      continue;
    }
    if (tag === "IS") {
      setField(builder, "issue", value, ref);
      continue;
    }
    if (tag === "ID") {
      const sourceId = clampString(value.trim(), MAX_CITATION_KEY_CHARS);
      if (sourceId) builder.locationSourceId = sourceId;
      continue;
    }
    addUnmapped(builder, tag, value);
  }
  if (dateCandidates.length > 0) {
    let chosen = dateCandidates[0];
    for (const candidate of dateCandidates) {
      if (candidate.tag === "DA") {
        chosen = candidate;
        break;
      }
    }
    setField(builder, "date", chosen.value, chosen.ref);
    for (const candidate of dateCandidates) {
      if (candidate === chosen) continue;
      const fieldRefs = builder.fieldSources.date || [];
      fieldRefs.push(candidate.ref);
      builder.fieldSources.date = fieldRefs;
      if (candidate.value !== chosen.value) {
        builder.sourceConflicts.push({
          field: "date",
          chosen: chosen.ref,
          ignored: [candidate.ref],
          reason: "conflicting_values",
        });
        addUnmapped(builder, candidate.tag, candidate.value, {
          reason: "conflicting_source_value",
          field: "date",
        });
      }
    }
  }
  if (pageEntries.length > 0) {
    const sp = pageEntries.find((entry) => entry.tag === "SP");
    const ep = pageEntries.find((entry) => entry.tag === "EP");
    const extras = pageEntries.filter((entry) => entry !== sp && entry !== ep);
    if (sp && ep) {
      const pages = sp.value + "-" + ep.value;
      setField(builder, "pages", pages, sp.ref);
      const refs = builder.fieldSources.pages || [];
      refs.push(ep.ref);
      builder.fieldSources.pages = refs;
    } else if (sp) {
      setField(builder, "pages", sp.value, sp.ref);
    } else if (ep) {
      setField(builder, "pages", ep.value, ep.ref);
    }
    for (const extra of extras) {
      addUnmapped(builder, extra.tag, extra.value, {
        reason: "conflicting_source_value",
        field: "pages",
      });
    }
  }
  return builder;
}

function parseRis(text: string, lineIndex: LineIndex): RawParsedRecord[] {
  const lines = text.split("\n");
  const records: RawParsedRecord[] = [];
  let current: {
    tags: { tag: string; value: string }[];
    startLine: number;
    endLine: number;
    error: { code: string; line?: number | null } | null;
  } | null = null;
  const lineLocation = (startLine: number, endLine: number): Json => {
    const startOffset = lineIndex.lineStarts[startLine - 1] || 0;
    const endLineText = lines[endLine - 1] || "";
    const endOffset = (lineIndex.lineStarts[endLine - 1] || 0) + endLineText.length;
    return {
      startLine,
      endLine,
      offset: startOffset,
      length: Math.max(0, endOffset - startOffset),
    };
  };
  const finishCurrent = (endLine: number, forceError?: string): void => {
    if (!current) return;
    const loc = lineLocation(current.startLine, endLine);
    const error: { code: string; line?: number | null } | null =
      forceError !== undefined
        ? { code: forceError, line: null }
        : current.error;
    if (error) {
      if (typeof error.line === "number" && error.line > 0) loc.errorLine = error.line;
      records.push(parseErrorRecord("ris", error.code, loc, "ris_record"));
    } else {
      const builder = mapRisRecord(current.tags);
      const sourceId = builder.locationSourceId;
      if (sourceId) loc.sourceId = sourceId;
      records.push({
        format: "ris",
        parseOk: true,
        location: loc,
        mapped: builder,
      });
    }
    current = null;
  };
  const tagPattern = /^([A-Z0-9]{2})\s{1,2}-(?:\s(.*))?$/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNumber = i + 1;
    if (line.trim() === "") continue;
    const match = tagPattern.exec(line);
    if (match) {
      const tag = match[1];
      const value = match[2] === undefined ? "" : match[2];
      if (tag === "TY") {
        if (current) finishCurrent(i, "missing_er_before_ty");
        current = {
          tags: [{ tag, value }],
          startLine: lineNumber,
          endLine: lineNumber,
          error: null,
        };
        continue;
      }
      if (tag === "ER") {
        if (!current) {
          records.push(
            parseErrorRecord(
              "ris",
              "content_outside_record",
              lineLocation(lineNumber, lineNumber),
              "stray_er",
            ),
          );
        } else {
          finishCurrent(lineNumber);
        }
        continue;
      }
      if (!current) {
        records.push(
          parseErrorRecord(
            "ris",
            "content_outside_record",
            lineLocation(lineNumber, lineNumber),
            "stray_tag",
          ),
        );
        continue;
      }
      current.tags.push({ tag, value });
      continue;
    }
    if (/^[ \t]/.test(line) && current && current.tags.length > 0 && !current.error) {
      const continuation = line.trim();
      if (continuation) {
        const last = current.tags[current.tags.length - 1];
        last.value = last.value ? last.value + " " + continuation : continuation;
      }
      continue;
    }
    if (current) {
      if (!current.error) {
        current.error = { code: "invalid_ris_line", line: lineNumber };
      }
    } else {
      records.push(
        parseErrorRecord(
          "ris",
          "content_outside_record",
          lineLocation(lineNumber, lineNumber),
          "stray_line",
        ),
      );
    }
  }
  if (current) finishCurrent(lines.length, "unterminated_record");
  return records;
}

function findBibEntryClose(
  text: string,
  openPos: number,
  openChar: string,
): { closePos: number; depthExceeded: boolean } | null {
  let braceDepth = openChar === "{" ? 1 : 0;
  let parenDepth = openChar === "(" ? 1 : 0;
  let maxDepth = 1;
  let inQuote = false;
  let i = openPos + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (inQuote) {
      if (ch === '"') inQuote = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i += 1;
      continue;
    }
    if (openChar === "{") {
      if (ch === "{") {
        braceDepth += 1;
        if (braceDepth > maxDepth) maxDepth = braceDepth;
      } else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth === 0) {
          return { closePos: i, depthExceeded: maxDepth > MAX_BIBLIOGRAPHY_NESTING };
        }
      }
    } else {
      if (ch === "{") {
        braceDepth += 1;
        if (braceDepth + parenDepth > maxDepth) maxDepth = braceDepth + parenDepth;
      } else if (ch === "}") {
        if (braceDepth > 0) braceDepth -= 1;
      } else if (braceDepth === 0) {
        if (ch === "(") {
          parenDepth += 1;
          if (braceDepth + parenDepth > maxDepth) maxDepth = braceDepth + parenDepth;
        } else if (ch === ")") {
          parenDepth -= 1;
          if (parenDepth === 0) {
            return { closePos: i, depthExceeded: maxDepth > MAX_BIBLIOGRAPHY_NESTING };
          }
        }
      }
    }
    i += 1;
  }
  return null;
}

function readBibBraced(
  body: string,
  start: number,
): { ok: true; value: string; nextPos: number } | { ok: false; code: string } {
  let depth = 1;
  let i = start + 1;
  let exceeded = false;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      if (depth > MAX_BIBLIOGRAPHY_NESTING) exceeded = true;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        if (exceeded) return { ok: false, code: "nesting_depth_exceeded" };
        return { ok: true, value: body.slice(start + 1, i), nextPos: i + 1 };
      }
    }
    i += 1;
  }
  return { ok: false, code: "unterminated_braced_value" };
}

function readBibQuoted(
  body: string,
  start: number,
): { ok: true; value: string; nextPos: number } | { ok: false; code: string } {
  let depth = 0;
  let i = start + 1;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      if (depth > 0) depth -= 1;
    } else if (ch === '"' && depth === 0) {
      return { ok: true, value: body.slice(start + 1, i), nextPos: i + 1 };
    }
    i += 1;
  }
  return { ok: false, code: "unterminated_quoted_value" };
}

interface BibFieldRecord {
  name: string;
  rawValue: string;
  hasMacro: boolean;
}

function parseBibBody(
  body: string,
):
  | { ok: true; key: string; fields: BibFieldRecord[] }
  | { ok: false; code: string; offset: number } {
  let pos = 0;
  const len = body.length;
  const skipWs = (): void => {
    while (pos < len && /\s/.test(body[pos])) pos += 1;
  };
  skipWs();
  if (pos >= len) return { ok: false, code: "missing_citation_key", offset: pos };
  let commaPos = -1;
  for (let i = pos; i < len; i += 1) {
    if (body[i] === ",") {
      commaPos = i;
      break;
    }
  }
  let key: string;
  if (commaPos < 0) {
    key = body.slice(pos).trim();
    if (!key) return { ok: false, code: "missing_citation_key", offset: pos };
    if (
      key.length > MAX_CITATION_KEY_CHARS ||
      /[\s{}()]/.test(key) ||
      /[\u0000-\u001f\u007f]/.test(key)
    ) {
      return { ok: false, code: "invalid_citation_key", offset: pos };
    }
    return { ok: true, key, fields: [] };
  }
  key = body.slice(pos, commaPos).trim();
  if (!key) return { ok: false, code: "missing_citation_key", offset: pos };
  if (
    key.length > MAX_CITATION_KEY_CHARS ||
    /[\s{}()]/.test(key) ||
    /[\u0000-\u001f\u007f]/.test(key)
  ) {
    return { ok: false, code: "invalid_citation_key", offset: pos };
  }
  pos = commaPos + 1;
  const fields: BibFieldRecord[] = [];
  while (pos < len) {
    while (pos < len && (/\s/.test(body[pos]) || body[pos] === ",")) pos += 1;
    if (pos >= len) break;
    const nameMatch = /^[A-Za-z][A-Za-z0-9_:-]*/.exec(body.slice(pos));
    if (!nameMatch) return { ok: false, code: "invalid_field_name", offset: pos };
    const name = nameMatch[0];
    pos += name.length;
    skipWs();
    if (body[pos] !== "=") return { ok: false, code: "missing_equals", offset: pos };
    pos += 1;
    let rawValue = "";
    let hasMacro = false;
    let parts = 0;
    while (true) {
      skipWs();
      if (pos >= len) return { ok: false, code: "missing_field_value", offset: pos };
      const ch = body[pos];
      if (ch === "{") {
        const read = readBibBraced(body, pos);
        if (!read.ok) return { ok: false, code: read.code, offset: pos };
        rawValue += read.value;
        pos = read.nextPos;
        parts += 1;
      } else if (ch === '"') {
        const read = readBibQuoted(body, pos);
        if (!read.ok) return { ok: false, code: read.code, offset: pos };
        rawValue += read.value;
        pos = read.nextPos;
        parts += 1;
      } else {
        let start = pos;
        while (pos < len && !/[\s,#]/.test(body[pos])) pos += 1;
        const token = body.slice(start, pos);
        if (!token) return { ok: false, code: "invalid_field_value", offset: pos };
        if (/^\d+$/.test(token)) rawValue += token;
        else hasMacro = true;
        parts += 1;
      }
      skipWs();
      if (body[pos] === "#") {
        pos += 1;
        continue;
      }
      break;
    }
    if (parts === 0) return { ok: false, code: "missing_field_value", offset: pos };
    fields.push({ name, rawValue, hasMacro });
    skipWs();
    if (pos < len && body[pos] !== ",") {
      return { ok: false, code: "invalid_field_separator", offset: pos };
    }
    if (body[pos] === ",") pos += 1;
  }
  return { ok: true, key, fields };
}

interface BibEntryRaw {
  type: string;
  key: string;
  fields: BibFieldRecord[];
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

function decodeBibValue(
  raw: string,
  builder: MappingBuilder,
  field: string,
): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined) {
        out += "\\";
        i += 1;
        continue;
      }
      if ("{}&%_#$".includes(next)) {
        out += next;
        i += 2;
        addDifference(builder, field, "escape_decoded");
        continue;
      }
      if (/\s/.test(next)) {
        out += " ";
        i += 2;
        continue;
      }
      if (/[A-Za-z]/.test(next)) {
        let j = i + 1;
        while (j < raw.length && /[A-Za-z]/.test(raw[j])) j += 1;
        if (raw[j] === "{") {
          let depth = 1;
          let k = j + 1;
          while (k < raw.length && depth > 0) {
            if (raw[k] === "\\") {
              k += 2;
              continue;
            }
            if (raw[k] === "{") depth += 1;
            else if (raw[k] === "}") depth -= 1;
            k += 1;
          }
          out += raw.slice(i, k);
          i = k;
        } else {
          out += raw.slice(i, j);
          i = j;
        }
        addWarning(builder, "latex_command_preserved");
        continue;
      }
      out += raw.slice(i, i + 2);
      i += 2;
      addWarning(builder, "latex_command_preserved");
      continue;
    }
    if (ch === "{") {
      addDifference(builder, field, "braces_removed");
      i += 1;
      continue;
    }
    if (ch === "}") {
      i += 1;
      continue;
    }
    if (ch === "~") {
      out += " ";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  const collapsed = out.replace(/[ \t\r\n]+/g, " ").trim();
  if (collapsed !== out) addDifference(builder, field, "whitespace_normalized");
  return collapsed;
}

function splitBibAuthors(raw: string): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      const match = /^\s+and\s+/i.exec(raw.slice(i));
      if (match) {
        out.push(raw.slice(start, i).trim());
        i += match[0].length;
        start = i;
        continue;
      }
    }
    i += 1;
  }
  out.push(raw.slice(start).trim());
  return out.filter((entry) => entry !== "");
}

function parseBibAuthorList(
  builder: MappingBuilder,
  rawValue: string,
  role: string,
): void {
  const names = splitBibAuthors(rawValue);
  if (names.length === 0) {
    addBlocker(builder, "invalid_creator", { detail: "empty_author_field" });
    return;
  }
  for (const rawName of names) {
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    if (/^others$/i.test(trimmed)) {
      addBlocker(builder, "et_al_marker_unsupported");
      addUnmapped(builder, role, trimmed, { reason: "et_al_marker" });
      continue;
    }
    const braced = wholeBraceContent(trimmed);
    if (braced !== null) {
      const name = decodeBibValue(braced, builder, "creators");
      addCreatorValue(builder, role, { kind: "organization", name });
      continue;
    }
    const parts = splitTopLevel(trimmed, [","], { trim: true });
    if (parts.length >= 2) {
      const lastName = decodeBibValue(parts[0], builder, "creators");
      const firstName = decodeBibValue(parts.slice(1).join(", "), builder, "creators");
      if (parts.length > 2) {
        addWarning(builder, "creator_name_component_preserved");
        addUnmapped(builder, "author:name_component", parts.slice(2).join(", "), {
          reason: "unmapped_name_component",
        });
      }
      addCreatorValue(builder, role, { kind: "person", firstName, lastName });
      continue;
    }
    const tokens = splitWhitespaceTopLevel(trimmed).map((token) =>
      decodeBibValue(token, builder, "creators"),
    );
    if (tokens.length === 1) {
      addCreatorValue(builder, role, {
        kind: "person",
        firstName: "",
        lastName: tokens[0],
      });
    } else {
      addCreatorValue(builder, role, {
        kind: "person",
        firstName: tokens.slice(0, -1).join(" "),
        lastName: tokens[tokens.length - 1],
      });
    }
  }
}

const BIBTEX_TYPE_MAP: Record<string, string> = {
  article: "journalArticle",
  book: "book",
  inbook: "bookSection",
  incollection: "bookSection",
  inproceedings: "conferencePaper",
  conference: "conferencePaper",
  phdthesis: "thesis",
  mastersthesis: "thesis",
  thesis: "thesis",
  techreport: "report",
  report: "report",
  misc: "document",
  online: "webpage",
  patent: "patent",
  unpublished: "manuscript",
};

const BIB_MONTHS: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

const BIB_POINTER_FIELDS = new Set([
  "file",
  "localfile",
  "attachment",
  "path",
  "pdf",
]);

function normalizeBibMonth(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (hasOwn(BIB_MONTHS, trimmed)) return BIB_MONTHS[trimmed];
  if (/^\d{1,2}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (num >= 1 && num <= 12) return String(num).padStart(2, "0");
  }
  return null;
}

function mapBibEntry(builder: MappingBuilder, entry: BibEntryRaw): void {
  builder.itemType = mapTypeValue(entry.type, BIBTEX_TYPE_MAP);
  if (!builder.itemType) {
    addBlocker(builder, "unsupported_item_type", { detail: entry.type });
  }
  const seenFields = new Set<string>();
  const dateCandidates: { kind: string; value: string; ref: Json }[] = [];
  let monthCandidate: { value: string; ref: Json } | null = null;
  for (const field of entry.fields) {
    const name = field.name.toLowerCase();
    if (seenFields.has(name)) {
      addBlocker(builder, "duplicate_field", { field: name });
      addUnmapped(builder, name, field.hasMacro ? "" : field.rawValue, {
        reason: "duplicate_field",
      });
      continue;
    }
    seenFields.add(name);
    const ref = sourceRef("bibtex", name, "key");
    if (field.hasMacro) {
      addBlocker(builder, "unsupported_macro", { field: name });
      builder.unmapped.push({
        source: "bibtex",
        key: name,
        field: name,
        reason: "unsupported_macro",
      });
      continue;
    }
    if (BIB_POINTER_FIELDS.has(name)) {
      addUnmapped(builder, name, field.rawValue, {
        redacted: true,
        reason: "untrusted_local_pointer",
      });
      addWarning(builder, "untrusted_pointer_redacted");
      continue;
    }
    if (name === "author" || name === "editor") {
      const role = name === "author" ? "author" : "editor";
      noteSource(builder, "creators", ref);
      parseBibAuthorList(builder, field.rawValue, role);
      continue;
    }
    const decoded = decodeBibValue(field.rawValue, builder, name);
    if (name === "title") {
      setField(builder, "title", decoded, ref);
    } else if (name === "journal" || name === "journaltitle") {
      const target =
        containerFieldFor(builder.itemType) ||
        (builder.itemType === null ? "publicationTitle" : null);
      if (target) setField(builder, target, decoded, ref);
      else addUnmapped(builder, name, decoded, { reason: "unmapped_for_item_type" });
    } else if (name === "booktitle") {
      let target: string | null = null;
      if (builder.itemType === "bookSection") target = "bookTitle";
      else if (builder.itemType === "conferencePaper") target = "proceedingsTitle";
      else if (builder.itemType === null) target = "bookTitle";
      if (target) setField(builder, target, decoded, ref);
      else addUnmapped(builder, name, decoded, { reason: "unmapped_for_item_type" });
    } else if (name === "year") {
      dateCandidates.push({ kind: "year", value: decoded, ref });
    } else if (name === "date") {
      dateCandidates.push({ kind: "date", value: decoded, ref });
    } else if (name === "month") {
      monthCandidate = { value: decoded, ref };
    } else if (name === "volume") {
      setField(builder, "volume", decoded, ref);
    } else if (name === "number") {
      setField(builder, "issue", decoded, ref);
    } else if (name === "pages") {
      const normalized = decoded.replace(/--+/g, "-");
      if (normalized !== decoded) addDifference(builder, "pages", "range_dash_normalized");
      setField(builder, "pages", normalized, ref);
    } else if (name === "doi") {
      setField(builder, "DOI", decoded, ref);
    } else if (name === "isbn") {
      setField(builder, "ISBN", decoded, ref);
    } else if (name === "issn") {
      setField(builder, "ISSN", decoded, ref);
    } else if (name === "pmid") {
      setField(builder, "PMID", decoded, ref);
    } else if (name === "url") {
      setField(builder, "url", decoded, ref);
    } else if (name === "abstract") {
      setField(builder, "abstractNote", decoded, ref);
    } else if (name === "language" || name === "langid") {
      setField(builder, "language", decoded, ref);
    } else if (name === "keywords") {
      const parts = splitTopLevel(decoded, [";", ","], { trim: true });
      let added = false;
      for (const part of parts) {
        if (part) {
          addTagValue(builder, part);
          added = true;
        }
      }
      if (added) noteSource(builder, "tags", ref);
    } else if (name === "publisher") {
      setField(builder, "publisher", decoded, ref);
    } else if (name === "address") {
      setField(builder, "place", decoded, ref);
    } else if (name === "edition") {
      setField(builder, "edition", decoded, ref);
    } else if (name === "institution") {
      if (builder.itemType === "report") setField(builder, "publisher", decoded, ref);
      else addUnmapped(builder, name, decoded, { reason: "unmapped_for_item_type" });
    } else if (name === "school") {
      if (builder.itemType === "thesis") setField(builder, "university", decoded, ref);
      else addUnmapped(builder, name, decoded, { reason: "unmapped_for_item_type" });
    } else if (name === "crossref") {
      addBlocker(builder, "unsupported_crossref", { field: "crossref" });
      addUnmapped(builder, name, decoded, { reason: "unsupported_crossref" });
    } else {
      addUnmapped(builder, name, decoded);
    }
  }
  if (dateCandidates.length > 0) {
    let chosen = dateCandidates[0];
    const dateEntry = dateCandidates.find((entry) => entry.kind === "date");
    if (dateEntry) chosen = dateEntry;
    let value = chosen.value;
    if (chosen.kind === "year" && monthCandidate) {
      const month = normalizeBibMonth(monthCandidate.value);
      if (month) {
        value = chosen.value + "-" + month;
        addDifference(builder, "date", "month_combined");
        const refs = builder.fieldSources.date || [];
        refs.push(monthCandidate.ref);
        builder.fieldSources.date = refs;
      } else {
        addUnmapped(builder, "month", monthCandidate.value, {
          reason: "unsupported_month_value",
          field: "date",
        });
      }
    }
    setField(builder, "date", value, chosen.ref);
    for (const candidate of dateCandidates) {
      if (candidate === chosen) continue;
      const refs = builder.fieldSources.date || [];
      refs.push(candidate.ref);
      builder.fieldSources.date = refs;
      if (candidate.value !== value && candidate.value !== chosen.value) {
        builder.sourceConflicts.push({
          field: "date",
          chosen: chosen.ref,
          ignored: [candidate.ref],
          reason: "conflicting_values",
        });
        addUnmapped(builder, candidate.kind, candidate.value, {
          reason: "conflicting_source_value",
          field: "date",
        });
      }
    }
    if (chosen.kind === "date" && monthCandidate) {
      const refs = builder.fieldSources.date || [];
      refs.push(monthCandidate.ref);
      builder.fieldSources.date = refs;
    }
  } else if (monthCandidate) {
    addUnmapped(builder, "month", monthCandidate.value, {
      reason: "month_without_year",
      field: "date",
    });
  }
}

function parseBibTeX(text: string, lineIndex: LineIndex): RawParsedRecord[] {
  const records: RawParsedRecord[] = [];
  const entries: BibEntryRaw[] = [];
  let pos = 0;
  const length = text.length;
  const locFromPositions = (start: number, end: number): Json => {
    return {
      startLine: lineIndex.lineAt(start),
      endLine: lineIndex.lineAt(Math.max(start, end)),
      offset: start,
      length: Math.max(0, end - start),
    };
  };
  while (pos < length) {
    while (pos < length && /\s/.test(text[pos])) pos += 1;
    if (pos >= length) break;
    if (text[pos] === "%") {
      const nl = text.indexOf("\n", pos);
      pos = nl < 0 ? length : nl + 1;
      continue;
    }
    if (text[pos] !== "@") {
      const nextAt = text.indexOf("@", pos);
      const end = nextAt < 0 ? length : nextAt;
      if (text.slice(pos, end).trim() !== "") {
        records.push(
          parseErrorRecord(
            "bibtex",
            "unexpected_content",
            locFromPositions(pos, end),
            "outside_entry",
          ),
        );
      }
      pos = end;
      continue;
    }
    const entryStart = pos;
    let cursor = pos + 1;
    const typeMatch = /^[A-Za-z][A-Za-z0-9]*/.exec(text.slice(cursor));
    if (!typeMatch) {
      records.push(
        parseErrorRecord(
          "bibtex",
          "invalid_entry_header",
          locFromPositions(entryStart, Math.min(length, entryStart + 1)),
        ),
      );
      pos = entryStart + 1;
      continue;
    }
    const entryType = typeMatch[0];
    cursor += entryType.length;
    while (cursor < length && /\s/.test(text[cursor])) cursor += 1;
    const openChar = text[cursor];
    if (openChar !== "{" && openChar !== "(") {
      records.push(
        parseErrorRecord(
          "bibtex",
          "invalid_entry_header",
          locFromPositions(entryStart, cursor),
          "missing_entry_delimiter",
        ),
      );
      pos = cursor;
      continue;
    }
    const close = findBibEntryClose(text, cursor, openChar);
    if (!close) {
      records.push(
        parseErrorRecord(
          "bibtex",
          "unterminated_entry",
          locFromPositions(entryStart, length),
          "missing_closing_delimiter",
        ),
      );
      break;
    }
    const entryEnd = close.closePos;
    const location = locFromPositions(entryStart, entryEnd);
    if (close.depthExceeded) {
      records.push(
        parseErrorRecord(
          "bibtex",
          "nesting_depth_exceeded",
          location,
          "entry_nesting",
        ),
      );
      pos = entryEnd + 1;
      continue;
    }
    const bodyStart = cursor + 1;
    const body = text.slice(bodyStart, entryEnd);
    const lowerType = entryType.toLowerCase();
    if (lowerType === "comment") {
      pos = entryEnd + 1;
      continue;
    }
    if (lowerType === "string" || lowerType === "preamble") {
      records.push(
        parseErrorRecord(
          "bibtex",
          "unsupported_macro_directive",
          location,
          lowerType,
        ),
      );
      pos = entryEnd + 1;
      continue;
    }
    const parsed = parseBibBody(body);
    if (!parsed.ok) {
      const errorLoc = locFromPositions(
        Math.min(length, bodyStart + parsed.offset),
        entryEnd,
      );
      errorLoc.startLine = location.startLine;
      errorLoc.endLine = location.endLine;
      errorLoc.offset = location.offset;
      errorLoc.length = location.length;
      records.push(
        parseErrorRecord("bibtex", parsed.code, errorLoc, "entry_body"),
      );
      pos = entryEnd + 1;
      continue;
    }
    entries.push({
      type: lowerType,
      key: parsed.key,
      fields: parsed.fields,
      startLine: location.startLine,
      endLine: location.endLine,
      startOffset: location.offset,
      endOffset: entryEnd + 1,
    });
    pos = entryEnd + 1;
  }
  const keyCounts = new Map<string, number>();
  for (const entry of entries) {
    keyCounts.set(entry.key, (keyCounts.get(entry.key) || 0) + 1);
  }
  for (const entry of entries) {
    const builder = createBuilder("bibtex");
    mapBibEntry(builder, entry);
    if ((keyCounts.get(entry.key) || 0) > 1) {
      addBlocker(builder, "duplicate_citation_key", {
        citationKey: entry.key,
      });
    }
    const location: Json = {
      startLine: entry.startLine,
      endLine: entry.endLine,
      offset: entry.startOffset,
      length: entry.endOffset - entry.startOffset,
      citationKey: entry.key,
    };
    records.push({
      format: "bibtex",
      parseOk: true,
      location,
      mapped: builder,
    });
  }
  records.sort((a, b) => {
    const ao = typeof a.location.offset === "number" ? a.location.offset : 0;
    const bo = typeof b.location.offset === "number" ? b.location.offset : 0;
    return ao - bo;
  });
  return records;
}

class FormatFailure extends Error {
  readonly code: string;
  readonly detail?: string;
  readonly detectedCount?: number;
  constructor(code: string, detail?: string, detectedCount?: number) {
    super(code);
    this.code = code;
    this.detail = detail;
    this.detectedCount = detectedCount;
  }
}

function scalarToString(
  value: unknown,
  builder: MappingBuilder,
  field: string,
): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    addDifference(builder, field, "number_to_string");
    return String(value);
  }
  return null;
}

function addCslStringField(
  builder: MappingBuilder,
  field: string,
  value: unknown,
  key: string,
): void {
  if (value === undefined) return;
  const text = scalarToString(value, builder, field);
  const ref = sourceRef("csl-json", key, "key");
  if (text === null) {
    addBlocker(builder, "invalid_field_type", { field });
    addUnmapped(builder, key, value, { reason: "invalid_field_type", field });
    return;
  }
  setField(builder, field, text, ref);
}

function mapCslCreator(
  builder: MappingBuilder,
  role: string,
  raw: unknown,
): void {
  if (!isPlainObject(raw)) {
    addBlocker(builder, "invalid_creator", { field: "creators" });
    return;
  }
  for (const key of Object.keys(raw)) {
    if (key !== "literal" && key !== "family" && key !== "given") {
      addWarning(builder, "creator_name_component_unmapped");
      addUnmapped(builder, "creator:" + key, raw[key], {
        reason: "unmapped_name_component",
        field: "creators",
      });
    }
  }
  if (raw.literal !== undefined) {
    if (raw.family !== undefined || raw.given !== undefined) {
      addBlocker(builder, "creator_literal_name_conflict", { field: "creators" });
      addWarning(builder, "creator_name_conflict");
      if (raw.family !== undefined) {
        addUnmapped(builder, "creator:family", raw.family, {
          reason: "conflicting_name_fields",
          field: "creators",
        });
      }
      if (raw.given !== undefined) {
        addUnmapped(builder, "creator:given", raw.given, {
          reason: "conflicting_name_fields",
          field: "creators",
        });
      }
      return;
    }
    if (typeof raw.literal !== "string") {
      addBlocker(builder, "invalid_creator", { field: "creators" });
      return;
    }
    addCreatorValue(builder, role, { kind: "organization", name: raw.literal });
    return;
  }
  if (raw.family !== undefined && typeof raw.family !== "string") {
    addBlocker(builder, "invalid_creator", { field: "creators" });
    return;
  }
  if (raw.given !== undefined && typeof raw.given !== "string") {
    addBlocker(builder, "invalid_creator", { field: "creators" });
    return;
  }
  if (typeof raw.family !== "string" || raw.family.trim() === "") {
    addBlocker(builder, "invalid_creator", {
      field: "creators",
      detail: "missing_family_name",
    });
    return;
  }
  addCreatorValue(builder, role, {
    kind: "person",
    firstName: typeof raw.given === "string" ? raw.given : "",
    lastName: raw.family,
  });
}

function daysInGregorianMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function parseCslDatePart(
  builder: MappingBuilder,
  part: unknown,
  targetField: string,
): { ok: boolean; value?: string } {
  if (!Array.isArray(part) || part.length === 0 || part.length > 3) {
    addBlocker(builder, "invalid_date_structure", { field: targetField });
    return { ok: false };
  }
  const nums: number[] = [];
  for (const entry of part) {
    if (typeof entry !== "number" || !Number.isSafeInteger(entry)) {
      addBlocker(builder, "invalid_date_structure", { field: targetField });
      return { ok: false };
    }
    nums.push(entry);
  }
  const year = nums[0];
  if (year < 1 || year > 9999) {
    addBlocker(builder, "invalid_date", {
      field: targetField,
      detail: "year_out_of_range",
    });
    return { ok: false };
  }
  let out = String(year).padStart(4, "0");
  if (nums.length >= 2) {
    const month = nums[1];
    if (month < 1 || month > 12) {
      addBlocker(builder, "invalid_date", {
        field: targetField,
        detail: "month_out_of_range",
      });
      return { ok: false };
    }
    out += "-" + String(month).padStart(2, "0");
    if (nums.length >= 3) {
      const day = nums[2];
      if (day < 1 || day > daysInGregorianMonth(year, month)) {
        addBlocker(builder, "invalid_date", {
          field: targetField,
          detail: "day_out_of_range",
        });
        return { ok: false };
      }
      out += "-" + String(day).padStart(2, "0");
    }
  }
  return { ok: true, value: out };
}

function parseCslDateValue(
  builder: MappingBuilder,
  raw: unknown,
  key: string,
  targetField = "date",
): string | null {
  if (!isPlainObject(raw)) {
    addBlocker(builder, "invalid_date_structure", { field: targetField });
    return null;
  }
  const hasLiteral = raw.literal !== undefined;
  const hasParts = raw["date-parts"] !== undefined;
  if (!hasLiteral && !hasParts) {
    addBlocker(builder, "invalid_date_structure", { field: targetField });
    return null;
  }
  let literalOk = false;
  let literalValue = "";
  if (hasLiteral) {
    if (typeof raw.literal === "string" && raw.literal.trim() !== "") {
      literalOk = true;
      literalValue = raw.literal;
    } else {
      addBlocker(builder, "invalid_date_structure", {
        field: targetField,
        detail: "invalid_literal",
      });
    }
  }
  let partsOk = false;
  let partsValue: string | null = null;
  if (hasParts) {
    const partsList = raw["date-parts"];
    if (!Array.isArray(partsList) || partsList.length === 0) {
      addBlocker(builder, "invalid_date_structure", {
        field: targetField,
        detail: "invalid_date_parts",
      });
    } else if (partsList.length > 2) {
      addBlocker(builder, "invalid_date_structure", {
        field: targetField,
        detail: "too_many_date_parts",
      });
    } else {
      partsOk = true;
      for (let index = 0; index < partsList.length; index += 1) {
        const result = parseCslDatePart(builder, partsList[index], targetField);
        if (!result.ok) {
          partsOk = false;
          break;
        }
        if (index === 0) partsValue = result.value || null;
      }
      if (partsOk && partsList.length > 1) {
        addWarning(builder, "date_range_start_used");
        for (let index = 1; index < partsList.length; index += 1) {
          addUnmapped(builder, key + ":date-parts[" + index + "]", partsList[index], {
            reason: "date_range_end_not_used",
            field: targetField,
          });
        }
      }
    }
  }
  if (hasLiteral && hasParts) {
    if (literalOk && partsOk && literalValue === partsValue) {
      return literalValue;
    }
    if (literalOk && partsOk) {
      addBlocker(builder, "date_literal_parts_conflict", { field: targetField });
      addWarning(builder, "date_literal_parts_conflict");
      addUnmapped(builder, key + ":literal", raw.literal, {
        reason: "conflicting_date_representation",
        field: targetField,
      });
      addUnmapped(builder, key + ":date-parts", raw["date-parts"], {
        reason: "conflicting_date_representation",
        field: targetField,
      });
    }
    return null;
  }
  if (hasLiteral) return literalOk ? literalValue : null;
  return partsOk ? partsValue : null;
}

function canMapFieldForType(itemType: string | null, fieldName: string): boolean {
  if (!itemType) return false;
  const Z = Zotero as any;
  try {
    const typeApi = Z?.ItemTypes;
    const fieldsApi = Z?.ItemFields;
    if (
      typeof typeApi?.getID !== "function" ||
      typeof fieldsApi?.getID !== "function"
    ) {
      return false;
    }
    const typeID = positiveInteger(typeApi.getID(itemType));
    const fieldID = positiveInteger(fieldsApi.getID(fieldName));
    if (typeID === null || fieldID === null) return false;
    if (
      typeof fieldsApi.isValidForType === "function" &&
      fieldsApi.isValidForType(fieldID, typeID)
    ) {
      return true;
    }
    if (typeof fieldsApi.getFieldIDFromTypeAndBase === "function") {
      return (
        positiveInteger(
          fieldsApi.getFieldIDFromTypeAndBase(typeID, fieldID),
        ) !== null
      );
    }
    return false;
  } catch {
    return false;
  }
}

const CSL_DATE_PRIORITY = [
  "issued",
  "published",
  "published-print",
  "published-online",
];

function mapCslObject(obj: Json): MappingBuilder {
  const builder = createBuilder("csl-json");
  const handled = new Set<string>([
    "type",
    "id",
    "citation-key",
    "title",
    "container-title",
    "volume",
    "issue",
    "page",
    "DOI",
    "ISBN",
    "ISSN",
    "PMID",
    "URL",
    "abstract",
    "language",
    "keyword",
    "author",
    "editor",
    "translator",
    "issued",
    "published",
    "published-print",
    "published-online",
    "accessed",
    "publisher",
    "publisher-place",
    "edition",
  ]);
  if (obj.type === undefined) {
    addBlocker(builder, "missing_item_type");
    builder.itemType = null;
  } else if (typeof obj.type !== "string") {
    addBlocker(builder, "invalid_item_type");
    builder.itemType = null;
  } else {
    const mapped = mapTypeValue(obj.type, CSL_TYPE_MAP);
    builder.itemType = mapped;
    if (!mapped) {
      addBlocker(builder, "unsupported_item_type", { detail: obj.type });
    }
  }
  if (typeof obj.id === "string" || typeof obj.id === "number") {
    builder.locationSourceId = clampString(String(obj.id), MAX_CITATION_KEY_CHARS);
  }
  if (typeof obj["citation-key"] === "string") {
    builder.locationCitationKey = clampString(
      obj["citation-key"],
      MAX_CITATION_KEY_CHARS,
    );
  }
  if (obj.title !== undefined) {
    addCslStringField(builder, "title", obj.title, "title");
  }
  if (obj["container-title"] !== undefined) {
    const target =
      containerFieldFor(builder.itemType) ||
      (builder.itemType === null ? "publicationTitle" : null);
    if (target) {
      addCslStringField(builder, target, obj["container-title"], "container-title");
    } else {
      addUnmapped(builder, "container-title", obj["container-title"], {
        reason: "unmapped_for_item_type",
      });
    }
  }
  this_addCslString(builder, "volume", obj.volume, "volume");
  this_addCslString(builder, "issue", obj.issue, "issue");
  this_addCslString(builder, "pages", obj.page, "page");
  this_addCslString(builder, "DOI", obj.DOI, "DOI");
  this_addCslString(builder, "ISBN", obj.ISBN, "ISBN");
  this_addCslString(builder, "ISSN", obj.ISSN, "ISSN");
  this_addCslString(builder, "PMID", obj.PMID, "PMID");
  this_addCslString(builder, "url", obj.URL, "URL");
  this_addCslString(builder, "abstractNote", obj.abstract, "abstract");
  this_addCslString(builder, "language", obj.language, "language");
  this_addCslString(builder, "publisher", obj.publisher, "publisher");
  this_addCslString(builder, "place", obj["publisher-place"], "publisher-place");
  this_addCslString(builder, "edition", obj.edition, "edition");
  if (obj.keyword !== undefined) {
    if (typeof obj.keyword === "string") {
      const parts = splitTopLevel(obj.keyword, [";", ","], { trim: true });
      for (const part of parts) addTagValue(builder, part);
      noteSource(builder, "tags", sourceRef("csl-json", "keyword", "key"));
    } else if (Array.isArray(obj.keyword)) {
      let bad = false;
      for (const entry of obj.keyword) {
        if (typeof entry === "string") addTagValue(builder, entry);
        else bad = true;
      }
      if (bad) {
        addBlocker(builder, "invalid_field_type", { field: "tags" });
        addUnmapped(builder, "keyword", obj.keyword, { reason: "invalid_field_type" });
      }
      noteSource(builder, "tags", sourceRef("csl-json", "keyword", "key"));
    } else {
      addBlocker(builder, "invalid_field_type", { field: "tags" });
      addUnmapped(builder, "keyword", obj.keyword, { reason: "invalid_field_type" });
    }
  }
  for (const roleKey of ["author", "editor", "translator"]) {
    const value = obj[roleKey];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      addBlocker(builder, "invalid_creators", { field: roleKey });
      addUnmapped(builder, roleKey, value, { reason: "invalid_field_type" });
      continue;
    }
    noteSource(builder, "creators", sourceRef("csl-json", roleKey, "key"));
    for (const entry of value) {
      mapCslCreator(builder, roleKey, entry);
    }
  }
  let chosenDateKey: string | null = null;
  for (const key of CSL_DATE_PRIORITY) {
    if (obj[key] !== undefined) {
      chosenDateKey = key;
      break;
    }
  }
  if (chosenDateKey) {
    const dateValue = parseCslDateValue(builder, obj[chosenDateKey], chosenDateKey, "date");
    if (dateValue !== null) {
      const ref = sourceRef("csl-json", chosenDateKey, "key");
      setField(builder, "date", dateValue, ref);
    }
    for (const key of CSL_DATE_PRIORITY) {
      if (key === chosenDateKey || obj[key] === undefined) continue;
      const refs = builder.fieldSources.date || [];
      refs.push(sourceRef("csl-json", key, "key"));
      builder.fieldSources.date = refs;
      builder.sourceConflicts.push({
        field: "date",
        chosen: sourceRef("csl-json", chosenDateKey, "key"),
        ignored: [sourceRef("csl-json", key, "key")],
        reason: "multiple_date_sources",
      });
      addUnmapped(builder, key, obj[key], {
        reason: "conflicting_source_value",
        field: "date",
      });
    }
  }
  if (obj.accessed !== undefined) {
    const accessValue = parseCslDateValue(
      builder,
      obj.accessed,
      "accessed",
      "accessDate",
    );
    if (accessValue !== null) {
      if (canMapFieldForType(builder.itemType, "accessDate")) {
        setField(
          builder,
          "accessDate",
          accessValue,
          sourceRef("csl-json", "accessed", "key"),
        );
      } else {
        addWarning(builder, "access_date_unmapped");
        addUnmapped(builder, "accessed", obj.accessed, {
          reason: "access_date_field_unavailable",
          field: "accessDate",
        });
      }
    }
  }
  for (const key of Object.keys(obj)) {
    if (handled.has(key)) continue;
    addUnmapped(builder, key, obj[key]);
  }
  return builder;
}

// Small wrapper to keep the CSL string field calls readable.
function this_addCslString(
  builder: MappingBuilder,
  field: string,
  value: unknown,
  key: string,
): void {
  if (value === undefined) return;
  const text = scalarToString(value, builder, field);
  const ref = sourceRef("csl-json", key, "key");
  if (text === null) {
    addBlocker(builder, "invalid_field_type", { field });
    addUnmapped(builder, key, value, { reason: "invalid_field_type", field });
    return;
  }
  setField(builder, field, text, ref);
}

function parseCslJson(text: string, lineIndex: LineIndex): RawParsedRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FormatFailure("invalid_json");
  }
  let items: unknown[];
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new FormatFailure("no_records");
    if (parsed.length > MAX_BIBLIOGRAPHY_RECORDS) {
      throw new FormatFailure(
        "record_limit_exceeded",
        String(MAX_BIBLIOGRAPHY_RECORDS),
        parsed.length,
      );
    }
    items = parsed;
  } else if (isPlainObject(parsed)) {
    items = [parsed];
  } else {
    throw new FormatFailure("invalid_csl_structure");
  }
  const records: RawParsedRecord[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const location: Json = { recordIndex: i + 1 };
    if (!isPlainObject(item)) {
      records.push(
        parseErrorRecord("csl-json", "invalid_csl_record", location, "not_object"),
      );
      continue;
    }
    const safetyError = validateDecodedJsonValue(item);
    if (safetyError) {
      records.push(
        parseErrorRecord(
          "csl-json",
          decodedJsonErrorCode(safetyError),
          location,
          safetyError,
        ),
      );
      continue;
    }
    const builder = mapCslObject(item);
    if (builder.locationSourceId) location.sourceId = builder.locationSourceId;
    if (builder.locationCitationKey) location.citationKey = builder.locationCitationKey;
    records.push({
      format: "csl-json",
      parseOk: true,
      location,
      mapped: builder,
    });
  }
  return records;
}

export function identifierTypeForLine(line: string): string | null {
  const trimmed = line.trim();
  if (
    /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/|(?:dx\.)?doi\.org\/)?10\.\d{4,9}\/\S+$/i.test(
      trimmed,
    )
  ) {
    return "doi";
  }
  if (/^https?:\/\/\S+$/i.test(trimmed)) return "url";
  if (/^(?:issn:?\s*)?\d{4}-?\d{3}[\dXx]$/i.test(trimmed)) return "issn";
  if (/^(?:pmid:?\s*)?\d{1,9}$/i.test(trimmed)) return "pmid";
  if (/^(?:arxiv:\s*)?\d{4}\.\d{4,5}(?:v\d+)?$/i.test(trimmed)) return "arxiv";
  if (/^(?:isbn(?:-1[03])?:?\s*)?[\dXx][\dXx\s-]{8,20}$/i.test(trimmed)) {
    const digits = trimmed.replace(/[^0-9Xx]/g, "");
    if (digits.length === 10 || digits.length === 13) return "isbn";
  }
  return null;
}

function parseReferenceAuthorName(raw: string): Json | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return null;
    return { kind: "organization", name: inner };
  }
  if (/,|;/.test(trimmed) && !trimmed.includes(" ")) return null;
  const commas = splitTopLevel(trimmed, [","], { trim: true });
  if (commas.length >= 2) {
    if (!commas[0]) return null;
    return { kind: "person", firstName: commas.slice(1).join(", "), lastName: commas[0] };
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.length === 1) {
    return { kind: "person", firstName: "", lastName: tokens[0] };
  }
  return {
    kind: "person",
    firstName: tokens.slice(0, -1).join(" "),
    lastName: tokens[tokens.length - 1],
  };
}

function parseReferenceAuthorString(raw: string): Json[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const out: Json[] = [];
  const pieces = splitTopLevel(trimmed, [";"], { trim: true });
  const names =
    pieces.length > 1
      ? pieces
      : trimmed.split(/\s+and\s+/i).map((entry) => entry.trim()).filter(Boolean);
  for (const name of names) {
    const parsed = parseReferenceAuthorName(name);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out.length > 0 ? out : null;
}

function mapReferenceAuthorValue(
  builder: MappingBuilder,
  role: string,
  value: unknown,
  key: string,
): void {
  if (typeof value === "string") {
    const names = parseReferenceAuthorString(value);
    if (!names) {
      addBlocker(builder, "invalid_creator", { field: "creators" });
      return;
    }
    noteSource(builder, "creators", sourceRef("reference-list", key, "key"));
    for (const name of names) addCreatorValue(builder, role, name);
    return;
  }
  if (!Array.isArray(value)) {
    addBlocker(builder, "invalid_creators", { field: key });
    addUnmapped(builder, key, value, { reason: "invalid_field_type" });
    return;
  }
  noteSource(builder, "creators", sourceRef("reference-list", key, "key"));
  for (const entry of value) {
    if (typeof entry === "string") {
      const parsed = parseReferenceAuthorName(entry);
      if (!parsed) {
        addBlocker(builder, "invalid_creator", { field: "creators" });
        continue;
      }
      addCreatorValue(builder, role, parsed);
    } else if (isPlainObject(entry)) {
      if (
        entry.literal !== undefined &&
        (entry.family !== undefined || entry.given !== undefined)
      ) {
        addBlocker(builder, "creator_literal_name_conflict", { field: "creators" });
        addWarning(builder, "creator_name_conflict");
        if (entry.family !== undefined) {
          addUnmapped(builder, "creator:family", entry.family, {
            reason: "conflicting_name_fields",
            field: "creators",
          });
        }
        if (entry.given !== undefined) {
          addUnmapped(builder, "creator:given", entry.given, {
            reason: "conflicting_name_fields",
            field: "creators",
          });
        }
        continue;
      }
      if (entry.literal !== undefined) {
        if (typeof entry.literal === "string") {
          addCreatorValue(builder, role, { kind: "organization", name: entry.literal });
        } else {
          addBlocker(builder, "invalid_creator", { field: "creators" });
        }
      } else if (typeof entry.family === "string" && entry.family.trim()) {
        addCreatorValue(builder, role, {
          kind: "person",
          firstName: typeof entry.given === "string" ? entry.given : "",
          lastName: entry.family,
        });
      } else {
        addBlocker(builder, "invalid_creator", { field: "creators" });
      }
    } else {
      addBlocker(builder, "invalid_creator", { field: "creators" });
    }
  }
}

function mapReferenceValues(
  builder: MappingBuilder,
  values: Json,
  duplicates: { key: string; value: unknown }[] = [],
): void {
  const lowered: Record<string, { key: string; value: unknown }> = {};
  for (const key of Object.keys(values)) {
    const lower = key.toLowerCase();
    if (hasOwn(lowered, lower)) continue;
    lowered[lower] = { key, value: values[key] };
  }
  if (values.type !== undefined) {
    if (typeof values.type !== "string") {
      addBlocker(builder, "invalid_item_type");
      builder.itemType = null;
    } else {
      const mapped = mapTypeValue(values.type, CSL_TYPE_MAP);
      builder.itemType = mapped;
      if (!mapped) addBlocker(builder, "unsupported_item_type", { detail: values.type });
    }
  } else {
    builder.itemType = "journalArticle";
    addWarning(builder, "item_type_defaulted_journal_article");
  }
  const container = () =>
    containerFieldFor(builder.itemType) ||
    (builder.itemType === null ? "publicationTitle" : null);
  for (const lower of Object.keys(lowered)) {
    const entry = lowered[lower];
    const key = entry.key;
    const value = entry.value;
    const ref = sourceRef("reference-list", key, "key");
    if (lower === "type") continue;
    if (lower === "id") {
      if (typeof value === "string" || typeof value === "number") {
        builder.locationSourceId = clampString(String(value), MAX_CITATION_KEY_CHARS);
      }
      continue;
    }
    if (lower === "title") {
      const text = scalarToString(value, builder, "title");
      if (text === null) {
        addBlocker(builder, "invalid_field_type", { field: "title" });
        addUnmapped(builder, key, value, { reason: "invalid_field_type" });
      } else setField(builder, "title", text, ref);
      continue;
    }
    if (lower === "authors" || lower === "author") {
      mapReferenceAuthorValue(builder, "author", value, key);
      continue;
    }
    if (lower === "editors" || lower === "editor") {
      mapReferenceAuthorValue(builder, "editor", value, key);
      continue;
    }
    if (lower === "year" || lower === "date") {
      const text = scalarToString(value, builder, "date");
      if (text === null) {
        addBlocker(builder, "invalid_field_type", { field: "date" });
        addUnmapped(builder, key, value, { reason: "invalid_field_type" });
      } else setField(builder, "date", text, ref);
      continue;
    }
    if (
      lower === "source" ||
      lower === "journal" ||
      lower === "publication" ||
      lower === "container-title"
    ) {
      const target = container();
      const text = scalarToString(value, builder, target || "containerTitle");
      if (text === null) {
        addBlocker(builder, "invalid_field_type", { field: target || "containerTitle" });
        addUnmapped(builder, key, value, { reason: "invalid_field_type" });
      } else if (target) setField(builder, target, text, ref);
      else addUnmapped(builder, key, value, { reason: "unmapped_for_item_type" });
      continue;
    }
    let target: string | null = null;
    if (lower === "volume") target = "volume";
    else if (lower === "issue") target = "issue";
    else if (lower === "pages" || lower === "page") target = "pages";
    else if (lower === "doi") target = "DOI";
    else if (lower === "isbn") target = "ISBN";
    else if (lower === "issn") target = "ISSN";
    else if (lower === "pmid") target = "PMID";
    else if (lower === "url") target = "url";
    else if (lower === "abstract") target = "abstractNote";
    else if (lower === "language") target = "language";
    else if (lower === "publisher") target = "publisher";
    else if (lower === "place" || lower === "address") target = "place";
    else if (lower === "edition") target = "edition";
    if (target) {
      const text = scalarToString(value, builder, target);
      if (text === null) {
        addBlocker(builder, "invalid_field_type", { field: target });
        addUnmapped(builder, key, value, { reason: "invalid_field_type" });
      } else setField(builder, target, text, ref);
      continue;
    }
    if (lower === "keywords" || lower === "tags") {
      if (typeof value === "string") {
        for (const part of splitTopLevel(value, [";", ","], { trim: true })) {
          addTagValue(builder, part);
        }
        noteSource(builder, "tags", ref);
      } else if (Array.isArray(value) && value.every((x) => typeof x === "string")) {
        for (const part of value) addTagValue(builder, part);
        noteSource(builder, "tags", ref);
      } else {
        addBlocker(builder, "invalid_field_type", { field: "tags" });
        addUnmapped(builder, key, value, { reason: "invalid_field_type" });
      }
      continue;
    }
    addUnmapped(builder, key, value);
  }
  for (const duplicate of duplicates) {
    addBlocker(builder, "duplicate_reference_field", {
      field: duplicate.key.toLowerCase(),
    });
    addUnmapped(builder, duplicate.key, duplicate.value, {
      reason: "duplicate_field",
    });
  }
}

function parseReferenceObject(obj: Json): MappingBuilder {
  const builder = createBuilder("reference-list");
  mapReferenceValues(builder, obj);
  return builder;
}

function parseIdentifierLine(
  trimmed: string,
  type: string,
  location: Json,
): RawParsedRecord {
  return {
    format: "reference-list",
    parseOk: true,
    needsReview: true,
    review: {
      kind: "identifier_only",
      identifiers: [{ type, value: clampString(trimmed, MAX_CITATION_KEY_CHARS) }],
    },
    location,
  };
}

function parseLineCitation(
  trimmed: string,
  builder: MappingBuilder,
): boolean {
  const match = /^(.+?)\s*\((\d{4})\)\.?\s+(.+)$/.exec(trimmed);
  if (!match) return false;
  let authorsPart = match[1].trim();
  const year = match[2];
  const rest = match[3].trim();
  if (!authorsPart || !rest) return false;
  authorsPart = authorsPart.replace(/[.,]\s*$/, "").trim();
  const names = parseReferenceAuthorString(authorsPart);
  if (!names) return false;
  let title = rest;
  let tail = "";
  const dotPos = rest.indexOf(". ");
  if (dotPos >= 0) {
    title = rest.slice(0, dotPos).trim();
    tail = rest.slice(dotPos + 2).trim();
  }
  if (!title) return false;
  builder.itemType = "journalArticle";
  addWarning(builder, "item_type_defaulted_journal_article");
  addWarning(builder, "reference_line_parsed");
  noteSource(builder, "creators", sourceRef("reference-list", "authors", "key"));
  for (const name of names) addCreatorValue(builder, "author", name);
  setField(
    builder,
    "title",
    title,
    sourceRef("reference-list", "title", "key"),
  );
  setField(
    builder,
    "date",
    year,
    sourceRef("reference-list", "year", "key"),
  );
  let sourceText = "";
  if (tail) {
    const split = tail.split(/\.\s+/);
    sourceText = split[0].trim();
    if (/^doi\s*:/i.test(sourceText) || /^https?:\/\//i.test(sourceText)) {
      sourceText = "";
    }
  }
  if (sourceText) {
    setField(
      builder,
      "publicationTitle",
      sourceText,
      sourceRef("reference-list", "source", "key"),
    );
  }
  const doiRegex =
    /(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/[^\s]+)/i;
  const doiMatch = doiRegex.exec(rest);
  if (doiMatch) {
    const doiValue = doiMatch[1].replace(/[.,;]+$/, "");
    setField(
      builder,
      "DOI",
      doiValue,
      sourceRef("reference-list", "doi", "key"),
    );
  }
  return true;
}

function parseReferenceList(
  text: string,
  lineIndex: LineIndex,
): RawParsedRecord[] {
  const lines = text.split("\n");
  const records: RawParsedRecord[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const startLine = i + 1;
    const startOffset = lineIndex.lineStarts[i] || 0;
    const location: Json = {
      startLine,
      endLine: startLine,
      offset: startOffset,
      length: line.length,
    };
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      if (checkJsonNesting(trimmed) > MAX_BIBLIOGRAPHY_NESTING) {
        records.push(
          parseErrorRecord(
            "reference-list",
            "nesting_depth_exceeded",
            { ...location },
            "structured_reference",
          ),
        );
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        records.push(
          parseErrorRecord(
            "reference-list",
            "invalid_json_line",
            { ...location },
            "structured_reference",
          ),
        );
        continue;
      }
      if (!isPlainObject(parsed)) {
        records.push(
          parseErrorRecord(
            "reference-list",
            "invalid_structured_reference",
            { ...location },
            "not_object",
          ),
        );
        continue;
      }
      const safetyError = validateDecodedJsonValue(parsed);
      if (safetyError) {
        records.push(
          parseErrorRecord(
            "reference-list",
            decodedJsonErrorCode(safetyError),
            { ...location },
            safetyError,
          ),
        );
        continue;
      }
      const builder = parseReferenceObject(parsed);
      if (builder.locationSourceId) {
        (location as Json).sourceId = builder.locationSourceId;
      }
      records.push({
        format: "reference-list",
        parseOk: true,
        location,
        mapped: builder,
      });
      continue;
    }
    const identifierType = identifierTypeForLine(trimmed);
    if (identifierType) {
      records.push(parseIdentifierLine(trimmed, identifierType, location));
      continue;
    }
    if (
      /^(?:authors?|editors?|title|year|date|source|journal|publication|container-title|volume|issue|pages?|doi|isbn|issn|pmid|url|abstract|language|keywords|tags|publisher|place|address|edition|type)\s*[:=]/i.test(
        trimmed,
      ) &&
      trimmed.includes("|")
    ) {
      const segments = trimmed.split("|");
      const values: Json = {};
      const duplicates: { key: string; value: unknown }[] = [];
      let malformed = false;
      for (const segment of segments) {
        const match = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*(.*)$/.exec(segment);
        if (!match) {
          malformed = true;
          break;
        }
        const key = match[1];
        const value = match[2].trim();
        if (hasOwn(values, key)) {
          duplicates.push({ key, value });
        } else {
          values[key] = value;
        }
      }
      if (malformed) {
        records.push(
          parseErrorRecord(
            "reference-list",
            "invalid_structured_reference",
            { ...location },
            "key_value_segment",
          ),
        );
        continue;
      }
      const builder = createBuilder("reference-list");
      mapReferenceValues(builder, values, duplicates);
      records.push({
        format: "reference-list",
        parseOk: true,
        location,
        mapped: builder,
      });
      continue;
    }
    const builder = createBuilder("reference-list");
    if (parseLineCitation(trimmed, builder)) {
      records.push({
        format: "reference-list",
        parseOk: true,
        location,
        mapped: builder,
      });
    } else {
      records.push({
        format: "reference-list",
        parseOk: true,
        needsReview: true,
        review: {
          kind: "unstructured_reference",
          reason: "no_deterministic_citation_structure",
        },
        location,
      });
    }
  }
  return records;
}

function currentWriteGate(): boolean {
  try {
    return isWriteEnabled() === true;
  } catch {
    return false;
  }
}

interface FormatDetection {
  ok: boolean;
  format: string | null;
  inputErrors: Json[];
}

function detectInputFormat(
  text: string,
  requested: BibliographyPreviewRequest["format"],
): FormatDetection {
  const trimmed = text.trim();
  const risStrong = /^TY\s{1,2}-/m.test(text);
  const bibStrong = /^\s*@[A-Za-z][A-Za-z0-9]*\s*[{(]/m.test(text);
  const jsonStrong = /^[\[{]/.test(trimmed);
  const detected: string[] = [];
  if (risStrong) detected.push("ris");
  if (bibStrong) detected.push("bibtex");
  if (jsonStrong) detected.push("csl-json");
  if (requested === "auto") {
    if (detected.length > 1) {
      return {
        ok: false,
        format: null,
        inputErrors: [{ code: "mixed_format", detectedFormats: detected }],
      };
    }
    if (detected.length === 0) {
      return {
        ok: false,
        format: null,
        inputErrors: [{ code: "format_undetermined" }],
      };
    }
    return { ok: true, format: detected[0], inputErrors: [] };
  }
  if (requested === "reference-list") {
    if (risStrong && bibStrong) {
      return {
        ok: false,
        format: null,
        inputErrors: [
          { code: "mixed_format", detectedFormats: ["ris", "bibtex"] },
        ],
      };
    }
    return { ok: true, format: "reference-list", inputErrors: [] };
  }
  if (requested === "csl-json") {
    if (risStrong || bibStrong) {
      const other = [];
      if (risStrong) other.push("ris");
      if (bibStrong) other.push("bibtex");
      if (other.length > 1) {
        return {
          ok: false,
          format: null,
          inputErrors: [
            { code: "mixed_format", detectedFormats: [...other, "csl-json"] },
          ],
        };
      }
      return {
        ok: false,
        format: null,
        inputErrors: [{ code: "format_mismatch", detectedFormats: other }],
      };
    }
    return { ok: true, format: "csl-json", inputErrors: [] };
  }
  if (detected.length > 1) {
    return {
      ok: false,
      format: null,
      inputErrors: [{ code: "mixed_format", detectedFormats: detected }],
    };
  }
  if (!detected.includes(requested)) {
    return {
      ok: false,
      format: null,
      inputErrors: [
        {
          code: detected.length > 0 ? "format_mismatch" : "format_mismatch",
          detectedFormats: detected,
        },
      ],
    };
  }
  return { ok: true, format: requested, inputErrors: [] };
}

function checkJsonNesting(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth > max) max = depth;
    } else if (ch === "}" || ch === "]") {
      if (depth > 0) depth -= 1;
    }
  }
  return max;
}

function precheckRecordLimit(text: string, format: string): void {
  let count = 0;
  if (format === "ris") {
    const matches = text.match(/^TY\s{1,2}-/gm);
    count = matches ? matches.length : 0;
  } else if (format === "bibtex") {
    const matches = text.match(/^\s*@[A-Za-z]/gm);
    count = matches ? matches.length : 0;
  } else if (format === "reference-list") {
    count = text.split("\n").filter((line) => line.trim() !== "").length;
  } else {
    return;
  }
  if (count > MAX_BIBLIOGRAPHY_RECORDS) {
    throw new FormatFailure(
      "record_limit_exceeded",
      String(MAX_BIBLIOGRAPHY_RECORDS),
      count,
    );
  }
}

function inputSummaryDefaults(detected: number): Json {
  return {
    detectedRecordCount: detected,
    processedRecordCount: 0,
    returnedRecordCount: 0,
    omittedRecordCount: detected,
    readyCount: 0,
    incompleteCount: 0,
    blockedCount: 0,
    parseErrorCount: 0,
    needsReviewCount: 0,
    previewCount: 0,
    libraryScanCount: 0,
    searchCount: 0,
    itemLoadCalls: 0,
    candidateScannedCount: 0,
    candidateLoadedCount: 0,
    dedupeMatchCount: 0,
    intraBatchComplete: false,
    intraBatchExactPairCount: 0,
    intraBatchWeakPairCount: 0,
    intraBatchConflictPairCount: 0,
    intraBatchCandidateRecordCount: 0,
    recordCountsBalanced: true,
    countsConserved: true,
  };
}

function emptyPagination(processed: number): Json {
  return {
    offset: 0,
    limit: DEFAULT_BIBLIOGRAPHY_PAGE_LIMIT,
    processedCount: processed,
    returnedCount: 0,
    omittedCount: processed,
    beforeOffsetCount: 0,
    afterLimitCount: 0,
    outputTruncated: false,
    outputTruncatedCount: 0,
    truncated: processed > 0,
  };
}

function inputErrorResponse(
  request: BibliographyPreviewRequest,
  decoded: DecodedInput | null,
  formatRequested: string,
  format: string | null,
  inputErrors: Json[],
  detected: number,
  writeEnabled: boolean,
): Json {
  return {
    bibliographyPreviewVersion: BIBLIOGRAPHY_PREVIEW_VERSION,
    tool: "preview_bibliography_import",
    readOnly: true,
    executed: false,
    imported: false,
    executionAvailable: false,
    status: "input_error",
    input: {
      formatRequested,
      format,
      encoding: decoded ? decoded.encoding : null,
      encodingRequested: decoded ? decoded.encodingRequested : request.encoding,
      bom: decoded ? decoded.bom : false,
      byteLength: decoded ? decoded.byteLength : request.bytes ? request.bytes.length : null,
      charLength: decoded ? decoded.charLength : null,
    },
    target: {
      libraryID: request.libraryID === undefined ? null : request.libraryID,
      writeGate: { enabled: writeEnabled },
    },
    writeGate: { enabled: writeEnabled },
    pagination: emptyPagination(0),
    summary: inputSummaryDefaults(detected),
    records: [],
    inputErrors,
    warnings: [],
  };
}

function fatalPreviewCode(error: unknown): string | null {
  if (!isPreviewImportError(error)) return null;
  const code = error.code;
  if (
    code === "unknown_library" ||
    code === "library_unverifiable" ||
    code === "library_identity_mismatch" ||
    code === "type_schema_unavailable" ||
    code === "field_schema_unavailable"
  ) {
    return code;
  }
  return null;
}

function sortBlockers(list: Json[]): Json[] {
  return [...list].sort((a, b) => {
    const ka = String(a.code) + "\u0000" + String(a.field || "") + "\u0000" + String(a.path || "");
    const kb = String(b.code) + "\u0000" + String(b.field || "") + "\u0000" + String(b.path || "");
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function basisForRecord(preview: Json | null): Json | null {
  if (!preview) return null;
  const basis = getPreviewMatchBasis(preview);
  if (!basis) return null;
  return {
    itemType: basis.itemType,
    doi: basis.doi,
    titleKey: basis.titleKey,
    year: basis.year,
    firstAuthorKey: basis.firstAuthorKey,
  };
}

function compareIntraBatchBasis(a: Json, b: Json): Json | null {
  if (a.doi && b.doi && a.doi === b.doi) {
    return {
      classification: "exact_doi_match",
      basis: ["normalized_doi_exact"],
      signals: { doi: "match" },
      conflicts: [],
    };
  }
  if (!a.titleKey || !b.titleKey || a.titleKey !== b.titleKey) return null;
  let yearSignal: string;
  if (a.year === null && b.year === null) yearSignal = "both_missing";
  else if (a.year === null) yearSignal = "request_missing";
  else if (b.year === null) yearSignal = "candidate_missing";
  else yearSignal = a.year === b.year ? "match" : "mismatch";
  let authorSignal: string;
  if (a.firstAuthorKey === null && b.firstAuthorKey === null) {
    authorSignal = "both_missing";
  } else if (a.firstAuthorKey === null) {
    authorSignal = "request_missing";
  } else if (b.firstAuthorKey === null) {
    authorSignal = "candidate_missing";
  } else {
    authorSignal =
      a.firstAuthorKey === b.firstAuthorKey ? "match" : "mismatch";
  }
  let doiSignal: string;
  if (a.doi && b.doi) doiSignal = "mismatch";
  else if (a.doi && !b.doi) doiSignal = "candidate_missing";
  else if (!a.doi && b.doi) doiSignal = "request_missing";
  else doiSignal = "both_missing";
  const conflicts: string[] = [];
  if (doiSignal === "mismatch") conflicts.push("different_doi");
  if (yearSignal === "mismatch") conflicts.push("year_mismatch");
  if (authorSignal === "mismatch") conflicts.push("first_author_mismatch");
  if (a.itemType !== b.itemType) {
    const versionPair =
      (a.itemType === "journalArticle" && b.itemType === "conferencePaper") ||
      (a.itemType === "conferencePaper" && b.itemType === "journalArticle");
    conflicts.push(
      versionPair ? "conference_journal_version" : "item_type_mismatch",
    );
  }
  let classification: string;
  if (conflicts.includes("conference_journal_version")) {
    classification = "conference_journal_version";
  } else if (conflicts.length > 0) {
    classification = "same_title_different_work";
  } else if (yearSignal === "match" || authorSignal === "match") {
    classification = "weak_duplicate_candidate";
  } else {
    classification = "weak_title_only";
  }
  const basis = ["normalized_title_exact"];
  if (yearSignal === "match") basis.push("year_match");
  if (authorSignal === "match") basis.push("first_author_match");
  if (doiSignal === "match") basis.push("doi_match");
  return {
    classification,
    basis,
    signals: {
      year: yearSignal,
      firstAuthor: authorSignal,
      doi: doiSignal,
    },
    conflicts,
  };
}

function computeIntraBatch(
  records: Json[],
  bases: (Json | null)[],
): {
  allComplete: boolean;
  exactPairs: number;
  weakPairs: number;
  conflictPairs: number;
  candidateRecordCount: number;
} {
  const comparable = (basis: Json | null): boolean =>
    !!basis && (!!basis.doi || !!basis.titleKey);
  const allComplete =
    records.length > 0 && bases.every((basis) => comparable(basis));
  let exactPairs = 0;
  let weakPairs = 0;
  let conflictPairs = 0;
  let candidateRecordCount = 0;
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const basis = bases[i];
    if (!comparable(basis)) {
      record.intraBatch = {
        status: "unknown",
        complete: false,
        reasons: ["insufficient_request_identifiers"],
        candidates: [],
        candidateCount: 0,
        risk: { level: "unknown", reasons: ["insufficient_request_identifiers"] },
      };
      continue;
    }
    const candidates: Json[] = [];
    for (let j = 0; j < records.length; j += 1) {
      if (i === j) continue;
      const other = bases[j];
      if (!comparable(other)) continue;
      const match = compareIntraBatchBasis(basis!, other!);
      if (!match) continue;
      candidates.push({
        sourceIndex: records[j].sourceIndex,
        classification: match.classification,
        basis: match.basis,
        signals: match.signals,
        conflicts: match.conflicts,
      });
    }
    candidates.sort((a, b) => a.sourceIndex - b.sourceIndex);
    const reasons: string[] = [];
    if (!allComplete) reasons.push("batch_incomparable_records");
    const complete = reasons.length === 0;
    const riskReasons: string[] = [];
    const hasExact = candidates.some(
      (entry) => entry.classification === "exact_doi_match",
    );
    const weakCandidates = candidates.filter(
      (entry) => entry.classification !== "exact_doi_match",
    );
    let level: string;
    if (hasExact) {
      level = "high";
      riskReasons.push("exact_doi_duplicate_in_batch");
      if (!complete) riskReasons.push("batch_dedupe_incomplete");
    } else if (!complete) {
      level = "unknown";
      riskReasons.push("batch_dedupe_incomplete");
    } else if (weakCandidates.length > 0) {
      const nonConflict = weakCandidates.some(
        (entry) => entry.classification !== "same_title_different_work",
      );
      level = nonConflict ? "medium" : "low";
      if (
        weakCandidates.some(
          (entry) => entry.classification === "conference_journal_version",
        )
      ) {
        riskReasons.push("conference_journal_version_candidates");
      }
      if (
        weakCandidates.some(
          (entry) => entry.classification === "same_title_different_work",
        )
      ) {
        riskReasons.push("same_title_conflict_candidates");
      }
      if (nonConflict) riskReasons.push("weak_duplicate_candidates_in_batch");
    } else {
      level = "none";
    }
    if (candidates.length > 0) candidateRecordCount += 1;
    record.intraBatch = {
      status: complete ? "complete" : "incomplete",
      complete,
      reasons,
      requestBasis: {
        doi: !!basis!.doi,
        title: !!basis!.titleKey,
        year: basis!.year !== null,
        firstAuthor: basis!.firstAuthorKey !== null,
      },
      candidates,
      candidateCount: candidates.length,
      risk: { level, reasons: riskReasons },
    };
  }
  for (let i = 0; i < records.length; i += 1) {
    for (let j = i + 1; j < records.length; j += 1) {
      if (!comparable(bases[i]) || !comparable(bases[j])) continue;
      const match = compareIntraBatchBasis(bases[i]!, bases[j]!);
      if (!match) continue;
      if (match.classification === "exact_doi_match") exactPairs += 1;
      else {
        weakPairs += 1;
        if (match.conflicts.length > 0) conflictPairs += 1;
      }
    }
  }
  return {
    allComplete,
    exactPairs,
    weakPairs,
    conflictPairs,
    candidateRecordCount,
  };
}

function buildParseErrorMessage(parsed: RawParsedRecord, sourceIndex: number): Json {
  const parse: Json = {
    ok: false,
    error: parsed.parseError || { code: "parse_failed" },
  };
  const record: Json = {
    sourceIndex,
    format: parsed.format,
    location: parsed.location,
    status: "parse_error",
    parse,
    fieldSources: {},
    sourceConflicts: [],
    unmapped: [],
    parserDifferences: [],
    blockers: [{ code: parsed.parseError?.code || "parse_failed" }],
    blockerCodes: [parsed.parseError?.code || "parse_failed"],
    warnings: [],
    preview: null,
    intraBatch: {
      status: "unknown",
      complete: false,
      reasons: ["record_not_parsed"],
      candidates: [],
      candidateCount: 0,
      risk: { level: "unknown", reasons: ["record_not_parsed"] },
    },
    readOnly: true,
    executed: false,
  };
  return record;
}

function buildNeedsReviewRecord(parsed: RawParsedRecord, sourceIndex: number): Json {
  return {
    sourceIndex,
    format: parsed.format,
    location: parsed.location,
    status: "needs_review",
    parse: { ok: true },
    review: parsed.review || {
      kind: "unstructured_reference",
      reason: "no_deterministic_citation_structure",
    },
    fieldSources: {},
    sourceConflicts: [],
    unmapped: [],
    parserDifferences: [],
    blockers: [],
    blockerCodes: [],
    warnings: [],
    preview: null,
    intraBatch: {
      status: "unknown",
      complete: false,
      reasons: ["record_needs_review"],
      candidates: [],
      candidateCount: 0,
      risk: { level: "unknown", reasons: ["record_needs_review"] },
    },
    readOnly: true,
    executed: false,
  };
}

async function buildMappedRecord(
  parsed: RawParsedRecord,
  sourceIndex: number,
  request: BibliographyPreviewRequest,
  options: PreviewImportOptions,
): Promise<{ record: Json; basis: Json | null }> {
  const mapped = parsed.mapped!;
  let preview: Json | null = null;
  const extraBlockers: Json[] = [];
  if (mapped.itemType) {
    const envelope: Json = {
      itemType: mapped.itemType,
      fields: { ...mapped.fields },
      creators: mapped.creators.map((creator) => ({ ...creator })),
      tags: [...mapped.tags],
      collectionKeys: [...request.collectionKeys],
    };
    if (request.libraryID !== undefined) envelope.libraryID = request.libraryID;
    try {
      const detailed = await previewImportDetailed(envelope, options);
      preview = detailed.result;
    } catch (error) {
      const fatal = fatalPreviewCode(error);
      if (fatal) throw new BibliographyPreviewError(fatal);
      extraBlockers.push({ code: "preview_failed" });
    }
  } else if (mapped.blockers.length === 0) {
    extraBlockers.push({ code: "missing_item_type" });
  }
  const parserBlockers = [...mapped.blockers, ...extraBlockers];
  const previewBlockers = preview && Array.isArray(preview.blockers) ? preview.blockers : [];
  const blockers = sortBlockers([...parserBlockers, ...previewBlockers]);
  let status: string;
  if (parserBlockers.length > 0) status = "blocked";
  else if (!preview) status = "blocked";
  else if (preview.status === "blocked") status = "blocked";
  else if (preview.status === "preview_incomplete") status = "preview_incomplete";
  else status = "preview_ready";
  const warningsSet = new Set<string>(mapped.warnings);
  if (preview && Array.isArray(preview.warnings)) {
    for (const warning of preview.warnings) warningsSet.add(warning);
  }
  const record: Json = {
    sourceIndex,
    format: parsed.format,
    location: parsed.location,
    status,
    parse: { ok: true },
    fieldSources: mapped.fieldSources,
    sourceConflicts: mapped.sourceConflicts,
    unmapped: mapped.unmapped,
    parserDifferences: mapped.differences,
    blockers,
    blockerCodes: [...new Set(blockers.map((entry) => entry.code))],
    warnings: [...warningsSet].sort(),
    preview,
    readOnly: true,
    executed: false,
  };
  if (!preview) {
    record.mapped = {
      itemType: mapped.itemType,
      fields: mapped.fields,
      creators: mapped.creators,
      tags: mapped.tags,
    };
  }
  return { record, basis: basisForRecord(preview) };
}

export async function previewBibliographyImport(raw: unknown): Promise<Json> {
  const request = parseBibliographyPreviewRequest(raw);
  const writeEnabled = currentWriteGate();
  const formatRequested = request.format;
  const decoded = decodeInput(request);
  if (!decoded.ok) {
    return inputErrorResponse(
      request,
      decoded,
      formatRequested,
      null,
      [
        {
          code: decoded.code || "invalid_encoding",
          ...(decoded.detail ? { detail: decoded.detail } : {}),
        },
      ],
      0,
      writeEnabled,
    );
  }
  const text = decoded.text.replace(/\r\n?/g, "\n");
  const lineIndex = buildLineIndex(text);
  const detection = detectInputFormat(text, request.format);
  if (!detection.ok) {
    return inputErrorResponse(
      request,
      decoded,
      formatRequested,
      null,
      detection.inputErrors,
      0,
      writeEnabled,
    );
  }
  const format = detection.format!;
  try {
    if (format === "csl-json") {
      if (checkJsonNesting(text) > MAX_BIBLIOGRAPHY_NESTING) {
        throw new FormatFailure("nesting_depth_exceeded");
      }
    } else {
      precheckRecordLimit(text, format);
    }
    let parsedRecords: RawParsedRecord[];
    if (format === "ris") {
      parsedRecords = parseRis(text, lineIndex);
    } else if (format === "bibtex") {
      parsedRecords = parseBibTeX(text, lineIndex);
    } else if (format === "csl-json") {
      parsedRecords = parseCslJson(text, lineIndex);
    } else {
      parsedRecords = parseReferenceList(text, lineIndex);
    }
    if (parsedRecords.length === 0) {
      throw new FormatFailure("no_records");
    }
    if (parsedRecords.length > MAX_BIBLIOGRAPHY_RECORDS) {
      throw new FormatFailure(
        "record_limit_exceeded",
        String(MAX_BIBLIOGRAPHY_RECORDS),
        parsedRecords.length,
      );
    }
    const indexed = createIndexedDedupeProvider();
    const options: PreviewImportOptions = { dedupeProvider: indexed.provider };
    const records: Json[] = [];
    const bases: (Json | null)[] = [];
    for (let i = 0; i < parsedRecords.length; i += 1) {
      const parsed = parsedRecords[i];
      const sourceIndex = i + 1;
      if (!parsed.parseOk) {
        records.push(buildParseErrorMessage(parsed, sourceIndex));
        bases.push(null);
        continue;
      }
      if (parsed.needsReview) {
        records.push(buildNeedsReviewRecord(parsed, sourceIndex));
        bases.push(null);
        continue;
      }
      const built = await buildMappedRecord(
        parsed,
        sourceIndex,
        request,
        options,
      );
      records.push(built.record);
      bases.push(built.basis);
    }
    const intra = computeIntraBatch(records, bases);
    const stats = indexed.getStats();
    const statusCounts: Record<string, number> = {
      preview_ready: 0,
      preview_incomplete: 0,
      blocked: 0,
      parse_error: 0,
      needs_review: 0,
    };
    let previewCount = 0;
    for (const record of records) {
      statusCounts[record.status] = (statusCounts[record.status] || 0) + 1;
      if (record.preview) previewCount += 1;
    }
    const processedCount = records.length;
    const start = Math.min(request.offset, processedCount);
    const sliceEnd = Math.min(processedCount, start + request.limit);
    const returned: Json[] = [];
    let outputChars = 0;
    for (let i = start; i < sliceEnd; i += 1) {
      const record = records[i];
      const size = JSON.stringify(record).length;
      if (returned.length > 0 && outputChars + size > MAX_BIBLIOGRAPHY_OUTPUT_CHARS) {
        break;
      }
      returned.push(record);
      outputChars += size;
    }
    const beforeOffsetCount = start;
    const afterLimitCount = processedCount - sliceEnd;
    const outputTruncatedCount = sliceEnd - start - returned.length;
    const omittedCount =
      beforeOffsetCount + afterLimitCount + outputTruncatedCount;
    const statusSum =
      statusCounts.preview_ready +
      statusCounts.preview_incomplete +
      statusCounts.blocked +
      statusCounts.parse_error +
      statusCounts.needs_review;
    const firstPreview = records.find((record) => record.preview)?.preview || null;
    let overallStatus: string;
    if (processedCount > 0 && statusCounts.preview_ready === processedCount) {
      overallStatus = "preview_ready";
    } else if (
      statusCounts.preview_ready > 0 ||
      statusCounts.preview_incomplete > 0
    ) {
      overallStatus = "preview_incomplete";
    } else {
      overallStatus = "blocked";
    }
    const warnings: string[] = [];
    if (beforeOffsetCount > 0 || afterLimitCount > 0) {
      warnings.push("records_paginated");
    }
    if (outputTruncatedCount > 0) warnings.push("output_truncated");
    if (!intra.allComplete && processedCount > 0) {
      warnings.push("intra_batch_dedupe_incomplete");
    }
    return {
      bibliographyPreviewVersion: BIBLIOGRAPHY_PREVIEW_VERSION,
      tool: "preview_bibliography_import",
      readOnly: true,
      executed: false,
      imported: false,
      executionAvailable: false,
      status: overallStatus,
      input: {
        formatRequested,
        format,
        encoding: decoded.encoding,
        encodingRequested: decoded.encodingRequested,
        bom: decoded.bom,
        byteLength: decoded.byteLength,
        charLength: decoded.charLength,
      },
      target: {
        libraryID:
          firstPreview && firstPreview.target
            ? firstPreview.target.libraryID
            : request.libraryID === undefined
              ? null
              : request.libraryID,
        writeGate: { enabled: writeEnabled },
      },
      writeGate: { enabled: writeEnabled },
      pagination: {
        offset: request.offset,
        limit: request.limit,
        processedCount,
        returnedCount: returned.length,
        omittedCount,
        beforeOffsetCount,
        afterLimitCount,
        outputTruncated: outputTruncatedCount > 0,
        outputTruncatedCount,
        truncated: returned.length < processedCount,
      },
      summary: {
        detectedRecordCount: processedCount,
        processedRecordCount: processedCount,
        returnedRecordCount: returned.length,
        omittedRecordCount: omittedCount,
        readyCount: statusCounts.preview_ready,
        incompleteCount: statusCounts.preview_incomplete,
        blockedCount: statusCounts.blocked,
        parseErrorCount: statusCounts.parse_error,
        needsReviewCount: statusCounts.needs_review,
        previewCount,
        libraryScanCount: stats.scanCount,
        searchCount: stats.searchCount,
        itemLoadCalls: stats.itemLoadCalls,
        candidateScannedCount: stats.candidateScannedCount,
        candidateLoadedCount: stats.candidateLoadedCount,
        dedupeMatchCount: stats.matchCount,
        intraBatchComplete: intra.allComplete,
        intraBatchExactPairCount: intra.exactPairs,
        intraBatchWeakPairCount: intra.weakPairs,
        intraBatchConflictPairCount: intra.conflictPairs,
        intraBatchCandidateRecordCount: intra.candidateRecordCount,
        recordCountsBalanced: statusSum === processedCount,
        countsConserved:
          returned.length + omittedCount === processedCount &&
          statusSum === processedCount,
      },
      records: returned,
      inputErrors: [],
      warnings,
    };
  } catch (error) {
    if (error instanceof FormatFailure) {
      const inputErrors: Json[] = [{ code: error.code }];
      if (error.detail && /^[a-z0-9_]+$/i.test(error.detail)) {
        inputErrors[0].detail = error.detail;
      }
      const detected = error.detectedCount || 0;
      return inputErrorResponse(
        request,
        decoded,
        formatRequested,
        format,
        inputErrors,
        detected,
        writeEnabled,
      );
    }
    if (error instanceof BibliographyPreviewError) throw error;
    throw new BibliographyPreviewError("preview_failed");
  }
}

/**
 * Internal full-batch parse entry point used by the protected batch import
 * service. It runs exactly the same parser/mapping/validation/dedupe pipeline
 * as previewBibliographyImport but returns every processed record without
 * pagination or output truncation. Top-level input failures are thrown as
 * sanitized BibliographyPreviewError codes. It performs no writes.
 */
export async function parseBibliographyImportFull(
  raw: unknown,
  options?: PreviewImportOptions,
): Promise<{
  request: BibliographyPreviewRequest;
  formatRequested: string;
  format: string;
  decoded: DecodedInput;
  records: Json[];
  intra: {
    allComplete: boolean;
    exactPairs: number;
    weakPairs: number;
    conflictPairs: number;
    candidateRecordCount: number;
  };
  stats: Json;
}> {
  const request = parseBibliographyPreviewRequest(raw);
  const formatRequested = request.format;
  const decoded = decodeInput(request);
  if (!decoded.ok) {
    throw new BibliographyPreviewError(decoded.code || "invalid_encoding");
  }
  const text = decoded.text.replace(/\r\n?/g, "\n");
  const lineIndex = buildLineIndex(text);
  const detection = detectInputFormat(text, request.format);
  if (!detection.ok) {
    const first = detection.inputErrors && detection.inputErrors[0];
    throw new BibliographyPreviewError(
      first && typeof first.code === "string" ? first.code : "format_error",
    );
  }
  const format = detection.format!;
  try {
    if (format === "csl-json") {
      if (checkJsonNesting(text) > MAX_BIBLIOGRAPHY_NESTING) {
        throw new FormatFailure("nesting_depth_exceeded");
      }
    } else {
      precheckRecordLimit(text, format);
    }
    let parsedRecords: RawParsedRecord[];
    if (format === "ris") {
      parsedRecords = parseRis(text, lineIndex);
    } else if (format === "bibtex") {
      parsedRecords = parseBibTeX(text, lineIndex);
    } else if (format === "csl-json") {
      parsedRecords = parseCslJson(text, lineIndex);
    } else {
      parsedRecords = parseReferenceList(text, lineIndex);
    }
    if (parsedRecords.length === 0) {
      throw new FormatFailure("no_records");
    }
    if (parsedRecords.length > MAX_BIBLIOGRAPHY_RECORDS) {
      throw new FormatFailure("record_limit_exceeded");
    }
    const indexed = createIndexedDedupeProvider();
    const runOptions: PreviewImportOptions = options || {
      dedupeProvider: indexed.provider,
    };
    const records: Json[] = [];
    const bases: (Json | null)[] = [];
    for (let i = 0; i < parsedRecords.length; i += 1) {
      const parsed = parsedRecords[i];
      const sourceIndex = i + 1;
      if (!parsed.parseOk) {
        records.push(buildParseErrorMessage(parsed, sourceIndex));
        bases.push(null);
        continue;
      }
      if (parsed.needsReview) {
        records.push(buildNeedsReviewRecord(parsed, sourceIndex));
        bases.push(null);
        continue;
      }
      const built = await buildMappedRecord(
        parsed,
        sourceIndex,
        request,
        runOptions,
      );
      records.push(built.record);
      bases.push(built.basis);
    }
    const intra = computeIntraBatch(records, bases);
    const stats = options ? {} : indexed.getStats();
    return {
      request,
      formatRequested,
      format,
      decoded,
      records,
      intra,
      stats,
    };
  } catch (error) {
    if (error instanceof FormatFailure) {
      throw new BibliographyPreviewError(error.code);
    }
    if (error instanceof BibliographyPreviewError) throw error;
    throw new BibliographyPreviewError("preview_failed");
  }
}
