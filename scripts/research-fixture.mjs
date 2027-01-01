// Shared offline mocks for the 2.3 research tool tests. No real filesystem,
// no network, no Zotero runtime: everything is an in-memory model.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

let cachedServer = null;
export async function loadServer() {
  if (cachedServer) return cachedServer;
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  const mod = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  cachedServer = mod.StreamableMCPServer.prototype;
  return cachedServer;
}

function cloneBytes(data) {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  return new TextEncoder().encode(String(data));
}

export function makeFs(initial = {}) {
  const files = new Map();
  const dirs = new Set();
  const symlinks = new Set();
  const reparsePoints = new Set();
  const dirMeta = new Map();
  const fileMeta = new Map();
  const unreadable = new Set();
  let nextAutoEntity = 1;
  const autoEntityIds = Boolean(initial.autoEntityIds);
  for (const dir of initial.dirs ?? []) {
    dirs.add(dir);
    if (autoEntityIds) {
      dirMeta.set(dir, { entityId: `mock-dir:${nextAutoEntity++}`, finalPath: dir });
    }
  }
  if (initial.dirMeta) {
    for (const [k, v] of Object.entries(initial.dirMeta)) dirMeta.set(k, { ...v });
  }
  if (initial.fileMeta) {
    for (const [k, v] of Object.entries(initial.fileMeta)) fileMeta.set(k, { ...v });
  }
  for (const [path, content] of Object.entries(initial.files ?? {})) {
    files.set(path, cloneBytes(content));
    if (autoEntityIds && !fileMeta.has(path)) {
      fileMeta.set(path, { entityId: `mock-file:${nextAutoEntity++}`, finalPath: path });
    }
    // Ensure parent directories exist.
    let idx = path.lastIndexOf("/");
    while (idx > 0) {
      const parent = path.slice(0, idx);
      if (!dirs.has(parent)) {
        dirs.add(parent);
        if (autoEntityIds) {
          dirMeta.set(parent, { entityId: `mock-dir:${nextAutoEntity++}`, finalPath: parent });
        }
      }
      idx = parent.lastIndexOf("/");
    }
  }
  if (initial.symlinks) for (const s of initial.symlinks) symlinks.add(s);
  if (initial.reparsePoints) for (const r of initial.reparsePoints) reparsePoints.add(r);
  if (initial.unreadable) for (const u of initial.unreadable) unreadable.add(u);
  const hooks = { log: [], failWriteTimes: 0, failMoveTimes: 0, throwAfterMove: false, beforeWrite: null, beforeMove: null };
  const api = {
    files, dirs, symlinks, reparsePoints, dirMeta, fileMeta, unreadable, hooks,
    text(path) { const b = files.get(path); return b ? new TextDecoder().decode(b) : null; },
    bytes(path) { return files.get(path) ?? null; },
    existsSync(path) { return files.has(path) || dirs.has(path) || symlinks.has(path) || reparsePoints.has(path); },
    listFiles() { return [...files.keys()].sort(); },
    snapshot() { return [...files.keys()].sort().map(k => [k, Buffer.from(files.get(k)).toString("base64")]); },
    io: {
      async stat(path) {
        if (symlinks.has(path)) return { type: "symbolic", size: 0, reparsePoint: true };
        if (reparsePoints.has(path)) {
          return { type: dirs.has(path) ? "directory" : "regular", size: 0, reparsePoint: true };
        }
        if (dirs.has(path)) return { type: "directory", size: 0, ...(dirMeta.get(path) ?? {}) };
        if (files.has(path)) return { type: "regular", size: files.get(path).length, ...(fileMeta.get(path) ?? {}) };
        throw Object.assign(new Error("nf"), { name: "NotFoundError" });
      },
      async exists(path) { return files.has(path) || dirs.has(path) || symlinks.has(path) || reparsePoints.has(path); },
      async read(path, opts) {
        if (unreadable.has(path)) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        if (symlinks.has(path) || reparsePoints.has(path)) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        if (!files.has(path)) throw Object.assign(new Error("nf"), { name: "NotFoundError" });
        const b = files.get(path);
        return new Uint8Array(b);
      },
      async write(path, data, opts = {}) {
        if (hooks.beforeWrite) await hooks.beforeWrite(path);
        if (hooks.failWriteTimes > 0) { hooks.failWriteTimes--; throw Object.assign(new Error("fail"), { name: "NoModificationAllowedError" }); }
        if (symlinks.has(path) || reparsePoints.has(path)) throw Object.assign(new Error("link"), { name: "NotAllowedError" });
        if (opts && opts.mode === "create" && (files.has(path) || dirs.has(path) || symlinks.has(path) || reparsePoints.has(path))) {
          throw Object.assign(new Error("exists"), { name: "NoOverwriteError" });
        }
        const idx = path.lastIndexOf("/");
        const parent = idx > 0 ? path.slice(0, idx) : "/";
        if (!dirs.has(parent)) throw Object.assign(new Error("parent missing"), { name: "NotFoundError" });
        if (dirs.has(path)) throw Object.assign(new Error("dir"), { name: "InvalidModificationError" });
        const existed = files.has(path);
        files.set(path, cloneBytes(data));
        if (!existed && autoEntityIds) {
          fileMeta.set(path, { entityId: `mock-file:${nextAutoEntity++}`, finalPath: path });
        }
        hooks.log.push({ op: "write", path });
      },
      async makeDirectory(path, opts = {}) {
        if (dirs.has(path)) return;
        if (files.has(path)) throw Object.assign(new Error("exists"), { name: "InvalidModificationError" });
        const sepIdx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
        const parent = sepIdx > 0 ? path.slice(0, sepIdx) : "/";
        if (parent === path) throw Object.assign(new Error("parent missing"), { name: "NotFoundError" });
        if (!dirs.has(parent)) {
          if (!opts.createAncestors) throw Object.assign(new Error("parent missing"), { name: "NotFoundError" });
          await api.io.makeDirectory(parent, opts);
        }
        dirs.add(path);
        if (autoEntityIds) {
          dirMeta.set(path, { entityId: `mock-dir:${nextAutoEntity++}`, finalPath: path });
        }
        hooks.log.push({ op: "mkdir", path });
      },
      async move(src, dest, opts = {}) {
        if (!files.has(src)) throw Object.assign(new Error("nf"), { name: "NotFoundError" });
        if (hooks.beforeMove) await hooks.beforeMove(src, dest);
        if (hooks.failMoveTimes > 0) { hooks.failMoveTimes--; throw Object.assign(new Error("fail"), { name: "NoModificationAllowedError" }); }
        if (files.has(dest) || dirs.has(dest)) {
          if (opts.noOverwrite) throw Object.assign(new Error("exists"), { name: "NoOverwriteError" });
        }
        const idx = dest.lastIndexOf("/");
        const parent = idx > 0 ? dest.slice(0, idx) : "/";
        if (!dirs.has(parent)) {
          if (!opts.createAncestors) throw Object.assign(new Error("parent missing"), { name: "NotFoundError" });
          await api.io.makeDirectory(parent, { createAncestors: true });
        }
        const movedMeta = fileMeta.get(src);
        files.set(dest, files.get(src));
        files.delete(src);
        if (movedMeta) {
          fileMeta.set(dest, { ...movedMeta, finalPath: dest });
          fileMeta.delete(src);
        } else if (autoEntityIds) {
          fileMeta.set(dest, { entityId: `mock-file:${nextAutoEntity++}`, finalPath: dest });
        }
        hooks.log.push({ op: "move", src, dest });
        if (hooks.throwAfterMove) throw Object.assign(new Error("lost response"), { name: "AbortError" });
      },
      async remove(path, opts = {}) {
        if (files.has(path)) { files.delete(path); fileMeta.delete(path); hooks.log.push({ op: "remove", path }); return; }
        if (dirs.has(path)) { dirs.delete(path); dirMeta.delete(path); return; }
        if (!opts.ignoreAbsent) throw Object.assign(new Error("nf"), { name: "NotFoundError" });
      },
    },
  };
  return api;
}

