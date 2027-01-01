/**
 * Read-only original-file readers for get_content.
 *
 * Supported formats: Markdown, plain text (TXT), local HTML snapshots and DOCX
 * packages. Everything here is read-only: files are opened through the native
 * byte reader, DOCX packages through Zotero's local ZIP reader, and no external
 * program, converter, macro, script, remote resource or extraction directory is
 * ever used. Markdown/TXT text is decoded from the bytes Zotero already stores,
 * HTML is converted with the repository's own bounded string converter, and the
 * DOCX body part is scanned with a namespace-checked, entity-safe XML scanner
 * that rejects DOCTYPE/ENTITY declarations outright.
 */

// HTML extraction is implemented here with a quote-aware scanner: no DOM, no
// parser and no resource loading is involved.

declare let Zotero: any;
declare let ztoolkit: ZToolkit;
declare let IOUtils: any;
declare let Components: any;

export type AttachmentSourceMode = "cache" | "original";
export const ATTACHMENT_SOURCE_MODE_VALUES: readonly AttachmentSourceMode[] = [
  "cache",
  "original",
];

export function resolveAttachmentSourceMode(
  value: unknown,
): AttachmentSourceMode | "invalid" {
  if (value === undefined) return "cache";
  if (typeof value === "string") {
    for (const mode of ATTACHMENT_SOURCE_MODE_VALUES) {
      if (value === mode) return mode;
    }
  }
  return "invalid";
}

export type OriginalFormat = "markdown" | "text" | "html" | "docx";
export type OriginalFormatSource = "mime" | "extension" | "content_probe";

export interface AttachmentBasics {
  key: string;
  contentType: string;
  filename: string;
  charset: string;
  filePath: string;
  isPdf: boolean;
  type: string;
  /** Native link mode, when readable: 0 imported file, 1 imported url. */
  linkMode?: number | null;
  /** Native isStoredFileAttachment()/isLinkedFileAttachment() verdicts. */
  isStored?: boolean | null;
  isLinked?: boolean | null;
  /** Attachment's own storage directory from Zotero, never a caller path. */
  storageDir?: string | null;
  /** Native isSymlink()/isDirectory() verdicts on the storage directory. */
  storageDirIsSymlink?: boolean | null;
  storageDirIsDirectory?: boolean | null;
  /** Native storage root (parent of the attachment's storage directory). */
  storageRoot?: string | null;
  storageRootIsSymlink?: boolean | null;
  storageRootIsDirectory?: boolean | null;
}

const STORAGE_GATE_REASONS = {
  notStorage: "original_not_storage_attachment",
  outside: "original_path_outside_storage",
  notRegular: "original_not_regular_file",
} as const;

function normalizePath(path: string | null | undefined): string | null {
  if (typeof path !== "string" || path.length === 0) return null;
  let value = path.replace(/\//g, "\\");
  // Keep the root separator of a drive or UNC path while trimming redundant
  // trailing separators from ordinary paths.
  if (/^[A-Za-z]:$/.test(value)) value += "\\";
  while (value.length > 1 && value.endsWith("\\") && !/^[A-Za-z]:\\$/.test(value) && !/^\\+$/.test(value)) {
    value = value.slice(0, -1);
  }
  return value || null;
}

function isWindowsStylePath(path: string): boolean {
  return /^[A-Za-z]:/.test(path) || path.startsWith("\\\\");
}

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (!na || !nb) return false;
  // Windows paths are case-insensitive; other filesystems stay exact. This is
  // only one check beside the native directory/root predicates and stat types.
  if (isWindowsStylePath(na) && isWindowsStylePath(nb)) {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

function parentDirOf(path: string | null | undefined): string | null {
  const normalized = normalizePath(path);
  if (!normalized) return null;
  const index = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (index < 0) return null;
  if (index === 0) return normalized.slice(0, 1);
  const parent = normalized.slice(0, index);
  if (/^[A-Za-z]:$/.test(parent)) {
    return parent + normalized[index];
  }
  return parent;
}

/**
 * The read gate for original files. It is deliberately independent of whether
 * coverage is reported: an attachment whose bytes must not be read is refused
 * before any stat, byte read or ZIP open. The directory must be the attachment's
 * own storage directory reported by Zotero - never a hardcoded drive, a string
 * prefix, an extension or a size.
 */
export function storageGate(
  basics: AttachmentBasics,
): { ok: true } | { ok: false; reason: string } {
  if (basics.isStored === false || basics.isLinked === true) {
    return { ok: false, reason: STORAGE_GATE_REASONS.notStorage };
  }
  if (typeof basics.linkMode === "number" && basics.linkMode !== 0 && basics.linkMode !== 1) {
    return { ok: false, reason: STORAGE_GATE_REASONS.notStorage };
  }
  // The directory and its storage root must be confirmed not to be links or
  // reparse points by the real runtime. Unknown/missing native predicates are
  // treated as unconfirmed and rejected conservatively.
  if (basics.storageDirIsSymlink !== false || basics.storageDirIsDirectory !== true) {
    return { ok: false, reason: STORAGE_GATE_REASONS.outside };
  }
  if (basics.storageRootIsSymlink !== false || basics.storageRootIsDirectory !== true) {
    return { ok: false, reason: STORAGE_GATE_REASONS.outside };
  }
  const storageDir = normalizePath(basics.storageDir);
  const fileDir = parentDirOf(basics.filePath || "");
  if (!storageDir || !fileDir || !samePath(fileDir, storageDir)) {
    return { ok: false, reason: STORAGE_GATE_REASONS.outside };
  }
  // The native storage directory must be a direct child of the verified
  // storage root returned by the runtime for this attachment.
  if (!samePath(parentDirOf(basics.storageDir), basics.storageRoot)) {
    return { ok: false, reason: STORAGE_GATE_REASONS.outside };
  }
  return { ok: true };
}

export interface OriginalReadResult {
  status: "ok" | "empty" | "missing_file" | "read_error" | "skipped";
  statusReason?: string;
  source: "original_file" | "html_file" | "docx_body" | "none";
  extractionMethod: string;
  text: string;
  format: OriginalFormat | null;
  formatSource: OriginalFormatSource | null;
  scope: "full_file" | "body_only" | "unsupported" | "none";
  uncoveredParts: string[];
  lineEndings?: "lf" | "crlf" | "cr" | "mixed" | "none";
  error?: string;
}

/** Bounded resource limits for original reads. */
export const ORIGINAL_LIMITS = {
  maxFileBytes: 32 * 1024 * 1024,
  maxTextUnits: 8 * 1024 * 1024,
  maxDocxEntryBytes: 16 * 1024 * 1024,
  maxXmlNodes: 400_000,
  maxXmlDepth: 64,
  probeBytes: 4096,
} as const;

const WPML_NS =
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const DOCX_BODY_ENTRY = "word/document.xml";
const DOCX_UNCOVERED_ORDER = [
  "headers",
  "footers",
  "footnotes",
  "endnotes",
  "comments",
  "textboxes",
] as const;

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  deg: "\u00b0",
  plusmn: "\u00b1",
  frac12: "\u00bd",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bull: "\u2022",
  middot: "\u00b7",
  eacute: "\u00e9",
  agrave: "\u00e0",
  uuml: "\u00fc",
  szlig: "\u00df",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (value, body) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return value;
      try {
        return String.fromCodePoint(code);
      } catch {
        return value;
      }
    }
    const named = NAMED_ENTITIES[body];
    return named === undefined ? value : named;
  });
}

