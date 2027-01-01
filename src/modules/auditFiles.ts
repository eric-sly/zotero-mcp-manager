import type { Emit } from "./auditOrganization";

type Read = { ok: true; value: any } | { ok: false };
type LocalFile = {
  item: any;
  key: string;
  path: string | null;
  size: number | null;
  state: "present" | "missing" | "not_downloaded" | "no_permission" | "unknown";
  hash: string | null;
};

function read(target: any, property: string): Read {
  try { return { ok: true, value: target?.[property] }; }
  catch { return { ok: false }; }
}

function call(target: any, property: string, ...args: any[]): Read {
  const method = read(target, property);
  if (!method.ok || typeof method.value !== "function") return { ok: false };
  try { return { ok: true, value: method.value.apply(target, args) }; }
  catch { return { ok: false }; }
}

function keyOf(item: any): string | null {
  const value = read(item, "key");
  return value.ok && typeof value.value === "string" && /^[A-Z0-9]{8}$/.test(value.value) ? value.value : null;
}

function isAttachment(item: any): boolean {
  const result = call(item, "isAttachment");
  return result.ok && result.value === true;
}

function isPDF(item: any): boolean {
  const result = call(item, "isPDFAttachment");
  if (result.ok) return result.value === true;
  const mime = read(item, "attachmentContentType");
  return mime.ok && mime.value === "application/pdf";
}

function absoluteLocalPath(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.includes("\0")) return null;
  // Check drive roots before URI schemes, since `C:` is a valid Windows drive prefix.
  const windows = /^[A-Za-z]:[\\/]/.test(value);
  const unix = value.startsWith("/") && !value.startsWith("//");
  if ((!windows && !unix) || value.startsWith("\\\\")) return null;
  const parts = value.replace(/\\/g, "/").split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!stack.length) return null;
      stack.pop();
    } else stack.push(part);
  }
  return (windows ? "" : "/") + stack.join("/");
}

function storageRoot(z: any): string | null {
  const dataDirectory = read(z, "DataDirectory");
  const dataDir = dataDirectory.ok ? read(dataDirectory.value, "dir") : { ok: false as const };
  if (!dataDir.ok) return null;
  const root = absoluteLocalPath(dataDir.value);
  return root ? absoluteLocalPath(root.replace(/[\\/]$/, "") + "/storage") : null;
}

function contained(path: string, root: string): boolean {
  const windows = /^[A-Za-z]:/.test(root);
  const candidate = windows ? path.toLowerCase() : path;
  const base = windows ? root.toLowerCase() : root;
  return candidate.startsWith(base.replace(/[\\/]$/, "") + "/");
}

function ioUtils(): any | null {
  return (globalThis as any).IOUtils ?? null;
}

async function statWithoutLinks(path: string, root: string, io: any): Promise<any | null> {
  // Check every path component below storage to reject links that escape the library.
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/$/, "");
  const normalizedPath = path.replace(/\\/g, "/");
  const relative = normalizedPath.slice(normalizedRoot.length + 1).split("/");
  let current = normalizedRoot;
  for (let index = 0; index < relative.length; index++) {
    current += "/" + relative[index];
    const nativePath = /^[A-Za-z]:/.test(current) ? current.replace(/\//g, "\\") : current;
    const stat = await io.stat(nativePath);
    if (stat?.type === "symbolic" || stat?.isSymlink) return null;
    if (index < relative.length - 1 && stat?.type !== "directory" && !stat?.isDir) return null;
    if (index === relative.length - 1 && (stat?.type === "directory" || stat?.isDir)) return null;
    if (index === relative.length - 1) return stat;
  }
  return null;
}

function notDownloaded(z: any, item: any): boolean {
  const syncState = read(item, "attachmentSyncState");
  const sync = read(z, "Sync");
  const storage = sync.ok ? read(sync.value, "Storage") : { ok: false as const };
  const local = storage.ok ? read(storage.value, "Local") : { ok: false as const };
  const marker = local.ok ? read(local.value, "SYNC_STATE_TO_DOWNLOAD") : { ok: false as const };
  const force = local.ok ? read(local.value, "SYNC_STATE_FORCE_DOWNLOAD") : null;
  return syncState.ok && typeof syncState.value === "number" &&
    ((marker.ok && syncState.value === marker.value) || !!(force?.ok && syncState.value === force.value));
}

