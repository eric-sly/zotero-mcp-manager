import type { Emit } from "./auditOrganization";

const MAX_MARKDOWN = 4 * 1024 * 1024;
const MAX_IMAGES = 500;
const suggestions = {
  verified: "Local Markdown and referenced images passed the checks. No action needed.",
  label_only: "Check the parse labels against the actual Markdown attachment.",
  missing_image: "Review missing local images in the linked Markdown attachment.",
  missing_body: "Locate a non-empty Markdown file and verify the attachment filename.",
  unknown_source: "Verify the source, local permissions and resource references manually.",
  unparsed: "Review whether this item needs parsing.",
};

function hasTag(item: any, tag: string) {
  return item.getTags().some((row: any) => row?.tag === tag);
}

// Only descend from the native attachment directory, never from a caller-supplied path.
function safeParts(raw: string): string[] | null {
  let value: string;
  try {
    value = decodeURIComponent(raw.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!value || /^[/\\]/.test(value) || /[:\\\x00-\x1f]/.test(value)) return null;
  const parts = value.split("/").filter(p => p !== ".");
  return parts.length && parts.length <= 32 &&
    parts.every(p => !!p && !/[. ]$/.test(p) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))
    ? parts : null;
}

function localEntry(root: any, parts: string[]) {
  const entry = root.clone();
  for (const [index, part] of parts.entries()) {
    entry.append(part);
    if (!entry.exists()) return null;
    if (entry.isSymlink() || (index < parts.length - 1 && !entry.isDirectory())) throw Error("unsafe reference");
  }
  if (!entry.isFile() || !entry.isReadable()) throw Error("unreadable");
  return entry;
}

function resources(markdown: string) {
  const refs: string[] = [];
  const definitions = new Map<string, string>();
  const text = markdown.replace(/^`{3}[^\n]*\n[\s\S]*?^`{3}\s*$/gm, "")
    .replace(/^\s{0,3}\[([^\]\n]+)\]:\s*(?:<([^>\n]+)>|(\S+)).*$/gm, (_, key, path, plain) => {
      definitions.set(key.trim().toLowerCase(), path ?? plain);
      return "";
    });
  const body = text.replace(/!\[([^\]\n]*)\](?:\(\s*(?:<([^>\n]*)>|([^\s)]*))(?:\s+["'][^\n]*?["'])?\s*\)|\[([^\]\n]*)\])?/g,
    (_, alt, angle, plain, id) => {
      refs.push(angle ?? plain ?? definitions.get((id || alt).trim().toLowerCase()) ?? "");
      return "";
    }).replace(/<img\b[^>]*>/gi, tag => {
      const src = /\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      refs.push(src?.[1] ?? src?.[2] ?? src?.[3] ?? "");
      return "";
    });
  return { refs, hasBody: /[\p{L}\p{N}]/u.test(body.replace(/<[^>]+>/g, "")) };
}

async function inspect(z: any, md: any) {
  if (!md.isStoredFileAttachment()) throw Error("not stored");
  const root = z.Attachments.getStorageDirectory(md);
  if (root.leafName !== md.key || root.parent.path !== z.getStorageDirectory().path ||
    /^[/\\]{2}/.test(root.path) || root.parent.isSymlink() || root.isSymlink()) throw Error("unsafe root");
  const name = md.attachmentFilename;
  if (typeof name !== "string" || !/^[^/\\:\x00-\x1f]+\.(md|markdown)$/i.test(name)) throw Error("unknown file");
  const file = localEntry(root, [name]);
  if (!file) {
    let alternate = false;
    if (root.exists()) {
      const entries = root.directoryEntries;
      while (entries.hasMoreElements()) {
        const entry = entries.getNext();
        if (/\.(md|markdown)$/i.test(entry.leafName)) { alternate = true; break; }
      }
    }
    return { state: "missing_body" as const, alternateMarkdown: alternate };
  }
  if (file.fileSize > MAX_MARKDOWN) throw Error("oversized");
  const bytes = await (globalThis as any).IOUtils.read(file.path, {maxBytes: MAX_MARKDOWN + 1});
  if (bytes.length > MAX_MARKDOWN) throw Error("oversized");
  const {refs, hasBody} = resources(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  let missing = 0, unknown = Math.max(0, refs.length - MAX_IMAGES);
  const missingPositions: number[] = [];
  for (const [i, ref] of refs.slice(0, MAX_IMAGES).entries()) {
    const parts = safeParts(ref);
    if (!parts) { unknown++; continue; }
    try {
      const entry = localEntry(root, parts);
      if (!entry || !entry.fileSize) {
        missing++;
        if (missingPositions.length < 20) missingPositions.push(i + 1);
      }
    } catch { unknown++; }
  }
  const state = !hasBody ? "missing_body" : missing ? "missing_image" : unknown ? "unknown_source" : "verified";
  return { state, imageCount: refs.length, missing, missingPositions, unknown } as const;
}

export async function auditMineru(z: any, all: any[], selected: Set<string>, emit: Emit) {
  if (selected.size === 0) return;
  const selectedParents: any[] = [];
  const selectedParentIds = new Set<number>();
  for (const parent of all) {
    if (!selected.has(parent.key) || !parent.isRegularItem()) continue;
    selectedParents.push(parent);
    if (typeof parent.id === "number") selectedParentIds.add(parent.id);
  }
  if (!selectedParents.length) return;
  const children = new Map<number, any[]>();
  for (const item of all) {
    if (!item.parentID || !selectedParentIds.has(item.parentID) || !item.isAttachment()) continue;
    const group = children.get(item.parentID) ?? [];
    group.push(item);
    children.set(item.parentID, group);
  }
  for (const parent of selectedParents) {
    try {
      const parsed = hasTag(parent, "#MinerU-Parsed");
      const group = children.get(parent.id) ?? [];
      const marked = group.filter(a => hasTag(a, "#MinerU-Parse"));
      const markdown = group.filter(a => /^(text\/(x-)?markdown)(;|$)/i.test(a.attachmentContentType) ||
        /\.(md|markdown)$/i.test(a.attachmentFilename));
      if (!markdown.length) {
        const state = parsed || marked.length ? "label_only" : "unparsed";
        emit(parent.key, "mineru_" + state, { parsed, markedAttachments: marked.length }, suggestions[state]);
      }
      for (const md of markdown) {
        const tagged = marked.includes(md);
        const evidence = { attachmentKey: md.key, parsed, tagged, markedAttachments: marked.length };
        try {
          const result = await inspect(z, md);
          const state = result.state === "verified" && !(parsed && tagged) ? "unknown_source" : result.state;
          emit(parent.key, "mineru_" + state, { ...evidence, ...result, state }, suggestions[state]);
        } catch {
          emit(parent.key, "mineru_unknown_source", evidence, suggestions.unknown_source);
        }
      }
    } catch {
      emit(parent.key, "mineru_unknown_source", { unreadable: true }, suggestions.unknown_source);
    }
  }
}
