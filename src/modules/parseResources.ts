/**
 * 2.3a ZoterU / MinerU resource location and verification (read-only).
 *
 * Actions:
 * - locate: resolve parent items or attachments by library + key, report the
 *   PDF / Markdown / local image resource state, missing resources, reasons
 *   and next-step suggestions.
 * - pending_list: deterministic, deduplicated pending-parse list. Verified
 *   attachments are never listed for reprocessing.
 *
 * Uses 2.1 parse states as the shared vocabulary. Tags are clues only.
 * Never downloads, never re-parses, never scans arbitrary directories,
 * never fetches remote images, never renames, moves or writes anything.
 */

import {
  assertStrictObject,
  boundedInt,
  ensureItemLoaded,
  getAllActiveItems,
  hasOwn,
  itemHasTag,
  jsonDigest,
  parseKeyList,
  researchFail,
  resolveResearchLibrary,
  sha256Hex,
} from "./researchSupport";

type Json = Record<string, any>;

const MAX_MARKDOWN = 4 * 1024 * 1024;
const MAX_IMAGES = 500;

export const PARSE_STATES = [
  "verified",
  "label_only",
  "missing_body",
  "empty_body",
  "missing_image",
  "corrupted",
  "renamed_file",
  "multiple_candidates",
  "path_invalid",
  "no_permission",
  "unknown_source",
  "unparsed",
] as const;

const SUGGESTIONS: Record<string, string> = {
  verified: "Local Markdown and referenced images passed verification. No action needed; do not send to the parser again.",
  label_only: "Only parse labels are present without a usable Markdown attachment. Verify the parse source manually before any new parse.",
  missing_body: "The Markdown file is missing from the attachment storage directory. Locate the real Markdown and verify its candidate name manually.",
  empty_body: "The Markdown file contains no readable body text. Re-check the parse output manually.",
  missing_image: "Referenced local images are missing or empty. Review the listed positions and restore the resources manually.",
  corrupted: "The Markdown file could not be decoded as UTF-8 or exceeds the size limit. Inspect or re-parse manually.",
  renamed_file: "The expected Markdown filename was not found, but candidate Markdown files exist in the same storage directory. Confirm the candidate manually; nothing was renamed.",
  multiple_candidates: "Several Markdown files or candidates are possible. Resolve the ambiguity manually; no candidate was chosen automatically.",
  path_invalid: "The attachment storage path or filename is not a trusted local storage location. Do not read or move files automatically.",
  no_permission: "The local resource exists but cannot be read. Check file permissions manually.",
  unknown_source: "Source or resource references cannot be verified locally (remote, unsafe or untagged resources). Review manually.",
  unparsed: "No Markdown attachment exists for this item. Review whether it needs parsing in a later explicit step.",
};

const TAG_PARSED = "#MinerU-Parsed";
const TAG_PARSE = "#MinerU-Parse";

function reasonList(...parts: Array<string | false | null | undefined>): string[] {
  const seen: string[] = [];
  for (const part of parts) {
    if (typeof part === "string" && part && !seen.includes(part)) seen.push(part);
  }
  return seen;
}

// ---------------------------------------------------------------------------
// Native file inspection helpers (strictly inside the attachment directory)
// ---------------------------------------------------------------------------