async function inspectLocal(z: any, item: any, root: string | null): Promise<LocalFile> {
  const key = keyOf(item) ?? "";
  const result = call(item, "getFilePath");
  const path = result.ok ? absoluteLocalPath(result.value) : null;
  if (!path || !root || !contained(path, root) ||
      path.slice(root.length + 1).split("/").length !== 2 ||
      path.slice(root.length + 1).split("/")[0] !== key) {
    return { item, key, path: null, size: null, state: notDownloaded(z, item) ? "not_downloaded" : "unknown", hash: null };
  }
  const io = ioUtils();
  if (!io || typeof io.stat !== "function") return { item, key, path: null, size: null, state: "unknown", hash: null };
  try {
    if (typeof z.Attachments?.getStorageDirectory === "function") {
      const folder = z.Attachments.getStorageDirectory(item);
      if (folder.leafName !== key || folder.parent.isSymlink() || folder.isSymlink()) throw Error("unsafe directory");
      const file = folder.clone();
      const leaf = path.slice(path.lastIndexOf("/") + 1);
      if (/[:\x00-\x1f]/.test(leaf) || /[. ]$/.test(leaf)) throw Error("unsafe file");
      file.append(leaf);
      if (file.exists()) {
        if (file.isSymlink() || !file.isFile()) throw Error("unsafe file");
        if (!file.isReadable()) return {item,key,path:null,size:null,state:"no_permission",hash:null};
      }
    }
    const stat = await statWithoutLinks(path, root, io);
    if (!stat) return { item, key, path: null, size: null, state: "unknown", hash: null };
    return { item, key, path, size: Number.isSafeInteger(stat.size) && stat.size >= 0 ? stat.size : null, state: "present", hash: null };
  } catch (error: any) {
    const noSuchFile = error?.becauseNoSuchFile === true || error?.name === "NotFoundError";
    const noPermission = error?.becauseAccessDenied === true || error?.name === "NotAllowedError" || error?.code === "EACCES";
    return { item, key, path: null, size: null,
      state: noSuchFile ? (notDownloaded(z, item) ? "not_downloaded" : "missing") : noPermission ? "no_permission" : "unknown", hash: null };
  }
}