function extensionOf(basics: AttachmentBasics): string {
  const names = [basics.filename, basics.filePath];
  for (const name of names) {
    if (!name) continue;
    const dot = String(name).lastIndexOf(".");
    if (dot < 0) continue;
    const suffix = String(name).slice(dot).toLowerCase();
    if (suffix.length > 1 && suffix.length <= 6) return suffix;
  }
  return "";
}

function mimeFormat(contentType: string): OriginalFormat | null {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("wordprocessingml")) return "docx";
  if (ct === "text/html" || ct === "application/xhtml+xml") return "html";
  if (ct.includes("text/markdown") || ct.includes("text/x-markdown")) {
    return "markdown";
  }
  if (ct === "text/plain") return "text";
  return null;
}

function isOtherOfficeContainer(contentType: string, ext: string): boolean {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("spreadsheetml") || ct.includes("presentationml")) return true;
  if (ct.includes("vnd.ms-excel") || ct.includes("vnd.ms-powerpoint")) {
    return true;
  }
  if (ct === "application/msword" || ct === "application/vnd.oasis.opendocument.text") {
    return true;
  }
  return [".xlsx", ".pptx", ".doc", ".odt", ".xls", ".ppt"].includes(ext);
}

/**
 * Cheap, IO-free format plan from MIME and extension only. Used by the caller
 * to decide which include flag governs a source before any file is read.
 */
export function planOriginalFormat(
  basics: AttachmentBasics,
): { format: OriginalFormat; source: "mime" | "extension" } | null {
  const byMime = mimeFormat(basics.contentType);
  if (byMime) return { format: byMime, source: "mime" };
  const ext = extensionOf(basics);
  if (ext === ".md" || ext === ".markdown") {
    return { format: "markdown", source: "extension" };
  }
  if (ext === ".html" || ext === ".htm" || ext === ".xhtml") {
    return { format: "html", source: "extension" };
  }
  if (ext === ".txt") return { format: "text", source: "extension" };
  if (ext === ".docx") return { format: "docx", source: "extension" };
  return null;
}

export function isOriginalCapableAttachment(basics: AttachmentBasics): boolean {
  if (basics.isPdf) return false;
  const ct = (basics.contentType || "").toLowerCase();
  if (ct.includes("pdf") || ct.includes("epub")) return false;
  return planOriginalFormat(basics) !== null;
}

interface ByteProbe {
  zip: boolean;
  ole: boolean;
  pdf: boolean;
  nul: boolean;
  utf16Bom: boolean;
}

function probeBytes(bytes: Uint8Array): ByteProbe {
  const head = bytes.slice(0, ORIGINAL_LIMITS.probeBytes);
  const startsWith = (magic: number[]) =>
    head.length >= magic.length && magic.every((b, i) => head[i] === b);
  const utf16Bom =
    (head[0] === 0xff && head[1] === 0xfe) ||
    (head[0] === 0xfe && head[1] === 0xff);
  let nul = false;
  const from = (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) || utf16Bom ? 2 : 0;
  for (let i = from; i < head.length; i++) {
    if (head[i] === 0x00) {
      nul = true;
      break;
    }
  }
  return {
    zip: startsWith(ZIP_MAGIC),
    ole: startsWith(OLE_MAGIC),
    pdf: startsWith(PDF_MAGIC),
    nul: nul && !utf16Bom,
    utf16Bom,
  };
}

