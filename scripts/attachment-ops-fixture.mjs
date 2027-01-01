// Synthetic in-memory Zotero / IOUtils / PathUtils fixture for the
// write_item.attachmentOps tests. No real files, database or network access.
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";

export async function loadServer() {
  const out = await build({
    entryPoints: [join(ROOT, "src/modules/streamableMCPServer.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  const serverModule = await import(
    "data:text/javascript;base64," +
      Buffer.from(out.outputFiles[0].contents).toString("base64")
  );
  return { StreamableMCPServer: serverModule.StreamableMCPServer };
}

export function makeRpc(server) {
  let seq = 0;
  async function raw(name, args) {
    const response = await server.processRequest({
      jsonrpc: "2.0",
      id: ++seq,
      method: "tools/call",
      params: { name, arguments: args },
    });
    if (response.error) {
      return {
        channel: "rpc",
        error: response.error,
        message: response.error.message,
        code: response.error.code,
        data: response.error.data ?? null,
      };
    }
    const text = response.result?.content?.[0]?.text;
    if (typeof text !== "string") return { channel: "ok", data: null };
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { channel: "ok", data };
  }
  return {
    raw,
    async attachmentOps(args) {
      return raw("write_item", { attachmentOps: args });
    },
  };
}

const PREF_KEY_INTERNAL = PREF_KEY;

export function createAttachmentFixture(options = {}) {
  const functionZotero = options.functionZotero === true;
  const functionNamespaces = options.functionNamespaces === true;
  const unloaded = options.unloaded === true;
  let nextId = 100;
  let keySeq = 0;
  const prefMap = new Map([[PREF_KEY_INTERNAL, false]]);
  const records = new Map();
  const files = new Map(); // normalized path -> { type, path, content: Buffer|null }
  const dirs = new Map(); // normalized path -> { type:'directory', path }
  const storageRoot = "D:/test-data/M07-fixture-storage";

  const calls = {
    getByLibraryAndKeyAsync: [],
    getAsync: [],
    getAll: [],
    unload: 0,
    registerObject: 0,
    importFromFile: [],
    linkFromFile: [],
    linkFromURL: [],
    importSnapshotFromFile: [],
    renameAttachmentFile: [],
    relinkAttachmentFile: [],
    saveTx: [],
    trashTx: [],
    erase: [],
    md5Async: [],
    stat: [],
    read: [],
    fileRename: [],
    fileCopy: 0,
    fileMove: 0,
    storageGet: 0,
    storageRootGet: 0,
  };
  const fail = {};
  const logs = [];
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map((value) => String(value)).join(" ")),
    logError: (...args) => logs.push("ERR " + args.map((value) => String(value)).join(" ")),
    debug: () => {},
  };

  const norm = (p) =>
    String(p).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase();
  const cleanDisplay = (p) =>
    String(p).replace(/\\/g, "/").replace(/\/+/g, "/");

  function makeError(name, message) {
    const error = new Error(message || name);
    error.name = name;
    return error;
  }

  function md5(buffer) {
    return createHash("md5").update(buffer).digest("hex");
  }

  function putFile(path, content) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    files.set(norm(path), { type: "regular", path: cleanDisplay(path), content: data });
    dirs.delete(norm(path));
    return path;
  }
  function putSymlink(path) {
    files.set(norm(path), { type: "symbolic", path: cleanDisplay(path), content: null });
  }
  function putDir(path) {
    const key = norm(path);
    if (!dirs.has(key) && !files.has(key)) {
      dirs.set(key, { type: "directory", path: cleanDisplay(path) });
    }
  }
  function removePath(path) {
    const key = norm(path);
    if (files.delete(key)) return true;
    if (dirs.delete(key)) return true;
    if (pathKeyChildren(key).length) {
      for (const child of pathKeyChildren(key)) {
        files.delete(child);
        dirs.delete(child);
      }
      return true;
    }
    return false;
  }
  function pathKeyChildren(key) {
    const prefix = key + "/";
    return [
      ...files.keys(),
      ...dirs.keys(),
    ].filter((candidate) => candidate.startsWith(prefix));
  }
  function removeDirTree(path) {
    const key = norm(path);
    dirs.delete(key);
    for (const child of pathKeyChildren(key)) {
      files.delete(child);
      dirs.delete(child);
    }
  }
  function copyVirtual(src, dest) {
    const entry = files.get(norm(src));
    if (!entry || entry.type !== "regular") throw makeError("NotFoundError", "source missing");
    files.set(norm(dest), {
      type: "regular",
      path: cleanDisplay(dest),
      content: Buffer.from(entry.content),
    });
    dirs.delete(norm(dest));
  }
  function moveVirtual(src, dest) {
    const key = norm(src);
    const entry = files.get(key);
    if (!entry) throw makeError("NotFoundError", "source missing");
    files.delete(key);
    files.set(norm(dest), { ...entry, path: cleanDisplay(dest) });
  }
  function pathFilename(p) {
    const parts = cleanDisplay(p).split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "";
  }
  function pathParent(p) {
    const value = cleanDisplay(p);
    const index = value.lastIndexOf("/");
    return index <= 0 ? value.slice(0, index + 1) : value.slice(0, index);
  }
  function pathJoin(dir, name) {
    return cleanDisplay(dir).replace(/\/+$/, "") + "/" + name;
  }
  function safeGetFileName(name) {
    if (typeof name !== "string") return "";
    let out = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").replace(/[. ]+$/g, "");
    if (out === "." || out === "..") return "";
    return out;
  }
  function normalizePath(p) {
    let value = cleanDisplay(p);
    if (value.length > 1 && value.endsWith("/") && !/^[A-Za-z]:\/$/.test(value)) {
      value = value.slice(0, -1);
    }
    return value;
  }

  function newKey() {
    keySeq += 1;
    const base = (keySeq + 1000).toString(36).toUpperCase().padStart(4, "0");
    return ("K" + base + "XY").slice(0, 8);
  }
  function newId() {
    nextId += 1;
    return nextId;
  }

  // Libraries
  const libraries = [
    { libraryID: 1, libraryType: "user", name: "User", editable: true, filesEditable: true, hasTrash: true },
    { libraryID: 2, libraryType: "group", name: "GroupEditFilesReadOnly", editable: true, filesEditable: false, hasTrash: true },
    { libraryID: 3, libraryType: "group", name: "GroupReadOnly", editable: false, filesEditable: false, hasTrash: true },
    { libraryID: 4, libraryType: "group", name: "GroupNoTrash", editable: true, filesEditable: true, hasTrash: false },
  ];
  const groupMap = new Map([[77, 2], [88, 3], [99, 4]]);
  const libraryById = new Map(libraries.map((lib) => [lib.libraryID, lib]));

  function getLibrary(id) {
    return libraryById.get(id) || false;
  }

  function recordByKey(libraryID, key) {
    for (const record of records.values()) {
      if (record.libraryID === libraryID && record.key === key) return record;
    }
    return null;
  }
  function recordByKeyAnyLibrary(key) {
    for (const record of records.values()) {
      if (record.key === key) return record;
    }
    return null;
  }

  function makeItem(record, overrides = {}) {
    const item = {};
    let loaded = !unloaded;
    const get = (prop) =>
      Object.prototype.hasOwnProperty.call(overrides, prop)
        ? overrides[prop]
        : prop === "parentID"
          ? record._parentID ?? false
          : prop === "parentKey"
            ? record._parentKey ?? false
            : prop === "attachmentPath"
              ? record._attachmentPath ?? ""
              : prop === "attachmentLinkMode"
                ? record._linkMode ?? 0
                : prop === "attachmentContentType"
                  ? record._contentType ?? ""
                  : prop === "attachmentFilename"
                    ? pathFilename(record._attachmentPath || (record._fields && record._fields.title) || "")
                    : record[prop];
    const props = [
      "id", "key", "libraryID", "deleted", "itemType",
      "attachmentLinkMode", "attachmentContentType", "attachmentPath",
      "attachmentFilename", "parentID", "parentKey",
    ];
    for (const prop of props) {
      Object.defineProperty(item, prop, {
        enumerable: true,
        configurable: true,
        get() { return get(prop); },
        set(value) {
          if (prop === "parentID") {
            if (value === null || value === undefined || value === false || value === 0) {
              record._parentID = null;
              record._parentKey = null;
              return;
            }
            const parent = records.get(value);
            if (!parent) throw makeError("Error", "Parent item not found");
            record._parentID = value;
            record._parentKey = parent.key;
            return;
          }
          if (prop === "parentKey") {
            if (value === null || value === undefined || value === false || value === "") {
              record._parentID = null;
              record._parentKey = null;
              return;
            }
            const parent = recordByKey(record.libraryID, value);
            if (!parent) throw makeError("ZoteroMissingObjectError", "Parent item not found");
            record._parentID = parent.id;
            record._parentKey = parent.key;
            return;
          }
          if (prop === "attachmentPath") {
            record._attachmentPath = value;
            return;
          }
          if (prop === "attachmentLinkMode") {
            record._linkMode = value;
            return;
          }
          if (prop === "attachmentContentType") {
            record._contentType = value;
            return;
          }
          if (prop === "deleted") {
            record.deleted = value;
            return;
          }
          record[prop] = value;
        },
      });
    }
    item.isAttachment = () => record.itemType === "attachment";
    item.isNote = () => record.itemType === "note";
    item.isRegularItem = () => !["attachment", "note", "annotation"].includes(record.itemType);
    item.isEmbeddedImageAttachment = () => record.itemType === "attachment" && record._linkMode === 4;
    item.isStoredFileAttachment = () => record.itemType === "attachment" && [0, 1].includes(record._linkMode ?? 0);
    item.isLinkedFileAttachment = () => record.itemType === "attachment" && record._linkMode === 2;
    item.getField = (field) => {
      if (!loaded) throw makeError("UnloadedDataException", "itemData not loaded");
      if (field === "title") return record._fields.title ?? "";
      if (field === "url") return record._fields.url ?? "";
      return record._fields[field] ?? "";
    };
    item.setField = (field, value) => {
      record._fields[field] = String(value);
    };
    item.getAttachments = () => {
      if (!loaded) throw makeError("UnloadedDataException", "childItems not loaded");
      if (fail.getAttachments) {
        const override = fail.getAttachments(record);
        if (override === "throw") throw makeError("Error", "getAttachments failed");
        if (override !== undefined) return override;
      }
      if (record.itemType === "attachment" || record.itemType === "note") {
        throw makeError("Error", "getAttachments() cannot be called on this item");
      }
      return [...records.values()]
        .filter(
          (child) =>
            child.itemType === "attachment" &&
            child.libraryID === record.libraryID &&
            child._parentID === record.id &&
            child.deleted !== true,
        )
        .map((child) => child.id)
        .sort((a, b) => a - b);
    };
    item.getTags = () => [];
    item.setTags = () => {};
    item.getNotes = () => [];
    item.getCollections = () => [];
    const missingLoadAllData =
      fail.loadAllData === "missing" ||
      (fail.loadAllData === "missingForAttachment" && record.itemType === "attachment");
    if (!missingLoadAllData) {
      item.loadAllData = async () => {
        if (fail.loadAllData === "throw") throw makeError("Error", "loadAllData failed");
        if (typeof fail.loadAllData === "function") {
          const result = await fail.loadAllData(record, item, loaded);
          if (result === "throw") throw makeError("Error", "loadAllData failed");
        }
        loaded = true;
      };
    }
    item.save = async () => {
      calls.saveTx.push({ id: record.id, key: record.key });
      if (fail.saveTx) {
        if (fail.saveTx === "throw") throw makeError("Error", "saveTx failed");
        if (typeof fail.saveTx === "function") {
          const result = fail.saveTx(record, calls.saveTx.length, item);
          if (result === false || result === "throw") throw makeError("Error", "saveTx failed");
        }
      }
      return true;
    };
    item.saveTx = async () => await item.save();
    item.getFilePathAsync = async () => {
      if (record.itemType !== "attachment") return false;
      const linkMode = record._linkMode ?? 0;
      let p = record._attachmentPath || "";
      if (typeof p === "string" && p.startsWith("storage:")) {
        p = pathJoin(pathJoin(storageRoot, record.key), p.slice("storage:".length));
      }
      if (!p) return false;
      if (linkMode === 3) return false;
      const entry = files.get(norm(p));
      if (!entry || entry.type !== "regular") return false;
      return entry.path;
    };
    item.relinkAttachmentFile = async (newPath) => {
      calls.relinkAttachmentFile.push({ id: record.id, newPath });
      if (fail.relinkAttachmentFile) {
        if (fail.relinkAttachmentFile === "throw") throw makeError("Error", "relink failed");
        if (typeof fail.relinkAttachmentFile === "function") {
          const result = await fail.relinkAttachmentFile(record, newPath, item);
          if (result === false || result === "throw") throw makeError("Error", "relink failed");
        }
      }
      const linkMode = record._linkMode ?? 0;
      if (linkMode === 3) throw makeError("Error", "Cannot relink linked URL");
      const fileName = pathFilename(newPath);
      if (fileName.toLowerCase().endsWith(".lnk")) throw makeError("Error", "Cannot relink to Windows shortcut");
      const newName = safeGetFileName(fileName);
      if (!newName) throw makeError("Error", "No valid characters in filename after filtering");
      const storageDir = pathJoin(storageRoot, record.key);
      let finalPath;
      if ([0, 1].includes(linkMode) && norm(pathParent(newPath)) !== norm(storageDir)) {
        putDir(storageDir);
        finalPath = pathJoin(storageDir, newName);
        const source = files.get(norm(newPath));
        if (!source) throw makeError("NotFoundError", "source missing");
        if (files.has(norm(finalPath))) {
          let n = 1;
          while (files.has(norm(finalPath))) {
            finalPath = pathJoin(storageDir, `${n}-${newName}`);
            n += 1;
          }
        }
        copyVirtual(newPath, finalPath);
        calls.fileCopy += 1;
      } else {
        finalPath = pathJoin(pathParent(newPath), newName);
        if (norm(newPath) !== norm(finalPath) && files.has(norm(newPath))) {
          if (files.has(norm(finalPath))) throw makeError("NoModificationAllowedError", "target exists");
          moveVirtual(newPath, finalPath);
          calls.fileMove += 1;
        }
      }
      record._attachmentPath = finalPath;
      await item.saveTx();
      if (fail.afterRelink) {
        await fail.afterRelink(record, newPath, item);
      }
      return true;
    };
    item.renameAttachmentFile = async (newName, options = {}) => {
      const opts = {
        overwrite: false,
        unique: false,
        updateTitle: false,
        out: {},
        ...(typeof options === "object" && options ? options : {}),
      };
      calls.renameAttachmentFile.push({ id: record.id, newName, options: { ...opts, out: undefined } });
      if (fail.renameAttachmentFile) {
        if (fail.renameAttachmentFile === "throw") throw makeError("Error", "rename threw");
        if (fail.renameAttachmentFile === "false") return false;
        if (fail.renameAttachmentFile === "-1") return -1;
        if (fail.renameAttachmentFile === "-2") return -2;
        if (typeof fail.renameAttachmentFile === "function") {
          const result = await fail.renameAttachmentFile(record, newName, opts, item);
          if (result !== undefined) return result;
        }
      }
      const origPath = await item.getFilePathAsync();
      if (!origPath) return false;
      const origFilename = pathFilename(origPath);
      if (origFilename === newName) {
        opts.out.noChange = true;
        return true;
      }
      try {
        const targetPath = pathJoin(pathParent(origPath), newName);
        const sameFileKey = norm(targetPath) === norm(origPath);
        const exists = !sameFileKey && (files.has(norm(targetPath)) || dirs.has(norm(targetPath)));
        if (exists && !opts.overwrite) {
          if (opts.unique) {
            let candidate = targetPath;
            let n = 1;
            while (files.has(norm(candidate))) {
              candidate = pathJoin(pathParent(origPath), `${n}-${newName}`);
              n += 1;
            }
            moveVirtual(origPath, candidate);
            await item.relinkAttachmentFile(candidate);
          } else {
            return -1;
          }
        } else {
          moveVirtual(origPath, targetPath);
          calls.fileMove += 1;
          await item.relinkAttachmentFile(targetPath);
        }
        if (opts.updateTitle) {
          const ext = pathFilename(origPath).includes(".")
            ? pathFilename(origPath).slice(pathFilename(origPath).lastIndexOf("."))
            : "";
          let origFilenameNoExt = origFilename;
          if (ext.length && origFilename.endsWith(ext)) {
            origFilenameNoExt = origFilename.slice(0, origFilename.length - ext.length);
          }
          const origTitle = item.getField("title");
          if (origTitle === origFilename || origTitle === origFilenameNoExt) {
            item.setField("title", newName);
            opts.out.titleUpdated = true;
            await item.saveTx();
          }
        }
        if (fail.afterRename) {
          await fail.afterRename(record, newName, opts, item);
        }
        return true;
      } catch {
        return -2;
      }
    };
    return item;
  }

  function addRecord(record) {
    records.set(record.id, record);
  }

  function addRegular(key, opts = {}) {
    const record = {
      id: opts.id ?? newId(),
      key,
      libraryID: opts.libraryID ?? 1,
      itemType: opts.itemType ?? "journalArticle",
      deleted: opts.deleted === true,
      _parentID: null,
      _parentKey: null,
      _fields: { ...(opts.fields || {}) },
      _linkMode: 0,
      _contentType: "",
      _attachmentPath: "",
    };
    addRecord(record);
    return record;
  }

  function addAttachment(key, opts = {}) {
    const libraryID = opts.libraryID ?? 1;
    const id = opts.id ?? newId();
    const linkMode = opts.linkMode ?? 0;
    const fileName = opts.filename ?? "file.bin";
    const record = {
      id,
      key,
      libraryID,
      itemType: "attachment",
      deleted: opts.deleted === true,
      _parentID: null,
      _parentKey: null,
      _fields: { title: opts.title ?? "", url: opts.url ?? "" },
      _linkMode: linkMode,
      _contentType: opts.contentType ?? "application/octet-stream",
      _attachmentPath: opts.attachmentPath ?? "",
    };
    if (opts.parentKey) {
      const parent = recordByKey(libraryID, opts.parentKey);
      if (!parent) throw new Error("fixture parent missing");
      record._parentID = parent.id;
      record._parentKey = parent.key;
    } else if (opts.parentID) {
      const parent = records.get(opts.parentID);
      if (!parent) throw new Error("fixture parent missing");
      record._parentID = parent.id;
      record._parentKey = parent.key;
    }
    if (opts.stored) {
      const dir = pathJoin(storageRoot, key);
      putDir(dir);
      const path = pathJoin(dir, fileName);
      if (opts.content !== undefined) putFile(path, opts.content);
      record._attachmentPath = path;
      if (!opts.title && opts.autoTitle !== false) record._fields.title = fileName;
      if (opts.contentType === undefined) record._contentType = "application/octet-stream";
    } else if (linkMode === 2) {
      record._attachmentPath = opts.linkPath ?? opts.attachmentPath ?? "";
      if (opts.content !== undefined && record._attachmentPath) putFile(record._attachmentPath, opts.content);
      if (!opts.title && opts.autoTitle !== false) record._fields.title = fileName;
    }
    addRecord(record);
    return record;
  }

  function deleteStorageDirReturningState(key) {
    const dir = pathJoin(storageRoot, key);
    const firstFile = [...files.values()].find((f) => norm(f.path).startsWith(norm(dir) + "/"));
    removeDirTree(dir);
    return { hadDir: dirs.has(norm(dir)), firstFilePath: firstFile ? firstFile.path : null, dirPath: dir };
  }

  const Zotero = {
    debug() {},
    log() {},
    logError() {},
    Prefs: { get: (key, fallback) => (prefMap.has(key) ? prefMap.get(key) : fallback), set: (k, v) => prefMap.set(k, v) },
    Libraries: {
      userLibraryID: 1,
      get: (id) => getLibrary(id),
      getAll: () => libraries.map((lib) => ({ ...lib })),
      getName: (id) => getLibrary(id)?.name ?? "",
    },
    Groups: {
      getLibraryIDFromGroupID: (id) => groupMap.get(id) || false,
      getGroupIDFromLibraryID: (id) => [...groupMap.entries()].find(([, lib]) => lib === id)?.[0] || false,
    },
    Items: {
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        calls.getByLibraryAndKeyAsync.push({ libraryID, key });
        if (fail.getByLibraryAndKeyAsync) {
          const result = await fail.getByLibraryAndKeyAsync(libraryID, key);
          if (result !== undefined) return result;
        }
        const record = recordByKey(libraryID, key);
        return record ? makeItem(record) : false;
      },
      getAsync: async (idOrIds, opts) => {
        calls.getAsync.push({ id: idOrIds, opts: opts ? { ...opts } : null });
        if (fail.getAsync) {
          const result = await fail.getAsync(idOrIds, opts);
          if (result !== undefined) return result;
        }
        if (Array.isArray(idOrIds)) {
          const out = [];
          for (const id of idOrIds) {
            const record = records.get(id);
            if (record) out.push(makeItem(record));
          }
          return out;
        }
        const record = records.get(idOrIds);
        return record ? makeItem(record) : false;
      },
      getAll: async (libraryID, onlyTopLevel, includeDeleted, asIDs) => {
        calls.getAll.push({ libraryID, onlyTopLevel, includeDeleted, asIDs });
        const rows = [...records.values()]
          .filter((r) => r.libraryID === libraryID && (includeDeleted || r.deleted !== true))
          .sort((a, b) => a.id - b.id);
        return asIDs ? rows.map((r) => r.id) : rows.map((r) => makeItem(r));
      },
      unload: (id) => {
        calls.unload += 1;
        if (fail.unload === "throw") throw makeError("Error", "unload failed");
      },
      registerObject: (obj) => {
        calls.registerObject += 1;
      },
      trashTx: async (ids) => {
        calls.trashTx.push([...ids]);
        if (fail.trashTx) {
          if (fail.trashTx === "throw") throw makeError("Error", "trash failed");
          if (typeof fail.trashTx === "function") {
            const result = await fail.trashTx(ids, records);
            if (result === "throw") throw makeError("Error", "trash failed");
            if (result === "handled") return;
          }
        }
        for (const id of ids) {
          const record = records.get(id);
          if (record) record.deleted = true;
        }
        if (fail.trashTx === "throwAfter") throw makeError("Error", "trash notifier failed");
      },
      erase: async (ids) => {
        calls.erase.push([...ids]);
        if (fail.erase) {
          if (fail.erase === "throw") throw makeError("Error", "erase failed");
          if (typeof fail.erase === "function") {
            const result = await fail.erase(ids, records);
            if (result === false || result === "throw") throw makeError("Error", "erase failed");
          }
        }
        for (const id of ids) {
          const record = records.get(id);
          if (!record) continue;
          if (record.itemType === "attachment" && [0, 1].includes(record._linkMode ?? 0)) {
            if (fail.eraseNoCleanup !== true) {
              removeDirTree(pathJoin(storageRoot, record.key));
            }
          }
          records.delete(id);
        }
      },
    },
    Attachments: {
      LINK_MODE_IMPORTED_FILE: 0,
      LINK_MODE_IMPORTED_URL: 1,
      LINK_MODE_LINKED_FILE: 2,
      LINK_MODE_LINKED_URL: 3,
      LINK_MODE_EMBEDDED_IMAGE: 4,
      BASE_PATH_PLACEHOLDER: "attachments:",
      FIND_AVAILABLE_FILE_TYPES: ["application/pdf", "application/epub+zip"],
      getStorageDirectory: (item) => {
        calls.storageGet += 1;
        return { path: pathJoin(storageRoot, item.key) };
      },
      importFromFile: async (options) => {
        calls.importFromFile.push({ ...options });
        const doCreate = async () => {
          if (!options.file || !files.has(norm(options.file))) {
            throw makeError("NotFoundError", "file missing");
          }
          const parent = records.get(options.parentItemID);
          if (!parent) throw makeError("Error", "parent missing");
          const leaf = pathFilename(options.file);
          if (leaf.toLowerCase().endsWith(".lnk")) throw makeError("Error", "Cannot add Windows shortcut");
          const key = newKey();
          const id = newId();
          const dir = pathJoin(storageRoot, key);
          putDir(dir);
          let destName = safeGetFileName(leaf);
          let destPath = pathJoin(dir, destName);
          let n = 1;
          while (files.has(norm(destPath))) {
            const base = destName.includes(".") ? destName.slice(0, destName.lastIndexOf(".")) : destName;
            const ext = destName.includes(".") ? destName.slice(destName.lastIndexOf(".")) : "";
            destPath = pathJoin(dir, `${base}-${n}${ext}`);
            n += 1;
          }
          if (options.moveFile) {
            moveVirtual(options.file, destPath);
            calls.fileMove += 1;
          } else {
            copyVirtual(options.file, destPath);
            calls.fileCopy += 1;
          }
          const record = {
            id,
            key,
            libraryID: parent.libraryID,
            itemType: "attachment",
            deleted: false,
            _parentID: parent.id,
            _parentKey: parent.key,
            _fields: {
              title: options.title !== undefined ? options.title : (options.moveFile ? leaf : pathFilename(destPath)),
              url: "",
            },
            _linkMode: 0,
            _contentType: options.contentType ?? (leaf.toLowerCase().endsWith(".pdf") ? "application/pdf" : leaf.toLowerCase().endsWith(".html") || leaf.toLowerCase().endsWith(".htm") ? "text/html" : "application/octet-stream"),
            _attachmentPath: destPath,
          };
          if (options.title === undefined) record._fields.title = leaf;
          addRecord(record);
          return makeItem(record);
        };
        if (fail.importFromFile) {
          if (fail.importFromFile === "throw") throw makeError("Error", "import failed");
          if (fail.importFromFile === "throwAfterCreate") {
            await doCreate();
            throw makeError("Error", "import failed after create");
          }
          if (typeof fail.importFromFile === "function") {
            const result = await fail.importFromFile(options, doCreate, makeItem, records);
            if (result !== undefined) return result;
          }
        }
        return await doCreate();
      },
      linkFromFile: async (options) => {
        calls.linkFromFile.push({ ...options });
        const doCreate = async () => {
          if (!options.file || !files.has(norm(options.file))) {
            throw makeError("NotFoundError", "file missing");
          }
          const parent = records.get(options.parentItemID);
          if (!parent) throw makeError("Error", "parent missing");
          const leaf = pathFilename(options.file);
          const key = newKey();
          const id = newId();
          const record = {
            id,
            key,
            libraryID: parent.libraryID,
            itemType: "attachment",
            deleted: false,
            _parentID: parent.id,
            _parentKey: parent.key,
            _fields: {
              title: options.title !== undefined ? options.title : leaf,
              url: "",
            },
            _linkMode: 2,
            _contentType: options.contentType ?? (leaf.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream"),
            _attachmentPath: cleanDisplay(options.file),
          };
          addRecord(record);
          return makeItem(record);
        };
        if (fail.linkFromFile) {
          if (fail.linkFromFile === "throw") throw makeError("Error", "link failed");
          if (fail.linkFromFile === "throwAfterCreate") {
            await doCreate();
            throw makeError("Error", "link failed after create");
          }
          if (typeof fail.linkFromFile === "function") {
            const result = await fail.linkFromFile(options, doCreate, makeItem, records);
            if (result !== undefined) return result;
          }
        }
        return await doCreate();
      },
      linkFromURL: async (options) => {
        calls.linkFromURL.push({ ...options });
        const doCreate = async () => {
          const parent = records.get(options.parentItemID);
          if (!parent) throw makeError("Error", "parent missing");
          const url = String(options.url || "");
          let title = options.title;
          if (!title) {
            const rest = url.replace(/^https?:\/\//, "");
            const slash = rest.indexOf("/");
            const host = slash === -1 ? rest : rest.slice(0, slash);
            const pathPart = slash === -1 ? "/" : rest.slice(slash);
            const segments = pathPart.split(/[?#]/)[0].split("/").filter(Boolean);
            title = segments.length ? decodeURIComponent(segments[segments.length - 1]) : host;
            if (!title) title = url;
          }
          const key = newKey();
          const id = newId();
          const record = {
            id,
            key,
            libraryID: parent.libraryID,
            itemType: "attachment",
            deleted: false,
            _parentID: parent.id,
            _parentKey: parent.key,
            _fields: { title, url },
            _linkMode: 3,
            _contentType: url.toLowerCase().split(/[?#]/)[0].endsWith(".pdf") ? "application/pdf" : "",
            _attachmentPath: "",
          };
          addRecord(record);
          return makeItem(record);
        };
        if (fail.linkFromURL) {
          if (fail.linkFromURL === "throw") throw makeError("Error", "url link failed");
          if (fail.linkFromURL === "throwAfterCreate") {
            await doCreate();
            throw makeError("Error", "url link failed after create");
          }
          if (typeof fail.linkFromURL === "function") {
            const result = await fail.linkFromURL(options, doCreate, makeItem, records);
            if (result !== undefined) return result;
          }
        }
        return await doCreate();
      },
      importSnapshotFromFile: async (options) => {
        calls.importSnapshotFromFile.push({ ...options });
        const doCreate = async () => {
          if (!options.file || !files.has(norm(options.file))) {
            throw makeError("NotFoundError", "file missing");
          }
          if (!options.parentItemID && options.contentType === "text/html") {
            throw makeError("Error", "parentItemID not provided");
          }
          const parent = records.get(options.parentItemID);
          if (!parent) throw makeError("Error", "parent missing");
          const fileName = safeGetFileName(pathFilename(options.file));
          const key = newKey();
          const id = newId();
          const dir = pathJoin(storageRoot, key);
          putDir(dir);
          const destPath = pathJoin(dir, fileName);
          copyVirtual(options.file, destPath);
          calls.fileCopy += 1;
          const record = {
            id,
            key,
            libraryID: parent.libraryID,
            itemType: "attachment",
            deleted: false,
            _parentID: parent.id,
            _parentKey: parent.key,
            _fields: { title: options.title ?? "", url: options.url ?? "" },
            _linkMode: 1,
            _contentType: options.contentType ?? "text/html",
            _attachmentPath: options.singleFile ? "storage:" + fileName : destPath,
          };
          addRecord(record);
          return makeItem(record);
        };
        if (fail.importSnapshotFromFile) {
          if (fail.importSnapshotFromFile === "throw") throw makeError("Error", "snapshot failed");
          if (fail.importSnapshotFromFile === "throwAfterCreate") {
            await doCreate();
            throw makeError("Error", "snapshot failed after create");
          }
          if (typeof fail.importSnapshotFromFile === "function") {
            const result = await fail.importSnapshotFromFile(options, doCreate, makeItem, records);
            if (result !== undefined) return result;
          }
        }
        return await doCreate();
      },
    },
    File: {
      getValidFileName: (name) => safeGetFileName(name),
      pathToFile: (path) => ({ path: cleanDisplay(path), leafName: pathFilename(path) }),
      rename: async (origPath, newName, options = {}) => {
        calls.fileRename.push({ origPath, newName, options: { ...options } });
        if (fail.fileRename) {
          if (fail.fileRename === "false") return false;
          if (fail.fileRename === "throw") throw makeError("Error", "file rename failed");
        }
        const target = pathJoin(pathParent(origPath), newName);
        if (files.has(norm(target)) && !options.overwrite) return false;
        moveVirtual(origPath, target);
        calls.fileMove += 1;
        return newName;
      },
    },
    Utilities: {
      Internal: {
        md5Async: async (path) => {
          calls.md5Async.push(cleanDisplay(path));
          if (fail.md5Async) {
            if (fail.md5Async === "throw") throw makeError("Error", "md5 failed");
            if (fail.md5Async === "bad") return "not-a-hash";
            if (fail.md5Async === "false") return false;
            if (typeof fail.md5Async === "function") {
              const result = await fail.md5Async(path);
              if (result !== undefined) return result;
            }
          }
          const entry = files.get(norm(path));
          if (!entry) return false;
          if (entry.type !== "regular") throw makeError("NotReadableError", "not regular");
          return md5(entry.content);
        },
      },
    },
    getStorageDirectory: () => {
      calls.storageRootGet += 1;
      return { path: storageRoot };
    },
    Notifier: { trigger: async () => {} },
  };

  const PathUtilsMock = {
    filename: (p) => pathFilename(p),
    parent: (p) => pathParent(p),
    join: (dir, name) => pathJoin(dir, name),
    normalize: (p) => normalizePath(p),
  };
  const OSPathMock = {
    join: (dir, name) => pathJoin(dir, name),
    normalize: (p) => normalizePath(p),
  };
  const IOUtilsMock = {
    stat: async (path) => {
      calls.stat.push(cleanDisplay(path));
      if (fail.stat) {
        const result = await fail.stat(path);
        if (result !== undefined) return result;
      }
      const key = norm(path);
      if (files.has(key)) {
        const entry = files.get(key);
        if (entry.type === "symbolic") return { type: "symbolic", size: 0 };
        return { type: "regular", size: entry.content.length };
      }
      if (dirs.has(key)) return { type: "directory", size: 0 };
      // Implicit directories for any known child path.
      for (const candidate of [...files.keys(), ...dirs.keys()]) {
        if (candidate.startsWith(key + "/")) return { type: "directory", size: 0 };
      }
      throw makeError("NotFoundError", "not found");
    },
    read: async (path, opts = {}) => {
      calls.read.push({ path: cleanDisplay(path), opts: { ...opts } });
      if (fail.read) {
        if (fail.read === "throw") throw makeError("Error", "read failed");
        if (typeof fail.read === "function") {
          const result = await fail.read(path, opts);
          if (result !== undefined) return result;
        }
      }
      const entry = files.get(norm(path));
      if (!entry) throw makeError("NotFoundError", "not found");
      if (entry.type !== "regular") throw makeError("NotReadableError", "not regular");
      const max = typeof opts.maxBytes === "number" ? opts.maxBytes : entry.content.length;
      return new Uint8Array(entry.content.subarray(0, max));
    },
    exists: async (path) => files.has(norm(path)) || dirs.has(norm(path)),
  };

  const toCallable = (value) => Object.assign(function () {}, value);
  if (functionNamespaces) {
    for (const ns of ["Items", "Libraries", "Groups", "Attachments", "File", "Utilities"]) {
      Zotero[ns] = toCallable(Zotero[ns]);
    }
    Zotero.Utilities.Internal = toCallable(Zotero.Utilities.Internal);
  }
  const exportedZotero = functionZotero ? toCallable(Zotero) : Zotero;

  globalThis.IOUtils = IOUtilsMock;
  globalThis.PathUtils = PathUtilsMock;
  globalThis.OS = { Path: OSPathMock };
  globalThis.Zotero = exportedZotero;

  return {
    shape: { functionZotero, functionNamespaces, unloaded },
    Zotero: exportedZotero,
    IOUtils: IOUtilsMock,
    PathUtils: PathUtilsMock,
    files,
    dirs,
    records,
    calls,
    fail,
    logs,
    storageRoot,
    PREF_KEY: PREF_KEY_INTERNAL,
    setPref(value) { prefMap.set(PREF_KEY_INTERNAL, value); },
    addRegular,
    addAttachment,
    addFile: (path, content) => putFile(path, content),
    addDir: (path) => putDir(path),
    addSymlink: (path) => putSymlink(path),
    removeFile: (path) => removePath(path),
    fileExists: (path) => files.has(norm(path)),
    fileContent: (path) => {
      const entry = files.get(norm(path));
      return entry && entry.type === "regular" ? Buffer.from(entry.content) : null;
    },
    recordByKey,
    recordByKeyAnyLibrary,
    record: (id) => records.get(id) || null,
    item: (id) => {
      const record = records.get(id);
      return record ? makeItem(record) : null;
    },
    itemByKey: (key, libraryID = 1) => {
      const record = recordByKey(libraryID, key);
      return record ? makeItem(record) : null;
    },
    makeItem,
    md5: (value) => {
      const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
      return md5(data);
    },
    pathKey: norm,
    libraries,
    getLibrary,
    mutationCounts() {
      return {
        importFromFile: calls.importFromFile.length,
        linkFromFile: calls.linkFromFile.length,
        linkFromURL: calls.linkFromURL.length,
        importSnapshotFromFile: calls.importSnapshotFromFile.length,
        renameAttachmentFile: calls.renameAttachmentFile.length,
        relinkAttachmentFile: calls.relinkAttachmentFile.length,
        saveTx: calls.saveTx.length,
        trashTx: calls.trashTx.length,
        erase: calls.erase.length,
        fileCopy: calls.fileCopy,
        fileMove: calls.fileMove,
        fileRename: calls.fileRename.length,
      };
    },
  };
}