async function localHash(state: LocalFile): Promise<string | null> {
  if (!state.path) return null;
  const io = ioUtils();
  const path = /^[A-Za-z]:/.test(state.path) ? state.path.replace(/\//g, "\\") : state.path;
  const subtle = (globalThis as any).crypto?.subtle;
  try {
    if (typeof io?.computeHexDigest === "function") return await io.computeHexDigest(path, "sha256");
    if (!subtle || state.size === null || state.size > 32 * 1024 * 1024) return null;
    const bytes = await io.read(path, {maxBytes: state.size + 1});
    if (bytes.length !== state.size) return null;
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch { return null; }
}

async function isIndexed(z: any, item: any): Promise<boolean | null> {
  const fulltext = read(z, "FullText");
  if (!fulltext.ok || typeof fulltext.value?.getIndexedState !== "function") return null;
  const indexed = read(fulltext.value, "INDEX_STATE_INDEXED");
  if (!indexed.ok || typeof indexed.value !== "number") return null;
  try {
    const state = await fulltext.value.getIndexedState(item);
    if (state === indexed.value) return true;
    if (typeof state === "number" && state === fulltext.value.INDEX_STATE_UNINDEXED) return false;
    return null;
  }
  catch { return null; }
}

/** Audit local PDF availability and indexing without fetching or changing attachments. */
export async function auditFiles(
  z: any,
  all: any[],
  selected: Set<string>,
  emit: Emit,
  options: { hashDuplicates: boolean },
): Promise<void> {
  const root = storageRoot(z);
  const files: LocalFile[] = [];
  const parentHasPDF = new Set<string>();
  const selectedAtts: Array<{ item: any; key: string; pdf: boolean }> = [];
  const nonSelectedAtts: Array<{ item: any; key: string }> = [];
  for (const item of all) {
    if (!isAttachment(item)) continue;
    const key = keyOf(item);
    if (!key) continue;
    const parent = read(item, "parentKey");
    const pdf = isPDF(item);
    if (pdf && parent.ok && typeof parent.value === "string") parentHasPDF.add(parent.value);
    if (item.attachmentLinkMode === 3) continue;
    if (selected.has(key)) selectedAtts.push({ item, key, pdf });
    else nonSelectedAtts.push({ item, key });
  }

  const selectedPresentSizes = new Set<number>();
  for (let i = 0; i < selectedAtts.length; i += 32) {
    const chunk = selectedAtts.slice(i, i + 32);
    const inspected = await Promise.all(
      chunk.map(async (entry) => {
        const state = await inspectLocal(z, entry.item, root);
        const indexed = state.state === "present" && entry.pdf ? await isIndexed(z, entry.item) : undefined;
        return { entry, state, indexed };
      }),
    );
    for (const { entry, state, indexed } of inspected) {
      files.push(state);
      if (state.state === "present" && state.size !== null) selectedPresentSizes.add(state.size);
      const { key, pdf } = entry;
      emit(key, pdf ? "pdf_status" : "attachment_status", { isPDF: pdf, fileState: state.state, sizeBytes: state.size,
        localReferenceVerified: state.state === "present" },
      "Review the native attachment state; this audit did not download, index, or modify the file.");
      if (state.state === "missing") emit(key, "missing_file", { localReferenceVerified: false },
        "Relink or restore the attachment after confirming the intended local file.");
      if (state.state === "not_downloaded") emit(key, "not_downloaded", { localReferenceVerified: false },
        "Download the attachment manually when it is needed and network access is authorized.");
      if (state.state === "no_permission") emit(key, "file_permission_denied", { localReferenceVerified: false },
        "Check operating system read access to the local attachment.");
      if (state.state === "unknown") emit(key, "file_status_unknown", { localReferenceVerified: false },
        "Check the native attachment location and local status in Zotero.");
      if (indexed !== undefined) {
        if (indexed === null) emit(key, "index_state_uncertain", { indexed: null },
          "Check the native index status. A partial or queued index is not a verified full index.");
        if (indexed === false) emit(key, "not_indexed", { indexed: false },
          "Review Zotero's native full-text indexing status; this audit did not index the file.");
      }
    }
  }

  // Only scan non-selected local attachments when at least one selected attachment is present and comparable by size.
  if (selectedPresentSizes.size > 0) {
    let lastYield = Date.now();
    for (let i = 0; i < nonSelectedAtts.length; i += 64) {
      const chunk = nonSelectedAtts.slice(i, i + 64);
      const inspected = await Promise.all(
        chunk.map(async (entry) => {
          if (entry.item.attachmentLinkMode === undefined && typeof entry.item.loadAllData === "function") {
            await entry.item.loadAllData();
          }
          return inspectLocal(z, entry.item, root);
        }),
      );
      for (const state of inspected) {
        if (state.state === "present" && state.size !== null && selectedPresentSizes.has(state.size)) {
          files.push(state);
        }
      }
      if (Date.now() - lastYield >= 25) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = Date.now();
      }
    }
  }

  for (const item of all) {
    const key = keyOf(item);
    const regular = call(item, "isRegularItem");
    if (!key || isAttachment(item) || !selected.has(key) || !regular.ok || regular.value !== true) continue;
    if (!parentHasPDF.has(key)) emit(key, "no_pdf", { pdfCount: 0 },
      "Review whether this item should have a PDF attachment; none was added.");
  }

  const bySize = new Map<number, LocalFile[]>();
  for (const file of files) if (file.state === "present" && file.size !== null) {
    const group = bySize.get(file.size) ?? [];
    group.push(file);
    bySize.set(file.size, group);
  }
  for (const [sizeBytes, group] of bySize) {
    if (group.length < 2 || !group.some((file) => selected.has(file.key))) continue;
    if (options.hashDuplicates) {
      for (const file of group) file.hash = await localHash(file);
      const byHash = new Map<string, LocalFile[]>();
      for (const file of group) if (file.hash) {
        const peers = byHash.get(file.hash) ?? [];
        peers.push(file); byHash.set(file.hash, peers);
      }
      for (const peers of byHash.values()) if (peers.length > 1) {
        const peerKeys = peers.map((file) => file.key).sort().slice(0,20);
        for (const file of peers) if (selected.has(file.key)) emit(file.key, "duplicate_file_content",
          { sizeBytes, peerKeys, candidateCount: peers.length, hashAlgorithm: "SHA-256" },
          "Review same-content local attachments before deciding whether any duplicate should be changed.");
      }
      const unavailable = group.filter((file) => file.hash === null);
      if (unavailable.length) {
        const peerKeys = group.map((file) => file.key).sort().slice(0,20);
        for (const file of group) if (selected.has(file.key)) emit(file.key, "duplicate_file_candidate",
          { sizeBytes, peerKeys, candidateCount: group.length, hashed: false, hashUnavailable: true },
          "Hashing could not verify this same-size candidate; review it manually.");
      }
    } else {
      const peerKeys = group.map((file) => file.key).sort().slice(0,20);
      for (const file of group) if (selected.has(file.key)) emit(file.key, "duplicate_file_candidate",
        { sizeBytes, peerKeys, candidateCount: group.length, hashed: false },
        "Compare same-size attachments; equal size alone does not establish duplicate content.");
    }
  }
}