export function makeItem(options) {
  const {
    id, key, libraryID = 1, kind = "regular", parentID = null, parentKey = null,
    fields = {}, tags = [], itemType, creators = [], note = null,
    filename = null, contentType = null, stored = true, isPdf = false, annotations = [],
    deleted = false, children = [],
  } = options;
  const tagRows = tags.map(t => ({ tag: t, type: 0 }));
  const item = {
    id, key, libraryID, parentID, parentKey: parentKey ?? undefined,
    itemType: itemType ?? (kind === "attachment" ? "attachment" : kind === "note" ? "note" : kind === "annotation" ? "annotation" : "journalArticle"),
    deleted,
    attachmentFilename: filename ?? undefined,
    attachmentContentType: contentType ?? undefined,
    isRegularItem: () => kind === "regular",
    isAttachment: () => kind === "attachment",
    isNote: () => kind === "note",
    isAnnotation: () => kind === "annotation",
    isPDFAttachment: () => kind === "attachment" && isPdf,
    isStoredFileAttachment: () => kind === "attachment" && stored,
    getField: (name) => fields[name] ?? "",
    getTags: () => tagRows.slice(),
    getCreators: () => creators.slice(),
    getNote: () => note ?? "",
    getAnnotations: () => annotations.slice(),
    getAttachments: () => children.slice(),
    loadAllData: async () => {},
  };
  return item;
}