type FormatResolution =
  | { kind: "format"; format: OriginalFormat; source: OriginalFormatSource }
  | { kind: "unsupported"; reason: string }
  | { kind: "conflict"; reason: string };

function resolveOriginalFormat(
  basics: AttachmentBasics,
  probe: ByteProbe,
): FormatResolution {
  const plan = planOriginalFormat(basics);
  const ext = extensionOf(basics);
  if (isOtherOfficeContainer(basics.contentType, ext)) {
    return { kind: "unsupported", reason: "other_office_format" };
  }
  if (plan && plan.format === "docx") {
    // The package reader itself reports encrypted or unreadable containers.
    return { kind: "format", format: "docx", source: plan.source };
  }
  if (probe.pdf) {
    return { kind: "conflict", reason: "format_mismatch" };
  }
  if (plan && (probe.zip || probe.ole)) {
    // A binary container must never be read as text.
    return { kind: "conflict", reason: "format_mismatch" };
  }
  if (plan && plan.format !== "text" && probe.nul) {
    return { kind: "conflict", reason: "binary_content" };
  }
  if (plan) {
    if (plan.format === "text" && probe.nul) {
      return { kind: "conflict", reason: "binary_content" };
    }
    return { kind: "format", format: plan.format, source: plan.source };
  }
  if (probe.zip) {
    // A package without MIME or extension evidence is treated as DOCX; the
    // reader reports a stable state when the body part is missing.
    return { kind: "format", format: "docx", source: "content_probe" };
  }
  if (probe.ole || probe.pdf) {
    return { kind: "unsupported", reason: "unsupported_content_type" };
  }
  if (!probe.nul) {
    return { kind: "format", format: "text", source: "content_probe" };
  }
  return { kind: "unsupported", reason: "unsupported_content_type" };
}

function lineEndingsOf(text: string): "lf" | "crlf" | "cr" | "mixed" | "none" {
  const crlf = (text.match(/\r\n/g) || []).length;
  const loneCr = (text.replace(/\r\n/g, "").match(/\r/g) || []).length;
  const lf = (text.replace(/\r\n/g, "").match(/\n/g) || []).length;
  if (crlf === 0 && loneCr === 0 && lf === 0) return "none";
  if (crlf > 0 && loneCr === 0 && lf === 0) return "crlf";
  if (lf > 0 && loneCr === 0 && crlf === 0) return "lf";
  if (loneCr > 0 && lf === 0 && crlf === 0) return "cr";
  return "mixed";
}

function isNotFoundStatError(error: any): boolean {
  const name = error?.name || "";
  const code = error?.code || "";
  return name === "NotFoundError" || code === "ENOENT" || /not found|no such file/i.test(String(error ?? ""));
}

async function statFileEntry(
  path: string,
): Promise<{ status: "ok"; info: any } | { status: "missing" | "failed" }> {
  if (typeof IOUtils === "undefined" || typeof IOUtils.stat !== "function") {
    return { status: "failed" };
  }
  try {
    const info = await IOUtils.stat(path);
    if (!info || typeof info !== "object") return { status: "failed" };
    return { status: "ok", info };
  } catch (error) {
    return { status: isNotFoundStatError(error) ? "missing" : "failed" };
  }
}

function statEntryLooksLikeLink(info: any): boolean {
  return (
    info?.isSymlink === true ||
    info?.isSymbolicLink === true ||
    info?.isReparsePoint === true
  );
}

async function statDirectoryIsReal(
  path: string | null | undefined,
): Promise<boolean> {
  if (!path || typeof IOUtils === "undefined" || typeof IOUtils.stat !== "function") {
    return false;
  }
  try {
    const info = await IOUtils.stat(path);
    if (!info || info.type !== "directory") return false;
    if (statEntryLooksLikeLink(info)) return false;
    return true;
  } catch {
    return false;
  }
}

async function readBytes(path: string): Promise<Uint8Array | null> {
  if (typeof IOUtils === "undefined" || typeof IOUtils.read !== "function") {
    return null;
  }
  try {
    const bytes = await IOUtils.read(path);
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  } catch {
    return null;
  }
}

function bomLabel(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf-8";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

function normalizeCharset(charset: string): string | null {
  const value = (charset || "").trim().toLowerCase();
  if (!value) return null;
  if (value === "utf8" || value === "utf-8" || value === "unicode-1-1-utf-8") {
    return "utf-8";
  }
  return value;
}

function isUtfVariant(label: string): boolean {
  return label === "utf-8" || label === "utf-16le" || label === "utf-16be" || label === "utf-16";
}

function utf8Valid(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b <= 0x7f) { i++; continue; }
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc2 ? 2 : 0;
    if (need === 0) return false;
    if (i + need > bytes.length) return false;
    for (let k = 1; k < need; k++) {
      const c = bytes[i + k];
      if (c < 0x80 || c > 0xbf) return false;
    }
    if (need === 3) {
      const c = bytes[i + 1];
      if ((b === 0xe0 && c < 0xa0) || (b === 0xed && c > 0x9f)) return false;
    }
    if (need === 4) {
      const c = bytes[i + 1];
      if ((b === 0xf0 && c < 0x90) || (b === 0xf4 && c > 0x8f) || b > 0xf4) return false;
    }
    i += need;
  }
  return true;
}