function safeRelativeParts(raw: string): string[] | null {
  let value: string;
  try {
    value = decodeURIComponent(raw.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!value || /^[/\\]/.test(value) || /[:\\\x00-\x1f]/.test(value)) return null;
  const parts = value.split("/").filter((p) => p !== ".");
  if (!parts.length || parts.length > 32) return null;
  for (const part of parts) {
    if (
      !part ||
      part === ".." ||
      /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
    ) {
      return null;
    }
  }
  return parts;
}

function safeStorageFilename(name: unknown): string | null {
  if (typeof name !== "string" || !name || name.length > 255) return null;
  if (/[/\\:\x00-\x1f]/.test(name)) return null;
  if (name === "." || name === ".." || /[. ]$/.test(name)) return null;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return null;
  return name;
}

type EntryProbe =
  | { status: "ok"; entry: any }
  | { status: "missing" }
  | { status: "unsafe"; reason: string }
  | { status: "unreadable" };

function probeEntry(root: any, parts: string[]): EntryProbe {
  try {
    if (!root || typeof root.clone !== "function") {
      return { status: "unsafe", reason: "storage_root_unavailable" };
    }
    const entry = root.clone();
    for (let index = 0; index < parts.length; index++) {
      entry.append(parts[index]);
      let exists = false;
      try {
        exists = entry.exists();
      } catch {
        return { status: "unsafe", reason: "entry_unreadable" };
      }
      if (!exists) return { status: "missing" };
      if (entry.isSymlink && entry.isSymlink()) {
        return { status: "unsafe", reason: "symbolic_link" };
      }
      if (index < parts.length - 1 && !entry.isDirectory()) {
        return { status: "unsafe", reason: "not_a_directory" };
      }
    }
    if (!entry.isFile()) return { status: "unsafe", reason: "not_a_file" };
    if (typeof entry.isReadable === "function" && !entry.isReadable()) {
      return { status: "unreadable" };
    }
    return { status: "ok", entry };
  } catch {
    return { status: "unreadable" };
  }
}

function storageRoot(z: any, attachment: any): { ok: true; root: any } | { ok: false; kind: "not_stored" | "path_invalid" } {
  try {
    if (
      typeof attachment.isStoredFileAttachment === "function" &&
      !attachment.isStoredFileAttachment()
    ) {
      return { ok: false, kind: "not_stored" };
    }
    if (
      !z.Attachments ||
      typeof z.Attachments.getStorageDirectory !== "function" ||
      typeof z.getStorageDirectory !== "function"
    ) {
      return { ok: false, kind: "path_invalid" };
    }
    const root = z.Attachments.getStorageDirectory(attachment);
    const base = z.getStorageDirectory();
    if (
      !root ||
      !base ||
      root.leafName !== attachment.key ||
      !root.parent ||
      root.parent.path !== base.path ||
      /^[/\\]{2}/.test(String(root.path)) ||
      (typeof root.parent.exists === "function" && root.parent.exists() && root.parent.isSymlink()) ||
      (typeof root.exists === "function" && root.exists() && root.isSymlink())
    ) {
      return { ok: false, kind: "path_invalid" };
    }
    return { ok: true, root };
  } catch {
    return { ok: false, kind: "path_invalid" };
  }
}

function classifyReadError(error: unknown): "no_permission" | "corrupted" | "unknown_source" {
  const name = (error as any)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "no_permission";
  if (name === "InvalidDataError" || name === "EncodingError" || name === "TypeError") {
    return "corrupted";
  }
  return "unknown_source";
}

function toBytes(value: any): Uint8Array | null {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (typeof value === "object" && typeof value.length === "number") {
    try {
      return Uint8Array.from(value);
    } catch {
      return null;
    }
  }
  return null;
}

async function readBytes(path: string, limit: number): Promise<Uint8Array | null> {
  const io = (globalThis as any).IOUtils;
  if (!io || typeof io.read !== "function") return null;
  const raw = await io.read(path, { maxBytes: limit + 1 });
  const bytes = toBytes(raw);
  if (!bytes || bytes.length > limit) return null;
  return bytes;
}

function enumerateMarkdownCandidates(root: any, expectedName: string) {
  const candidates: Array<{ nameHash: string; size: number | null; sha256?: string }> = [];
  try {
    if (!root || typeof root.clone !== "function") return candidates;
    const dir = root.clone();
    const entries = dir.directoryEntries;
    if (!entries || typeof entries.hasMoreElements !== "function") return candidates;
    let guard = 0;
    while (entries.hasMoreElements() && guard < 200) {
      guard++;
      try {
        let entry = entries.getNext();
        const Ci = (globalThis as any).Ci;
        if (entry && typeof entry.QueryInterface === "function" && Ci && Ci.nsIFile) {
          try {
            entry = entry.QueryInterface(Ci.nsIFile);
          } catch {
            // keep the original entry
          }
        }
        const name = String(entry?.leafName ?? "");
        if (name === expectedName) continue;
        if (!/\.(md|markdown)$/i.test(name)) continue;
        if (typeof entry.isSymlink === "function" && entry.isSymlink()) continue;
        if (typeof entry.isFile === "function" && !entry.isFile()) continue;
        const size =
          typeof entry.fileSize === "number" && Number.isFinite(entry.fileSize)
            ? entry.fileSize
            : null;
        candidates.push({
          nameHash: sha256Hex(name).slice(0, 16),
          size,
        });
      } catch {
        // Skip an entry that cannot be inspected; never abort the whole scan.
      }
    }
  } catch {
    return candidates;
  }
  candidates.sort((a, b) => (a.nameHash < b.nameHash ? -1 : a.nameHash > b.nameHash ? 1 : 0));
  return candidates;
}

// ---------------------------------------------------------------------------
// Markdown parsing and verification
// ---------------------------------------------------------------------------

export function extractResources(markdown: string): {
  refs: string[];
  hasBody: boolean;
  nonEmptyText: boolean;
} {
  const refs: string[] = [];
  const definitions = new Map<string, string>();
  const text = markdown
    .replace(/^`{3,}[^\n]*\n[\s\S]*?^`{3,}\s*$/gm, "")
    .replace(
      /^\s{0,3}\[([^\]\n]+)\]:\s*(?:<([^>\n]+)>|(\S+)).*$/gm,
      (_: string, key: string, path?: string, plain?: string) => {
        definitions.set(key.trim().toLowerCase(), path ?? plain ?? "");
        return "";
      },
    );
  const body = text
    .replace(
      /!\[([^\]\n]*)\](?:\(\s*(?:<([^>\n]*)>|([^\s)]*))(?:\s+["'][^\n]*?["'])?\s*\)|\[([^\]\n]*)\])?/g,
      (_: string, alt: string, angle?: string, plain?: string, id?: string) => {
        refs.push(angle ?? plain ?? definitions.get((id || alt).trim().toLowerCase()) ?? "");
        return "";
      },
    )
    .replace(/<img\b[^>]*>/gi, (tag: string) => {
      const src = /\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      refs.push(src?.[1] ?? src?.[2] ?? src?.[3] ?? "");
      return "";
    });
  const stripped = body.replace(/<[^>]+>/g, "");
  return {
    refs,
    hasBody: /[\p{L}\p{N}]/u.test(stripped),
    nonEmptyText: /\S/.test(markdown),
  };
}

function classifyRef(raw: string): { kind: "local"; parts: string[] } | { kind: "unsafe"; reason: string } {
  const value = String(raw ?? "").trim();
  if (!value) return { kind: "unsafe", reason: "empty_image_reference" };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || /^[/\\]{2}/.test(value)) {
    return { kind: "unsafe", reason: "remote_or_scheme_reference" };
  }
  const parts = safeRelativeParts(value);
  if (!parts) return { kind: "unsafe", reason: "unsafe_image_path" };
  return { kind: "local", parts };
}

async function inspectMarkdownAttachment(
  z: any,
  parent: any,
  attachment: any,
): Promise<Json> {
  const parsedTag = parent ? itemHasTag(parent, TAG_PARSED) : false;
  const markedTag = itemHasTag(attachment, TAG_PARSE);
  const baseEvidence: Json = {
    parsedTag,
    markedTag,
    tagsAreCluesOnly: true,
  };
  const base = {
    attachmentKey: attachment.key,
    parsedTag,
    markedTag,
    tagsAreCluesOnly: true,
  };
  const make = (
    state: string,
    reasons: string[],
    evidence: Json = {},
  ): Json => ({
    attachmentKey: attachment.key,
    kind: "markdown",
    state,
    verified: state === "verified",
    reasons,
    suggestion: SUGGESTIONS[state] ?? SUGGESTIONS.unknown_source,
    tags: { parsedTag, markedTag, cluesOnly: true },
    evidence: { ...baseEvidence, ...evidence },
  });

  if (!parent) {
    return make("unknown_source", ["no_parent_item"], { parentPresent: false });
  }
  const rootResult = storageRoot(z, attachment);
  if (!rootResult.ok) {
    if (rootResult.kind === "not_stored") {
      return make("unknown_source", ["not_stored_attachment"], { storedFile: false });
    }
    return make("path_invalid", ["untrusted_storage_root"], { storedFile: true });
  }
  const root = rootResult.root;
  const name = safeStorageFilename(attachment.attachmentFilename);
  if (!name) {
    return make("path_invalid", ["invalid_attachment_filename"], { filenameValid: false });
  }
  if (!/\.(md|markdown)$/i.test(name)) {
    return make("unknown_source", ["non_markdown_filename"], { filenameValid: false });
  }
  const probe = probeEntry(root, [name]);
  if (probe.status === "unsafe") {
    return make("path_invalid", [probe.reason], { storedFile: true });
  }
  if (probe.status === "unreadable") {
    return make("no_permission", ["file_not_readable"], { storedFile: true });
  }
  if (probe.status === "missing") {
    const candidates = enumerateMarkdownCandidates(root, name);
    if (candidates.length === 1) {
      return make("renamed_file", ["markdown_filename_changed"], {
        storedFile: true,
        expectedNameHash: sha256Hex(name).slice(0, 16),
        renamedCandidates: candidates,
      });
    }
    if (candidates.length > 1) {
      return make("multiple_candidates", ["multiple_renamed_candidates"], {
        storedFile: true,
        expectedNameHash: sha256Hex(name).slice(0, 16),
        renamedCandidates: candidates,
      });
    }
    return make("missing_body", ["markdown_file_missing"], {
      storedFile: true,
      expectedNameHash: sha256Hex(name).slice(0, 16),
      renamedCandidates: [],
    });
  }
  const entry = probe.entry;
  const size = typeof entry.fileSize === "number" ? entry.fileSize : null;
  if (size === 0) {
    return make("empty_body", ["markdown_file_empty"], { storedFile: true, bodyBytes: 0 });
  }
  if (size !== null && size > MAX_MARKDOWN) {
    return make("corrupted", ["markdown_file_oversized"], { storedFile: true, bodyBytes: size });
  }
  let bytes: Uint8Array | null = null;
  try {
    bytes = await readBytes(entry.path, MAX_MARKDOWN);
  } catch (error) {
    const kind = classifyReadError(error);
    return make(
      kind,
      [kind === "no_permission" ? "read_permission_denied" : "markdown_read_failed"],
      { storedFile: true },
    );
  }
  if (!bytes) {
    return make("corrupted", ["markdown_oversized_or_unreadable"], { storedFile: true });
  }
  let markdown: string;
  try {
    markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return make("corrupted", ["invalid_utf8"], { storedFile: true, bodyBytes: bytes.length });
  }
  const bodySha256 = sha256Hex(bytes);
  const parsed = extractResources(markdown);
  if (!parsed.nonEmptyText) {
    return make("empty_body", ["markdown_body_blank"], {
      storedFile: true,
      bodyBytes: bytes.length,
      bodySha256,
    });
  }
  const missingImages: Json[] = [];
  const unsafeRefs: Json[] = [];
  const unreadableImages: Json[] = [];
  let present = 0;
  let unknown = Math.max(0, parsed.refs.length - MAX_IMAGES);
  for (let i = 0; i < Math.min(parsed.refs.length, MAX_IMAGES); i++) {
    const position = i + 1;
    const ref = parsed.refs[i];
    const classified = classifyRef(ref);
    if (classified.kind === "unsafe") {
      unsafeRefs.push({
        position,
        reason: classified.reason,
        nameHash: sha256Hex(String(ref)).slice(0, 16),
      });
      continue;
    }
    const imgProbe = probeEntry(root, classified.parts);
    if (imgProbe.status === "ok") {
      const imgSize = typeof imgProbe.entry.fileSize === "number" ? imgProbe.entry.fileSize : null;
      if (imgSize === 0) {
        missingImages.push({
          position,
          nameHash: sha256Hex(classified.parts.join("/")).slice(0, 16),
          reason: "empty_image",
        });
      } else {
        present++;
      }
    } else if (imgProbe.status === "missing") {
      missingImages.push({
        position,
        nameHash: sha256Hex(classified.parts.join("/")).slice(0, 16),
        reason: "image_missing",
      });
    } else if (imgProbe.status === "unreadable") {
      unreadableImages.push({
        position,
        nameHash: sha256Hex(classified.parts.join("/")).slice(0, 16),
      });
    } else {
      unsafeRefs.push({
        position,
        reason: imgProbe.reason,
        nameHash: sha256Hex(classified.parts.join("/")).slice(0, 16),
      });
    }
  }
  const evidence: Json = {
    storedFile: true,
    bodyBytes: bytes.length,
    bodySha256,
    imageReferences: parsed.refs.length,
    imagesPresent: present,
    missingImages,
    unknownImageRefs: unknown,
    unsafeRefs,
    unreadableImages,
  };
  if (!parsed.hasBody) {
    return make("empty_body", ["markdown_has_no_body_text"], evidence);
  }
  if (missingImages.length) {
    return make("missing_image", ["missing_local_image"], evidence);
  }
  if (unreadableImages.length) {
    return make("no_permission", ["image_not_readable"], evidence);
  }
  if (unsafeRefs.length || unknown > 0) {
    return make("unknown_source", ["unsafe_or_remote_image_reference"], evidence);
  }
  if (!(parsedTag && markedTag)) {
    const reasons = reasonList(
      !parsedTag && "missing_parsed_tag",
      !markedTag && "missing_parse_tag",
    );
    return make("unknown_source", reasons, evidence);
  }
  return make("verified", [], evidence);
}

function classifyAttachment(attachment: any): "markdown" | "pdf" | "image" | "other" {
  let filename = "";
  let contentType = "";
  try {
    filename = typeof attachment.attachmentFilename === "string" ? attachment.attachmentFilename : "";
  } catch {
    filename = "";
  }
  try {
    contentType = typeof attachment.attachmentContentType === "string" ? attachment.attachmentContentType : "";
  } catch {
    contentType = "";
  }
  if (/^(text\/(x-)?markdown)(;|$)/i.test(contentType) || /\.(md|markdown)$/i.test(filename)) {
    return "markdown";
  }
  if (contentType.toLowerCase() === "application/pdf" || /\.pdf$/i.test(filename)) {
    return "pdf";
  }
  if (/^image\//i.test(contentType) || /\.(png|jpe?g|gif|webp|bmp|svg|avif|tiff?)$/i.test(filename)) {
    return "image";
  }
  return "other";
}

async function inspectPdfOrFile(attachment: any, z: any): Promise<Json> {
  const rootResult = storageRoot(z, attachment);
  if (!rootResult.ok) {
    return {
      attachmentKey: attachment.key,
      state: rootResult.kind === "not_stored" ? "not_stored" : "path_invalid",
      present: false,
    };
  }
  const name = safeStorageFilename(attachment.attachmentFilename);
  if (!name) {
    return { attachmentKey: attachment.key, state: "path_invalid", present: false };
  }
  const probe = probeEntry(rootResult.root, [name]);
  if (probe.status === "ok") {
    const size = typeof probe.entry.fileSize === "number" ? probe.entry.fileSize : null;
    return {
      attachmentKey: attachment.key,
      state: size === 0 ? "empty_file" : "present",
      present: size !== 0,
      size,
    };
  }
  if (probe.status === "missing") {
    return { attachmentKey: attachment.key, state: "missing_file", present: false };
  }
  if (probe.status === "unsafe") {
    return { attachmentKey: attachment.key, state: "path_invalid", present: false };
  }
  return { attachmentKey: attachment.key, state: "unreadable", present: false };
}

export async function inspectParentItem(
  z: any,
  parent: any,
  children: any[],
): Promise<Json> {
  await ensureItemLoaded(parent);
  for (const child of children) {
    await ensureItemLoaded(child);
  }
  const parsedTag = itemHasTag(parent, TAG_PARSED);
  const markdowns: any[] = [];
  const pdfs: any[] = [];
  const images: any[] = [];
  const others: any[] = [];
  for (const child of children) {
    if (!child || typeof child.isAttachment !== "function" || !child.isAttachment()) continue;
    const kind = classifyAttachment(child);
    if (kind === "markdown") markdowns.push(child);
    else if (kind === "pdf") pdfs.push(child);
    else if (kind === "image") images.push(child);
    else others.push(child);
  }
  const markedCount = children.filter(
    (child) => child && typeof child.isAttachment === "function" && child.isAttachment() && itemHasTag(child, TAG_PARSE),
  ).length;
  const markdownResults: Json[] = [];
  for (const md of markdowns) {
    markdownResults.push(await inspectMarkdownAttachment(z, parent, md));
  }
  const pdfResults: Json[] = [];
  for (const pdf of pdfs) {
    pdfResults.push(await inspectPdfOrFile(pdf, z));
  }
  const imageResults: Json[] = [];
  for (const image of images) {
    const info = await inspectPdfOrFile(image, z);
    imageResults.push({ attachmentKey: info.attachmentKey, state: info.state });
  }

  let state: string;
  let reasons: string[];
  let primaryAttachmentKey: string | null = null;

  if (markdowns.length === 0) {
    if (parsedTag || markedCount > 0) {
      state = "label_only";
      reasons = reasonList(
        parsedTag && "parsed_tag_without_markdown",
        markedCount > 0 && "parse_tag_without_markdown",
      );
    } else {
      state = "unparsed";
      reasons = ["no_markdown_attachment"];
    }
  } else if (markdowns.length > 1) {
    state = "multiple_candidates";
    reasons = ["multiple_markdown_attachments"];
    primaryAttachmentKey = null;
  } else {
    const single = markdownResults[0];
    state = single.state;
    reasons = single.reasons;
    primaryAttachmentKey = single.attachmentKey;
  }

  const markdownAttachmentKeys = markdowns.map((md) => md.key);
  const pending = markdownResults.filter((row) => !row.verified);
  return {
    libraryID: parent.libraryID,
    itemKey: parent.key,
    parentKey: parent.key,
    state,
    verified: state === "verified",
    reasons,
    suggestion: SUGGESTIONS[state] ?? SUGGESTIONS.unknown_source,
    primaryAttachmentKey,
    markdownAttachmentKeys,
    tags: {
      parsedTag,
      markedAttachments: markedCount,
      cluesOnly: true,
    },
    markdown: markdownResults,
    pdf: pdfResults,
    images: imageResults,
    otherAttachmentCount: others.length,
    pendingAttachments: pending.length,
  };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const LOCATE_KEYS = [
  "action",
  "libraryID",
  "libraryRef",
  "itemKeys",
  "attachmentKeys",
];

export async function handleParseResources(input: unknown): Promise<Json> {
  const args = assertStrictObject(input, [
    ...LOCATE_KEYS,
    "limit",
    "offset",
  ]);
  const action = (args.action ?? "locate") as string;
  if (action !== "locate" && action !== "pending_list") {
    researchFail("invalid_request", "action must be locate or pending_list");
  }
  const libraryID = resolveResearchLibrary(args);
  const z = (globalThis as any).Zotero;
  const items = await getAllActiveItems(z, libraryID);
  const byId = new Map<number, any>();
  const byKey = new Map<string, any>();
  const childrenByParent = new Map<number, any[]>();
  for (const item of items) {
    byId.set(item.id, item);
    byKey.set(item.key, item);
    if (item.parentID && typeof item.isAttachment === "function" && item.isAttachment()) {
      const list = childrenByParent.get(item.parentID) ?? [];
      list.push(item);
      childrenByParent.set(item.parentID, list);
    }
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  const inspectItem = async (parent: any) =>
    inspectParentItem(z, parent, childrenByParent.get(parent.id) ?? []);

  if (action === "pending_list") {
    if (hasOwn(args, "itemKeys") || hasOwn(args, "attachmentKeys")) {
      researchFail("invalid_request", "pending_list scans the selected library and accepts no key filter");
    }
    const limit = boundedInt(args.limit, "limit", 1, 200, 50);
    const offset = boundedInt(args.offset, "offset", 0, 1_000_000, 0);
    const counts: Record<string, number> = {};
    const pending: Json[] = [];
    let excludedVerified = 0;
    const regular = items
      .filter((item) => typeof item.isRegularItem === "function" && item.isRegularItem())
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const parent of regular) {
      const entry = await inspectItem(parent);
      counts[entry.state] = (counts[entry.state] ?? 0) + 1;
      if (entry.verified) {
        excludedVerified++;
        continue;
      }
      const missingResources: Json[] = [];
      for (const md of entry.markdown) {
        if (md.state === "missing_image") {
          for (const missing of md.evidence?.missingImages ?? []) {
            missingResources.push({
              kind: "image",
              attachmentKey: md.attachmentKey,
              position: missing.position,
              nameHash: missing.nameHash,
              reason: missing.reason ?? "image_missing",
            });
          }
        } else if (md.state === "unknown_source") {
          for (const bad of md.evidence?.unsafeRefs ?? []) {
            missingResources.push({
              kind: "image_reference",
              attachmentKey: md.attachmentKey,
              position: bad.position,
              nameHash: bad.nameHash,
              reason: bad.reason,
            });
          }
        } else if (
          md.state === "missing_body" ||
          md.state === "empty_body" ||
          md.state === "corrupted" ||
          md.state === "renamed_file" ||
          md.state === "multiple_candidates" ||
          md.state === "path_invalid" ||
          md.state === "no_permission"
        ) {
          missingResources.push({
            kind: "markdown",
            attachmentKey: md.attachmentKey,
            reason: md.reasons?.[0] ?? md.state,
          });
        }
      }
      pending.push({
        parentKey: entry.parentKey,
        itemKey: entry.itemKey,
        attachmentKey: entry.primaryAttachmentKey,
        markdownAttachmentKeys: entry.markdownAttachmentKeys,
        state: entry.state,
        reasons: entry.reasons,
        missingResources,
        suggestion: entry.suggestion,
        alreadyVerified: false,
        sendToParser: false,
      });
    }
    const digest = jsonDigest(
      pending.map((row) => ({
        parentKey: row.parentKey,
        state: row.state,
        attachmentKey: row.attachmentKey,
        markdownAttachmentKeys: row.markdownAttachmentKeys,
      })),
    );
    const page = pending.slice(offset, offset + limit).map((row) => ({
      ...row,
      sendToParser: true,
    }));
    return {
      success: true,
      readOnly: true,
      executed: false,
      networkUsed: false,
      libraryWrites: 0,
      downloads: 0,
      action: "pending_list",
      libraryID,
      scanned: regular.length,
      pendingCount: pending.length,
      excludedVerified,
      counts,
      listDigest: digest,
      pagination: {
        offset,
        limit,
        total: pending.length,
        nextOffset: offset + page.length < pending.length ? offset + page.length : null,
      },
      items: page,
      verifiedNeverReprocessed: true,
    };
  }

  // locate
  const itemKeys = hasOwn(args, "itemKeys")
    ? parseKeyList(args.itemKeys, "itemKeys", 1, 50)
    : [];
  const attachmentKeys = hasOwn(args, "attachmentKeys")
    ? parseKeyList(args.attachmentKeys, "attachmentKeys", 1, 50)
    : [];
  if (!itemKeys.length && !attachmentKeys.length) {
    researchFail("invalid_request", "locate requires itemKeys or attachmentKeys");
  }
  if (hasOwn(args, "limit") || hasOwn(args, "offset")) {
    researchFail("invalid_request", "limit/offset apply only to pending_list");
  }
  const targets: Json[] = [];
  const counts: Record<string, number> = {};
  const unresolved = async (key: string, targetType: string) => {
    let state = "not_found";
    let reason = "item_not_found";
    try {
      const item = await z.Items.getByLibraryAndKeyAsync(libraryID, key);
      if (item) {
        if (item.deleted) {
          state = "in_trash";
          reason = "item_in_trash";
        } else if (item.libraryID !== libraryID) {
          state = "cross_library";
          reason = "library_mismatch";
        } else if (typeof item.isRegularItem === "function" && item.isRegularItem()) {
          return inspectItem(item);
        } else if (typeof item.isAttachment === "function" && item.isAttachment()) {
          const parent = item.parentID ? byId.get(item.parentID) : null;
          if (parent) return inspectItem(parent);
          return {
            libraryID,
            itemKey: key,
            parentKey: null,
            state: "unknown_source",
            verified: false,
            reasons: ["standalone_attachment"],
            suggestion: SUGGESTIONS.unknown_source,
            primaryAttachmentKey: null,
            markdownAttachmentKeys: [],
            tags: { parsedTag: false, markedAttachments: 0, cluesOnly: true },
            markdown: [],
            pdf: [],
            images: [],
            otherAttachmentCount: 0,
            pendingAttachments: 0,
          };
        } else {
          reason = "not_regular_or_attachment";
        }
      }
    } catch {
      researchFail("lookup_failed", "Item lookup failed", true);
    }
    return {
      libraryID,
      itemKey: key,
      parentKey: null,
      targetType,
      state,
      verified: false,
      reasons: [reason],
      suggestion:
        state === "in_trash"
          ? "The item is in the trash. Restore it manually before verifying its parse resources."
          : "Check the library and key; nothing was found or the object is not a regular item or attachment.",
      primaryAttachmentKey: null,
      markdownAttachmentKeys: [],
      tags: { parsedTag: false, markedAttachments: 0, cluesOnly: true },
      markdown: [],
      pdf: [],
      images: [],
      otherAttachmentCount: 0,
      pendingAttachments: 0,
    };
  };
  for (const key of itemKeys) {
    let entry: Json;
    const item = byKey.get(key);
    if (item && typeof item.isRegularItem === "function" && item.isRegularItem()) {
      entry = { ...(await inspectItem(item)), targetType: "item", targetKey: key };
    } else if (item && typeof item.isAttachment === "function" && item.isAttachment()) {
      entry = { ...(await unresolved(key, "item")), targetType: "attachment", targetKey: key };
    } else {
      entry = { ...(await unresolved(key, "item")), targetType: "item", targetKey: key };
    }
    entry.targetKey = key;
    targets.push(entry);
    counts[entry.state] = (counts[entry.state] ?? 0) + 1;
  }
  for (const key of attachmentKeys) {
    const item = byKey.get(key);
    let entry: Json;
    if (item && typeof item.isAttachment === "function" && item.isAttachment()) {
      const parent = item.parentID ? byId.get(item.parentID) : null;
      if (parent && typeof parent.isRegularItem === "function" && parent.isRegularItem()) {
        entry = await inspectItem(parent);
        entry.attachmentKey = key;
        entry.inspectedAttachmentKey = key;
        // Narrow the view to the requested attachment when it is a markdown file.
        const own = entry.markdown.find((row: Json) => row.attachmentKey === key);
        if (own) {
          entry.state = own.state;
          entry.verified = own.verified;
          entry.reasons = own.reasons;
          entry.suggestion = own.suggestion;
          entry.primaryAttachmentKey = key;
          entry.markdown = [own];
        } else {
          const pdf = entry.pdf.find((row: Json) => row.attachmentKey === key);
          const image = entry.images.find((row: Json) => row.attachmentKey === key);
          if (pdf) {
            entry.requestedResource = { kind: "pdf", ...pdf };
          } else if (image) {
            entry.requestedResource = { kind: "image", ...image };
          } else {
            entry.requestedResource = { kind: "other", state: "present" };
          }
        }
        entry.targetType = "attachment";
        entry.targetKey = key;
      } else {
        entry = { ...(await unresolved(key, "attachment")), targetType: "attachment", targetKey: key };
      }
    } else {
      entry = { ...(await unresolved(key, "attachment")), targetType: "attachment", targetKey: key };
    }
    entry.targetKey = key;
    targets.push(entry);
    counts[entry.state] = (counts[entry.state] ?? 0) + 1;
  }
  return {
    success: true,
    readOnly: true,
    executed: false,
    networkUsed: false,
    libraryWrites: 0,
    downloads: 0,
    action: "locate",
    libraryID,
    targetCount: targets.length,
    counts,
    targets,
  };
}