export function makeAnnotation(options) {
  const { key, id = 1000, type = "highlight", text = "", comment = "", color = "#ffd400", pageLabel = "1", sortIndex = "00000|000100|100|00001", tags = [] } = options;
  const tagRows = tags.map(t => ({ tag: t }));
  return {
    id, key, libraryID: 1, itemType: "annotation",
    annotationType: type, annotationText: text, annotationComment: comment, annotationColor: color,
    annotationPageLabel: pageLabel, annotationSortIndex: sortIndex,
    isAnnotation: () => true, getTags: () => tagRows.slice(),
  };
}

function makeEntry(fs, path) {
  const entry = {
    get path() { return path; },
    set path(value) { path = value; },
    get leafName() { return path.slice(path.lastIndexOf("/") + 1); },
    get parent() { return makeEntry(fs, path.slice(0, path.lastIndexOf("/")) || "/"); },
    clone() { return makeEntry(fs, path); },
    append(part) { path = path + "/" + part; },
    exists() { return fs.files.has(path) || fs.dirs.has(path) || fs.symlinks.has(path); },
    isSymlink() { return fs.symlinks.has(path); },
    isDirectory() { return fs.dirs.has(path); },
    isFile() { return fs.files.has(path) || fs.symlinks.has(path); },
    isReadable() { return !fs.unreadable.has(path); },
    get fileSize() { const b = fs.files.get(path); return b ? b.length : 0; },
    get directoryEntries() {
      const names = [];
      for (const dir of fs.dirs) if (dir.startsWith(path + "/") && !dir.slice(path.length + 1).includes("/")) names.push(dir.slice(path.length + 1));
      for (const f of fs.files.keys()) if (f.startsWith(path + "/") && !f.slice(path.length + 1).includes("/")) names.push(f.slice(path.length + 1));
      for (const s of fs.symlinks) if (s.startsWith(path + "/") && !s.slice(path.length + 1).includes("/")) names.push(s.slice(path.length + 1));
      let i = 0;
      return { hasMoreElements: () => i < names.length, getNext: () => makeEntry(fs, path + "/" + names[i++]) };
    },
  };
  return entry;
}