function utf16Valid(bytes: Uint8Array, littleEndian: boolean): boolean {
  const unit = (i: number) => (littleEndian ? bytes[i] + (bytes[i + 1] << 8) : (bytes[i] << 8) + bytes[i + 1]);
  let start = bytes.length >= 2 && ((littleEndian && bytes[0] === 0xff && bytes[1] === 0xfe) || (!littleEndian && bytes[0] === 0xfe && bytes[1] === 0xff)) ? 2 : 0;
  if ((bytes.length - start) % 2 !== 0) return false;
  for (let i = start; i + 1 < bytes.length; i += 2) {
    const value = unit(i);
    if (value >= 0xd800 && value <= 0xdbff) {
      if (i + 3 >= bytes.length) return false;
      const next = unit(i + 2);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 2;
    } else if (value >= 0xdc00 && value <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Decode the stored bytes strictly. Validity is decided on the bytes (never on
 * replacement characters produced by a lossy decoder), so a file that legitimately
 * contains U+FFFD stays readable while invalid byte sequences fail. Legacy
 * charsets require a fatal decoder: when none is available the read is refused as
 * unverifiable instead of claiming success.
 */
async function decodeText(
  path: string,
  bytes: Uint8Array,
  declaredCharset: string,
): Promise<{ ok: true; text: string; label: string } | { ok: false; reason: string }> {
  const bom = bomLabel(bytes);
  const label = bom ?? normalizeCharset(declaredCharset) ?? "utf-8";
  const utf8 = label === "utf-8";
  const utf16le = label === "utf-16le" || label === "utf-16";
  const utf16be = label === "utf-16be";
  const utfVariant = utf8 || utf16le || utf16be;
  if (utf8 && !utf8Valid(bytes)) return { ok: false, reason: "decode_failed" };
  if (utf16le && !utf16Valid(bytes, true)) return { ok: false, reason: "decode_failed" };
  if (utf16be && !utf16Valid(bytes, false)) return { ok: false, reason: "decode_failed" };
  const decoder: any = (globalThis as any).TextDecoder;
  if (typeof decoder === "function") {
    try {
      const text = new decoder(label, { fatal: true }).decode(bytes);
      return { ok: true, text, label };
    } catch (error) {
      // An unsupported label also lands here; the native converter path below
      // only runs for labels the platform decoder cannot handle at all.
      const unsupported = error instanceof TypeError;
      if (!unsupported || !utfVariant) {
        if (!unsupported) return { ok: false, reason: "decode_failed" };
      }
    }
  }
  if (!utfVariant) {
    // Without a fatal decoder a legacy charset cannot be verified.
    return { ok: false, reason: typeof decoder === "function" ? "decode_failed" : "decode_unverified" };
  }
  if (typeof Zotero?.File?.getContentsAsync === "function") {
    try {
      const value = await Zotero.File.getContentsAsync(path, label);
      if (typeof value === "string") return { ok: true, text: value, label };
    } catch {
      return { ok: false, reason: "decode_failed" };
    }
  }
  return { ok: false, reason: "decode_failed" };
}

interface NativeZip {
  names(): string[];
  hasEntry(name: string): boolean;
  entrySize(name: string): number | null;
  readEntryText(name: string): string | null;
  close(): void;
}

function openNativeZip(path: string): NativeZip | null {
  const classes = (Components as any)?.classes;
  const interfaces = (Components as any)?.interfaces;
  if (!classes || !interfaces) return null;
  let reader: any;
  try {
    const file = classes["@mozilla.org/file/local;1"].createInstance(
      interfaces.nsIFile,
    );
    file.initWithPath(path);
    reader = classes["@mozilla.org/libjar/zip-reader;1"].createInstance(
      interfaces.nsIZipReader,
    );
    reader.open(file);
  } catch {
    return null;
  }
  return {
    names(): string[] {
      const result: string[] = [];
      try {
        const enumerator = reader.findEntries("*");
        let guard = 0;
        while (enumerator.hasMore() && guard < 10_000) {
          result.push(String(enumerator.getNext()));
          guard++;
        }
      } catch {
        return result;
      }
      return result;
    },
    hasEntry(name: string): boolean {
      try {
        return reader.hasEntry(name) === true;
      } catch {
        return false;
      }
    },
    entrySize(name: string): number | null {
      try {
        const entry = reader.getEntry(name);
        const size = entry?.realSize;
        return typeof size === "number" && Number.isFinite(size) ? size : null;
      } catch {
        return null;
      }
    },
    readEntryText(name: string): string | null {
      try {
        const stream = reader.getInputStream(name);
        const converter = classes[
          "@mozilla.org/intl/converter-input-stream;1"
        ].createInstance(interfaces.nsIConverterInputStream);
        const replacement =
          interfaces.nsIConverterInputStream.DEFAULT_REPLACEMENT_CHARACTER;
        converter.init(stream, "UTF-8", 8192, replacement);
        let contents = "";
        const chunk: any = {};
        let guard = 0;
        while (converter.readString(8192, chunk) !== 0 && guard < 200_000) {
          contents += chunk.value;
          guard++;
        }
        converter.close();
        return contents;
      } catch {
        return null;
      }
    },
    close(): void {
      try {
        reader.close();
      } catch {
        /* closing is best effort */
      }
    },
  };
}

// --- namespace-aware, entity-safe XML scanning ------------------------------
interface XmlElement {
  kind: "element";
  ns: string;
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

interface XmlText {
  kind: "text";
  text: string;
}

type XmlNode = XmlElement | XmlText;

interface XmlScanResult {
  root: XmlElement | null;
  reason?: string;
}

const XML_ENTITY_PATTERN = /&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g;
const XML_FORBIDDEN_PATTERN = /<!\s*(DOCTYPE|ENTITY)/i;

/**
 * Bounded, namespace-checked XML scan for the DOCX body part. DOCTYPE and
 * ENTITY declarations are rejected before parsing, so no external entity, DTD
 * or relationship can ever be resolved; text and attribute references are
 * expanded with a local, closed table.
 */
export function scanXml(xml: string): XmlScanResult {
  if (XML_FORBIDDEN_PATTERN.test(xml)) {
    return { root: null, reason: "docx_unsafe_doctype" };
  }
  let pos = 0;
  let nodes = 0;
  const rootStack: Array<{ element: XmlElement; nsStack: Map<string, string> }> = [];
  let root: XmlElement | null = null;
  let nsStack = new Map<string, string>();

  const fail = (): XmlScanResult => ({ root: null, reason: "docx_invalid_xml" });
  const pushText = (text: string) => {
    if (!text) return;
    const parent = rootStack[rootStack.length - 1]?.element;
    nodes++;
    if (nodes > ORIGINAL_LIMITS.maxXmlNodes) throw new Error("limit");
    if (parent) parent.children.push({ kind: "text", text });
  };

  try {
    while (pos < xml.length) {
      const lt = xml.indexOf("<", pos);
      if (lt < 0) {
        pushText(decodeXmlText(xml.slice(pos)));
        break;
      }
      if (lt > pos) pushText(decodeXmlText(xml.slice(pos, lt)));
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4);
        if (end < 0) return fail();
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<?", lt)) {
        const end = xml.indexOf("?>", lt + 2);
        if (end < 0) return fail();
        pos = end + 2;
        continue;
      }
      if (xml.startsWith("<![CDATA[", lt)) {
        const end = xml.indexOf("]]>", lt + 9);
        if (end < 0) return fail();
        pushText(xml.slice(lt + 9, end));
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<!", lt)) {
        // Any other declaration (DOCTYPE/ENTITY) was already rejected above.
        const end = xml.indexOf(">", lt);
        if (end < 0) return fail();
        pos = end + 1;
        continue;
      }
      if (xml.startsWith("</", lt)) {
        const end = xml.indexOf(">", lt);
        if (end < 0) return fail();
        const name = xml.slice(lt + 2, end).trim();
        const frame = rootStack.pop();
        if (!frame || frame.element.name !== name) return fail();
        nsStack = frame.nsStack;
        pos = end + 1;
        continue;
      }
      const end = xml.indexOf(">", lt);
      if (end < 0) return fail();
      const raw = xml.slice(lt + 1, end);
      const selfClosing = raw.endsWith("/");
      const body = selfClosing ? raw.slice(0, -1) : raw;
      const nameMatch = body.match(/^([A-Za-z_][\w:.-]*)/);
      if (!nameMatch) return fail();
      const qname = nameMatch[1];
      const attrText = body.slice(nameMatch[0].length);
      const attrs: Record<string, string> = {};
      const attrPattern = /([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
      let match: RegExpExecArray | null;
      while ((match = attrPattern.exec(attrText)) !== null) {
        attrs[match[1]] = decodeXmlText(match[3] ?? match[4] ?? "");
      }
      const declarations = new Map<string, string>();
      for (const [key, value] of Object.entries(attrs)) {
        if (key === "xmlns") declarations.set("", value);
        else if (key.startsWith("xmlns:")) declarations.set(key.slice(6), value);
      }
      const nextNs = nsStack;
      nsStack = new Map(declarations);
      for (const [prefix, uri] of nextNs) {
        if (!nsStack.has(prefix)) nsStack.set(prefix, uri);
      }
      const prefix = qname.includes(":") ? qname.slice(0, qname.indexOf(":")) : "";
      const ns = nsStack.get(prefix) ?? "";
      const localName = qname.includes(":" ) ? qname.slice(qname.indexOf(":") + 1) : qname;
      nodes++;
      if (nodes > ORIGINAL_LIMITS.maxXmlNodes) return fail();
      const element: XmlElement = { kind: "element", ns, name: qname, attrs, children: [] };
      const parent = rootStack[rootStack.length - 1]?.element;
      if (parent) parent.children.push(element);
      else if (root === null) root = element;
      else return { root: null, reason: "docx_multiple_roots" };
      if (!selfClosing) {
        if (rootStack.length + 1 > ORIGINAL_LIMITS.maxXmlDepth) return fail();
        // Remember the parent's in-scope map so local declarations cannot leak
        // to following siblings after the element closes.
        rootStack.push({ element, nsStack: nextNs });
      } else {
        // A self-closing element's local declarations go out of scope with it.
        nsStack = nextNs;
      }
      pos = end + 1;
    }
    if (rootStack.length !== 0) return fail();
  } catch {
    return fail();
  }
  return { root };
}

function decodeXmlText(text: string): string {
  return text.replace(XML_ENTITY_PATTERN, (value, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return value;
      try {
        return String.fromCodePoint(code);
      } catch {
        return value;
      }
    }
    const named = NAMED_ENTITIES[body];
    return named === undefined ? value : named;
  });
}

function elementsOf(node: XmlNode): XmlElement[] {
  return node.kind === "element" ? node.children.filter((child): child is XmlElement => child.kind === "element") : [];
}

function isWpml(element: XmlElement, name: string): boolean {
  return element.ns === WPML_NS && element.name.split(":").pop() === name;
}

function paragraphText(element: XmlElement): string {
  let text = "";
  const walk = (node: XmlNode) => {
    if (node.kind === "text") return;
    if (isWpml(node, "t")) {
      text += node.children
        .filter((child) => child.kind === "text")
        .map((child) => (child as XmlText).text)
        .join("");
      return;
    }
    if (isWpml(node, "tab")) {
      text += "\t";
      return;
    }
    if (isWpml(node, "br") || isWpml(node, "cr")) {
      text += "\n";
      return;
    }
    if (
      isWpml(node, "instrText") ||
      isWpml(node, "delText") ||
      isWpml(node, "fldChar") ||
      isWpml(node, "txbxContent") ||
      isWpml(node, "drawing") ||
      isWpml(node, "pict") ||
      isWpml(node, "object")
    ) {
      return;
    }
    for (const child of node.children) walk(child);
  };
  for (const child of element.children) walk(child);
  return text;
}

function cellText(cell: XmlElement): string {
  const blocks: string[] = [];
  for (const child of elementsOf(cell)) {
    if (isWpml(child, "p")) blocks.push(paragraphText(child));
    else if (isWpml(child, "tbl")) blocks.push(tableText(child));
  }
  return blocks.join("\n");
}

function tableText(table: XmlElement): string {
  const rows: string[] = [];
  for (const row of elementsOf(table)) {
    if (!isWpml(row, "tr")) continue;
    const cells: string[] = [];
    for (const cell of elementsOf(row)) {
      if (!isWpml(cell, "tc")) continue;
      cells.push(cellText(cell));
    }
    rows.push(cells.join("\t"));
  }
  return rows.join("\n");
}

const BODY_SKIP_ELEMENTS = new Set([
  "sectPr",
  "bookmarkStart",
  "bookmarkEnd",
  "proofErr",
  "permStart",
  "permEnd",
]);

function subtreeHasContent(element: XmlElement): boolean {
  if (isWpml(element, "t") || isWpml(element, "tbl")) return true;
  return elementsOf(element).some((child) => subtreeHasContent(child));
}

function collectBlocks(
  element: XmlElement,
  lines: string[],
  state: { unclassified: boolean },
  depth: number,
): void {
  if (depth > ORIGINAL_LIMITS.maxXmlDepth) {
    state.unclassified = true;
    return;
  }
  for (const child of elementsOf(element)) {
    const name = child.name.split(":").pop() ?? child.name;
    if (isWpml(child, "p")) {
      lines.push(paragraphText(child));
      continue;
    }
    if (isWpml(child, "tbl")) {
      lines.push(tableText(child));
      continue;
    }
    if (isWpml(child, "txbxContent")) {
      if (subtreeHasContent(child)) state.unclassified = state.unclassified;
      continue;
    }
    // Property bags and structural markers hold no body text.
    if (BODY_SKIP_ELEMENTS.has(name) || /Pr$/.test(name)) {
      if (subtreeHasContent(child)) state.unclassified = true;
      continue;
    }
    // Content controls (w:sdt), custom XML wrappers and tracked-change
    // containers are followed so their paragraphs and tables keep document order.
    collectBlocks(child, lines, state, depth + 1);
  }
}

export function extractDocxBody(root: XmlElement): {
  text: string;
  uncovered: string[];
  bodyFound: boolean;
} {
  const body = (function find(node: XmlElement): XmlElement | null {
    if (isWpml(node, "body")) return node;
    for (const child of elementsOf(node)) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  })(root);
  const uncovered: string[] = [];
  const hasTextbox = (function scan(node: XmlElement): boolean {
    if (isWpml(node, "txbxContent")) return true;
    return elementsOf(node).some(scan);
  })(root);
  if (hasTextbox) uncovered.push("textboxes");
  if (!body) return { text: "", uncovered, bodyFound: false };
  const lines: string[] = [];
  const state = { unclassified: false };
  collectBlocks(body, lines, state, 0);
  if (state.unclassified) uncovered.push("unclassified_blocks");
  const ordered: string[] = [];
  for (const part of DOCX_UNCOVERED_ORDER) {
    if (uncovered.includes(part)) ordered.push(part);
  }
  for (const part of uncovered) {
    if (!(DOCX_UNCOVERED_ORDER as readonly string[]).includes(part) && !ordered.includes(part)) {
      ordered.push(part);
    }
  }
  return { text: lines.join("\n"), uncovered: ordered, bodyFound: true };
}

function docxUncoveredFromEntries(names: string[]): string[] {
  const parts = new Set<string>();
  for (const name of names) {
    const lower = name.toLowerCase();
    if (/^word\/header\d*\.xml/.test(lower)) parts.add("headers");
    else if (/^word\/footer\d*\.xml/.test(lower)) parts.add("footers");
    else if (lower === "word/footnotes.xml") parts.add("footnotes");
    else if (lower === "word/endnotes.xml") parts.add("endnotes");
    else if (lower === "word/comments.xml") parts.add("comments");
  }
  return DOCX_UNCOVERED_ORDER.filter((part) => parts.has(part));
}

// --- readers ----------------------------------------------------------------
function result(partial: Partial<OriginalReadResult>): OriginalReadResult {
  return {
    status: "read_error",
    source: "none",
    extractionMethod: "original_read_error",
    text: "",
    format: null,
    formatSource: null,
    scope: "none",
    uncoveredParts: [],
    ...partial,
  };
}

const HTML_BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "li", "ul", "ol", "dd", "dt", "dl",
  "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "thead", "tbody", "tfoot",
  "blockquote", "pre", "header", "footer", "nav", "aside", "figure", "figcaption",
]);
const HTML_CELL_TAGS = new Set(["td", "th"]);

function findTagEnd(lower: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < lower.length; i++) {
    const ch = lower[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

/** Remove a non-content section (script/style/noscript/head) quote-aware. */
function stripHtmlSection(html: string, tag: string): string {
  const lower = html.toLowerCase();
  let out = "";
  let pos = 0;
  while (pos < html.length) {
    const open = lower.indexOf("<" + tag, pos);
    if (open < 0) {
      out += html.slice(pos);
      break;
    }
    const openEnd = findTagEnd(lower, open + 1 + tag.length);
    if (openEnd < 0) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, open);
    const close = lower.indexOf("</" + tag, openEnd);
    if (close < 0) break;
    const closeEnd = findTagEnd(lower, close + 2 + tag.length);
    if (closeEnd < 0) break;
    out += " ";
    pos = closeEnd + 1;
  }
  return out;
}

/**
 * Extract the body text of a local HTML snapshot without a DOM.
 *
 * The scanner is quote-aware (a ">" inside an attribute cannot end a tag), it
 * never treats a literal "<" followed by a non-tag character as markup (so
 * comparison expressions survive), it drops head/script/style/noscript and
 * comments, keeps block boundaries as newlines and table cells as tabs, and
 * decodes entities exactly once. No script runs and no external request is
 * possible: the whole pipeline is bounded string work.
 */
export function htmlToBodyText(html: string): string {
  if (!html) return "";
  let text = html;
  for (const tag of ["script", "style", "noscript", "head"]) {
    text = stripHtmlSection(text, tag);
  }
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text
    .replace(/<!\[CDATA\[/g, "\u0003")
    .replace(/\]\]>/g, "\u0003");
  const parts: string[] = [];
  const lower = text.toLowerCase();
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) {
      parts.push(text.slice(pos));
      break;
    }
    parts.push(text.slice(pos, lt));
    const next = text[lt + 1] ?? "";
    if (!(/[A-Za-z]/.test(next) || next === "/" || next === "!" || next === "?")) {
      parts.push("<");
      pos = lt + 1;
      continue;
    }
    const end = findTagEnd(lower, lt + 1);
    if (end < 0) break;
    const inner = lower.slice(lt + 1, end);
    const closing = inner.startsWith("/");
    const tagName = (inner.replace(/^\//, "").match(/^([a-z][a-z0-9]*)/) || [])[1] ?? "";
    if (tagName === "br") {
      parts.push("\u0002");
    } else if (closing && HTML_CELL_TAGS.has(tagName)) {
      parts.push("\u0001");
    } else if (closing && HTML_BLOCK_TAGS.has(tagName)) {
      parts.push("\u0002");
    }
    pos = end + 1;
  }
  const raw = decodeEntities(parts.join("").split("\u0003").join(" "));
  return raw
    .split("\u0002")
    .map((row) => row.replace(/[ ]+/g, " ").replace(/^[\s]+|[\s]+$/g, "").replace(/\u0001{2,}/g, "\u0001"))
    .filter((row) => row.length > 0)
    .join("\n")
    .replace(/\u0001/g, "\t")
    .trim();
}

async function readDocx(
  basics: AttachmentBasics,
  probe: ByteProbe,
  source: OriginalFormatSource,
): Promise<OriginalReadResult> {
  if (probe.ole) {
    return result({
      statusReason: "docx_encrypted_container",
      format: "docx",
      formatSource: source,
    });
  }
  if (!probe.zip) {
    return result({ statusReason: "docx_unreadable_zip", format: "docx", formatSource: source });
  }
  const zip = openNativeZip(basics.filePath);
  if (!zip) {
    return result({ statusReason: "docx_unreadable_zip", format: "docx", formatSource: source });
  }
  try {
    if (!zip.hasEntry(DOCX_BODY_ENTRY)) {
      return result({ statusReason: "docx_missing_body", format: "docx", formatSource: source });
    }
    const size = zip.entrySize(DOCX_BODY_ENTRY);
    if (size === null || size > ORIGINAL_LIMITS.maxDocxEntryBytes) {
      return result({ statusReason: "docx_size_limit", format: "docx", formatSource: source });
    }
    const xml = zip.readEntryText(DOCX_BODY_ENTRY);
    if (xml === null) {
      return result({ statusReason: "docx_unreadable_zip", format: "docx", formatSource: source });
    }
    const scanned = scanXml(xml);
    if (!scanned.root) {
      return result({
        statusReason: scanned.reason ?? "docx_invalid_xml",
        format: "docx",
        formatSource: source,
      });
    }
    const extracted = extractDocxBody(scanned.root);
    if (!extracted.bodyFound) {
      return result({ statusReason: "docx_missing_body", format: "docx", formatSource: source });
    }
    const zipParts = docxUncoveredFromEntries(zip.names());
    const uncovered: string[] = [];
    for (const part of DOCX_UNCOVERED_ORDER) {
      if (zipParts.includes(part) || extracted.uncovered.includes(part)) {
        uncovered.push(part);
      }
    }
    for (const part of extracted.uncovered) {
      if (!(DOCX_UNCOVERED_ORDER as readonly string[]).includes(part) && !uncovered.includes(part)) {
        uncovered.push(part);
      }
    }
    if (extracted.text.trim().length === 0) {
      return result({
        status: "empty",
        statusReason: "docx_empty_body",
        format: "docx",
        formatSource: source,
        scope: "body_only",
        uncoveredParts: uncovered,
      });
    }
    if (extracted.text.length > ORIGINAL_LIMITS.maxTextUnits) {
      return result({ statusReason: "text_too_large", format: "docx", formatSource: source });
    }
    return result({
      status: "ok",
      source: "docx_body",
      extractionMethod: "docx_document_xml",
      text: extracted.text,
      format: "docx",
      formatSource: source,
      scope: "body_only",
      uncoveredParts: uncovered,
    });
  } finally {
    zip.close();
  }
}

/**
 * Read one attachment from its local original file (Markdown/TXT/HTML/DOCX).
 * Never accepts caller-supplied paths or URLs: only the attachment's own stored
 * file path is used, and only when the file already exists inside the library.
 */
export async function readOriginalAttachment(
  basics: AttachmentBasics,
): Promise<OriginalReadResult> {
  // A missing path is the ordinary "file not available" state, not a boundary
  // refusal, and never touches the filesystem.
  if (!basics.filePath) {
    return result({ status: "missing_file", statusReason: "no_file_path" });
  }
  // Identity and file boundary first: assets that are not the attachment's own
  // verified storage file are refused before any stat, byte read or ZIP open.
  const gate = storageGate(basics);
  if (!gate.ok) {
    return result({ status: "skipped", statusReason: gate.reason });
  }
  const fileStat = await statFileEntry(basics.filePath);
  if (fileStat.status === "missing") {
    return result({ status: "missing_file", statusReason: "file_not_found" });
  }
  if (fileStat.status !== "ok") {
    return result({ statusReason: "file_read_failed" });
  }
  const info = fileStat.info;
  // The file itself must be a confirmed regular file: a missing/unknown type
  // or any link/reparse point is refused before reading any bytes.
  if (
    info.type !== "regular" ||
    statEntryLooksLikeLink(info)
  ) {
    return result({ status: "skipped", statusReason: STORAGE_GATE_REASONS.notRegular });
  }
  const size = info.size;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
    return result({ statusReason: "file_read_failed" });
  }
  if (size > ORIGINAL_LIMITS.maxFileBytes) {
    return result({ statusReason: "file_too_large" });
  }
  // Verify the real storage directory and its storage root on disk as well as
  // through their native predicates: both must be real directories, never
  // symlinks or reparse points. Unconfirmed states are refused.
  const dirOk =
    (await statDirectoryIsReal(basics.storageDir)) &&
    (await statDirectoryIsReal(basics.storageRoot));
  if (!dirOk) {
    return result({ status: "skipped", statusReason: STORAGE_GATE_REASONS.outside });
  }
  const bytes = await readBytes(basics.filePath);
  if (bytes === null) {
    return result({ statusReason: "file_read_failed" });
  }
  const probe = probeBytes(bytes);
  const resolved = resolveOriginalFormat(basics, probe);
  if (resolved.kind === "conflict") {
    return result({ statusReason: resolved.reason });
  }
  if (resolved.kind === "unsupported") {
    return result({ status: "skipped", statusReason: resolved.reason });
  }
  const format = resolved.format;
  if (format === "docx") {
    return await readDocx(basics, probe, resolved.source);
  }
  const decoded = await decodeText(basics.filePath, bytes, basics.charset);
  if (!decoded.ok) {
    return result({ statusReason: decoded.reason, format, formatSource: resolved.source });
  }
  if (decoded.text.length > ORIGINAL_LIMITS.maxTextUnits) {
    return result({ statusReason: "text_too_large", format, formatSource: resolved.source });
  }
  if (decoded.text.trim().length === 0) {
    return result({
      status: "empty",
      statusReason: format === "html" ? "empty_html_content" : "empty_text_file",
      format,
      formatSource: resolved.source,
      scope: "full_file",
    });
  }
  if (format === "html") {
    const text = htmlToBodyText(decoded.text);
    if (text.trim().length === 0) {
      return result({
        status: "empty",
        statusReason: "empty_html_content",
        format,
        formatSource: resolved.source,
        scope: "full_file",
      });
    }
    return result({
      status: "ok",
      source: "html_file",
      extractionMethod: "original_html_parsing",
      text,
      format,
      formatSource: resolved.source,
      scope: "full_file",
    });
  }
  return result({
    status: "ok",
    source: "original_file",
    extractionMethod: "original_text_reading",
    text: decoded.text,
    format,
    formatSource: resolved.source,
    scope: "full_file",
    ...(format === "text" ? { lineEndings: lineEndingsOf(decoded.text) } : {}),
  });
}

export function originalCoverageDecision(
  read: OriginalReadResult,
): { coverage: "covered" | "partial"; reason: string } | null {
  if (read.status !== "ok" || !read.format) return null;
  if (read.format === "docx") {
    if (read.uncoveredParts.length > 0) {
      return { coverage: "partial", reason: "docx_uncovered_parts" };
    }
    return { coverage: "covered", reason: "docx_body_read" };
  }
  switch (read.format) {
    case "markdown":
      return { coverage: "covered", reason: "original_markdown_read" };
    case "text":
      return { coverage: "covered", reason: "original_text_read" };
    case "html":
      return { coverage: "covered", reason: "html_file_read" };
    default:
      return null;
  }
}