export function attachWin32Mock(fs, zotero) {
  const openHandles = new Map();
  let nextHandle = 100;
  let nextFileIdx = 50000;
  const entityToIdx = new Map();
  const pathToIdx = new Map();

  const normPosix = (raw) => {
    const s = String(raw).replace(/^\\\\\?\\/, "").replace(/\\/g, "/");
    return s === "" ? "/" : s;
  };
  const normWin = (p) => normPosix(p).replace(/\//g, "\\");
  const activeConflicts = (pKey, desiredAccess, shareMode) => {
    const wantRead = (desiredAccess & 0x80000000) !== 0;
    const wantWrite = (desiredAccess & 0x40000000) !== 0;
    const wantDelete = (desiredAccess & 0x00010000) !== 0;
    for (const h of openHandles.values()) {
      if (h.path !== pKey) continue;
      if (wantRead && !h.shareRead) return true;
      if (wantWrite && !h.shareWrite) return true;
      if (wantDelete && !h.shareDelete) return true;
      if (h.wantRead && (shareMode & 0x01) === 0) return true;
      if (h.wantWrite && (shareMode & 0x02) === 0) return true;
      if (h.wantDelete && (shareMode & 0x04) === 0) return true;
    }
    return false;
  };
  const resolveEntityTriple = (p, isDir) => {
    const meta = isDir ? fs.dirMeta.get(p) : fs.fileMeta.get(p);
    if (meta && meta.entityId === null) return { vol: 0, hi: 0, lo: 0 };
    if (meta && typeof meta.entityId === "string" && meta.entityId.length > 0) {
      if (!entityToIdx.has(meta.entityId)) entityToIdx.set(meta.entityId, nextFileIdx++);
      return { vol: 0x12345678, hi: 0, lo: entityToIdx.get(meta.entityId) };
    }
    if (!pathToIdx.has(p)) pathToIdx.set(p, nextFileIdx++);
    return { vol: 0x12345678, hi: 0, lo: pathToIdx.get(p) };
  };
  const makePtr = (id) => ({ _id: id, isNull: () => id === -1 || id === 0, toString: () => String(id) });
  function StructType(name, fields) {
    return function StructCtor() {
      const obj = { _name: name, _fields: fields, address: () => obj };
      for (const f of fields) {
        const [k, def] = Object.entries(f)[0];
        obj[k] = def && def._isArray ? new Array(def._len).fill(0) : 0;
      }
      return obj;
    };
  }
  const ctypes = {
    winLastError: 0,
    winapi_abi: "winapi",
    uint32_t: Object.assign((v = 0) => ({ value: v >>> 0, address() { return this; } }), {
      array: (n) => ({ _isArray: true, _len: n, _type: "u32" }),
    }),
    uint8_t: Object.assign((v = 0) => ({ value: v & 0xff, address() { return this; } }), {
      array: (n) => () => new Uint8Array(n),
    }),
    uint16_t: Object.assign((v = 0) => ({ value: v & 0xffff }), {
      array: (n) => ({ _isArray: true, _len: n, _type: "u16" }),
    }),
    int64_t: (v = 0) => ({ value: Number(v), address() { return this; } }),
    intptr_t: "intptr_t",
    bool: "bool",
    voidptr_t: (v = 0) => makePtr(v),
    char16_t: {
      ptr: "char16_ptr",
      array: (len) => (str) => {
        if (typeof str === "string") return str;
        let cur = "";
        return { _len: len, readString: () => cur, _set: (s) => { cur = s; } };
      },
    },
    cast: (ptr) => ({ value: ptr ? ptr._id : -1 }),
    open: () => ({
      declare: (fnName) => {
        if (fnName === "CreateFileW") {
          return (pathBuf, access, share, _sec, disp, _flags) => {
            const p = normPosix(pathBuf);
            const exists = fs.existsSync(p);
            if (disp === 1 && exists) { ctypes.winLastError = 80; return makePtr(-1); }
            if (disp === 3 && !exists) { ctypes.winLastError = 2; return makePtr(-1); }
            const wantData = (access & (0x80000000 | 0x40000000)) !== 0;
            if (wantData && fs.unreadable.has(p)) { ctypes.winLastError = 5; return makePtr(-1); }
            if (activeConflicts(p, access >>> 0, share >>> 0)) { ctypes.winLastError = 32; return makePtr(-1); }
            if (disp === 1) {
              const idx = p.lastIndexOf("/");
              const parent = idx > 0 ? p.slice(0, idx) : "/";
              if (!fs.dirs.has(parent)) { ctypes.winLastError = 3; return makePtr(-1); }
              fs.files.set(p, new Uint8Array(0));
            }
            const id = nextHandle++;
            openHandles.set(id, {
              id,
              path: p,
              isDir: fs.dirs.has(p),
              wantRead: (access & 0x80000000) !== 0,
              wantWrite: (access & 0x40000000) !== 0,
              wantDelete: (access & 0x00010000) !== 0,
              shareRead: (share & 0x01) !== 0,
              shareWrite: (share & 0x02) !== 0,
              shareDelete: (share & 0x04) !== 0,
              pos: 0,
              disposeOnClose: false,
            });
            ctypes.winLastError = 0;
            return makePtr(id);
          };
        }
        if (fnName === "GetFileInformationByHandle") {
          return (handle, infoPtr) => {
            const h = openHandles.get(handle?._id);
            if (!h) { ctypes.winLastError = 6; return false; }
            const isReparse = fs.symlinks.has(h.path) || fs.reparsePoints.has(h.path);
            const eid = resolveEntityTriple(h.path, h.isDir);
            const bytes = fs.files.get(h.path);
            const sz = bytes ? bytes.length : 0;
            infoPtr.dwFileAttributes = (h.isDir ? 0x10 : 0x80) | (isReparse ? 0x400 : 0);
            infoPtr.dwVolumeSerialNumber = eid.vol;
            infoPtr.nFileIndexHigh = eid.hi;
            infoPtr.nFileIndexLow = eid.lo;
            infoPtr.nFileSizeHigh = Math.floor(sz / 0x100000000);
            infoPtr.nFileSizeLow = sz >>> 0;
            return true;
          };
        }
        if (fnName === "GetFinalPathNameByHandleW") {
          return (handle, outBuf, bufLen) => {
            const h = openHandles.get(handle?._id);
            if (!h) return 0;
            const meta = h.isDir ? fs.dirMeta.get(h.path) : fs.fileMeta.get(h.path);
            const rawPath = meta?.finalPath ?? h.path;
            const ext = "\\\\?\\" + normWin(rawPath);
            if (ext.length >= bufLen) return ext.length + 1;
            outBuf._set(ext);
            return ext.length;
          };
        }
        if (fnName === "SetFilePointerEx") {
          return (handle, dist) => {
            const h = openHandles.get(handle?._id);
            if (!h) return false;
            h.pos = Number(dist);
            return true;
          };
        }
        if (fnName === "WriteFile") {
          return (handle, buf, nBytes, outWritten) => {
            const h = openHandles.get(handle?._id);
            if (!h) return false;
            if (fs.hooks.beforeWrite) void fs.hooks.beforeWrite(h.path);
            if (fs.hooks.failWriteTimes > 0) {
              fs.hooks.failWriteTimes--;
              ctypes.winLastError = 5;
              return false;
            }
            const cur = fs.files.get(h.path) ?? new Uint8Array(0);
            const writeLen = Number(nBytes);
            const next = new Uint8Array(Math.max(cur.length, h.pos + writeLen));
            next.set(cur, 0);
            next.set(buf.subarray(0, writeLen), h.pos);
            fs.files.set(h.path, next);
            h.pos += writeLen;
            if (outWritten) outWritten.value = writeLen;
            fs.hooks.log.push({ op: "write", path: h.path });
            return true;
          };
        }
        if (fnName === "ReadFile") {
          return (handle, buf, nBytes, outRead) => {
            const h = openHandles.get(handle?._id);
            if (!h) return false;
            if (fs.unreadable.has(h.path)) { ctypes.winLastError = 5; return false; }
            const data = fs.files.get(h.path) ?? new Uint8Array(0);
            const slice = data.subarray(h.pos, h.pos + Number(nBytes));
            buf.set(slice, 0);
            h.pos += slice.length;
            if (outRead) outRead.value = slice.length;
            return true;
          };
        }
        if (fnName === "SetFileInformationByHandle") {
          return (handle, infoClass, infoBuf) => {
            const h = openHandles.get(handle?._id);
            if (!h) return false;
            if (infoClass === 4) {
              if (fs.hooks.failDispose) { ctypes.winLastError = 5; return false; }
              h.disposeOnClose = Boolean(infoBuf?.DeleteFile);
              return true;
            }
            if (infoClass === 3 || infoClass === 22) {
              const replaceIfExists = (Number(infoBuf?.Flags ?? 0) & 0x01) !== 0;
              const charCount = Math.floor(Number(infoBuf?.FileNameLength ?? 0) / 2);
              const chars = [];
              for (let i = 0; i < charCount; i++) chars.push(infoBuf.FileName[i]);
              const dest = normPosix(String.fromCharCode(...chars));
              if (fs.hooks.beforeMove) void fs.hooks.beforeMove(h.path, dest);
              if (fs.hooks.failMoveTimes > 0) {
                fs.hooks.failMoveTimes--;
                ctypes.winLastError = 5;
                return false;
              }
              if (!replaceIfExists && fs.existsSync(dest)) {
                ctypes.winLastError = 80;
                return false;
              }
              if (fs.existsSync(dest) && activeConflicts(dest, 0x00010000, 0)) {
                ctypes.winLastError = 32;
                return false;
              }
              const srcBytes = fs.files.get(h.path);
              const srcMeta = fs.fileMeta.get(h.path);
              fs.files.set(dest, srcBytes ?? new Uint8Array(0));
              fs.files.delete(h.path);
              if (srcMeta) {
                fs.fileMeta.set(dest, { ...srcMeta, finalPath: dest });
                fs.fileMeta.delete(h.path);
              }
              fs.hooks.log.push({ op: "move", src: h.path, dest });
              h.path = dest;
              return true;
            }
            return false;
          };
        }
        if (fnName === "CloseHandle") {
          return (handle) => {
            const h = openHandles.get(handle?._id);
            if (!h) return false;
            openHandles.delete(h.id);
            if (h.disposeOnClose && fs.files.has(h.path)) {
              fs.files.delete(h.path);
              fs.fileMeta.delete(h.path);
              fs.hooks.log.push({ op: "remove", path: h.path });
            }
            return true;
          };
        }
        throw new Error("Unexpected kernel32 fn: " + fnName);
      },
    }),
  };
  ctypes.StructType = StructType;
  zotero.isWin = true;
  globalThis.ChromeUtils = {
    importESModule: (url) => {
      if (url === "resource://gre/modules/ctypes.sys.mjs") return { ctypes };
      throw new Error("unexpected module " + url);
    },
  };
  return { openHandles };
}

export function setupResearchEnv(options = {}) {
  const {
    items = [], fs = makeFs(), storageBase = "/storage",
    prefs = new Map(), addon = null, betterBibTeX = undefined,
    libraries = null, stats = {}, win32 = false,
  } = options;
  if (!fs.dirs.has(storageBase)) fs.dirs.add(storageBase);
  let reads = 0;
  const PrefStore = prefs;
  const defaultLibraries = [
    { libraryID: 1, name: "User Library", libraryType: "user" },
    { libraryID: 2, name: "Group Library", libraryType: "group" },
  ];
  const libs = libraries ?? defaultLibraries;
  const zotero = {
    Prefs: {
      get: (key) => PrefStore.get(key),
      set: (key, value) => { PrefStore.set(key, value); return true; },
    },
    Libraries: {
      userLibraryID: 1,
      get: (id) => libs.find(l => l.libraryID === id) ?? false,
      getAll: () => libs.map(l => ({ ...l })),
    },
    Groups: { getLibraryIDFromGroupID: (gid) => (gid === 9 ? 2 : false) },
    Items: {
      getAll: async (libraryID) => { reads++; stats.getAllCalls = (stats.getAllCalls ?? 0) + 1; return items.filter(i => i.libraryID === libraryID); },
      getByLibraryAndKeyAsync: async (libraryID, key) => items.find(i => i.libraryID === libraryID && i.key === key) ?? null,
      get: (id) => items.find(i => i.id === id) ?? null,
      getAsync: async (id) => items.find(i => i.id === id) ?? null,
    },
    Collections: { getByLibrary: () => [], getByLibraryAndKeyAsync: async () => null },
    Attachments: {
      getStorageDirectory: (att) => makeEntry(fs, storageBase + "/" + att.key),
      getBaseDirectory: () => makeEntry(fs, storageBase),
    },
    getStorageDirectory: () => makeEntry(fs, storageBase),
    Translate: undefined,
    BetterBibTeX: betterBibTeX,
    Utilities: { Internal: {} },
  };
  if (addon !== null) {
    globalThis.AddonManager = { getAddonByID: async (id) => (addon && addon.id === id ? addon : null) };
  } else {
    delete globalThis.AddonManager;
  }
  globalThis.Zotero = zotero;
  globalThis.IOUtils = fs.io;
  globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
  if (win32) {
    attachWin32Mock(fs, zotero);
  } else {
    delete globalThis.ChromeUtils;
    delete zotero.isWin;
  }
  zotero.debug = () => {};
  zotero.log = () => {};
  zotero.logError = () => {};
  return { Zotero: zotero, fs, prefs: PrefStore, stats, reads: () => reads };
}

export function makeRpc(server) {
  let seq = 0;
  const rpc = async (method, params) => {
    seq += 1;
    return await server.processRequest({ jsonrpc: "2.0", id: seq, method, params });
  };
  const call = async (name, args) => {
    const response = await rpc("tools/call", { name, arguments: args });
    if (response.error) {
      return { ok: false, error: null, rpc: response.error, data: null };
    }
    const text = response.result.content[0].text;
    return { ok: true, error: null, rpc: null, data: JSON.parse(text) };
  };
  const list = async () => (await rpc("tools/list", {})).result.tools;
  return { rpc, call, list };
}
