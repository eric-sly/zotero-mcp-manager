// M08 note_write / note_write_batch synthetic tests.
// In-memory Zotero mock only: no real library, SQLite, files or network calls.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");
const req = createRequire(join(ROOT, "package.json"));
const Ajv = req("ajv");

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const HEX32 = /^[0-9a-f]{32}$/;
const NATIVE_NOTE_PREFIX = '<div class="zotero-note znv1">';
const NATIVE_NOTE_SUFFIX = "</div>";
const NATIVE_NOTE_WRAPPER_RE = /^<div class="zotero-note znv[0-9]+">[\s\S]*<\/div>$/;
const NATIVE_NOTE_LOAD_PREFIX_RE = /^<div class="zotero-note znv[0-9]+">/;
// DB storage form written by native Item._saveNote (outer wrapper unless the
// text already matches the exact native wrapper regex).
function wrapStoredNote(html) {
  return NATIVE_NOTE_WRAPPER_RE.test(html)
    ? html
    : NATIVE_NOTE_PREFIX + html + NATIVE_NOTE_SUFFIX;
}
function nativeStoredNote(prefix, html, suffix) {
  return NATIVE_NOTE_WRAPPER_RE.test(html) ? html : prefix + html + suffix;
}
// API note text read by native Zotero.Items._loadNotes: unconditionally strips
// the outer native wrapper when the DB value starts with the native wrapper.
function stripNativeNoteWrapper(dbHtml) {
  const m = NATIVE_NOTE_LOAD_PREFIX_RE.exec(dbHtml);
  if (!m) return dbHtml;
  const startLen = m[0].length;
  return dbHtml.substr(startLen, dbHtml.length - startLen - NATIVE_NOTE_SUFFIX.length);
}
// Native-style UnloadedDataException: methods/data that require a data type
// throw until loadAllData() has been awaited on the identified object.
class NativeUnloadedDataError extends Error {
  constructor(dataType) {
    super("UnloadedDataException: " + dataType + " SECRET_NATIVE_UNLOADED");
    this.name = "UnloadedDataException";
    this.dataType = dataType;
  }
}
const FULLY_LOADED = {
  primaryData: true,
  itemData: true,
  creators: true,
  tags: true,
  collections: true,
  relations: true,
  childItems: true,
  note: true,
  attachmentData: true,
};

const READ_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings", "operation_log", "review_coverage",
  "audit_library", "batch_task",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status",
];
const WRITE_TOOLS = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings", "undo", "record_paper_decisions",
  "batch_task_control", "papervault_export",
];
const ALL_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "create_collection", "update_collection",
  "delete_collection", "add_items_to_collection", "remove_items_from_collection",
  "get_item_abstract", "write_note", "write_tag", "write_metadata", "write_item",
  "get_tags", "get_item_types", "get_saved_searches", "preview_import",
  "preview_bibliography_import", "preview_identifiers", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "library_cite", "library_settings", "write_library_settings", "operation_log", "undo", "review_coverage", "record_paper_decisions",
  "audit_library", "batch_task", "batch_task_control",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export",
];

async function bundle(relPath) {
  const { outputFiles } = await build({
    entryPoints: [join(MODULES, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
}
let serverModulePromise;
async function loadServer() {
  serverModulePromise ??= bundle("streamableMCPServer.ts");
  return serverModulePromise;
}

function md5(text) {
  return createHash("md5").update(text, "utf8").digest("hex");
}

function createFixture() {
  let prefValue = true;
  const logs = [];
  const calls = {
    newItem: 0,
    setNote: 0,
    saveTx: 0,
    addToCollection: 0,
    erase: 0,
    eraseTx: 0,
    getByLibraryAndKeyAsync: 0,
    getAsync: 0,
    unload: 0,
    registerObject: 0,
    collectionLookup: 0,
    loadAllData: 0,
    itemLoadAllData: 0,
    collectionLoadAllData: 0,
  };
  const hooks = {
    onSaveTx: null,
    afterStoreWrite: null,
    failErase: false,
    lookupTransform: null,
    collectionLookupTransform: null,
    onIsNote: null,
    onGetNote: null,
    onGetAttachments: null,
    onGetCollections: null,
    onGetAsync: null,
    itemLoadAllDataMode: null,
    collectionLoadAllDataMode: null,
  };
  const libraries = new Map([
    [1, { libraryID: 1, editable: true, filesEditable: true }],
    [2, { libraryID: 2, editable: true, filesEditable: false }],
  ]);
  const groupLibraries = new Map([[7, 2]]);
  const storeItems = new Map();
  const storeCollections = new Map();
  let nextItemId = 100;
  let nextCollectionId = 500;

  function addCollection(spec = {}) {
    const id = spec.id ?? nextCollectionId++;
    if (id >= nextCollectionId) nextCollectionId = id + 1;
    const key = spec.key ?? "COL" + String(id).padStart(5, "0");
    const rec = {
      id,
      key,
      libraryID: spec.libraryID ?? 1,
      deleted: spec.deleted === true,
    };
    storeCollections.set(id, rec);
    return rec;
  }
  function addItem(spec = {}) {
    const id = spec.id ?? nextItemId++;
    if (id >= nextItemId) nextItemId = id + 1;
    const key = spec.key ?? "ITM" + String(id).padStart(5, "0");
    const rec = {
      id,
      key,
      libraryID: spec.libraryID ?? 1,
      type: spec.type ?? "regular",
      deleted: spec.deleted === true,
      html: spec.html ?? "",
      parentID: spec.parentID ?? null,
      parentKey: spec.parentKey ?? null,
      collectionIDs: [...(spec.collectionIDs ?? [])],
      attachmentLinkMode:
        spec.attachmentLinkMode === undefined ? null : spec.attachmentLinkMode,
      cachedLoaded: spec.cachedLoaded === true,
      createdByCtor: false,
    };
    storeItems.set(id, rec);
    return rec;
  }
  function patchItem(id, patch) {
    const rec = storeItems.get(id);
    if (!rec) throw new Error("missing item");
    Object.assign(rec, patch);
    return rec;
  }
  // Writes the DB storage form directly (simulates external persistence).
  function setStoredHtml(id, html) {
    const rec = storeItems.get(id);
    if (!rec) throw new Error("missing item");
    rec.html = html;
    return rec;
  }
  function getStoredHtml(id) {
    const rec = storeItems.get(id);
    return rec ? rec.html : null;
  }
  function removeItem(id) {
    return storeItems.delete(id);
  }
  function addEmbedded(noteRec, key, linkMode = 4, deleted = false) {
    return addItem({
      key,
      libraryID: noteRec.libraryID,
      type: "attachment",
      parentID: noteRec.id,
      parentKey: noteRec.key,
      attachmentLinkMode: linkMode,
      deleted,
    });
  }
  function resolveParent(parentKey, libraryID) {
    if (!parentKey) return null;
    for (const rec of storeItems.values()) {
      if (rec.libraryID === libraryID && rec.key === parentKey) return rec;
    }
    return null;
  }

  function makeItemObject(rec, options = {}) {
    let loaded = options.unloaded === true ? false : true;
    const requireItemData = (dataType) => {
      if (!loaded) throw new NativeUnloadedDataError(dataType);
    };
    const self = {
      _type: rec.type,
      _persisted: storeItems.has(rec.id),
      _createdByCtor: rec.createdByCtor === true,
      _cachedLoaded: rec.cachedLoaded === true,
      _identified: true,
      _loaded: loaded ? { ...FULLY_LOADED } : { primaryData: true },
      id: rec.id,
      key: rec.key,
      libraryID: rec.libraryID,
      _deleted: rec.deleted === true,
      // API note text (native _loadNotes strips the outer DB wrapper).
      _noteText: typeof rec.html === "string" ? stripNativeNoteWrapper(rec.html) : "",
      parentItemID: rec.parentID,
      parentID: rec.parentID,
      parentKey: rec.parentKey,
      _linkMode: rec.attachmentLinkMode,
      _collections: [...rec.collectionIDs],
    };
    Object.defineProperty(self, "deleted", {
      enumerable: true,
      get() {
        requireItemData("primaryData");
        return self._deleted === true;
      },
      set(value) {
        requireItemData("primaryData");
        self._deleted = value === true;
      },
    });
    Object.defineProperty(self, "attachmentLinkMode", {
      enumerable: true,
      get() {
        requireItemData("attachmentData");
        return self._linkMode;
      },
      set(value) {
        requireItemData("attachmentData");
        self._linkMode = value;
      },
    });
    self.isNote = function () {
      requireItemData("primaryData");
      if (hooks.onIsNote) {
        const v = hooks.onIsNote(self);
        if (v !== undefined) return v;
      }
      return self._type === "note";
    };
    self.isRegularItem = function () {
      requireItemData("primaryData");
      return self._type === "regular";
    };
    self.isAttachment = function () {
      requireItemData("attachmentData");
      return self._type === "attachment";
    };
    self.getNote = function () {
      requireItemData("note");
      if (hooks.onGetNote) {
        const v = hooks.onGetNote(self);
        if (v && v.__throw) throw new Error("SECRET_NATIVE_GETNOTE_TEXT");
        if (v && Object.prototype.hasOwnProperty.call(v, "__return")) {
          return v.__return;
        }
      }
      return self._noteText;
    };
    self.setNote = function (text) {
      requireItemData("note");
      calls.setNote++;
      if (self._type !== "note" && self._type !== "attachment") {
        throw new Error("SECRET_NATIVE_SETNOTE_TYPE");
      }
      if (typeof text !== "string") {
        throw new Error("SECRET_NATIVE_SETNOTE_ARG");
      }
      const next = text
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
        .trim();
      if (next === self._noteText) return false;
      self._noteText = next;
      return true;
    };
    self.addToCollection = function (collectionID) {
      requireItemData("collections");
      calls.addToCollection++;
      const col = storeCollections.get(Number(collectionID));
      if (!col) throw new Error("SECRET_NATIVE_COLLECTION_MISSING");
      if (!self._collections.includes(col.id)) self._collections.push(col.id);
    };
    self.addTag = function () {};
    self.getTags = function () {
      requireItemData("tags");
      return [];
    };
    self.getCollections = function () {
      requireItemData("collections");
      if (hooks.onGetCollections) {
        const v = hooks.onGetCollections(self);
        if (v !== undefined) return v;
      }
      return self._collections.filter((cid) => {
        const col = storeCollections.get(cid);
        if (!col) throw new Error("SECRET_NATIVE_COLLECTION_MISSING");
        return !col.deleted;
      });
    };
    self.getAttachments = function () {
      requireItemData("childItems");
      if (hooks.onGetAttachments) {
        const v = hooks.onGetAttachments(self);
        if (v !== undefined) return v;
      }
      const ids = [];
      for (const child of storeItems.values()) {
        if (
          child.libraryID === self.libraryID &&
          child.parentID === self.id &&
          child.type === "attachment" &&
          !child.deleted
        ) {
          ids.push(child.id);
        }
      }
      ids.sort((a, b) => a - b);
      return ids;
    };
    const snapshot = () => {
      let parentKey = self.parentKey ?? null;
      let parentID = self.parentItemID ?? self.parentID ?? null;
      if (parentKey && !parentID) {
        const parent = resolveParent(parentKey, self.libraryID);
        if (!parent) throw new Error("SECRET_NATIVE_MISSING_PARENT");
        parentID = parent.id;
      }
      if (!parentKey) parentID = null;
      return {
        id: self.id,
        key: self.key,
        libraryID: self.libraryID,
        type: self._type,
        deleted: self.deleted === true,
        // API note text; saveTx below applies the native _saveNote DB wrapper.
        html: self._noteText,
        parentID,
        parentKey,
        collectionIDs: [...self._collections],
        attachmentLinkMode: self.attachmentLinkMode,
        cachedLoaded: self._cachedLoaded === true,
        createdByCtor: self._createdByCtor === true,
      };
    };
    self.saveTx = async function () {
      calls.saveTx++;
      const callIndex = calls.saveTx;
      let rec;
      try {
        rec = snapshot();
      } catch {
        throw new Error("SECRET_NATIVE_SAVE_SNAPSHOT");
      }
      let action;
      if (hooks.onSaveTx) {
        action = await hooks.onSaveTx(rec, self, callIndex);
      }
      if (action === "throwBefore") {
        throw new Error("SECRET_NATIVE_SAVE_BEFORE");
      }
      // Simulate native Zotero Item._saveNote: text not matching the exact
      // native wrapper regex is stored in the DB as Zotero.Notes.notePrefix +
      // text + noteSuffix; text matching it is stored as-is. Fresh read-back
      // then goes through _loadNotes stripping (makeItemObject above).
      let nativePrefix = NATIVE_NOTE_PREFIX;
      let nativeSuffix = NATIVE_NOTE_SUFFIX;
      try {
        const notes = globalThis.Zotero && globalThis.Zotero.Notes;
        if (notes && typeof notes.notePrefix === "string" && notes.notePrefix.length > 0) {
          nativePrefix = notes.notePrefix;
        }
        if (notes && typeof notes.noteSuffix === "string" && notes.noteSuffix.length > 0) {
          nativeSuffix = notes.noteSuffix;
        }
      } catch {
        // fall back to the native defaults if a test injected a throwing getter
      }
      rec.html = nativeStoredNote(nativePrefix, rec.html, nativeSuffix);
      storeItems.set(rec.id, rec);
      self._persisted = true;
      if (hooks.afterStoreWrite) {
        await hooks.afterStoreWrite(storeItems.get(rec.id), callIndex, rec);
      }
      if (action === "throwAfter") {
        throw new Error("SECRET_NATIVE_SAVE_AFTER");
      }
    };
    const eraseImpl = () => {
      if (hooks.failErase) throw new Error("SECRET_NATIVE_ERASE_FAIL");
      storeItems.delete(self.id);
    };
    self.eraseTx = async function () {
      calls.eraseTx++;
      eraseImpl();
    };
    self.erase = async function () {
      calls.erase++;
      eraseImpl();
    };
    const loadMode = hooks.itemLoadAllDataMode;
    if (loadMode === "missing") {
      // omit loadAllData to simulate missing native API
    } else if (loadMode === "non_function") {
      self.loadAllData = "not-a-function";
    } else {
      self.loadAllData = async function () {
        calls.loadAllData++;
        calls.itemLoadAllData++;
        if (hooks.itemLoadAllDataMode === "throw") {
          throw new Error("SECRET_NATIVE_LOADALLDATA_TEXT");
        }
        if (hooks.itemLoadAllDataMode === "noop") return;
        loaded = true;
        self._loaded = { ...FULLY_LOADED };
      };
    }
    return self;
  }

  function makeCollectionObject(rec, options = {}) {
    let loaded = options.unloaded === true ? false : true;
    const requireCollectionData = (dataType) => {
      if (!loaded) throw new NativeUnloadedDataError(dataType);
    };
    const self = {
      _identified: true,
      _loaded: loaded ? { primaryData: true, data: true } : { primaryData: true },
      id: rec.id,
      key: rec.key,
      libraryID: rec.libraryID,
      _deleted: rec.deleted === true,
    };
    Object.defineProperty(self, "deleted", {
      enumerable: true,
      get() {
        requireCollectionData("deleted");
        return self._deleted === true;
      },
      set(value) {
        requireCollectionData("deleted");
        self._deleted = value === true;
      },
    });
    const loadMode = hooks.collectionLoadAllDataMode;
    if (loadMode === "missing") {
      // omit loadAllData to simulate missing native API
    } else if (loadMode === "non_function") {
      self.loadAllData = "not-a-function";
    } else {
      self.loadAllData = async function () {
        calls.loadAllData++;
        calls.collectionLoadAllData++;
        if (hooks.collectionLoadAllDataMode === "throw") {
          throw new Error("SECRET_NATIVE_LOADALLDATA_TEXT");
        }
        if (hooks.collectionLoadAllDataMode === "noop") return;
        loaded = true;
        self._loaded = { primaryData: true, data: true };
      };
    }
    return self;
  }

  function ItemCtor(type) {
    if (type !== "note") {
      throw new Error("SECRET_NATIVE_ITEM_TYPE");
    }
    calls.newItem++;
    const id = nextItemId++;
    const rec = {
      id,
      key: "NEW" + String(id).padStart(5, "0"),
      libraryID: 0,
      type: "note",
      deleted: false,
      html: "",
      parentID: null,
      parentKey: null,
      collectionIDs: [],
      attachmentLinkMode: null,
      cachedLoaded: true,
      createdByCtor: true,
    };
    return makeItemObject(rec);
  }
  ItemCtor.prototype = {
    loadAllData: async function () {},
    eraseTx: function () {},
    erase: function () {},
  };

  const Zotero = {
    Prefs: {
      get: (key, fallback) => (key === PREF_KEY ? prefValue : fallback),
    },
    Notes: {
      notePrefix: NATIVE_NOTE_PREFIX,
      noteSuffix: NATIVE_NOTE_SUFFIX,
    },
    Libraries: {
      userLibraryID: 1,
      get: (id) => libraries.get(id),
    },
    Groups: {
      getLibraryIDFromGroupID: (id) => groupLibraries.get(id) || false,
      getGroupIDFromLibraryID: (id) => {
        for (const [gid, lid] of groupLibraries) if (lid === id) return gid;
        return false;
      },
    },
    Item: ItemCtor,
    Items: {
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        calls.getByLibraryAndKeyAsync++;
        let found = null;
        for (const rec of storeItems.values()) {
          if (rec.libraryID === libraryID && rec.key === key) {
            found = rec;
            break;
          }
        }
        if (!found) return false;
        let copy = found;
        if (hooks.lookupTransform) {
          const transformed = hooks.lookupTransform({ ...found }, "item", key);
          if (transformed) copy = transformed;
        }
        // getByLibraryAndKeyAsync loads only primaryData for uncached items;
        // items created via the native constructor/cached fixtures behave like
        // already-loaded cache hits (used by the legacy write_note regression).
        const loadedCacheHit =
          copy && (copy.cachedLoaded === true || copy.createdByCtor === true);
        return makeItemObject(copy, { unloaded: !loadedCacheHit });
      },
      getAsync: async (id, options) => {
        calls.getAsync++;
        void options;
        if (hooks.onGetAsync) {
          const v = hooks.onGetAsync(id);
          if (v !== undefined) return v;
        }
        const rec = storeItems.get(id);
        if (!rec) return false;
        return makeItemObject(rec, { unloaded: true });
      },
      unload: (id) => {
        calls.unload++;
        void id;
      },
      registerObject: (obj) => {
        calls.registerObject++;
        void obj;
      },
      erase: async (ids) => {
        calls.erase++;
        if (hooks.failErase) throw new Error("SECRET_NATIVE_ERASE_FAIL");
        for (const id of ids) storeItems.delete(id);
      },
    },
    Collections: {
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        calls.collectionLookup++;
        let found = null;
        for (const col of storeCollections.values()) {
          if (col.libraryID === libraryID && col.key === key) {
            found = col;
            break;
          }
        }
        if (!found) return false;
        if (hooks.collectionLookupTransform) {
          const transformed = hooks.collectionLookupTransform({ ...found }, key);
          if (transformed) return transformed;
        }
        return makeCollectionObject(found, { unloaded: true });
      },
    },
  };

  globalThis.Zotero = Zotero;
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map((v) => String(v)).join(" ")),
    logError: (...args) => logs.push(args.map((v) => String(v)).join(" ")),
    debug: (...args) => logs.push(args.map((v) => String(v)).join(" ")),
  };

  return {
    calls,
    hooks,
    logs,
    libraries,
    storeItems,
    storeCollections,
    addItem,
    addCollection,
    patchItem,
    setStoredHtml,
    getStoredHtml,
    removeItem,
    addEmbedded,
    setPref(value) {
      prefValue = value;
    },
    mutationCounts() {
      return {
        newItem: calls.newItem,
        setNote: calls.setNote,
        saveTx: calls.saveTx,
        addToCollection: calls.addToCollection,
        erase: calls.erase,
        eraseTx: calls.eraseTx,
      };
    },
    readCalls() {
      return {
        getByLibraryAndKeyAsync: calls.getByLibraryAndKeyAsync,
        getAsync: calls.getAsync,
        unload: calls.unload,
        registerObject: calls.registerObject,
        collectionLookup: calls.collectionLookup,
        loadAllData: calls.loadAllData,
      };
    },
    storedCount() {
      return storeItems.size;
    },
  };
}

let requestCounter = 0;
function nextRequestId(prefix = "req") {
  requestCounter++;
  return prefix + "-m08-" + String(requestCounter).padStart(6, "0");
}

async function setup(enabled = true) {
  const fx = createFixture();
  fx.setPref(enabled);
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  return { fx, server };
}

function makeRpc(server) {
  let id = 0;
  async function raw(method, params = {}) {
    const requestId = ++id;
    const response = await server.processRequest({
      jsonrpc: "2.0",
      id: requestId,
      method,
      params,
    });
    if (response.error) {
      return {
        channel: "rpc",
        code: response.error.code,
        message: response.error.message,
        data: response.error.data ?? null,
      };
    }
    const text =
      response.result &&
      response.result.content &&
      response.result.content[0] &&
      response.result.content[0].text;
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { channel: "ok", data, result: response.result };
  }
  async function callTool(name, args) {
    return raw("tools/call", { name, arguments: args });
  }
  return { raw, callTool };
}

function ok(result) {
  assert.equal(result.channel, "ok", JSON.stringify(result));
  return result.data;
}

function rpcError(result, code, tool = "note_write") {
  assert.equal(result.channel, "rpc", JSON.stringify(result));
  assert.equal(result.code, -32603, JSON.stringify(result));
  assert.match(
    result.message,
    new RegExp("^Error executing " + tool + ": " + code + ": "),
    result.message,
  );
  assert.equal(result.data && result.data.code, code, result.message);
  return result;
}

function zeroMutations(fx) {
  assert.deepEqual(fx.mutationCounts(), {
    newItem: 0,
    setNote: 0,
    saveTx: 0,
    addToCollection: 0,
    erase: 0,
    eraseTx: 0,
  });
}

function noteArgs(overrides = {}) {
  return {
    action: "create",
    requestId: nextRequestId("nw"),
    contentFormat: "html",
    content: "<p>synthetic note body</p>",
    ...overrides,
  };
}

async function previewTool(rpc, tool, args) {
  return rpc.callTool(tool, args);
}

async function previewAndExecute(rpc, tool, args) {
  const preview = ok(await rpc.callTool(tool, args));
  assert.equal(preview.success, true);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.mode, "preview");
  assert.match(preview.previewDigest, HEX32);
  const executed = ok(
    await rpc.callTool(tool, {
      ...args,
      execute: true,
      expectedDigest: preview.previewDigest,
    }),
  );
  return { preview, executed };
}

function assertNoSecrets(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, "leaked: " + secret);
  }
}

test("setup sanity: mock fixture and server bundle load without touching Zotero data", async () => {
  const { fx, server } = await setup(false);
  assert.ok(server);
  assert.ok(fx);
  const { StreamableMCPServer } = await loadServer();
  assert.ok(StreamableMCPServer);
});

test("tool registry and lists: 30 read (old 25 unchanged + 2.3 reads) + 21 write (note_write 12th, note_write_batch 13th, annotate_pdf 14th, reader_open 15th, library_delete 16th, papervault_export last), enabled 51", async () => {
  const { fx, server } = await setup(false);
  const toolsDisabled = server.getVisibleTools().map((t) => t.name);
  assert.deepEqual(toolsDisabled, READ_TOOLS);
  assert.deepEqual(server.getStatus().availableTools, READ_TOOLS);
  const listResp = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  assert.deepEqual(
    listResp.result.tools.map((t) => t.name),
    READ_TOOLS,
  );
  fx.setPref(true);
  const allDefs = server.getToolDefinitions();
  assert.equal(allDefs.length, 51);
  assert.deepEqual(
    allDefs.map((t) => t.name),
    ALL_TOOLS,
  );
  assert.equal(allDefs[30].name, "note_write");
  assert.equal(allDefs[31].name, "note_write_batch");
  assert.equal(allDefs[32].name, "annotate_pdf");
  assert.equal(allDefs[33].name, "reader_open");
  assert.equal(allDefs[34].name, "library_delete");
  assert.equal(allDefs[35].name, "library_cite");
  const visibleEnabled = server.getVisibleTools().map((t) => t.name);
  assert.deepEqual(visibleEnabled, ALL_TOOLS);
  assert.deepEqual(server.getStatus().availableTools, ALL_TOOLS);
  const writeOrder = ALL_TOOLS.filter((n) => WRITE_TOOLS.includes(n));
  assert.deepEqual(writeOrder, WRITE_TOOLS);
  assert.equal(
    WRITE_TOOLS.indexOf("write_note"),
    5,
    "legacy write_note keeps its original position",
  );
  assert.equal(WRITE_TOOLS.indexOf("note_write"), 11);
  assert.equal(WRITE_TOOLS.indexOf("note_write_batch"), 12);
  assert.equal(WRITE_TOOLS.indexOf("annotate_pdf"), 13);
  assert.equal(WRITE_TOOLS.indexOf("reader_open"), 14);
  assert.equal(WRITE_TOOLS.indexOf("library_delete"), 15);
  const listEnabled = await server.processRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.deepEqual(
    listEnabled.result.tools.map((t) => t.name),
    ALL_TOOLS,
  );
  const noteTool = allDefs.find((t) => t.name === "note_write");
  assert.equal(noteTool.inputSchema.additionalProperties, false);
  assert.equal(noteTool.inputSchema.oneOf.length, 3);
  assert.equal(noteTool.inputSchema.properties.libraryRef.pattern, "^(user|group/[1-9][0-9]*)$");
  assert.equal("parentID" in noteTool.inputSchema.properties, false);
  assert.equal("noteID" in noteTool.inputSchema.properties, false);
  const batchTool = allDefs.find((t) => t.name === "note_write_batch");
  assert.equal(batchTool.inputSchema.additionalProperties, false);
  assert.equal(batchTool.inputSchema.properties.items.maxItems, 50);
  assert.equal(batchTool.inputSchema.properties.items.items.additionalProperties, false);
  assert.equal(batchTool.inputSchema.properties.items.items.oneOf.length, 3);
  assert.equal(
    "execute" in batchTool.inputSchema.properties.items.items.properties,
    false,
  );
});

test("default-disabled gate rejects all note_write and note_write_batch calls before parsing with no echo or lookups", async () => {
  const { fx, server } = await setup(false);
  const rpc = makeRpc(server);
  const reqId = nextRequestId("guard");
  const sentinel = "M08_DISABLED_SENTINEL_RAW";
  const base = {
    action: "create",
    requestId: reqId,
    contentFormat: "html",
    content: "<p>" + sentinel + "</p>",
    parentKey: "PARENT01",
  };
  const cases = [
    ["create_preview", base],
    ["update_preview", { action: "update", requestId: nextRequestId("guard"), contentFormat: "html", content: "<p>" + sentinel + "</p>", noteKey: "NOTE0001" }],
    ["append_preview", { action: "append", requestId: nextRequestId("guard"), contentFormat: "markdown", content: sentinel, noteKey: "NOTE0001" }],
    ["execute_fake_digest", { ...base, execute: true, expectedDigest: "a".repeat(32) }],
    ["invalid_request", { action: "create", requestId: "bad", contentFormat: "html", content: sentinel, extra: sentinel }],
    ["mixed_library", { ...base, libraryRef: "user", unknown: sentinel }],
    ["non_object", sentinel],
  ];
  for (const [label, args] of cases) {
    const r = await rpc.callTool("note_write", args);
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.code, -32603, label);
    assert.match(r.message, /write operations are currently disabled/i, label);
    const text = JSON.stringify(r);
    assert.equal(text.includes(sentinel), false, label + " echoed sentinel");
    assert.equal(text.includes(reqId), false, label + " echoed requestId");
  }
  const batchCases = [
    ["empty", { items: [] }],
    ["one_item", { items: [{ ...base }] }],
    ["invalid", { items: [{ ...base, extra: sentinel }] }],
    ["fake_digest", { items: [{ ...base }], execute: true, expectedDigest: "a".repeat(32) }],
  ];
  for (const [label, args] of batchCases) {
    const r = await rpc.callTool("note_write_batch", args);
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.code, -32603, label);
    assert.match(r.message, /write operations are currently disabled/i, label);
    const text = JSON.stringify(r);
    assert.equal(text.includes(sentinel), false, label + " echoed sentinel");
    assert.equal(text.includes(reqId), false, label + " echoed requestId");
  }
  assert.equal(fx.calls.getByLibraryAndKeyAsync, 0);
  assert.equal(fx.calls.getAsync, 0);
  assert.equal(fx.calls.collectionLookup, 0);
  zeroMutations(fx);
});

test("strict schema under Ajv and runtime: unknown/missing/cross-action fields, types, requestId, content, digest gates", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const tools = server.getToolDefinitions();
  const noteSchema = tools.find((t) => t.name === "note_write").inputSchema;
  const batchSchema = tools.find((t) => t.name === "note_write_batch").inputSchema;
  const validateNote = new Ajv({ allErrors: true, logger: false }).compile(noteSchema);
  const validateBatch = new Ajv({ allErrors: true, logger: false }).compile(batchSchema);
  const rid = nextRequestId("schema");
  const goodNote = [
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>" },
    { action: "create", requestId: rid, contentFormat: "markdown", content: "x", parentKey: "PARENT01" },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", collectionKeys: ["COLL00001"] },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", execute: true, expectedDigest: "a".repeat(32), libraryRef: "user" },
    { action: "update", requestId: rid, contentFormat: "html", content: "<p>x</p>", noteKey: "NOTE0001" },
    { action: "append", requestId: rid, contentFormat: "markdown", content: "x", noteKey: "NOTE0001", libraryID: 1 },
  ];
  for (const def of goodNote) assert.equal(validateNote(def), true, JSON.stringify(def));
  const badNote = [
    [],
    null,
    "x",
    {},
    { action: "delete", requestId: rid, contentFormat: "html", content: "<p>x</p>" },
    { action: "create", requestId: "short", contentFormat: "html", content: "<p>x</p>" },
    { action: "create", requestId: rid, contentFormat: "html" },
    { action: "create", requestId: rid, contentFormat: "auto", content: "<p>x</p>" },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", extra: 1 },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", noteKey: "NOTE0001" },
    { action: "update", requestId: rid, contentFormat: "html", content: "<p>x</p>" },
    { action: "update", requestId: rid, contentFormat: "html", content: "<p>x</p>", noteKey: "NOTE0001", parentKey: "PARENT01" },
    { action: "append", requestId: rid, contentFormat: "html", content: "<p>x</p>", noteKey: "NOTE0001", collectionKeys: ["COLL00001"] },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", collectionKeys: [] },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", collectionKeys: Array(11).fill("C") },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", collectionKeys: ["C", "C"] },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", execute: "yes" },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", execute: false, expectedDigest: "a".repeat(32) },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", execute: true, expectedDigest: "XYZ" },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", libraryID: 0 },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", libraryID: 1.5 },
    { action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", libraryRef: "group/0" },
  ];
  for (const def of badNote) assert.equal(validateNote(def), false, JSON.stringify(def));
  const goodBatch = [
    { items: [{ action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>" }] },
    { items: [{ action: "append", requestId: rid, contentFormat: "markdown", content: "x", noteKey: "NOTE0001" }], execute: true, expectedDigest: "a".repeat(32) },
  ];
  for (const def of goodBatch) assert.equal(validateBatch(def), true, JSON.stringify(def));
  const badBatch = [
    {},
    { items: [] },
    { items: Array(51).fill({ action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>" }) },
    { items: [{ action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", execute: true }] },
    { items: [{ action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>", libraryID: 1 }] },
    { items: [{ action: "create", requestId: rid, contentFormat: "html", content: "<p>x</p>" }], extra: 1 },
  ];
  for (const def of badBatch) assert.equal(validateBatch(def), false, JSON.stringify(def));

  const requestBase = {
    action: "create",
    requestId: nextRequestId("rt"),
    contentFormat: "html",
    content: "<p>ok</p>",
    parentKey: "NO_SUCH_PARENT",
  };
  const badCalls = [
    ["unknown_prop", { ...requestBase, extra: 1 }],
    ["missing_content", { action: "create", requestId: nextRequestId("rt"), contentFormat: "html" }],
    ["cross_action", { action: "update", requestId: nextRequestId("rt"), contentFormat: "html", content: "<p>x</p>", noteKey: "N1", parentKey: "P1" }],
    ["create_note_key", { action: "create", requestId: nextRequestId("rt"), contentFormat: "html", content: "<p>x</p>", noteKey: "N1" }],
    ["array", [requestBase]],
    ["non_object", "x"],
    ["bad_library_ref", { ...requestBase, libraryRef: "group/0" }],
    ["bad_library_id", { ...requestBase, libraryID: 0 }],
    ["bad_request_id", { ...requestBase, requestId: "short" }],
    ["bad_request_id_chars", { ...requestBase, requestId: "bad id with spaces" }],
    ["bad_parent_key", { ...requestBase, parentKey: " BADKEY " }],
    ["content_control", { ...requestBase, content: "<p>bad\u0001</p>" }],
    ["content_lone_surrogate", { ...requestBase, content: "<p>\uD800</p>" }],
    ["content_whitespace", { ...requestBase, content: "   " }],
    ["content_too_long", { ...requestBase, content: "<p>" + "x".repeat(500001) + "</p>" }],
    ["html_untrimmed", { ...requestBase, content: " <p>x</p>" }],
    ["html_no_tag", { ...requestBase, content: "plain text" }],
    ["execute_non_bool", { ...requestBase, execute: "yes" }],
    ["execute_false_digest", { ...requestBase, execute: false, expectedDigest: "a".repeat(32) }],
    ["digest_bad_format", { ...requestBase, execute: true, expectedDigest: "XYZ" }],
    ["digest_uppercase", { ...requestBase, execute: true, expectedDigest: "A".repeat(32) }],
    ["expectedDigest_without_execute", { ...requestBase, expectedDigest: "a".repeat(32) }],
  ];
  for (const [label, args] of badCalls) {
    const r = await rpc.callTool("note_write", args);
    const code = ["content_control", "content_lone_surrogate", "content_whitespace", "content_too_long", "html_untrimmed", "html_no_tag"].includes(label)
      ? "invalid_content"
      : "invalid_request";
    rpcError(r, code);
    assert.equal(fx.readCalls().getByLibraryAndKeyAsync, 0, label + " looked up");
    assert.equal(fx.calls.newItem, 0, label + " created item");
  }
  const missingDigest = await rpc.callTool("note_write", {
    ...requestBase,
    parentKey: "NO_SUCH_PARENT",
    execute: true,
  });
  rpcError(missingDigest, "preview_required");
  assert.equal(fx.readCalls().getByLibraryAndKeyAsync, 0);

  // Batch structural errors reject whole batch before any lookup.
  const item = () => ({
    action: "create",
    requestId: nextRequestId("bt"),
    contentFormat: "html",
    content: "<p>x</p>",
  });
  const badBatches = [
    ["empty", { items: [] }, "invalid_request"],
    ["over_50", { items: Array.from({ length: 51 }, item) }, "invalid_request"],
    ["non_object_item", { items: ["x"] }, "invalid_request"],
    ["unknown_item_prop", { items: [{ ...item(), extra: 1 }] }, "invalid_request"],
    ["item_execute", { items: [{ ...item(), execute: true }] }, "invalid_request"],
    ["item_library", { items: [{ ...item(), libraryID: 1 }] }, "invalid_request"],
    ["item_bad_content", { items: [{ ...item(), content: "<p>bad\u0001</p>" }] }, "invalid_request"],
    ["dup_request_id", { items: [{ ...item(), requestId: "same-req-0001" }, { ...item(), requestId: "same-req-0001" }] }, "duplicate_request_id"],
    ["bad_top_extra", { items: [item()], extra: 1 }, "invalid_request"],
    ["execute_false_digest", { items: [item()], execute: false, expectedDigest: "a".repeat(32) }, "invalid_request"],
    ["digest_format", { items: [item()], execute: true, expectedDigest: "zz" }, "invalid_request"],
    ["total_content_too_large", { items: Array.from({ length: 5 }, () => ({ ...item(), content: "<p>" + "y".repeat(400001) + "</p>" })) }, "content_too_large"],
  ];
  const lookupsBefore = fx.readCalls().getByLibraryAndKeyAsync;
  for (const [label, args, code] of badBatches) {
    const r = await rpc.callTool("note_write_batch", args);
    rpcError(r, code, "note_write_batch");
    assert.equal(fx.readCalls().getByLibraryAndKeyAsync, lookupsBefore, label + " looked up");
  }
  const batchMissingDigest = await rpc.callTool("note_write_batch", { items: [item()], execute: true });
  rpcError(batchMissingDigest, "preview_required", "note_write_batch");
  assert.equal(fx.readCalls().getByLibraryAndKeyAsync, lookupsBefore);
  zeroMutations(fx);
});

test("library resolution and permissions: conflicting/unknown/not editable/permission unknown fail before lookups; filesEditable is not required", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const make = (extra) => ({
    action: "create",
    requestId: nextRequestId("lib"),
    contentFormat: "html",
    content: "<p>x</p>",
    ...extra,
  });
  rpcError(await rpc.callTool("note_write", make({ libraryID: 1, libraryRef: "group/7" })), "conflicting_library");
  rpcError(await rpc.callTool("note_write", make({ libraryRef: "group/99" })), "unknown_library");
  rpcError(await rpc.callTool("note_write", make({ libraryID: 99 })), "unknown_library");
  assert.equal(fx.readCalls().getByLibraryAndKeyAsync, 0);
  assert.equal(fx.readCalls().collectionLookup, 0);
  fx.libraries.get(1).editable = false;
  rpcError(await rpc.callTool("note_write", make({})), "library_not_editable");
  fx.libraries.get(1).editable = undefined;
  rpcError(await rpc.callTool("note_write", make({})), "library_permission_unknown");
  fx.libraries.get(1).editable = "true";
  rpcError(await rpc.callTool("note_write", make({})), "library_permission_unknown");
  fx.libraries.get(1).editable = true;
  // Group library 2 has filesEditable false but note writes must still work.
  const groupPreview = ok(
    await rpc.callTool("note_write", make({ libraryRef: "group/7" })),
  );
  assert.equal(groupPreview.libraryID, 2);
  assert.equal(groupPreview.wouldChange, true);
  assert.equal(groupPreview.editable, true);
  // Batch library-level failure is a tool error.
  rpcError(
    await rpc.callTool("note_write_batch", {
      items: [make({})],
      libraryID: 88,
    }),
    "unknown_library",
    "note_write_batch",
  );
});

test("create preview is zero-mutation and plans standalone/child notes with collections; execute reads back fresh and preserves exact html", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const parent = fx.addItem({ key: "PARENT01", type: "regular" });
  const c1 = fx.addCollection({ key: "COLLB001" });
  const c2 = fx.addCollection({ key: "COLLA001" });
  const html = '<p data-x="1" class=\'a &amp; b\'>Hello &amp; &lt;world&gt; "q"</p>';
  const storedHtml = wrapStoredNote(html);
  const standalone = {
    action: "create",
    requestId: nextRequestId("create"),
    contentFormat: "html",
    content: html,
    collectionKeys: ["COLLB001", "COLLA001"],
  };
  const p = ok(await rpc.callTool("note_write", standalone));
  assert.equal(p.action, "create");
  assert.equal(p.requestIdHash, md5(standalone.requestId));
  assert.equal(p.wouldChange, true);
  assert.equal(p.alreadyApplied, false);
  assert.deepEqual(p.warnings, []);
  assert.deepEqual(p.planned, {
    noteType: "standalone",
    parentKey: null,
    parentId: null,
    collectionKeys: ["COLLA001", "COLLB001"],
    contentFormat: "html",
    htmlLength: html.length,
    htmlDigest: md5(html),
  });
  zeroMutations(fx);
  assert.equal(fx.readCalls().unload, 0, "preview does not unload cached items");
  const ex = ok(
    await rpc.callTool("note_write", {
      ...standalone,
      execute: true,
      expectedDigest: p.previewDigest,
    }),
  );
  assert.equal(ex.success, true);
  assert.equal(ex.readOnly, false);
  assert.equal(ex.executed, true);
  assert.equal(ex.mode, "executed");
  assert.equal(ex.alreadyApplied, false);
  assert.equal(ex.changed, true);
  assert.equal(ex.verified, true);
  assert.equal(ex.readback, true);
  assert.deepEqual(ex.recovery, { attempted: false, recovered: false });
  assert.equal(ex.note.noteType, "standalone");
  assert.equal(ex.note.parentKey, null);
  assert.equal(ex.note.parentId, null);
  assert.deepEqual(ex.note.collectionKeys, ["COLLA001", "COLLB001"]);
  assert.equal(ex.note.contentFormat, "html");
  assert.equal(ex.note.htmlLength, html.length);
  assert.equal(ex.note.htmlDigest, md5(html));
  assert.equal(fx.getStoredHtml(ex.note.id), storedHtml, "DB storage wraps the inner html once per native _saveNote and inner html stays verbatim");
  const freshCreated = await globalThis.Zotero.Items.getAsync(ex.note.id, { noCache: true });
  await freshCreated.loadAllData();
  assert.equal(freshCreated.getNote(), html, "fresh API getNote() returns the inner html, not the DB wrapper");
  const stored = fx.storeItems.get(ex.note.id);
  assert.deepEqual(stored.collectionIDs.slice().sort((a, b) => a - b), [c1.id, c2.id].sort((a, b) => a - b));
  assert.ok(fx.readCalls().unload > 0 && fx.readCalls().registerObject > 0);
  assert.equal(fx.calls.newItem, 1);
  assert.equal(fx.calls.setNote, 1);
  assert.equal(fx.calls.saveTx, 1);
  assert.equal(fx.calls.addToCollection, 2);

  // Child note
  const childArgs = {
    action: "create",
    requestId: nextRequestId("child"),
    contentFormat: "markdown",
    content: "**bold** child",
    parentKey: "PARENT01",
  };
  const cp = ok(await rpc.callTool("note_write", childArgs));
  assert.equal(cp.planned.noteType, "child");
  assert.equal(cp.planned.parentKey, "PARENT01");
  assert.equal(cp.planned.parentId, parent.id);
  assert.deepEqual(cp.planned.collectionKeys, []);
  assert.equal(cp.planned.contentFormat, "markdown");
  const childInner = "<p><strong>bold</strong> child</p>";
  assert.equal(cp.planned.htmlLength, childInner.length);
  assert.equal(cp.planned.htmlDigest, md5(childInner));
  const ce = ok(
    await rpc.callTool("note_write", {
      ...childArgs,
      execute: true,
      expectedDigest: cp.previewDigest,
    }),
  );
  assert.equal(ce.note.noteType, "child");
  assert.equal(ce.note.parentKey, "PARENT01");
  assert.equal(ce.note.parentId, parent.id);
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote("<p><strong>bold</strong> child</p>"));
  assert.equal(fx.storeItems.get(ce.note.id).parentKey, "PARENT01");
});

test("create validation: parent missing/trash/non-regular/cross-library, collection missing/trash/duplicate/cross-library, child collection refusal, embedded key refusal", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  fx.addItem({ key: "PARENT01", type: "regular" });
  fx.addItem({ key: "TRASHP01", type: "regular", deleted: true });
  fx.addItem({ key: "NOTE0001", type: "note", html: "<p>n</p>" });
  fx.addItem({ key: "ATTACH01", type: "attachment", attachmentLinkMode: 0 });
  const nonRegular = fx.addItem({ key: "ANNOTAT1", type: "other" });
  void nonRegular;
  fx.addItem({ key: "G2PAREN1", type: "regular", libraryID: 2 });
  fx.addCollection({ key: "COLLOK01" });
  fx.addCollection({ key: "COLLTR01", deleted: true });
  fx.addCollection({ key: "G2COLL01", libraryID: 2 });
  const base = () => ({
    action: "create",
    requestId: nextRequestId("cv"),
    contentFormat: "html",
    content: "<p>x</p>",
  });
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "MISSING1" }), "parent_not_found");
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "TRASHP01" }), "parent_in_trash");
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "NOTE0001" }), "parent_not_regular");
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "ATTACH01" }), "parent_not_regular");
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "ANNOTAT1" }), "parent_not_regular");
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "G2PAREN1" }), "parent_not_found");
  rpcError(await rpc.callTool("note_write", { ...base(), collectionKeys: ["MISSING2"] }), "collection_not_found");
  rpcError(await rpc.callTool("note_write", { ...base(), collectionKeys: ["COLLTR01"] }), "collection_in_trash");
  rpcError(await rpc.callTool("note_write", { ...base(), collectionKeys: ["G2COLL01"] }), "collection_not_found");
  rpcError(await rpc.callTool("note_write", { ...base(), collectionKeys: ["COLLOK01", "COLLOK01"] }), "duplicate_collection");
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "PARENT01", collectionKeys: ["COLLOK01"] }), "collection_not_allowed_for_child_note");
  rpcError(await rpc.callTool("note_write", { ...base(), content: '<p><img data-attachment-key="EMBED001"></p>' }), "embedded_resource_invalid");
  rpcError(await rpc.callTool("note_write", { ...base(), content: '<p data-attachment-key=""></p>' }), "embedded_resource_invalid");
  // Identity mismatch on lookup fails closed.
  fx.hooks.lookupTransform = (rec) => ({ ...rec, key: "DIFFERENT_KEY" });
  rpcError(await rpc.callTool("note_write", { ...base(), parentKey: "PARENT01" }), "identity_mismatch");
  fx.hooks.lookupTransform = null;
  fx.hooks.collectionLookupTransform = (rec) => ({ ...rec, key: "DIFFERENT_COL" });
  rpcError(await rpc.callTool("note_write", { ...base(), collectionKeys: ["COLLOK01"] }), "identity_mismatch");
  fx.hooks.collectionLookupTransform = null;
  zeroMutations(fx);
});

test("markdown converter is deterministic, escapes everything and degrades unsafe schemes; html format stays raw", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const cases = [
    ["# Heading", "<h1>Heading</h1>"],
    ["### H3", "<h3>H3</h3>"],
    ["para one\nline two", "<p>para one<br/>line two</p>"],
    ["```\n<b>raw</b> & x\n```", "<pre><code>&lt;b&gt;raw&lt;/b&gt; &amp; x</code></pre>"],
    ["inline `a < b` and **bold** *em* ***both***", "<p>inline <code>a &lt; b</code> and <strong>bold</strong> <em>em</em> <strong><em>both</em></strong></p>"],
    ["- one\n- two", "<ul><li>one</li><li>two</li></ul>"],
    ["1. first\n2. second", "<ol><li>first</li><li>second</li></ol>"],
    ["> quoted\n> second", "<blockquote><p>quoted<br/>second</p></blockquote>"],
    ["---", "<hr/>"],
    ["[ok](https://example.invalid/a?x=1&y=2)", '<p><a href="https://example.invalid/a?x=1&amp;y=2">ok</a></p>'],
    ["[mail](mailto:a@b.invalid)", '<p><a href="mailto:a@b.invalid">mail</a></p>'],
    ["[bad](javascript:alert(1))", "<p>[bad](javascript:alert(1))</p>"],
    ["[data](data:text/html,x)", "<p>[data](data:text/html,x)</p>"],
    ["raw <script>alert(1)</script> & \"q\"", "<p>raw &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;</p>"],
    ["<b>text</b>", "<p>&lt;b&gt;text&lt;/b&gt;</p>"],
  ];
  for (const [md, expected] of cases) {
    const args = {
      action: "create",
      requestId: nextRequestId("md"),
      contentFormat: "markdown",
      content: md,
    };
    const inner = expected;
    const stored = wrapStoredNote(expected);
    const p = ok(await rpc.callTool("note_write", args));
    assert.equal(p.planned.htmlLength, inner.length, md);
    assert.equal(p.planned.htmlDigest, md5(inner), md);
    const e = ok(
      await rpc.callTool("note_write", {
        ...args,
        execute: true,
        expectedDigest: p.previewDigest,
      }),
    );
    assert.equal(fx.getStoredHtml(e.note.id), stored, md);
    assert.equal(e.note.htmlLength, inner.length, md);
    assert.equal(e.note.htmlDigest, md5(inner), md);
    assert.equal(fx.getStoredHtml(e.note.id).includes("data-schema-version"), false);
    assert.equal(expected.includes("zotero-note"), false, md);
  }
  // Deterministic digest for identical markdown content across previews.
  const md = "# T\n\nA & B < C";
  const detArgs = { action: "create", requestId: nextRequestId("det"), contentFormat: "markdown", content: md };
  const a1 = ok(await rpc.callTool("note_write", detArgs));
  const a2 = ok(await rpc.callTool("note_write", detArgs));
  assert.equal(a1.previewDigest, a2.previewDigest);
  const a3 = ok(await rpc.callTool("note_write", { ...detArgs, requestId: nextRequestId("det") }));
  assert.equal(a1.planned.htmlDigest, a3.planned.htmlDigest);
  assert.notEqual(a1.previewDigest, a3.previewDigest);
  // Same text in html format keeps tags/entities verbatim and differs from markdown.
  const rawHtml = '<div data-schema-version="9"><p>&amp; <b>text</b> "q"</p></div>';
  const storedRaw = wrapStoredNote(rawHtml);
  const rawArgs = { action: "create", requestId: nextRequestId("raw"), contentFormat: "html", content: rawHtml };
  const hp = ok(await rpc.callTool("note_write", rawArgs));
  assert.equal(hp.planned.htmlDigest, md5(rawHtml));
  assert.notEqual(hp.planned.htmlDigest, md5(storedRaw));
  assert.notEqual(hp.planned.htmlDigest, md5("<p>" + rawHtml + "</p>"));
  const he = ok(await rpc.callTool("note_write", { ...rawArgs, execute: true, expectedDigest: hp.previewDigest }));
  assert.equal(fx.getStoredHtml(he.note.id), storedRaw);
});

test("update preview/execute preserves native html verbatim, supports wouldChange false no-op, and rejects embedded key mismatches", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const originalInner = '<div data-schema-version="8"><p>A &amp; B</p><!--c--><span class="citation" data-citation="%7B%7D">[1]</span><span class="highlight" data-annotation="ANNO1">h</span><img data-attachment-key="EMBED001"></div>';
  const original = wrapStoredNote(originalInner);
  const note = fx.addItem({ key: "NOTE0001", type: "note", html: original, collectionIDs: [] });
  const col = fx.addCollection({ key: "COLL001" });
  fx.patchItem(note.id, { collectionIDs: [col.id] });
  fx.addEmbedded(note, "EMBED001", 4);
  const replacement = '<div data-schema-version="8"><p>Changed &lt;x&gt; &quot;q&quot;</p><!--keep--><span class="citation" data-citation="%7B%22a%22%3A1%7D">[2]</span><img data-attachment-key="EMBED001"></div>';
  const storedReplacement = wrapStoredNote(replacement);
  assert.notEqual(originalInner, original, "DB wrapper differs from API inner html");
  const args = {
    action: "update",
    requestId: nextRequestId("upd"),
    contentFormat: "html",
    content: replacement,
    noteKey: "NOTE0001",
  };
  const p = ok(await rpc.callTool("note_write", args));
  assert.equal(p.action, "update");
  assert.equal(p.wouldChange, true);
  assert.equal(p.planned.noteKey, "NOTE0001");
  assert.equal(p.planned.noteId, note.id);
  assert.equal(p.planned.currentHtmlLength, originalInner.length);
  assert.equal(p.planned.currentHtmlDigest, md5(originalInner));
  assert.equal(p.planned.nextHtmlLength, replacement.length);
  assert.equal(p.planned.nextHtmlDigest, md5(replacement));
  assert.equal(p.planned.embeddedImageAttachmentCount, 1);
  assert.equal(p.planned.parentKey, null);
  assert.equal(p.planned.collectionCount, 1);
  assert.equal(p.wouldChange, true);
  zeroMutations(fx);
  const beforeEmbedded = JSON.stringify([...fx.storeItems.values()].filter((r) => r.type === "attachment"));
  const e = ok(
    await rpc.callTool("note_write", {
      ...args,
      execute: true,
      expectedDigest: p.previewDigest,
    }),
  );
  assert.equal(e.changed, true);
  assert.equal(e.note.before.htmlDigest, md5(originalInner));
  assert.equal(e.note.before.htmlLength, originalInner.length);
  assert.equal(e.note.after.htmlDigest, md5(replacement));
  assert.equal(e.note.after.htmlLength, replacement.length);
  assert.equal(e.note.changed, true);
  assert.equal(fx.getStoredHtml(note.id), storedReplacement);
  assert.equal(JSON.stringify([...fx.storeItems.values()].filter((r) => r.type === "attachment")), beforeEmbedded);
  assert.deepEqual(fx.storeItems.get(note.id).collectionIDs, [col.id]);

  // Exact same content -> wouldChange false; execute performs no mutation and records idempotency.
  const noopArgs = {
    action: "update",
    requestId: nextRequestId("noop"),
    contentFormat: "html",
    content: replacement,
    noteKey: "NOTE0001",
  };
  const mutationsBefore = fx.mutationCounts();
  const np = ok(await rpc.callTool("note_write", noopArgs));
  assert.equal(np.wouldChange, false);
  assert.equal(np.planned.wouldChange, false);
  assert.deepEqual(fx.mutationCounts(), mutationsBefore, "noop preview performs no mutation");
  const ne = ok(
    await rpc.callTool("note_write", {
      ...noopArgs,
      execute: true,
      expectedDigest: np.previewDigest,
    }),
  );
  assert.equal(ne.success, true);
  assert.equal(ne.readOnly, false);
  assert.equal(ne.executed, true);
  assert.equal(ne.mode, "executed");
  assert.equal(ne.wouldChange, false);
  assert.equal(ne.alreadyApplied, false);
  assert.equal(ne.changed, false);
  assert.equal(ne.verified, true);
  assert.equal(ne.readback, true);
  assert.deepEqual(fx.mutationCounts(), mutationsBefore, "no-op calls no mutation primitive");
  // Retry the no-op requestId -> alreadyApplied.
  const nr = ok(
    await rpc.callTool("note_write", {
      ...noopArgs,
      execute: true,
      expectedDigest: "0".repeat(32),
    }),
  );
  assert.equal(nr.executed, false);
  assert.equal(nr.alreadyApplied, true);
  assert.equal(nr.duplicatePrevented, true);
  const mutationsBeforeRejects = fx.mutationCounts();
  // Unknown embedded key rejected; create rejects any key; existing key accepted above.
  rpcError(
    await rpc.callTool("note_write", {
      action: "update",
      requestId: nextRequestId("emb"),
      contentFormat: "html",
      content: '<p><img data-attachment-key="UNKNOWN1"></p>',
      noteKey: "NOTE0001",
    }),
    "embedded_resource_invalid",
  );
  rpcError(
    await rpc.callTool("note_write", {
      action: "update",
      requestId: nextRequestId("emb"),
      contentFormat: "html",
      content: '<p data-attachment-key=""></p>',
      noteKey: "NOTE0001",
    }),
    "embedded_resource_invalid",
  );
  // Target validation failures.
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("u"), contentFormat: "html", content: "<p>x</p>", noteKey: "MISSING1" }), "note_not_found");
  fx.addItem({ key: "ATT00001", type: "attachment", attachmentLinkMode: 0 });
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("u"), contentFormat: "html", content: "<p>x</p>", noteKey: "ATT00001" }), "not_a_note");
  fx.addItem({ key: "TRASH001", type: "note", html: "<p>t</p>", deleted: true });
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("u"), contentFormat: "html", content: "<p>x</p>", noteKey: "TRASH001" }), "note_in_trash");
  fx.addItem({ key: "G2NOTE01", type: "note", html: "<p>g2</p>", libraryID: 2 });
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("u"), contentFormat: "html", content: "<p>x</p>", noteKey: "G2NOTE01" }), "note_not_found");
  assert.deepEqual(fx.mutationCounts(), mutationsBeforeRejects);
});

test("append concatenates the chunk to the API inner html (currentHtml + chunkHtml), preserves prefix bytes, validates embedded keys and append total length", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const inner = '<div data-schema-version="9"><p>Alpha &amp; &lt;x&gt;</p><!--c--><span class="citation" data-citation="%7B%7D">[1]</span><img data-attachment-key="EMBED001"></div>';
  const base = wrapStoredNote(inner);
  const note = fx.addItem({ key: "NOTE0002", type: "note", html: base });
  fx.addEmbedded(note, "EMBED001", 4);
  const chunk = '<p>tail &amp; more</p>';
  const next1 = inner + chunk;
  assert.equal(next1.length, inner.length + chunk.length);
  const storedNext1 = wrapStoredNote(next1);
  const args = {
    action: "append",
    requestId: nextRequestId("apd"),
    contentFormat: "html",
    content: chunk,
    noteKey: "NOTE0002",
  };
  const p = ok(await rpc.callTool("note_write", args));
  assert.equal(p.action, "append");
  assert.equal(p.wouldChange, true);
  assert.deepEqual(p.planned.before, { htmlLength: inner.length, htmlDigest: md5(inner) });
  assert.deepEqual(p.planned.append, { htmlLength: chunk.length, htmlDigest: md5(chunk) });
  assert.deepEqual(p.planned.after, { htmlLength: next1.length, htmlDigest: md5(next1) });
  assert.equal(p.planned.embeddedImageAttachmentCount, 1);
  zeroMutations(fx);
  const e = ok(
    await rpc.callTool("note_write", {
      ...args,
      execute: true,
      expectedDigest: p.previewDigest,
    }),
  );
  assert.equal(e.changed, true);
  assert.equal(fx.getStoredHtml(note.id), storedNext1);
  assert.equal(fx.getStoredHtml(note.id).startsWith(NATIVE_NOTE_PREFIX + inner), true);
  assert.equal(fx.getStoredHtml(note.id).endsWith(chunk + NATIVE_NOTE_SUFFIX), true);
  assert.equal(fx.getStoredHtml(note.id).includes(inner), true);
  const freshAfterAppend = await globalThis.Zotero.Items.getAsync(note.id, { noCache: true });
  await freshAfterAppend.loadAllData();
  assert.equal(freshAfterAppend.getNote(), next1, "fresh getNote() equals currentHtml + chunkHtml");
  assert.equal(freshAfterAppend.getNote().startsWith(inner), true, "original inner html prefix is preserved byte for byte");
  assert.equal(e.note.after.htmlDigest, md5(next1));
  assert.equal(e.note.after.htmlLength, next1.length);
  assert.equal(e.note.before.htmlDigest, md5(inner));
  assert.equal(e.note.append.htmlDigest, md5(chunk));
  // Markdown append also concatenates the converted fragment to the inner html.
  const mdArgs = {
    action: "append",
    requestId: nextRequestId("apm"),
    contentFormat: "markdown",
    content: "**x**",
    noteKey: "NOTE0002",
  };
  const mdChunk = "<p><strong>x</strong></p>";
  const next2 = next1 + mdChunk;
  const mp = ok(await rpc.callTool("note_write", mdArgs));
  const me = ok(await rpc.callTool("note_write", { ...mdArgs, execute: true, expectedDigest: mp.previewDigest }));
  assert.equal(fx.getStoredHtml(note.id), wrapStoredNote(next2));
  assert.equal(me.changed, true);
  const mutationsBeforeRejects = fx.mutationCounts();
  // Embedded key validation: unknown rejected; create rejected; existing accepted.
  rpcError(await rpc.callTool("note_write", { action: "append", requestId: nextRequestId("ae"), contentFormat: "html", content: '<p><img data-attachment-key="BADKEY01"></p>', noteKey: "NOTE0002" }), "embedded_resource_invalid");
  // Total length limit.
  fx.setStoredHtml(note.id, "<p>" + "a".repeat(999990) + "</p>");
  rpcError(await rpc.callTool("note_write", { action: "append", requestId: nextRequestId("al"), contentFormat: "html", content: "<p>1234567890</p>", noteKey: "NOTE0002" }), "content_too_large");
  assert.deepEqual(fx.mutationCounts(), mutationsBeforeRejects);
});

test("preview_stale: changed html, parent, collections, embedded children and trashed note/parent/collection are detected on execute", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const parentA = fx.addItem({ key: "PARENTA1", type: "regular" });
  fx.addItem({ key: "PARENTB1", type: "regular" });
  const colA = fx.addCollection({ key: "COLLAAA1" });
  const colB = fx.addCollection({ key: "COLLBBB1" });
  const note = fx.addItem({ key: "NOTE0003", type: "note", html: "<p>current</p>", parentID: parentA.id, parentKey: "PARENTA1", collectionIDs: [colA.id] });
  fx.addEmbedded(note, "EMBED001", 4);

  async function staleCheck(args, mutate) {
    const p = ok(await rpc.callTool("note_write", args));
    mutate();
    const r = await rpc.callTool("note_write", {
      ...args,
      execute: true,
      expectedDigest: p.previewDigest,
    });
    rpcError(r, "preview_stale");
    return r;
  }
  const updateBase = {
    action: "update",
    requestId: nextRequestId("st"),
    contentFormat: "html",
    content: '<p><img data-attachment-key="EMBED001"></p>',
    noteKey: "NOTE0003",
  };
  await staleCheck(updateBase, () => fx.setStoredHtml(note.id, "<p>changed elsewhere</p>"));
  fx.setStoredHtml(note.id, "<p>current</p>");
  await staleCheck({ ...updateBase, requestId: nextRequestId("st") }, () => fx.patchItem(note.id, { parentID: 999, parentKey: "PARENTB1" }));
  fx.patchItem(note.id, { parentID: parentA.id, parentKey: "PARENTA1" });
  await staleCheck({ ...updateBase, requestId: nextRequestId("st") }, () => fx.patchItem(note.id, { collectionIDs: [colB.id] }));
  fx.patchItem(note.id, { collectionIDs: [colA.id] });
  await staleCheck({ ...updateBase, requestId: nextRequestId("st") }, () => {
    fx.hooks.onGetAttachments = () => [];
  });
  fx.hooks.onGetAttachments = null;
  fx.setStoredHtml(note.id, "<p>current</p>");
  const deletedCheck = await staleCheck(
    { ...updateBase, requestId: nextRequestId("st") },
    () => fx.patchItem(note.id, { deleted: true }),
  );
  assert.equal(deletedCheck.data.causeCode, "note_in_trash");
  fx.patchItem(note.id, { deleted: false });
  // Create preview stale when parent becomes trashed or collection trashed.
  const createChild = {
    action: "create",
    requestId: nextRequestId("stc"),
    contentFormat: "html",
    content: "<p>new</p>",
    parentKey: "PARENTB1",
  };
  const pChild = ok(await rpc.callTool("note_write", createChild));
  const parentB = [...fx.storeItems.values()].find((r) => r.key === "PARENTB1");
  fx.patchItem(parentB.id, { deleted: true });
  rpcError(
    await rpc.callTool("note_write", { ...createChild, execute: true, expectedDigest: pChild.previewDigest }),
    "preview_stale",
  );
  fx.patchItem(parentB.id, { deleted: false });
  const createCol = {
    action: "create",
    requestId: nextRequestId("stk"),
    contentFormat: "html",
    content: "<p>new</p>",
    collectionKeys: ["COLLBBB1"],
  };
  const pCol = ok(await rpc.callTool("note_write", createCol));
  fx.storeCollections.get(colB.id).deleted = true;
  const colStale = await rpc.callTool("note_write", { ...createCol, execute: true, expectedDigest: pCol.previewDigest });
  rpcError(colStale, "preview_stale");
  assert.equal(colStale.data.causeCode, "collection_in_trash");
  fx.storeCollections.get(colB.id).deleted = false;
  zeroMutations(fx);
});

test("idempotency: create/update/append retries never repeat changes, same key returned, conflicts and state changes rejected", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const createArgs = {
    action: "create",
    requestId: "req-idem-create-0001",
    contentFormat: "html",
    content: "<p>created once</p>",
  };
  const cp = ok(await rpc.callTool("note_write", createArgs));
  const ce = ok(await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: cp.previewDigest }));
  assert.equal(ce.changed, true);
  const noteId = ce.note.id;
  const noteKey = ce.note.key;
  assert.equal(fx.calls.newItem, 1);
  assert.equal(fx.calls.saveTx, 1);
  const retry = ok(
    await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: cp.previewDigest }),
  );
  assert.equal(retry.success, true);
  assert.equal(retry.readOnly, false);
  assert.equal(retry.executed, false);
  assert.equal(retry.mode, "executed");
  assert.equal(retry.alreadyApplied, true);
  assert.equal(retry.changed, false);
  assert.equal(retry.duplicatePrevented, true);
  assert.equal(retry.verified, true);
  assert.equal(retry.readback, true);
  assert.equal(retry.note.key, noteKey);
  assert.equal(retry.note.id, noteId);
  assert.equal(fx.calls.newItem, 1);
  assert.equal(fx.calls.saveTx, 1);
  assert.equal(fx.storedCount(), 1);
  // Preview after applied shows alreadyApplied.
  const p2 = ok(await rpc.callTool("note_write", createArgs));
  assert.equal(p2.mode, "preview");
  assert.equal(p2.alreadyApplied, true);
  assert.equal(p2.wouldChange, false);
  assert.deepEqual(p2.planned, { alreadyApplied: true });
  // Different payload with same requestId -> conflict in both modes.
  rpcError(await rpc.callTool("note_write", { ...createArgs, content: "<p>different</p>" }), "idempotency_conflict");
  rpcError(await rpc.callTool("note_write", { ...createArgs, content: "<p>different</p>", execute: true, expectedDigest: cp.previewDigest }), "idempotency_conflict");
  assert.equal(fx.calls.newItem, 1);

  // Update idempotency.
  const updateArgs = {
    action: "update",
    requestId: "req-idem-update-0001",
    contentFormat: "html",
    content: "<p>updated once</p>",
    noteKey,
  };
  const up = ok(await rpc.callTool("note_write", updateArgs));
  const storedUpdated = wrapStoredNote("<p>updated once</p>");
  const ue = ok(await rpc.callTool("note_write", { ...updateArgs, execute: true, expectedDigest: up.previewDigest }));
  assert.equal(ue.changed, true);
  assert.equal(fx.getStoredHtml(noteId), storedUpdated);
  const saveCountAfterUpdate = fx.calls.saveTx;
  const ur = ok(await rpc.callTool("note_write", { ...updateArgs, execute: true, expectedDigest: up.previewDigest }));
  assert.equal(ur.alreadyApplied, true);
  assert.equal(ur.executed, false);
  assert.equal(ur.duplicatePrevented, true);
  assert.equal(fx.calls.saveTx, saveCountAfterUpdate);
  assert.equal(fx.getStoredHtml(noteId), storedUpdated);

  // Append idempotency: retry does not append twice.
  const appendArgs = {
    action: "append",
    requestId: "req-idem-append-0001",
    contentFormat: "html",
    content: "<p>tail</p>",
    noteKey,
  };
  const appendedInner = "<p>updated once</p><p>tail</p>";
  const storedAppended = wrapStoredNote(appendedInner);
  assert.equal(storedAppended, storedUpdated.slice(0, storedUpdated.length - NATIVE_NOTE_SUFFIX.length) + "<p>tail</p>" + NATIVE_NOTE_SUFFIX);
  assert.equal(appendedInner.length, "<p>updated once</p>".length + "<p>tail</p>".length);
  const ap = ok(await rpc.callTool("note_write", appendArgs));
  const ae = ok(await rpc.callTool("note_write", { ...appendArgs, execute: true, expectedDigest: ap.previewDigest }));
  assert.equal(ae.changed, true);
  assert.equal(fx.getStoredHtml(noteId), storedAppended);
  const saveCountAfterAppend = fx.calls.saveTx;
  const ar = ok(await rpc.callTool("note_write", { ...appendArgs, execute: true, expectedDigest: "1".repeat(32) }));
  assert.equal(ar.alreadyApplied, true);
  assert.equal(ar.duplicatePrevented, true);
  assert.equal(ar.executed, false);
  assert.equal(ar.note.key, noteKey);
  assert.equal(ar.note.after.htmlDigest, md5(appendedInner));
  assert.equal(ar.note.after.htmlLength, appendedInner.length);
  assert.equal(fx.calls.saveTx, saveCountAfterAppend);
  assert.equal(fx.getStoredHtml(noteId), storedAppended);
  const ar2 = ok(await rpc.callTool("note_write", { ...appendArgs, execute: true, expectedDigest: ap.previewDigest }));
  assert.equal(ar2.alreadyApplied, true);
  assert.equal(ar2.note.after.htmlDigest, md5(appendedInner));
  assert.equal(fx.getStoredHtml(noteId), storedAppended);
  const ap2 = ok(await rpc.callTool("note_write", appendArgs));
  assert.equal(ap2.alreadyApplied, true);
  assert.equal(ap2.wouldChange, false);

  // State changed after applied -> idempotency_state_changed, no overwrite.
  fx.setStoredHtml(noteId, "<p>edited by someone else</p>");
  rpcError(await rpc.callTool("note_write", updateArgs), "idempotency_state_changed");
  rpcError(await rpc.callTool("note_write", { ...updateArgs, execute: true, expectedDigest: up.previewDigest }), "idempotency_state_changed");
  rpcError(await rpc.callTool("note_write", appendArgs), "idempotency_state_changed");
  assert.equal(fx.getStoredHtml(noteId), "<p>edited by someone else</p>");
  // Create record with deleted note -> state changed.
  fx.removeItem(noteId);
  rpcError(await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: cp.previewDigest }), "idempotency_state_changed");
  assert.equal(fx.calls.newItem, 1);
});

test("idempotency: failed writes and readback/recovery failures are not recorded and can be retried with the same requestId", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const args = {
    action: "create",
    requestId: "req-fail-create-0001",
    contentFormat: "html",
    content: "<p>retry me</p>",
  };
  const p = ok(await rpc.callTool("note_write", args));
  // Save throws before persistence -> write_failed, no record, no item.
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === 1 ? "throwBefore" : undefined);
  const fail1 = await rpc.callTool("note_write", { ...args, execute: true, expectedDigest: p.previewDigest });
  rpcError(fail1, "write_failed");
  assert.deepEqual(fail1.data.recovery, { attempted: false, recovered: false });
  assert.equal(fx.storedCount(), 0);
  // Retry same requestId succeeds.
  const retry = ok(await rpc.callTool("note_write", { ...args, execute: true, expectedDigest: p.previewDigest }));
  assert.equal(retry.changed, true);
  assert.equal(retry.alreadyApplied, false);
  const noteId = retry.note.id;

  // Update save throws after persistence -> restore and report write_failed with recovery true, not recorded.
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === fx.calls.saveTx ? "throwAfter" : undefined);
  const saveIndex = fx.calls.saveTx + 1;
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === saveIndex ? "throwAfter" : undefined);
  const upArgs = {
    action: "update",
    requestId: "req-fail-update-0001",
    contentFormat: "html",
    content: "<p>attempt</p>",
    noteKey: retry.note.key,
  };
  const up = ok(await rpc.callTool("note_write", upArgs));
  const uf = await rpc.callTool("note_write", { ...upArgs, execute: true, expectedDigest: up.previewDigest });
  rpcError(uf, "write_failed");
  assert.deepEqual(uf.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.getStoredHtml(noteId), wrapStoredNote("<p>retry me</p>"));
  fx.hooks.onSaveTx = null;
  const ur = ok(await rpc.callTool("note_write", { ...upArgs, execute: true, expectedDigest: up.previewDigest }));
  assert.equal(ur.changed, true);
  assert.equal(ur.alreadyApplied, false);

  // Save throws before persistence on update -> restore/verify old content, write_failed recovery true, retry works.
  const up2Args = {
    action: "update",
    requestId: "req-fail-update-0002",
    contentFormat: "html",
    content: "<p>attempt2</p>",
    noteKey: retry.note.key,
  };
  const up2 = ok(await rpc.callTool("note_write", up2Args));
  const idx2 = fx.calls.saveTx + 1;
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === idx2 ? "throwBefore" : undefined);
  const uf2 = await rpc.callTool("note_write", { ...up2Args, execute: true, expectedDigest: up2.previewDigest });
  rpcError(uf2, "write_failed");
  assert.deepEqual(uf2.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.getStoredHtml(noteId), wrapStoredNote("<p>attempt</p>"));
  fx.hooks.onSaveTx = null;
  const ur2 = ok(await rpc.callTool("note_write", { ...up2Args, execute: true, expectedDigest: up2.previewDigest }));
  assert.equal(ur2.changed, true);
});

test("native compensation: create readback mismatch erases with verification; compensation failure reports recovery_failed and recovery states are honest", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const args = {
    action: "create",
    requestId: "req-cmp-create-0001",
    contentFormat: "html",
    content: "<p>create compensation</p>",
  };
  const p = ok(await rpc.callTool("note_write", args));
  // Persist succeeds but fresh readback sees different content -> erase compensation succeeds.
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === 1) stored.html = stored.html + "<p>corrupt</p>";
  };
  const c1 = await rpc.callTool("note_write", { ...args, execute: true, expectedDigest: p.previewDigest });
  rpcError(c1, "readback_mismatch");
  assert.deepEqual(c1.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.calls.eraseTx + fx.calls.erase > 0, true);
  assert.equal(fx.storedCount(), 0, "created note erased after readback mismatch");
  fx.hooks.afterStoreWrite = null;
  // Retry same requestId works because failure not recorded.
  const r1 = ok(await rpc.callTool("note_write", { ...args, execute: true, expectedDigest: p.previewDigest }));
  assert.equal(r1.changed, true);
  const createdKey = r1.note.key;
  void createdKey;

  // Create readback mismatch and erase fails -> recovery_failed.
  const args2 = {
    action: "create",
    requestId: "req-cmp-create-0002",
    contentFormat: "html",
    content: "<p>create compensation 2</p>",
  };
  const p2 = ok(await rpc.callTool("note_write", args2));
  const corruptSaveIndex = fx.calls.saveTx + 1;
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === corruptSaveIndex) stored.html = stored.html + "<p>corrupt</p>";
  };
  fx.hooks.failErase = true;
  const c2 = await rpc.callTool("note_write", { ...args2, execute: true, expectedDigest: p2.previewDigest });
  rpcError(c2, "recovery_failed");
  assert.deepEqual(c2.data.recovery, { attempted: true, recovered: false });
  assert.equal(c2.data.verified, false);
  fx.hooks.afterStoreWrite = null;
  fx.hooks.failErase = false;
  // Cleanup the leftover synthetic note manually in the fixture store for later assertions.
  for (const [id, rec] of [...fx.storeItems.entries()]) {
    if (rec.html === wrapStoredNote("<p>create compensation 2</p>") + "<p>corrupt</p>") fx.storeItems.delete(id);
  }

  // Update readback mismatch: restore old content and verify -> readback_mismatch recovery true.
  const note = fx.addItem({ key: "NOTE0004", type: "note", html: wrapStoredNote("<p>old content</p>") });
  const upArgs = {
    action: "update",
    requestId: "req-cmp-update-0001",
    contentFormat: "html",
    content: "<p>new content</p>",
    noteKey: "NOTE0004",
  };
  const up = ok(await rpc.callTool("note_write", upArgs));
  const nextSave = fx.calls.saveTx + 1;
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === nextSave) stored.html = "<p>new content</p><p>corrupt</p>";
  };
  const u1 = await rpc.callTool("note_write", { ...upArgs, execute: true, expectedDigest: up.previewDigest });
  rpcError(u1, "readback_mismatch");
  assert.deepEqual(u1.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.getStoredHtml(note.id), wrapStoredNote("<p>old content</p>"));
  fx.hooks.afterStoreWrite = null;
  // Retry after failure succeeds.
  const u1r = ok(await rpc.callTool("note_write", { ...upArgs, execute: true, expectedDigest: up.previewDigest }));
  assert.equal(u1r.changed, true);
  assert.equal(fx.getStoredHtml(note.id), wrapStoredNote("<p>new content</p>"));

  // Update readback mismatch and restore save fails -> recovery_failed.
  const up2Args = {
    action: "update",
    requestId: "req-cmp-update-0002",
    contentFormat: "html",
    content: "<p>new content 2</p>",
    noteKey: "NOTE0004",
  };
  const up2 = ok(await rpc.callTool("note_write", up2Args));
  const saveCall = fx.calls.saveTx + 1;
  const recoveryCall = saveCall + 1;
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === saveCall) stored.html = "<p>new content 2</p><p>corrupt</p>";
  };
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === recoveryCall ? "throwBefore" : undefined);
  const u2 = await rpc.callTool("note_write", { ...up2Args, execute: true, expectedDigest: up2.previewDigest });
  rpcError(u2, "recovery_failed");
  assert.deepEqual(u2.data.recovery, { attempted: true, recovered: false });
  assert.equal(u2.data.changed, true);
  fx.hooks.afterStoreWrite = null;
  fx.hooks.onSaveTx = null;

  // Save failure after persistence for create: partial note erased and verified -> write_failed recovery true.
  const args3 = {
    action: "create",
    requestId: "req-cmp-create-0003",
    contentFormat: "html",
    content: "<p>partial persist</p>",
  };
  const p3 = ok(await rpc.callTool("note_write", args3));
  const createSave = fx.calls.saveTx + 1;
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === createSave ? "throwAfter" : undefined);
  const c3 = await rpc.callTool("note_write", { ...args3, execute: true, expectedDigest: p3.previewDigest });
  rpcError(c3, "write_failed");
  assert.deepEqual(c3.data.recovery, { attempted: true, recovered: true });
  fx.hooks.onSaveTx = null;
  // Create save failure after persistence + erase failure -> recovery_failed.
  const args4 = {
    action: "create",
    requestId: "req-cmp-create-0004",
    contentFormat: "html",
    content: "<p>partial persist 2</p>",
  };
  const p4 = ok(await rpc.callTool("note_write", args4));
  const createSave2 = fx.calls.saveTx + 1;
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === createSave2 ? "throwAfter" : undefined);
  fx.hooks.failErase = true;
  const c4 = await rpc.callTool("note_write", { ...args4, execute: true, expectedDigest: p4.previewDigest });
  rpcError(c4, "recovery_failed");
  assert.deepEqual(c4.data.recovery, { attempted: true, recovered: false });
  fx.hooks.onSaveTx = null;
  fx.hooks.failErase = false;
  for (const [id, rec] of [...fx.storeItems.entries()]) {
    if (rec.html === wrapStoredNote("<p>partial persist 2</p>")) fx.storeItems.delete(id);
  }
});

test("native API missing or unexpected shapes fail closed with zero mutations", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  fx.addItem({ key: "NOTE0005", type: "note", html: "<p>x</p>" });
  const createArgs = {
    action: "create",
    requestId: nextRequestId("na"),
    contentFormat: "html",
    content: "<p>native</p>",
  };
  const p = ok(await rpc.callTool("note_write", createArgs));
  const savedItem = globalThis.Zotero.Item;
  globalThis.Zotero.Item = undefined;
  rpcError(
    await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: p.previewDigest }),
    "native_api_unavailable",
  );
  globalThis.Zotero.Item = savedItem;
  const savedLookup = globalThis.Zotero.Items.getByLibraryAndKeyAsync;
  globalThis.Zotero.Items.getByLibraryAndKeyAsync = undefined;
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("na"), contentFormat: "html", content: "<p>y</p>", noteKey: "NOTE0005" }), "native_api_unavailable");
  globalThis.Zotero.Items.getByLibraryAndKeyAsync = savedLookup;
  fx.hooks.onIsNote = () => "yes";
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("na"), contentFormat: "html", content: "<p>y</p>", noteKey: "NOTE0005" }), "native_api_shape_unexpected");
  fx.hooks.onIsNote = null;
  fx.hooks.onGetNote = () => ({ __return: { dom: true } });
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("na"), contentFormat: "html", content: "<p>y</p>", noteKey: "NOTE0005" }), "native_api_shape_unexpected");
  fx.hooks.onGetNote = () => ({ __throw: true });
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("na"), contentFormat: "html", content: "<p>y</p>", noteKey: "NOTE0005" }), "native_api_shape_unexpected");
  fx.hooks.onGetNote = null;
  fx.hooks.onGetAttachments = () => "not-an-array";
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("na"), contentFormat: "html", content: "<p>y</p>", noteKey: "NOTE0005" }), "native_api_shape_unexpected");
  fx.hooks.onGetAttachments = null;
  fx.hooks.onGetCollections = () => ["bad"];
  rpcError(await rpc.callTool("note_write", { action: "update", requestId: nextRequestId("na"), contentFormat: "html", content: "<p>y</p>", noteKey: "NOTE0005" }), "native_api_shape_unexpected");
  fx.hooks.onGetCollections = null;
  // Create requires erase capability for compensation.
  const savedErase = globalThis.Zotero.Items.erase;
  globalThis.Zotero.Items.erase = undefined;
  const savedItemProto = globalThis.Zotero.Item;
  function NoEraseCtor(type) {
    const obj = savedItemProto.call(this, type);
    obj.eraseTx = undefined;
    obj.erase = undefined;
    return obj;
  }
  NoEraseCtor.prototype = {};
  globalThis.Zotero.Item = NoEraseCtor;
  rpcError(
    await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: p.previewDigest }),
    "native_api_unavailable",
  );
  globalThis.Zotero.Items.erase = savedErase;
  globalThis.Zotero.Item = savedItem;
  zeroMutations(fx);
});

test("batch: strict preview, mixed create/update/append execution, summary and all-already-applied retry", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const parent = fx.addItem({ key: "PARENT02", type: "regular" });
  const col = fx.addCollection({ key: "COLL001" });
  const note1 = fx.addItem({ key: "NOTE0006", type: "note", html: "<p>base1</p>" });
  const note2 = fx.addItem({ key: "NOTE0007", type: "note", html: "<p>base2</p>" });
  const items = [
    { action: "create", requestId: "batch-create-001", contentFormat: "html", content: "<p>new standalone</p>", collectionKeys: ["COLL001"] },
    { action: "create", requestId: "batch-create-002", contentFormat: "markdown", content: "child **md**", parentKey: "PARENT02" },
    { action: "update", requestId: "batch-update-001", contentFormat: "html", content: "<p>updated1</p>", noteKey: "NOTE0006" },
    { action: "append", requestId: "batch-append-001", contentFormat: "html", content: "<p>tail2</p>", noteKey: "NOTE0007" },
  ];
  const preview = ok(await rpc.callTool("note_write_batch", { items }));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.action, "batch");
  assert.equal(preview.libraryID, 1);
  assert.match(preview.previewDigest, HEX32);
  assert.equal(preview.wouldChange, true);
  assert.equal(preview.items.length, 4);
  assert.deepEqual(preview.items.map((i) => i.index), [0, 1, 2, 3]);
  assert.deepEqual(preview.items.map((i) => i.action), ["create", "create", "update", "append"]);
  for (const row of preview.items) {
    assert.equal(row.requestIdHash, md5(items[row.index].requestId));
    assert.equal(row.eligible, true);
    assert.equal(row.errorCode, null);
    assert.equal(row.alreadyApplied, false);
    assert.equal(row.wouldChange, true);
    assert.equal(typeof row.planned, "object");
  }
  assert.deepEqual(preview.summary, {
    total: 4,
    eligible: 4,
    ineligible: 0,
    alreadyApplied: 0,
    wouldCreate: 2,
    wouldUpdate: 1,
    wouldAppend: 1,
    unchanged: 0,
    totalContentChars: items.reduce((sum, i) => sum + i.content.length, 0),
  });
  zeroMutations(fx);
  const exec = ok(
    await rpc.callTool("note_write_batch", {
      items,
      execute: true,
      expectedDigest: preview.previewDigest,
    }),
  );
  assert.equal(exec.success, true);
  assert.equal(exec.readOnly, false);
  assert.equal(exec.executed, true);
  assert.equal(exec.mode, "executed");
  assert.equal(exec.action, "batch");
  assert.match(exec.requestIdHash, /^batch:[0-9a-f]{32}$/);
  assert.equal(exec.changed, true);
  assert.equal(exec.partial, false);
  assert.equal(exec.allVerified, true);
  assert.deepEqual(exec.summary, {
    total: 4,
    applied: 4,
    alreadyApplied: 0,
    unchanged: 0,
    failed: 0,
    changedCount: 4,
    failedErrorCodes: [],
    totalContentChars: items.reduce((sum, i) => sum + i.content.length, 0),
  });
  assert.deepEqual(exec.recovery, { attempted: false, recovered: false });
  assert.deepEqual(exec.items.map((i) => i.status), ["applied", "applied", "applied", "applied"]);
  for (const row of exec.items) {
    assert.equal(row.changed, true);
    assert.equal(row.verified, true);
    assert.equal(row.readback, true);
    assert.equal(row.errorCode, null);
    assert.equal(typeof row.note.key, "string");
  }
  assert.equal(fx.getStoredHtml(note1.id), wrapStoredNote("<p>updated1</p>"));
  assert.equal(fx.getStoredHtml(note2.id), wrapStoredNote("<p>base2</p><p>tail2</p>"));
  assert.equal(fx.storeItems.get(exec.items[0].note.id).collectionIDs.includes(col.id), true);
  assert.equal(fx.storeItems.get(exec.items[1].note.id).parentID, parent.id);
  assert.equal(fx.getStoredHtml(exec.items[1].note.id), wrapStoredNote("<p>child <strong>md</strong></p>"));
  const storedAfter = fx.storedCount();
  const mutationsAfter = fx.mutationCounts();
  // Second preview shows all alreadyApplied.
  const preview2 = ok(await rpc.callTool("note_write_batch", { items }));
  assert.equal(preview2.wouldChange, false);
  assert.equal(preview2.items.every((i) => i.alreadyApplied === true && i.wouldChange === false && i.eligible === true), true);
  assert.ok(preview2.items.every((i) => i.planned && i.planned.alreadyApplied === true));
  assert.equal(preview2.summary.alreadyApplied, 4);
  assert.equal(preview2.summary.wouldCreate + preview2.summary.wouldUpdate + preview2.summary.wouldAppend + preview2.summary.unchanged, 0);
  // Old digest is accepted for the all-already-applied branch.
  const reExec = ok(
    await rpc.callTool("note_write_batch", {
      items,
      execute: true,
      expectedDigest: preview.previewDigest,
    }),
  );
  assert.equal(reExec.success, true);
  assert.equal(reExec.readOnly, false);
  assert.equal(reExec.executed, false);
  assert.equal(reExec.mode, "executed");
  assert.equal(reExec.changed, false);
  assert.equal(reExec.partial, false);
  assert.equal(reExec.allAlreadyApplied, true);
  assert.equal(reExec.allVerified, true);
  assert.deepEqual(reExec.recovery, { attempted: false, recovered: false });
  assert.equal(reExec.items.every((i) => i.status === "already_applied" && i.changed === false && i.verified === true && i.readback === true && i.errorCode === null), true);
  assert.equal(reExec.summary.applied, 0);
  assert.equal(reExec.summary.alreadyApplied, 4);
  assert.equal(reExec.summary.failed, 0);
  assert.equal(fx.storedCount(), storedAfter);
  assert.deepEqual(fx.mutationCounts(), mutationsAfter);
  // Different payload in batch with same requestId -> idempotency_conflict as ineligible item.
  const conflictPreview = ok(
    await rpc.callTool("note_write_batch", {
      items: [{ ...items[2], content: "<p>different update</p>" }],
    }),
  );
  assert.equal(conflictPreview.items[0].eligible, false);
  assert.equal(conflictPreview.items[0].errorCode, "idempotency_conflict");
});

test("batch: single failures do not stop other items, all-failed is normal result, failure continuation applies every item exactly once", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const note1 = fx.addItem({ key: "NOTE0008", type: "note", html: "<p>n1</p>" });
  const note2 = fx.addItem({ key: "NOTE0009", type: "note", html: "<p>n2</p>" });
  const note3 = fx.addItem({ key: "NOTE0013", type: "note", html: "<p>n3</p>" });
  fx.addEmbedded({ id: note2.id, key: "NOTE0009", libraryID: 1 }, "EMBED002", 4);
  const items = [
    { action: "create", requestId: "cont-create-001", contentFormat: "html", content: "<p>created</p>" },
    { action: "update", requestId: "cont-update-001", contentFormat: "html", content: "<p>fixed later</p>", noteKey: "NO_SUCH01" },
    { action: "append", requestId: "cont-append-001", contentFormat: "html", content: "<p>appended</p>", noteKey: "NOTE0008" },
    { action: "update", requestId: "cont-update-002", contentFormat: "html", content: '<p><img data-attachment-key="BADEMB01"></p>', noteKey: "NOTE0009" },
  ];
  const p1 = ok(await rpc.callTool("note_write_batch", { items }));
  assert.equal(p1.items[0].eligible, true);
  assert.equal(p1.items[1].eligible, false);
  assert.equal(p1.items[1].errorCode, "note_not_found");
  assert.equal(p1.items[1].wouldChange, false);
  assert.equal(p1.items[1].planned, undefined);
  assert.equal(p1.items[2].eligible, true);
  assert.equal(p1.items[3].eligible, false);
  assert.equal(p1.items[3].errorCode, "embedded_resource_invalid");
  assert.equal(p1.summary.eligible, 2);
  assert.equal(p1.summary.ineligible, 2);
  assert.equal(p1.wouldChange, true);
  zeroMutations(fx);
  const e1 = ok(
    await rpc.callTool("note_write_batch", {
      items,
      execute: true,
      expectedDigest: p1.previewDigest,
    }),
  );
  assert.equal(e1.success, false);
  assert.equal(e1.executed, true);
  assert.equal(e1.mode, "executed");
  assert.equal(e1.changed, true);
  assert.equal(e1.partial, true);
  assert.equal(e1.allVerified, true);
  assert.deepEqual(e1.items.map((i) => i.status), ["applied", "failed", "applied", "failed"]);
  assert.equal(e1.items[0].note.key.length > 0, true);
  assert.equal(e1.items[1].errorCode, "note_not_found");
  assert.equal(e1.items[1].verified, false);
  assert.equal(e1.items[1].readback, false);
  assert.equal(e1.items[1].note, undefined);
  assert.equal(e1.items[2].errorCode, null);
  assert.equal(e1.items[3].errorCode, "embedded_resource_invalid");
  assert.deepEqual(e1.summary, {
    total: 4,
    applied: 2,
    alreadyApplied: 0,
    unchanged: 0,
    failed: 2,
    changedCount: 2,
    failedErrorCodes: ["note_not_found", "embedded_resource_invalid"],
    totalContentChars: items.reduce((sum, i) => sum + i.content.length, 0),
  });
  assert.equal(fx.getStoredHtml(note1.id), wrapStoredNote("<p>n1</p><p>appended</p>"));
  assert.equal(fx.getStoredHtml(note2.id), "<p>n2</p>");
  // Failure continuation: keep successful item requestIds, fix failed items (same requestId since not recorded).
  const fixedItems = items.map((item, index) => {
    if (index === 1) return { ...item, noteKey: "NOTE0013", content: "<p>fixed one</p>" };
    if (index === 3) return { ...item, content: '<p>ok <img data-attachment-key="EMBED002"></p>' };
    return item;
  });
  const p2 = ok(await rpc.callTool("note_write_batch", { items: fixedItems }));
  assert.equal(p2.items[0].alreadyApplied, true);
  assert.equal(p2.items[0].wouldChange, false);
  assert.equal(p2.items[1].eligible, true);
  assert.equal(p2.items[1].wouldChange, true);
  assert.equal(p2.items[2].alreadyApplied, true);
  assert.equal(p2.items[3].eligible, true);
  assert.equal(p2.items[3].wouldChange, true);
  assert.equal(p2.summary.alreadyApplied, 2);
  assert.equal(p2.summary.eligible, 4);
  const mutationsBeforeP2 = fx.mutationCounts();
  const e2 = ok(
    await rpc.callTool("note_write_batch", {
      items: fixedItems,
      execute: true,
      expectedDigest: p2.previewDigest,
    }),
  );
  assert.equal(e2.success, true);
  assert.equal(e2.partial, false);
  assert.equal(e2.changed, true);
  assert.equal(e2.allVerified, true);
  assert.deepEqual(e2.items.map((i) => i.status), ["already_applied", "applied", "already_applied", "applied"]);
  assert.equal(e2.items[0].changed, false);
  assert.equal(e2.items[1].changed, true);
  assert.equal(e2.items[2].changed, false);
  assert.equal(e2.items[3].changed, true);
  assert.deepEqual(e2.summary, {
    total: 4,
    applied: 2,
    alreadyApplied: 2,
    unchanged: 0,
    failed: 0,
    changedCount: 2,
    failedErrorCodes: [],
    totalContentChars: fixedItems.reduce((sum, i) => sum + i.content.length, 0),
  });
  assert.equal(fx.getStoredHtml(note3.id), wrapStoredNote("<p>fixed one</p>"));
  assert.equal(fx.getStoredHtml(note2.id), wrapStoredNote('<p>ok <img data-attachment-key="EMBED002"></p>'));
  assert.equal(fx.getStoredHtml(note1.id), wrapStoredNote("<p>n1</p><p>appended</p>"));
  // Count how many times each target changed: create once, note1 appended once, note2 updated once.
  assert.equal(fx.calls.newItem, 1);
  assert.equal(fx.getStoredHtml(note3.id).split("fixed one").length, 2);
  assert.ok(fx.mutationCounts().saveTx >= mutationsBeforeP2.saveTx);
  // Whole-batch retry again -> allAlreadyApplied.
  const e3 = ok(
    await rpc.callTool("note_write_batch", {
      items: fixedItems,
      execute: true,
      expectedDigest: p2.previewDigest,
    }),
  );
  assert.equal(e3.allAlreadyApplied, true);
  assert.equal(e3.executed, false);
  assert.ok(e3.items.every((i) => i.status === "already_applied"));

  // All failures: normal MCP result (not -32603), success false.
  const allFailItems = [
    { action: "update", requestId: "allfail-001", contentFormat: "html", content: "<p>x</p>", noteKey: "NO_SUCH02" },
    { action: "append", requestId: "allfail-002", contentFormat: "html", content: "<p>y</p>", noteKey: "NO_SUCH03" },
  ];
  const pf = ok(await rpc.callTool("note_write_batch", { items: allFailItems }));
  assert.equal(pf.items.every((i) => i.eligible === false && i.errorCode === "note_not_found"), true);
  assert.equal(pf.wouldChange, false);
  const ef = ok(
    await rpc.callTool("note_write_batch", {
      items: allFailItems,
      execute: true,
      expectedDigest: pf.previewDigest,
    }),
  );
  assert.equal(ef.success, false);
  assert.equal(ef.executed, true);
  assert.equal(ef.mode, "executed");
  assert.equal(ef.changed, false);
  assert.equal(ef.partial, false);
  assert.equal(ef.summary.failed, 2);
  assert.equal(ef.summary.failedErrorCodes.length, 1);
  assert.equal(ef.summary.failedErrorCodes[0], "note_not_found");
  assert.deepEqual(ef.recovery, { attempted: false, recovered: false });
  zeroMutationsSince(fx, mutationsBeforeP2);
});

function zeroMutationsSince(fx, before) {
  // Only checks fields that must not increase for validation-only failures.
  assert.equal(fx.calls.newItem, before.newItem);
}

test("batch: stale digest rejects whole batch with zero changes; per-item fresh recheck marks concurrency stale; readback failure compensates per item and is not recorded", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const parent = fx.addItem({ key: "PARENT03", type: "regular" });
  const note1 = fx.addItem({ key: "NOTE0010", type: "note", html: wrapStoredNote("<p>a</p>") });
  const note2 = fx.addItem({ key: "NOTE0011", type: "note", html: wrapStoredNote("<p>b</p>") });
  const items = [
    { action: "update", requestId: "bstale-001", contentFormat: "html", content: "<p>a2</p>", noteKey: "NOTE0010" },
    { action: "append", requestId: "bstale-002", contentFormat: "html", content: "<p>tail</p>", noteKey: "NOTE0011" },
  ];
  const p = ok(await rpc.callTool("note_write_batch", { items }));
  fx.setStoredHtml(note1.id, "<p>a changed</p>");
  const stale = await rpc.callTool("note_write_batch", {
    items,
    execute: true,
    expectedDigest: p.previewDigest,
  });
  rpcError(stale, "preview_stale", "note_write_batch");
  assert.equal(typeof stale.data.currentDigest, "string");
  assert.equal(fx.getStoredHtml(note1.id), "<p>a changed</p>");
  assert.equal(fx.getStoredHtml(note2.id), wrapStoredNote("<p>b</p>"));
  zeroMutations(fx);

  // Same note twice in one batch: second item sees changed current state -> preview_stale, first applied.
  fx.setStoredHtml(note1.id, "<p>seq base</p>");
  const seqItems = [
    { action: "update", requestId: "bseq-001", contentFormat: "html", content: "<p>seq one</p>", noteKey: "NOTE0010" },
    { action: "append", requestId: "bseq-002", contentFormat: "html", content: "<p>seq two</p>", noteKey: "NOTE0010" },
  ];
  const sp = ok(await rpc.callTool("note_write_batch", { items: seqItems }));
  const se = ok(
    await rpc.callTool("note_write_batch", {
      items: seqItems,
      execute: true,
      expectedDigest: sp.previewDigest,
    }),
  );
  assert.equal(se.success, false);
  assert.equal(se.items[0].status, "applied");
  assert.equal(se.items[1].status, "failed");
  assert.equal(se.items[1].errorCode, "preview_stale");
  assert.equal(fx.getStoredHtml(note1.id), wrapStoredNote("<p>seq one</p>"));
  assert.equal(se.partial, true);

  // Batch item readback mismatch compensates with recovery true; other items continue.
  // Use a fresh fixture state: note1 currently seq one, note2 currently b.
  const cmpItems = [
    { action: "create", requestId: "bcmp-001", contentFormat: "html", content: "<p>batch new</p>", parentKey: "PARENT03" },
    { action: "update", requestId: "bcmp-002", contentFormat: "html", content: "<p>b2</p>", noteKey: "NOTE0011" },
  ];
  const cp = ok(await rpc.callTool("note_write_batch", { items: cmpItems }));
  const updateSaveCall = fx.calls.saveTx + 2; // create saveTx is +1, update is +2
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === updateSaveCall) stored.html = "<p>b2</p><p>corrupt</p>";
  };
  const ce = ok(
    await rpc.callTool("note_write_batch", {
      items: cmpItems,
      execute: true,
      expectedDigest: cp.previewDigest,
    }),
  );
  fx.hooks.afterStoreWrite = null;
  assert.equal(ce.success, false);
  assert.equal(ce.partial, true);
  assert.equal(ce.items[0].status, "applied");
  assert.equal(ce.items[1].status, "failed");
  assert.equal(ce.items[1].errorCode, "readback_mismatch");
  assert.equal(ce.items[1].changed, false);
  assert.equal(ce.items[1].verified, false);
  assert.deepEqual(ce.items[1].recovery, { attempted: true, recovered: true });
  assert.equal(fx.getStoredHtml(note2.id), wrapStoredNote("<p>b</p>"));
  assert.equal(ce.recovery.attempted, true);
  assert.equal(ce.recovery.recovered, true);
  assert.equal(fx.storeItems.get(ce.items[0].note.id).parentID, parent.id);
  // Retry failed update after fresh preview: item 0 alreadyApplied, item 1 applied.
  const cp2 = ok(await rpc.callTool("note_write_batch", { items: cmpItems }));
  assert.equal(cp2.items[0].alreadyApplied, true);
  assert.equal(cp2.items[1].alreadyApplied, false);
  const ce2 = ok(
    await rpc.callTool("note_write_batch", {
      items: cmpItems,
      execute: true,
      expectedDigest: cp2.previewDigest,
    }),
  );
  assert.equal(ce2.success, true);
  assert.equal(ce2.items[0].status, "already_applied");
  assert.equal(ce2.items[1].status, "applied");
  assert.equal(fx.getStoredHtml(note2.id), wrapStoredNote("<p>b2</p>"));
});

test("idempotency capacity 256: oldest record evicted; single and batch share the memory log", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const source = readFileSync(join(MODULES, "noteWrite.ts"), "utf8");
  assert.match(source, /MAX_IDEMPOTENCY_RECORDS\s*=\s*256/);
  const firstRequestId = "evict-00000001";
  const first = {
    action: "create",
    requestId: firstRequestId,
    contentFormat: "html",
    content: "<p>first</p>",
  };
  const fp = ok(await rpc.callTool("note_write", first));
  const fe = ok(await rpc.callTool("note_write", { ...first, execute: true, expectedDigest: fp.previewDigest }));
  assert.equal(fe.changed, true);
  const firstKey = fe.note.key;
  let lastArgs = null;
  for (let i = 2; i <= 257; i++) {
    const args = {
      action: "create",
      requestId: "evict-" + String(i).padStart(8, "0"),
      contentFormat: "html",
      content: "<p>item " + i + "</p>",
    };
    const p = ok(await rpc.callTool("note_write", args));
    const e = ok(await rpc.callTool("note_write", { ...args, execute: true, expectedDigest: p.previewDigest }));
    assert.equal(e.changed, true);
    lastArgs = args;
  }
  assert.equal(fx.storedCount(), 257);
  // The newest request is still recorded; preview shows alreadyApplied.
  const newestPreview = ok(await rpc.callTool("note_write", lastArgs));
  assert.equal(newestPreview.alreadyApplied, true);
  // The oldest record was evicted: retry acts as a new request and creates another note.
  const evictedPreview = ok(await rpc.callTool("note_write", first));
  assert.equal(evictedPreview.alreadyApplied, false);
  const evictedExec = ok(
    await rpc.callTool("note_write", {
      ...first,
      execute: true,
      expectedDigest: evictedPreview.previewDigest,
    }),
  );
  assert.equal(evictedExec.alreadyApplied, false);
  assert.equal(evictedExec.changed, true);
  assert.notEqual(evictedExec.note.key, firstKey);
  assert.equal(fx.storedCount(), 258);
  // Shared log: a batch item using a recorded single-tool requestId conflicts (tool in fingerprint).
  const sharedId = newestPreview.requestIdHash;
  assert.match(sharedId, HEX32);
  const sharedBatch = ok(
    await rpc.callTool("note_write_batch", {
      items: [
        {
          action: "create",
          requestId: lastArgs.requestId,
          contentFormat: "html",
          content: lastArgs.content,
        },
      ],
    }),
  );
  assert.equal(sharedBatch.items[0].eligible, false);
  assert.equal(sharedBatch.items[0].errorCode, "idempotency_conflict");
  // A batch item requestId reused by single tool also conflicts.
  const batchItem = {
    action: "create",
    requestId: "shared-batch-0001",
    contentFormat: "html",
    content: "<p>batch shared</p>",
  };
  const bp = ok(await rpc.callTool("note_write_batch", { items: [batchItem] }));
  const be = ok(
    await rpc.callTool("note_write_batch", {
      items: [batchItem],
      execute: true,
      expectedDigest: bp.previewDigest,
    }),
  );
  assert.equal(be.items[0].status, "applied");
  const singleConflict = await rpc.callTool("note_write", batchItem);
  rpcError(singleConflict, "idempotency_conflict");
});

test("security and desensitization: errors, data and logs never echo content, requestId or native error text; legacy write_note still works", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  fx.addItem({ key: "NOTE0012", type: "note", html: "<p>safe</p>" });
  const sentinel = "M08_SECRET_NOTE_BODY_SENTINEL";
  const reqId = "req-secret-0001";
  const args = {
    action: "create",
    requestId: reqId,
    contentFormat: "markdown",
    content: "# " + sentinel + "\n\n**" + sentinel + "**",
    parentKey: "M08MISSINGPARENT",
  };
  const previewErr = await rpc.callTool("note_write", args);
  rpcError(previewErr, "parent_not_found");
  assertNoSecrets(previewErr, [sentinel, reqId, "M08MISSINGPARENT"]);
  const logText = fx.logs.join("\n");
  assert.equal(logText.includes(sentinel), false);
  assert.equal(logText.includes(reqId), false);
  assert.equal(logText.includes("M08MISSINGPARENT"), false);
  assert.match(logText, /note_write rejected: parent_not_found/);
  // Success response contains no raw html/markdown/requestId.
  const good = {
    action: "create",
    requestId: "req-secret-good-1",
    contentFormat: "html",
    content: "<p>" + sentinel + "</p>",
  };
  const { preview, executed } = await previewAndExecute(rpc, "note_write", good);
  assertNoSecrets(preview, [sentinel, "req-secret-good-1"]);
  assertNoSecrets(executed, [sentinel, "req-secret-good-1"]);
  assert.equal(fx.logs.join("\n").includes(sentinel), false);
  assert.equal(fx.logs.join("\n").includes("req-secret-good-1"), false);
  // Native error text is never surfaced.
  const failArgs = {
    action: "update",
    requestId: "req-secret-fail1",
    contentFormat: "html",
    content: "<p>fail</p>",
    noteKey: "NOTE0012",
  };
  const p = ok(await rpc.callTool("note_write", failArgs));
  const nextSave = fx.calls.saveTx + 1;
  fx.hooks.onSaveTx = (rec, obj, idx) => (idx === nextSave ? "throwBefore" : undefined);
  const failed = await rpc.callTool("note_write", { ...failArgs, execute: true, expectedDigest: p.previewDigest });
  rpcError(failed, "write_failed");
  assertNoSecrets(failed, ["SECRET_NATIVE", sentinel, "req-secret-fail1", "NOTE0012"]);
  assert.equal(fx.logs.join("\n").includes("SECRET_NATIVE"), false);
  fx.hooks.onSaveTx = null;
  // Batch errors also sanitized; successful batch items carry no raw content or requestId.
  const batch = ok(
    await rpc.callTool("note_write_batch", {
      items: [
        { action: "create", requestId: "req-secret-batch1", contentFormat: "html", content: "<p>" + sentinel + "</p>" },
      ],
    }),
  );
  assertNoSecrets(batch, [sentinel, "req-secret-batch1"]);
  const be = ok(
    await rpc.callTool("note_write_batch", {
      items: [
        { action: "create", requestId: "req-secret-batch1", contentFormat: "html", content: "<p>" + sentinel + "</p>" },
      ],
      execute: true,
      expectedDigest: batch.previewDigest,
    }),
  );
  assertNoSecrets(be, [sentinel, "req-secret-batch1"]);
  // Legacy write_note create/update/append still work through the old switch (mock).
  const legacy = ok(
    await rpc.callTool("write_note", {
      action: "create",
      parentKey: "NOTE0012",
      content: "<p>legacy</p>",
    }),
  );
  // write_note cannot attach to note; it returns {success:false,error} on failure. Use a regular parent.
  assert.equal(legacy.success, false);
  // Legacy write_note reads parent/note objects without loadAllData; model a
  // cache-hit parent so the legacy regression keeps exercising its old path.
  fx.addItem({ key: "PARENT04", type: "regular", cachedLoaded: true });
  const legacyCreate = ok(
    await rpc.callTool("write_note", {
      action: "create",
      parentKey: "PARENT04",
      content: "<p>legacy</p>",
      tags: ["legacytag"],
    }),
  );
  assert.equal(legacyCreate.success, true);
  assert.equal(legacyCreate.action, "create");
  assert.equal(legacyCreate.data.type, "child");
  assert.equal(legacyCreate.data.parentKey, "PARENT04");
  assert.equal(legacyCreate.data.contentPreview, "<p>legacy</p>");
  assert.equal(typeof legacyCreate.data.noteKey, "string");
  assert.equal(typeof legacyCreate.data.dateCreated, "undefined");
  const legacyUpdate = ok(
    await rpc.callTool("write_note", {
      action: "update",
      noteKey: legacyCreate.data.noteKey,
      content: "<p>legacy2</p>",
    }),
  );
  assert.equal(legacyUpdate.success, true);
  assert.equal(legacyUpdate.data.contentPreview, "<p>legacy2</p>");
  const legacyAppend = ok(
    await rpc.callTool("write_note", {
      action: "append",
      noteKey: legacyCreate.data.noteKey,
      content: "<p>+</p>",
    }),
  );
  assert.equal(legacyAppend.success, true);
  assert.equal(legacyAppend.data.appendedContentPreview, "<p>+</p>");
});

test("outer native wrapper html input is rejected with invalid_content (batch uniform invalid_request), zero lookups/changes and no echo; non-wrapper inner shapes stay accepted", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const existingInner = "<p>existing inner</p>";
  const existing = fx.addItem({ key: "NOTE0301", type: "note", html: wrapStoredNote(existingInner) });
  const nw = await bundle("noteWrite.ts");
  assert.equal("expectedStoredNoteHtml" in nw, false, "wrapper-expected helper is removed");
  assert.equal(typeof nw.expectedStoredNoteHtml, "undefined");
  const source = readFileSync(join(MODULES, "noteWrite.ts"), "utf8");
  for (const removed of [
    "expectedStoredNoteHtml",
    "readNativeNoteWrapper",
    "appendMode",
    "appendPrefixPart",
    "appendSuffix",
    "notePrefix",
    "noteSuffix",
  ]) {
    assert.equal(source.includes(removed), false, "removed wrapper storage token: " + removed);
  }
  const wrappers = [
    '<div class="zotero-note znv1"><p>wrapped sentinel</p></div>',
    '<div class="zotero-note znv2"></div>',
    '<div class="zotero-note znv12"><p>A &amp; B</p><!--c--></div>',
  ];
  for (const wrapper of wrappers) {
    for (const [action, extra] of [
      ["create", {}],
      ["update", { noteKey: "NOTE0301" }],
      ["append", { noteKey: "NOTE0301" }],
    ]) {
      const args = {
        action,
        requestId: nextRequestId("wraprej"),
        contentFormat: "html",
        content: wrapper,
        ...extra,
      };
      for (const mode of [{}, { execute: true, expectedDigest: "a".repeat(32) }]) {
        const r = await rpc.callTool("note_write", { ...args, ...mode });
        rpcError(r, "invalid_content");
        assertNoSecrets(r, [wrapper, "wrapped sentinel", "znv1", "znv2", "znv12"]);
      }
    }
    const batch = await rpc.callTool("note_write_batch", {
      items: [
        {
          action: "create",
          requestId: nextRequestId("wraprejb"),
          contentFormat: "html",
          content: wrapper,
        },
      ],
    });
    rpcError(batch, "invalid_request", "note_write_batch");
    assertNoSecrets(batch, [wrapper, "wrapped sentinel", "znv1", "znv2", "znv12"]);
  }
  assert.equal(fx.readCalls().getByLibraryAndKeyAsync, 0);
  assert.equal(fx.readCalls().getAsync, 0);
  assert.equal(fx.readCalls().collectionLookup, 0);
  assert.equal(fx.readCalls().loadAllData, 0);
  zeroMutations(fx);
  assert.equal(fx.getStoredHtml(existing.id), wrapStoredNote(existingInner));
  // Non-wrapper shapes remain accepted: data-schema-version first, trailing text
  // (does not match the full wrapper regex) and markdown-escaped wrapper-like text.
  const schemaFirst = '<div data-schema-version="9" class="zotero-note znv1"><p>ok</p></div>';
  const accepted = {
    action: "create",
    requestId: nextRequestId("wrapok"),
    contentFormat: "html",
    content: schemaFirst,
  };
  const p = ok(await rpc.callTool("note_write", accepted));
  assert.equal(p.planned.htmlLength, schemaFirst.length);
  assert.equal(p.planned.htmlDigest, md5(schemaFirst));
  const trailing = '<div class="zotero-note znv1">x</div>tail';
  const tp = ok(
    await rpc.callTool("note_write", {
      action: "create",
      requestId: nextRequestId("wraptrail"),
      contentFormat: "html",
      content: trailing,
    }),
  );
  assert.equal(tp.planned.htmlDigest, md5(trailing));
  const mdWrapperText = '<div class="zotero-note znv1">x</div>';
  const mdExpected = '<p>&lt;div class=&quot;zotero-note znv1&quot;&gt;x&lt;/div&gt;</p>';
  const mp = ok(
    await rpc.callTool("note_write", {
      action: "create",
      requestId: nextRequestId("wrapmd"),
      contentFormat: "markdown",
      content: mdWrapperText,
    }),
  );
  assert.equal(mp.planned.htmlLength, mdExpected.length);
  assert.equal(mp.planned.htmlDigest, md5(mdExpected));
});

test("mock self-check: _saveNote writes the DB wrapper and _loadNotes strips it on read while API getNote stays inner html; unloaded reads throw until loadAllData", async () => {
  const fx = createFixture();
  const inner = '<p data-x="1">A &amp; B</p><!--c-->';
  const rec = fx.addItem({ key: "NOTE0302", type: "note", html: wrapStoredNote(inner) });
  assert.equal(fx.getStoredHtml(rec.id), wrapStoredNote(inner), "DB storage holds the native outer wrapper");
  assert.notEqual(fx.getStoredHtml(rec.id), inner);
  const fresh = await globalThis.Zotero.Items.getAsync(rec.id, { noCache: true });
  assert.equal(fresh._identified, true);
  assert.equal(fresh._loaded.primaryData, true);
  assert.throws(() => fresh.getNote(), /UnloadedDataException/);
  assert.throws(() => fresh.getCollections(), /UnloadedDataException/);
  assert.throws(() => fresh.getAttachments(), /UnloadedDataException/);
  assert.throws(() => fresh.deleted, /UnloadedDataException/);
  await fresh.loadAllData();
  assert.equal(fresh.getNote(), inner, "_loadNotes strips outer wrapper -> API inner html");
  // Native constructor save: setNote(inner) -> DB wraps once; fresh read returns inner.
  const ctor = new globalThis.Zotero.Item("note");
  ctor.libraryID = 1;
  assert.equal(ctor.setNote(inner), true);
  await ctor.saveTx();
  assert.equal(fx.getStoredHtml(ctor.id), wrapStoredNote(inner));
  const savedFresh = await globalThis.Zotero.Items.getAsync(ctor.id, { noCache: true });
  await savedFresh.loadAllData();
  assert.equal(savedFresh.getNote(), inner);
  // Wrapper-shaped setNote input matches the _saveNote regex and is stored as-is;
  // _loadNotes then strips it, so it never byte-roundtrips (product rejects it).
  const wrapperShaped = '<div class="zotero-note znv1"><p>w</p></div>';
  const ctor2 = new globalThis.Zotero.Item("note");
  ctor2.libraryID = 1;
  assert.equal(ctor2.setNote(wrapperShaped), true);
  await ctor2.saveTx();
  assert.equal(fx.getStoredHtml(ctor2.id), wrapperShaped);
  const shapedFresh = await globalThis.Zotero.Items.getAsync(ctor2.id, { noCache: true });
  await shapedFresh.loadAllData();
  assert.equal(shapedFresh.getNote(), "<p>w</p>");
  // Raw unwrapped DB value has no native prefix -> returned unchanged.
  const rawRec = fx.addItem({ key: "NOTE0303", type: "note", html: inner });
  const rawFresh = await globalThis.Zotero.Items.getAsync(rawRec.id, { noCache: true });
  await rawFresh.loadAllData();
  assert.equal(rawFresh.getNote(), inner);
  // setStoredHtml writes the DB form directly; API read always strips the wrapper.
  fx.setStoredHtml(rec.id, wrapStoredNote("<p>external</p>"));
  const extFresh = await globalThis.Zotero.Items.getAsync(rec.id, { noCache: true });
  await extFresh.loadAllData();
  assert.equal(extFresh.getNote(), "<p>external</p>");
  assert.equal(fx.getStoredHtml(rec.id), wrapStoredNote("<p>external</p>"));
  // Multi-digit znv wrapper and empty wrapper strip the same native way.
  const znv12 = fx.addItem({ key: "NOTE0304", type: "note", html: '<div class="zotero-note znv12"><p>z</p></div>' });
  const zFresh = await globalThis.Zotero.Items.getAsync(znv12.id, { noCache: true });
  await zFresh.loadAllData();
  assert.equal(zFresh.getNote(), "<p>z</p>");
  const emptyWrap = fx.addItem({ key: "NOTE0305", type: "note", html: '<div class="zotero-note znv1"></div>' });
  const eFresh = await globalThis.Zotero.Items.getAsync(emptyWrap.id, { noCache: true });
  await eFresh.loadAllData();
  assert.equal(eFresh.getNote(), "");
});

test("inner html semantics under real DB wrapper mock: create/update/append fresh equality, idempotency, no-op, state change, batch continuation and embedded child", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const inner =
    '<div data-schema-version="9" class="zotero-note znv1"><p data-x=\'1\' class="a &amp; b">Hello &amp; &lt;world&gt; &quot;q&quot;</p><!--keep--><span class="citation" data-citation="%7B%22a%22%3A1%7D">[1]</span><span class="highlight" data-annotation="ANNO1">h</span></div>';
  const createArgs = {
    action: "create",
    requestId: "req-inner-create-0001",
    contentFormat: "html",
    content: inner,
  };
  const cp = ok(await rpc.callTool("note_write", createArgs));
  assert.equal(cp.planned.htmlLength, inner.length);
  assert.equal(cp.planned.htmlDigest, md5(inner));
  const ce = ok(
    await rpc.callTool("note_write", {
      ...createArgs,
      execute: true,
      expectedDigest: cp.previewDigest,
    }),
  );
  assert.equal(ce.note.htmlLength, inner.length);
  assert.equal(ce.note.htmlDigest, md5(inner));
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote(inner), "DB has native wrapper, API summary is inner");
  const freshCreated = await globalThis.Zotero.Items.getAsync(ce.note.id, { noCache: true });
  await freshCreated.loadAllData();
  assert.equal(freshCreated.getNote(), inner);
  const saves = fx.calls.saveTx;
  const cr = ok(
    await rpc.callTool("note_write", {
      ...createArgs,
      execute: true,
      expectedDigest: "f".repeat(32),
    }),
  );
  assert.equal(cr.alreadyApplied, true);
  assert.equal(cr.duplicatePrevented, true);
  assert.equal(cr.note.htmlLength, inner.length);
  assert.equal(cr.note.htmlDigest, md5(inner));
  assert.equal(fx.calls.saveTx, saves);
  // Update with the identical inner html is a zero-change no-op.
  const noteKey = ce.note.key;
  const noopArgs = {
    action: "update",
    requestId: "req-inner-noop-0001",
    contentFormat: "html",
    content: inner,
    noteKey,
  };
  const m0 = fx.mutationCounts();
  const np = ok(await rpc.callTool("note_write", noopArgs));
  assert.equal(np.wouldChange, false);
  assert.equal(np.planned.currentHtmlLength, inner.length);
  assert.equal(np.planned.nextHtmlLength, inner.length);
  assert.equal(np.planned.currentHtmlDigest, md5(inner));
  assert.equal(np.planned.nextHtmlDigest, md5(inner));
  const ne = ok(
    await rpc.callTool("note_write", {
      ...noopArgs,
      execute: true,
      expectedDigest: np.previewDigest,
    }),
  );
  assert.equal(ne.changed, false);
  assert.equal(ne.note.before.htmlDigest, md5(inner));
  assert.equal(ne.note.after.htmlDigest, md5(inner));
  assert.deepEqual(fx.mutationCounts(), m0);
  // Update with new inner html containing an embedded child attachment key.
  const noteRec = fx.storeItems.get(ce.note.id);
  fx.addEmbedded(noteRec, "EMBED301", 4);
  const updatedInner = '<div data-schema-version="9"><p>changed &amp; &lt;x&gt;</p><!--k--><img data-attachment-key="EMBED301"></div>';
  const updateArgs = {
    action: "update",
    requestId: "req-inner-update-0001",
    contentFormat: "html",
    content: updatedInner,
    noteKey,
  };
  const up = ok(await rpc.callTool("note_write", updateArgs));
  assert.equal(up.planned.currentHtmlDigest, md5(inner));
  assert.equal(up.planned.nextHtmlDigest, md5(updatedInner));
  assert.equal(up.planned.embeddedImageAttachmentCount, 1);
  const ue = ok(
    await rpc.callTool("note_write", {
      ...updateArgs,
      execute: true,
      expectedDigest: up.previewDigest,
    }),
  );
  assert.equal(ue.note.before.htmlDigest, md5(inner));
  assert.equal(ue.note.after.htmlDigest, md5(updatedInner));
  assert.equal(ue.note.after.htmlLength, updatedInner.length);
  assert.equal(ue.note.htmlDigest, undefined);
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote(updatedInner));
  const ur = ok(
    await rpc.callTool("note_write", {
      ...updateArgs,
      execute: true,
      expectedDigest: "e".repeat(32),
    }),
  );
  assert.equal(ur.alreadyApplied, true);
  assert.equal(ur.note.after.htmlDigest, md5(updatedInner));
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote(updatedInner));
  // Append: next = current inner + chunk; prefix preserved; retry not doubled.
  const chunk = "<p>tail &amp; more</p>";
  const appendArgs = {
    action: "append",
    requestId: "req-inner-append-0001",
    contentFormat: "html",
    content: chunk,
    noteKey,
  };
  const ap = ok(await rpc.callTool("note_write", appendArgs));
  const appendedInner = updatedInner + chunk;
  assert.deepEqual(ap.planned.before, { htmlLength: updatedInner.length, htmlDigest: md5(updatedInner) });
  assert.deepEqual(ap.planned.append, { htmlLength: chunk.length, htmlDigest: md5(chunk) });
  assert.deepEqual(ap.planned.after, { htmlLength: appendedInner.length, htmlDigest: md5(appendedInner) });
  assert.equal(ap.planned.after.htmlLength, ap.planned.before.htmlLength + ap.planned.append.htmlLength);
  const ae = ok(
    await rpc.callTool("note_write", {
      ...appendArgs,
      execute: true,
      expectedDigest: ap.previewDigest,
    }),
  );
  assert.equal(ae.note.after.htmlDigest, md5(appendedInner));
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote(appendedInner));
  const freshAppended = await globalThis.Zotero.Items.getAsync(ce.note.id, { noCache: true });
  await freshAppended.loadAllData();
  assert.equal(freshAppended.getNote(), appendedInner);
  assert.equal(freshAppended.getNote().startsWith(updatedInner), true);
  const savesAfterAppend = fx.calls.saveTx;
  const ar = ok(
    await rpc.callTool("note_write", {
      ...appendArgs,
      execute: true,
      expectedDigest: "d".repeat(32),
    }),
  );
  assert.equal(ar.alreadyApplied, true);
  assert.equal(ar.note.after.htmlDigest, md5(appendedInner));
  assert.equal(fx.calls.saveTx, savesAfterAppend);
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote(appendedInner));
  // External change -> idempotency_state_changed (no overwrite).
  fx.setStoredHtml(ce.note.id, wrapStoredNote("<p>changed elsewhere</p>"));
  rpcError(await rpc.callTool("note_write", appendArgs), "idempotency_state_changed");
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote("<p>changed elsewhere</p>"));
  // Batch continuation: one ineligible failure does not stop others; retry shows
  // the applied items as already_applied with inner html digests; all-applied retry.
  const note2 = fx.addItem({ key: "NOTE0306", type: "note", html: wrapStoredNote("<p>batch base</p>") });
  const note3 = fx.addItem({ key: "NOTE0307", type: "note", html: wrapStoredNote("<p>append base</p>") });
  const batchUpdateInner = "<p>batch upd &amp; inner</p>";
  const batchAppendInner = "<p>append base</p><p>batch tail</p>";
  const batchItems = [
    {
      action: "update",
      requestId: "req-inner-batch-update",
      contentFormat: "html",
      content: batchUpdateInner,
      noteKey: "NOTE0306",
    },
    {
      action: "update",
      requestId: "req-inner-batch-missing",
      contentFormat: "html",
      content: "<p>missing</p>",
      noteKey: "NO_SUCH_NOTE",
    },
    {
      action: "append",
      requestId: "req-inner-batch-append",
      contentFormat: "html",
      content: "<p>batch tail</p>",
      noteKey: "NOTE0307",
    },
  ];
  const bp = ok(await rpc.callTool("note_write_batch", { items: batchItems }));
  assert.deepEqual(bp.items.map((i) => i.eligible), [true, false, true]);
  assert.equal(bp.items[0].planned.nextHtmlDigest, md5(batchUpdateInner));
  assert.equal(bp.items[2].planned.after.htmlDigest, md5(batchAppendInner));
  const be = ok(
    await rpc.callTool("note_write_batch", {
      items: batchItems,
      execute: true,
      expectedDigest: bp.previewDigest,
    }),
  );
  assert.equal(be.success, false);
  assert.equal(be.partial, true);
  assert.deepEqual(be.items.map((i) => i.status), ["applied", "failed", "applied"]);
  assert.equal(be.items[0].note.after.htmlDigest, md5(batchUpdateInner));
  assert.equal(be.items[2].note.after.htmlDigest, md5(batchAppendInner));
  assert.equal(fx.getStoredHtml(note2.id), wrapStoredNote(batchUpdateInner));
  assert.equal(fx.getStoredHtml(note3.id), wrapStoredNote(batchAppendInner));
  const appliedOnly = [batchItems[0], batchItems[2]];
  const bp2 = ok(await rpc.callTool("note_write_batch", { items: appliedOnly }));
  assert.equal(bp2.items.every((i) => i.alreadyApplied === true && i.wouldChange === false), true);
  const be2 = ok(
    await rpc.callTool("note_write_batch", {
      items: appliedOnly,
      execute: true,
      expectedDigest: bp.previewDigest,
    }),
  );
  assert.equal(be2.allAlreadyApplied, true);
  assert.equal(be2.executed, false);
  assert.equal(be2.items[0].note.after.htmlDigest, md5(batchUpdateInner));
  assert.equal(be2.items[1].note.after.htmlDigest, md5(batchAppendInner));
});

test("inner html create: setNote receives inner html verbatim, DB wrapper is written by native _saveNote, fresh read returns inner, and summaries use inner html including idempotent retries", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const schemaContent =
    '<div data-schema-version="9" class="zotero-note znv1"><p data-x=\'1\' class="a &amp; b">Hello &amp; &lt;world&gt; &quot;q&quot;</p><!--keep--><span class="citation" data-citation="%7B%22a%22%3A1%7D">[1]</span><span class="highlight" data-annotation="ANNO1">h</span></div>';
  const cases = [
    ["plain_fragment", "html", "<p>plain &amp; <em>frag</em></p>", "<p>plain &amp; <em>frag</em></p>"],
    ["schema_div_attribute_order", "html", schemaContent, schemaContent],
    [
      "markdown_paragraph",
      "markdown",
      "# Heading\n\n**bold** & <x>",
      "<h1>Heading</h1>\n<p><strong>bold</strong> &amp; &lt;x&gt;</p>",
    ],
  ];
  for (const [label, contentFormat, content, inner] of cases) {
    const args = {
      action: "create",
      requestId: nextRequestId("wrap-create"),
      contentFormat,
      content,
    };
    const stored = wrapStoredNote(inner);
    const beforePreview = fx.mutationCounts();
    const p = ok(await rpc.callTool("note_write", args));
    assert.deepEqual(fx.mutationCounts(), beforePreview, label + " preview zero mutation");
    assert.equal(p.planned.htmlLength, inner.length, label);
    assert.equal(p.planned.htmlDigest, md5(inner), label);
    assert.equal(p.wouldChange, true, label);
    const e = ok(
      await rpc.callTool("note_write", {
        ...args,
        execute: true,
        expectedDigest: p.previewDigest,
      }),
    );
    assert.equal(e.changed, true, label);
    assert.equal(e.note.htmlLength, inner.length, label);
    assert.equal(e.note.htmlDigest, md5(inner), label);
    assert.equal(fx.getStoredHtml(e.note.id), stored, label + " DB storage is wrapped once by mock _saveNote");
    assert.equal(
      fx.getStoredHtml(e.note.id).slice(
        NATIVE_NOTE_PREFIX.length,
        fx.getStoredHtml(e.note.id).length - NATIVE_NOTE_SUFFIX.length,
      ),
      inner,
      label + " inner bytes preserved in DB",
    );
    const fresh = await globalThis.Zotero.Items.getAsync(e.note.id, { noCache: true });
    await fresh.loadAllData();
    assert.equal(fresh.getNote(), inner, label + " fresh getNote equals inner html");
    if (contentFormat === "html") assert.equal(fx.getStoredHtml(e.note.id).includes("data-attachment-key"), false);
    const saves = fx.calls.saveTx;
    const retry = ok(
      await rpc.callTool("note_write", {
        ...args,
        execute: true,
        expectedDigest: p.previewDigest,
      }),
    );
    assert.equal(retry.alreadyApplied, true, label);
    assert.equal(retry.changed, false, label);
    assert.equal(retry.note.htmlLength, inner.length, label);
    assert.equal(retry.note.htmlDigest, md5(inner), label);
    assert.equal(fx.calls.saveTx, saves, label + " retry no second save");
    const p2 = ok(await rpc.callTool("note_write", args));
    assert.equal(p2.alreadyApplied, true, label);
    assert.deepEqual(p2.planned, { alreadyApplied: true }, label);
  }
});

test("inner html update: compares API inner html (identical inner no-op), writes new inner html, and compensates to old inner html", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const oldInner = '<div data-schema-version="8"><p>old &amp; stored</p><!--c--></div>';
  const oldStored = wrapStoredNote(oldInner);
  const note = fx.addItem({ key: "NOTE0101", type: "note", html: oldStored });
  // Identical inner html -> wouldChange false, zero mutation.
  const sameArgs = {
    action: "update",
    requestId: nextRequestId("wrap-noop"),
    contentFormat: "html",
    content: oldInner,
    noteKey: "NOTE0101",
  };
  const m0 = fx.mutationCounts();
  const sp = ok(await rpc.callTool("note_write", sameArgs));
  assert.equal(sp.wouldChange, false);
  assert.equal(sp.planned.wouldChange, false);
  assert.equal(sp.planned.currentHtmlLength, oldInner.length);
  assert.equal(sp.planned.nextHtmlLength, oldInner.length);
  assert.equal(sp.planned.currentHtmlDigest, md5(oldInner));
  assert.equal(sp.planned.nextHtmlDigest, md5(oldInner));
  assert.deepEqual(fx.mutationCounts(), m0);
  const se = ok(
    await rpc.callTool("note_write", {
      ...sameArgs,
      execute: true,
      expectedDigest: sp.previewDigest,
    }),
  );
  assert.equal(se.changed, false);
  assert.equal(se.wouldChange, false);
  assert.equal(se.note.changed, false);
  assert.equal(se.note.before.htmlDigest, md5(oldInner));
  assert.equal(se.note.after.htmlDigest, md5(oldInner));
  assert.deepEqual(fx.mutationCounts(), m0);
  const sr = ok(
    await rpc.callTool("note_write", {
      ...sameArgs,
      execute: true,
      expectedDigest: "0".repeat(32),
    }),
  );
  assert.equal(sr.alreadyApplied, true);
  assert.equal(sr.note.after.htmlDigest, md5(oldInner));
  assert.equal(sr.note.after.htmlLength, oldInner.length);
  // New inner html -> setNote(new inner); before old inner, after new inner; DB wrapped once.
  const newInner = "<p>new &amp; fragment</p>";
  const newStored = wrapStoredNote(newInner);
  const upArgs = {
    action: "update",
    requestId: nextRequestId("wrap-upd"),
    contentFormat: "html",
    content: newInner,
    noteKey: "NOTE0101",
  };
  const up = ok(await rpc.callTool("note_write", upArgs));
  assert.equal(up.planned.currentHtmlLength, oldInner.length);
  assert.equal(up.planned.currentHtmlDigest, md5(oldInner));
  assert.equal(up.planned.nextHtmlLength, newInner.length);
  assert.equal(up.planned.nextHtmlDigest, md5(newInner));
  assert.equal(up.wouldChange, true);
  const ue = ok(
    await rpc.callTool("note_write", {
      ...upArgs,
      execute: true,
      expectedDigest: up.previewDigest,
    }),
  );
  assert.equal(ue.changed, true);
  assert.equal(ue.note.before.htmlDigest, md5(oldInner));
  assert.equal(ue.note.after.htmlDigest, md5(newInner));
  assert.equal(ue.note.after.htmlLength, newInner.length);
  assert.equal(fx.getStoredHtml(note.id), newStored);
  const freshUpdated = await globalThis.Zotero.Items.getAsync(note.id, { noCache: true });
  await freshUpdated.loadAllData();
  assert.equal(freshUpdated.getNote(), newInner);
  // Read-back mismatch restores the old inner html (DB gets its wrapper again).
  const compArgs = {
    action: "update",
    requestId: nextRequestId("wrap-cmp"),
    contentFormat: "html",
    content: "<p>attempt &amp; fail</p>",
    noteKey: "NOTE0101",
  };
  const cp = ok(await rpc.callTool("note_write", compArgs));
  const nextSave = fx.calls.saveTx + 1;
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === nextSave) stored.html = "<p>attempt &amp; fail</p><p>corrupt</p>";
  };
  const ce = await rpc.callTool("note_write", {
    ...compArgs,
    execute: true,
    expectedDigest: cp.previewDigest,
  });
  fx.hooks.afterStoreWrite = null;
  rpcError(ce, "readback_mismatch");
  assert.deepEqual(ce.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.getStoredHtml(note.id), newStored);
  // Unexpected extra wrapping on save -> fresh _loadNotes strips one wrapper and
  // returns a wrapped inner value != expected inner html -> readback_mismatch; restore old inner.
  const extraArgs = {
    action: "update",
    requestId: nextRequestId("wrap-extra"),
    contentFormat: "html",
    content: "<p>extra wrap</p>",
    noteKey: "NOTE0101",
  };
  const ep = ok(await rpc.callTool("note_write", extraArgs));
  const extraSave = fx.calls.saveTx + 1;
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === extraSave) stored.html = NATIVE_NOTE_PREFIX + stored.html + NATIVE_NOTE_SUFFIX;
  };
  const ee = await rpc.callTool("note_write", {
    ...extraArgs,
    execute: true,
    expectedDigest: ep.previewDigest,
  });
  fx.hooks.afterStoreWrite = null;
  rpcError(ee, "readback_mismatch");
  assert.deepEqual(ee.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.getStoredHtml(note.id), newStored);
});

test("inner html append: nextHtml = currentHtml + chunkHtml for wrapped and empty-wrapper DB notes, preserves prefix bytes, keeps idempotency and embedded-key checks", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const inner =
    '<div data-schema-version="9"><p>base &amp; &lt;x&gt;</p><!--c--><img data-attachment-key="EMBED001"></div>';
  const wrapped = wrapStoredNote(inner);
  const noteA = fx.addItem({ key: "NOTE0102", type: "note", html: wrapped });
  fx.addEmbedded(noteA, "EMBED001", 4);
  const chunk = "<p>tail &amp; more</p>";
  const expectedInner = inner + chunk;
  const expectedStored = wrapStoredNote(expectedInner);
  assert.equal(expectedStored, wrapped.slice(0, -NATIVE_NOTE_SUFFIX.length) + chunk + NATIVE_NOTE_SUFFIX);
  assert.equal(expectedInner.length, inner.length + chunk.length);
  const aArgs = {
    action: "append",
    requestId: nextRequestId("wrap-ap"),
    contentFormat: "html",
    content: chunk,
    noteKey: "NOTE0102",
  };
  const ap = ok(await rpc.callTool("note_write", aArgs));
  assert.deepEqual(ap.planned.before, { htmlLength: inner.length, htmlDigest: md5(inner) });
  assert.deepEqual(ap.planned.append, { htmlLength: chunk.length, htmlDigest: md5(chunk) });
  assert.deepEqual(ap.planned.after, { htmlLength: expectedInner.length, htmlDigest: md5(expectedInner) });
  const ae = ok(
    await rpc.callTool("note_write", {
      ...aArgs,
      execute: true,
      expectedDigest: ap.previewDigest,
    }),
  );
  assert.equal(fx.getStoredHtml(noteA.id), expectedStored);
  assert.equal(fx.getStoredHtml(noteA.id).startsWith(NATIVE_NOTE_PREFIX + inner), true);
  assert.equal(fx.getStoredHtml(noteA.id).endsWith(chunk + NATIVE_NOTE_SUFFIX), true);
  assert.equal(fx.getStoredHtml(noteA.id).includes(inner), true);
  const freshAppended = await globalThis.Zotero.Items.getAsync(noteA.id, { noCache: true });
  await freshAppended.loadAllData();
  assert.equal(freshAppended.getNote(), expectedInner);
  assert.equal(freshAppended.getNote().startsWith(inner), true);
  assert.equal(ae.note.after.htmlDigest, md5(expectedInner));
  assert.equal(ae.note.after.htmlLength, expectedInner.length);
  // Retry does not append twice.
  const saves = fx.calls.saveTx;
  const ar = ok(
    await rpc.callTool("note_write", {
      ...aArgs,
      execute: true,
      expectedDigest: "2".repeat(32),
    }),
  );
  assert.equal(ar.alreadyApplied, true);
  assert.equal(ar.note.after.htmlDigest, md5(expectedInner));
  assert.equal(ar.note.after.htmlLength, expectedInner.length);
  assert.equal(fx.calls.saveTx, saves);
  assert.equal(fx.getStoredHtml(noteA.id), expectedStored);
  const ap2 = ok(await rpc.callTool("note_write", aArgs));
  assert.equal(ap2.alreadyApplied, true);
  assert.equal(ap2.wouldChange, false);
  // Later external state change -> idempotency_state_changed.
  fx.setStoredHtml(noteA.id, wrapStoredNote("<p>changed elsewhere</p>"));
  rpcError(await rpc.callTool("note_write", aArgs), "idempotency_state_changed");
  // DB empty native wrapper: _loadNotes strips to an empty API string; append yields chunk alone.
  const emptyWrapped = '<div class="zotero-note znv1"></div>';
  const noteB = fx.addItem({ key: "NOTE0103", type: "note", html: emptyWrapped });
  const bChunk = "<p>first</p>";
  const bArgs = {
    action: "append",
    requestId: nextRequestId("wrap-empty"),
    contentFormat: "html",
    content: bChunk,
    noteKey: "NOTE0103",
  };
  const bp = ok(await rpc.callTool("note_write", bArgs));
  assert.equal(bp.planned.before.htmlLength, 0);
  assert.equal(bp.planned.before.htmlDigest, md5(""));
  assert.equal(bp.planned.after.htmlLength, bp.planned.before.htmlLength + bChunk.length);
  assert.equal(bp.planned.after.htmlDigest, md5(bChunk));
  const bStored = NATIVE_NOTE_PREFIX + bChunk + NATIVE_NOTE_SUFFIX;
  const be = ok(
    await rpc.callTool("note_write", {
      ...bArgs,
      execute: true,
      expectedDigest: bp.previewDigest,
    }),
  );
  assert.equal(fx.getStoredHtml(noteB.id), bStored);
  assert.equal(be.note.after.htmlDigest, md5(bChunk));
  // DB note without any wrapper (abnormal legacy row): API current is raw inner, append = current + chunk.
  const abnormal = '<div data-schema-version="9"><p>legacy &amp; raw</p></div>';
  const noteC = fx.addItem({ key: "NOTE0104", type: "note", html: abnormal });
  const cChunk = "<p>appended</p>";
  const cInner = abnormal + cChunk;
  const cStored = wrapStoredNote(cInner);
  const cArgs = {
    action: "append",
    requestId: nextRequestId("wrap-fallback"),
    contentFormat: "html",
    content: cChunk,
    noteKey: "NOTE0104",
  };
  const cp = ok(await rpc.callTool("note_write", cArgs));
  assert.deepEqual(cp.planned.before, { htmlLength: abnormal.length, htmlDigest: md5(abnormal) });
  assert.deepEqual(cp.planned.after, { htmlLength: cInner.length, htmlDigest: md5(cInner) });
  assert.equal(cp.planned.after.htmlLength, cp.planned.before.htmlLength + cChunk.length);
  const ce = ok(
    await rpc.callTool("note_write", {
      ...cArgs,
      execute: true,
      expectedDigest: cp.previewDigest,
    }),
  );
  assert.equal(fx.getStoredHtml(noteC.id), cStored);
  assert.equal(ce.note.after.htmlDigest, md5(cInner));
  // Unknown embedded key in chunk or final html is rejected with zero mutation.
  const beforeReject = fx.mutationCounts();
  rpcError(
    await rpc.callTool("note_write", {
      action: "append",
      requestId: nextRequestId("wrap-emb"),
      contentFormat: "html",
      content: '<p><img data-attachment-key="UNKNOWNX"></p>',
      noteKey: "NOTE0102",
    }),
    "embedded_resource_invalid",
  );
  assert.deepEqual(fx.mutationCounts(), beforeReject);
});

test("Zotero.Notes wrapper globals are not consulted by note_write/note_write_batch (native DB wrapper is an internal native storage detail); absent or bad Notes does not affect create/update/append/batch", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const originalNotes = globalThis.Zotero.Notes;
  fx.addItem({ key: "NOTE0105", type: "note", html: wrapStoredNote("<p>n</p>") });
  const variants = [
    ["undefined", () => undefined],
    ["null", () => null],
    ["badshape", () => ({ notePrefix: "", noteSuffix: 123 })],
    [
      "throwing",
      () => ({
        get notePrefix() {
          throw new Error("SECRET_NATIVE_NOTES");
        },
        get noteSuffix() {
          throw new Error("SECRET_NATIVE_NOTES");
        },
      }),
    ],
  ];
  try {
    let seq = 0;
    for (const [label, make] of variants) {
      globalThis.Zotero.Notes = make();
      seq++;
      const cArgs = {
        action: "create",
        requestId: "req-notes-" + label + "-" + seq + "-0001",
        contentFormat: "html",
        content: "<p>notes " + label + "</p>",
      };
      const cp = ok(await rpc.callTool("note_write", cArgs));
      const ce = ok(
        await rpc.callTool("note_write", {
          ...cArgs,
          execute: true,
          expectedDigest: cp.previewDigest,
        }),
      );
      assert.equal(ce.changed, true, label);
      assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote("<p>notes " + label + "</p>"), label);
      const noteKey = ce.note.key;
      const uArgs = {
        action: "update",
        requestId: "req-notesu-" + label + "-" + seq + "-0001",
        contentFormat: "html",
        content: "<p>upd " + label + "</p>",
        noteKey,
      };
      const up = ok(await rpc.callTool("note_write", uArgs));
      const ue = ok(
        await rpc.callTool("note_write", {
          ...uArgs,
          execute: true,
          expectedDigest: up.previewDigest,
        }),
      );
      assert.equal(ue.note.after.htmlDigest, md5("<p>upd " + label + "</p>"), label);
      const aArgs = {
        action: "append",
        requestId: "req-notesap-" + label + "-" + seq + "-0001",
        contentFormat: "html",
        content: "<p>+</p>",
        noteKey,
      };
      const ap = ok(await rpc.callTool("note_write", aArgs));
      const ae = ok(
        await rpc.callTool("note_write", {
          ...aArgs,
          execute: true,
          expectedDigest: ap.previewDigest,
        }),
      );
      assert.equal(ae.note.after.htmlDigest, md5("<p>upd " + label + "</p><p>+</p>"), label);
      const bitem = {
        action: "create",
        requestId: "req-notesb-" + label + "-" + seq + "-0001",
        contentFormat: "html",
        content: "<p>batch " + label + "</p>",
      };
      const bp = ok(await rpc.callTool("note_write_batch", { items: [bitem] }));
      const be = ok(
        await rpc.callTool("note_write_batch", {
          items: [bitem],
          execute: true,
          expectedDigest: bp.previewDigest,
        }),
      );
      assert.equal(be.success, true, label);
    }
  } finally {
    globalThis.Zotero.Notes = originalNotes;
  }
  assert.equal(fx.logs.join("\n").includes("SECRET_NATIVE_NOTES"), false);
});

test("native save wrapping: unexpected extra wrapping on save triggers readback_mismatch and native compensation", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const args = {
    action: "create",
    requestId: nextRequestId("wrap-double"),
    contentFormat: "html",
    content: "<p>double wrap attempt</p>",
  };
  const p = ok(await rpc.callTool("note_write", args));
  const saveCall = fx.calls.saveTx + 1;
  fx.hooks.afterStoreWrite = (stored, idx) => {
    if (idx === saveCall) stored.html = NATIVE_NOTE_PREFIX + stored.html + NATIVE_NOTE_SUFFIX;
  };
  const r = await rpc.callTool("note_write", {
    ...args,
    execute: true,
    expectedDigest: p.previewDigest,
  });
  fx.hooks.afterStoreWrite = null;
  rpcError(r, "readback_mismatch");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(fx.storedCount(), 0);
  // Failure was not recorded -> same requestId retry succeeds and stores wrapped once.
  const retry = ok(
    await rpc.callTool("note_write", {
      ...args,
      execute: true,
      expectedDigest: p.previewDigest,
    }),
  );
  assert.equal(retry.changed, true);
  assert.equal(fx.getStoredHtml(retry.note.id), wrapStoredNote("<p>double wrap attempt</p>"));
});

test("inner html in note_write_batch under DB wrapper mock: mixed create/update/append use inner html summaries and continuation reports inner digests", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const updateNote = fx.addItem({ key: "NOTE0106", type: "note", html: wrapStoredNote("<p>update base</p>") });
  const appendNote = fx.addItem({ key: "NOTE0107", type: "note", html: wrapStoredNote("<p>append base</p>") });
  const correctedNote = fx.addItem({ key: "NOTE0108", type: "note", html: wrapStoredNote("<p>corrected base</p>") });
  const createInner = "<p>batch create &amp; wrapped</p>";
  const createStored = wrapStoredNote(createInner);
  const updateInner = "<p>batch update &amp; wrapped</p>";
  const updateStored = wrapStoredNote(updateInner);
  const appendChunk = "<p>batch chunk</p>";
  const appendInner = "<p>append base</p>" + appendChunk;
  const appendStored = wrapStoredNote(appendInner);
  assert.equal(
    appendStored,
    wrapStoredNote("<p>append base</p>").slice(0, -NATIVE_NOTE_SUFFIX.length) + appendChunk + NATIVE_NOTE_SUFFIX,
  );
  const items = [
    { action: "create", requestId: "wrap-batch-create-01", contentFormat: "html", content: createInner },
    { action: "update", requestId: "wrap-batch-update-01", contentFormat: "html", content: updateInner, noteKey: "NOTE0106" },
    { action: "update", requestId: "wrap-batch-update-bad", contentFormat: "html", content: '<p>bad <img data-attachment-key="BADEMB99"></p>', noteKey: "NOTE0107" },
    { action: "append", requestId: "wrap-batch-append-01", contentFormat: "html", content: appendChunk, noteKey: "NOTE0107" },
  ];
  const p1 = ok(await rpc.callTool("note_write_batch", { items }));
  assert.equal(p1.items[0].eligible, true);
  assert.equal(p1.items[1].eligible, true);
  assert.equal(p1.items[2].eligible, false);
  assert.equal(p1.items[2].errorCode, "embedded_resource_invalid");
  assert.equal(p1.items[3].eligible, true);
  assert.equal(p1.items[0].planned.htmlDigest, md5(createInner));
  assert.equal(p1.items[0].planned.htmlLength, createInner.length);
  assert.equal(p1.items[1].planned.nextHtmlDigest, md5(updateInner));
  assert.deepEqual(p1.items[3].planned.after, { htmlLength: appendInner.length, htmlDigest: md5(appendInner) });
  const e1 = ok(
    await rpc.callTool("note_write_batch", {
      items,
      execute: true,
      expectedDigest: p1.previewDigest,
    }),
  );
  assert.equal(e1.success, false);
  assert.equal(e1.partial, true);
  assert.deepEqual(e1.items.map((i) => i.status), ["applied", "applied", "failed", "applied"]);
  assert.equal(e1.items[0].note.htmlDigest, md5(createInner));
  assert.equal(e1.items[0].note.htmlLength, createInner.length);
  assert.equal(e1.items[1].note.after.htmlDigest, md5(updateInner));
  assert.equal(e1.items[3].note.after.htmlDigest, md5(appendInner));
  assert.equal(fx.getStoredHtml(updateNote.id), updateStored);
  assert.equal(fx.getStoredHtml(appendNote.id), appendStored);
  const correctedInner = "<p>corrected &amp; wrapped</p>";
  const correctedStored = wrapStoredNote(correctedInner);
  const fixedItems = items.map((item, index) =>
    index === 2
      ? { action: "update", requestId: "wrap-batch-update-02", contentFormat: "html", content: correctedInner, noteKey: "NOTE0108" }
      : item,
  );
  const p2 = ok(await rpc.callTool("note_write_batch", { items: fixedItems }));
  assert.deepEqual(p2.items.map((i) => i.alreadyApplied), [true, true, false, true]);
  assert.equal(p2.items[0].wouldChange, false);
  assert.equal(p2.items[1].wouldChange, false);
  assert.equal(p2.items[3].wouldChange, false);
  assert.equal(p2.items[2].eligible, true);
  assert.equal(p2.items[2].planned.nextHtmlDigest, md5(correctedInner));
  const e2 = ok(
    await rpc.callTool("note_write_batch", {
      items: fixedItems,
      execute: true,
      expectedDigest: p2.previewDigest,
    }),
  );
  assert.equal(e2.success, true);
  assert.deepEqual(e2.items.map((i) => i.status), ["already_applied", "already_applied", "applied", "already_applied"]);
  assert.equal(e2.items[0].note.htmlDigest, md5(createInner));
  assert.equal(e2.items[1].note.after.htmlDigest, md5(updateInner));
  assert.equal(e2.items[2].note.after.htmlDigest, md5(correctedInner));
  assert.equal(e2.items[3].note.after.htmlDigest, md5(appendInner));
  assert.equal(fx.getStoredHtml(appendNote.id), appendStored);
  assert.equal(fx.getStoredHtml(correctedNote.id), correctedStored);
  const e3 = ok(
    await rpc.callTool("note_write_batch", {
      items: fixedItems,
      execute: true,
      expectedDigest: p1.previewDigest,
    }),
  );
  assert.equal(e3.allAlreadyApplied, true);
  assert.equal(e3.items[0].note.htmlDigest, md5(createInner));
  assert.equal(e3.items[1].note.after.htmlDigest, md5(updateInner));
  assert.equal(e3.items[2].note.after.htmlDigest, md5(correctedInner));
  assert.equal(e3.items[3].note.after.htmlDigest, md5(appendInner));
});

test("loaded-data mock: fresh, key-lookup, child and collection objects start identified with only primaryData and throw native UnloadedDataException until loadAllData, repeated loads stay safe", async () => {
  const { fx } = await setup(true);
  const note = fx.addItem({ key: "NOTE0201", type: "note", html: wrapStoredNote("<p>unloaded base</p>") });
  fx.addCollection({ key: "COLL0201" });
  fx.addEmbedded(note, "EMBED201", 4);
  const fresh = await globalThis.Zotero.Items.getAsync(note.id, { noCache: true });
  assert.equal(fresh._identified, true);
  assert.equal(fresh._loaded.primaryData, true);
  assert.equal(fresh._loaded.note, undefined);
  assert.equal(fresh.id, note.id);
  assert.equal(fresh.key, "NOTE0201");
  assert.equal(fresh.libraryID, 1);
  assert.throws(() => fresh.getNote(), /UnloadedDataException/);
  assert.throws(() => fresh.isNote(), /UnloadedDataException/);
  assert.throws(() => fresh.getCollections(), /UnloadedDataException/);
  assert.throws(() => fresh.getAttachments(), /UnloadedDataException/);
  assert.throws(() => fresh.deleted, /UnloadedDataException/);
  await fresh.loadAllData();
  assert.equal(fresh._identified, true);
  assert.equal(fresh._loaded.primaryData, true);
  assert.equal(fresh._loaded.note, true);
  assert.equal(fresh.getNote(), "<p>unloaded base</p>");
  assert.equal(fresh.isNote(), true);
  assert.deepEqual(fresh.getCollections(), []);
  assert.equal(fresh.getAttachments().length, 1);
  assert.equal(fresh.deleted, false);
  const loadsBefore = fx.calls.loadAllData;
  await fresh.loadAllData();
  await fresh.loadAllData();
  assert.equal(fx.calls.loadAllData, loadsBefore + 2);
  assert.equal(fresh.getNote(), "<p>unloaded base</p>");
  const child = await globalThis.Zotero.Items.getAsync(fresh.getAttachments()[0]);
  assert.equal(child._identified, true);
  assert.throws(() => child.isAttachment(), /UnloadedDataException/);
  assert.throws(() => child.attachmentLinkMode, /UnloadedDataException/);
  assert.throws(() => child.deleted, /UnloadedDataException/);
  await child.loadAllData();
  assert.equal(child.isAttachment(), true);
  assert.equal(child.attachmentLinkMode, 4);
  assert.equal(child.deleted, false);
  const byKey = await globalThis.Zotero.Items.getByLibraryAndKeyAsync(1, "NOTE0201");
  assert.equal(byKey._identified, true);
  assert.equal(byKey._loaded.primaryData, true);
  assert.throws(() => byKey.getNote(), /UnloadedDataException/);
  await byKey.loadAllData();
  assert.equal(byKey.getNote(), "<p>unloaded base</p>");
  const col = await globalThis.Zotero.Collections.getByLibraryAndKeyAsync(1, "COLL0201");
  assert.equal(col._identified, true);
  assert.equal(col._loaded.primaryData, true);
  assert.throws(() => col.deleted, /UnloadedDataException/);
  await col.loadAllData();
  assert.equal(col.deleted, false);
  zeroMutations(fx);
});

test("requireLoadedItem covers fresh readback, key lookup, embedded children and idempotency/batch continuation on unloaded objects", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const parent = fx.addItem({ key: "PARENT20", type: "regular" });
  const col = fx.addCollection({ key: "COLL0202" });
  const note = fx.addItem({ key: "NOTE0202", type: "note", html: wrapStoredNote("<p>base</p>") });
  fx.addEmbedded(note, "EMBED202", 4);
  const note2 = fx.addItem({ key: "NOTE0203", type: "note", html: wrapStoredNote("<p>append base</p>") });
  fx.addEmbedded(note2, "EMBED203", 4);

  // create with an unloaded collection, then fresh unloaded readback
  const createArgs = {
    action: "create",
    requestId: nextRequestId("ld-c"),
    contentFormat: "html",
    content: "<p>created &amp; loaded</p>",
    collectionKeys: ["COLL0202"],
  };
  const cp = ok(await rpc.callTool("note_write", createArgs));
  assert.equal(cp.planned.htmlDigest, md5("<p>created &amp; loaded</p>"));
  assert.equal(cp.planned.htmlLength, "<p>created &amp; loaded</p>".length);
  assert.deepEqual(cp.planned.collectionKeys, ["COLL0202"]);
  const ce = ok(await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: cp.previewDigest }));
  assert.equal(ce.changed, true);
  assert.equal(fx.getStoredHtml(ce.note.id), wrapStoredNote("<p>created &amp; loaded</p>"));
  assert.equal(fx.storeItems.get(ce.note.id).collectionIDs.includes(col.id), true);
  assert.ok(fx.calls.itemLoadAllData > 0);
  assert.ok(fx.calls.collectionLoadAllData > 0);

  // update an unloaded fixture note with an unloaded embedded child attachment
  const updateArgs = {
    action: "update",
    requestId: nextRequestId("ld-u"),
    contentFormat: "html",
    content: '<p><img data-attachment-key="EMBED202"></p>',
    noteKey: "NOTE0202",
  };
  const loadsBeforeUpdate = fx.calls.loadAllData;
  const up = ok(await rpc.callTool("note_write", updateArgs));
  assert.equal(up.planned.embeddedImageAttachmentCount, 1);
  assert.equal(up.planned.currentHtmlDigest, md5("<p>base</p>"));
  assert.equal(up.planned.nextHtmlDigest, md5('<p><img data-attachment-key="EMBED202"></p>'));
  const ue = ok(await rpc.callTool("note_write", { ...updateArgs, execute: true, expectedDigest: up.previewDigest }));
  assert.equal(ue.changed, true);
  const updatedInner = '<p><img data-attachment-key="EMBED202"></p>';
  const updatedStored = wrapStoredNote(updatedInner);
  assert.equal(fx.getStoredHtml(note.id), updatedStored);
  assert.ok(fx.calls.loadAllData > loadsBeforeUpdate + 4);
  // idempotent retry verifies the fresh post-state after loading it
  const ur = ok(await rpc.callTool("note_write", { ...updateArgs, execute: true, expectedDigest: "0".repeat(32) }));
  assert.equal(ur.alreadyApplied, true);
  assert.equal(ur.note.after.htmlDigest, md5(updatedInner));
  assert.equal(fx.getStoredHtml(note.id), updatedStored);

  // append to the same note with embedded child; child list is reloaded on readback
  const appendArgs = {
    action: "append",
    requestId: nextRequestId("ld-a"),
    contentFormat: "html",
    content: "<p>tail</p>",
    noteKey: "NOTE0202",
  };
  const ap = ok(await rpc.callTool("note_write", appendArgs));
  const ae = ok(await rpc.callTool("note_write", { ...appendArgs, execute: true, expectedDigest: ap.previewDigest }));
  assert.equal(ae.changed, true);
  const appendedInner = updatedInner + "<p>tail</p>";
  const appendedStored = wrapStoredNote(appendedInner);
  assert.equal(appendedStored, updatedStored.slice(0, -NATIVE_NOTE_SUFFIX.length) + "<p>tail</p>" + NATIVE_NOTE_SUFFIX);
  assert.equal(fx.getStoredHtml(note.id), appendedStored);
  const ar = ok(await rpc.callTool("note_write", { ...appendArgs, execute: true, expectedDigest: "1".repeat(32) }));
  assert.equal(ar.alreadyApplied, true);
  assert.equal(ar.note.after.htmlDigest, md5(appendedInner));
  assert.equal(fx.getStoredHtml(note.id), appendedStored);

  // batch create/update/append on unloaded entries, then all-already-applied retry
  const batchItems = [
    { action: "create", requestId: nextRequestId("ld-bc"), contentFormat: "markdown", content: "batch **loaded**", parentKey: "PARENT20" },
    { action: "update", requestId: nextRequestId("ld-bu"), contentFormat: "html", content: "<p>batch upd</p>", noteKey: "NOTE0202" },
    { action: "append", requestId: nextRequestId("ld-ba"), contentFormat: "html", content: "<p>batch tail</p>", noteKey: "NOTE0203" },
  ];
  const loadsBeforeBatch = fx.calls.loadAllData;
  const bp = ok(await rpc.callTool("note_write_batch", { items: batchItems }));
  assert.equal(bp.items.every((i) => i.eligible === true && i.wouldChange === true), true);
  const be = ok(await rpc.callTool("note_write_batch", { items: batchItems, execute: true, expectedDigest: bp.previewDigest }));
  assert.equal(be.success, true);
  assert.deepEqual(be.items.map((i) => i.status), ["applied", "applied", "applied"]);
  assert.ok(fx.calls.loadAllData > loadsBeforeBatch + 8);
  const batchUpdateInner = "<p>batch upd</p>";
  const batchCreateInner = "<p>batch <strong>loaded</strong></p>";
  const batchAppendInner = "<p>append base</p><p>batch tail</p>";
  const batchUpdateStored = wrapStoredNote(batchUpdateInner);
  const batchCreateStored = wrapStoredNote(batchCreateInner);
  const batchAppendStored = wrapStoredNote(batchAppendInner);
  assert.equal(
    batchAppendStored,
    wrapStoredNote("<p>append base</p>").slice(0, -NATIVE_NOTE_SUFFIX.length) + "<p>batch tail</p>" + NATIVE_NOTE_SUFFIX,
  );
  assert.equal(fx.getStoredHtml(note.id), batchUpdateStored);
  assert.equal(fx.getStoredHtml(be.items[0].note.id), batchCreateStored);
  assert.equal(fx.storeItems.get(be.items[0].note.id).parentID, parent.id);
  assert.equal(fx.getStoredHtml(note2.id), batchAppendStored);
  const mutationsAfterBatch = fx.mutationCounts();
  const loadsBeforeRetry = fx.calls.loadAllData;
  const re = ok(await rpc.callTool("note_write_batch", { items: batchItems, execute: true, expectedDigest: bp.previewDigest }));
  assert.equal(re.allAlreadyApplied, true);
  assert.equal(re.executed, false);
  assert.equal(re.items.every((i) => i.status === "already_applied" && i.note != null), true);
  assert.ok(fx.calls.loadAllData >= loadsBeforeRetry + 3, "fresh post-state verification loads each note");
  assert.deepEqual(fx.mutationCounts(), mutationsAfterBatch);
  assert.equal(re.items[0].note.htmlDigest, md5(batchCreateInner));
  assert.equal(re.items[1].note.after.htmlDigest, md5(batchUpdateInner));
  assert.equal(re.items[2].note.after.htmlDigest, md5(batchAppendInner));
});

test("loadAllData missing, non-function or throwing fails closed with native_api_unavailable or native_api_shape_unexpected for preview, execute and batch with zero changes and no native error leak", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  fx.addItem({ key: "NOTE0204", type: "note", html: wrapStoredNote("<p>load fail base</p>") });
  fx.addCollection({ key: "COLL0204" });
  const m0 = fx.mutationCounts();
  const modes = [
    ["missing", "native_api_unavailable"],
    ["non_function", "native_api_unavailable"],
    ["throw", "native_api_shape_unexpected"],
  ];
  const secrets = ["SECRET_NATIVE_LOADALLDATA_TEXT", "SECRET_NATIVE_UNLOADED", "UnloadedDataException", "NOTE0204", "COLL0204"];
  try {
    for (const [mode, code] of modes) {
      fx.hooks.itemLoadAllDataMode = mode;
      const updateArgs = {
        action: "update",
        requestId: nextRequestId("lf-u"),
        contentFormat: "html",
        content: "<p>load fail update</p>",
        noteKey: "NOTE0204",
      };
      const previewErr = await rpc.callTool("note_write", updateArgs);
      rpcError(previewErr, code);
      assertNoSecrets(previewErr, secrets);
      const execErr = await rpc.callTool("note_write", { ...updateArgs, execute: true, expectedDigest: "a".repeat(32) });
      rpcError(execErr, code);
      assertNoSecrets(execErr, secrets);
      const appendArgs = {
        action: "append",
        requestId: nextRequestId("lf-a"),
        contentFormat: "html",
        content: "<p>load fail append</p>",
        noteKey: "NOTE0204",
      };
      const ahead = await rpc.callTool("note_write", appendArgs);
      rpcError(ahead, code);
      assertNoSecrets(ahead, secrets);
      const appendExecErr = await rpc.callTool("note_write", { ...appendArgs, execute: true, expectedDigest: "b".repeat(32) });
      rpcError(appendExecErr, code);
      assertNoSecrets(appendExecErr, secrets);
      const batchItem = {
        action: "update",
        requestId: nextRequestId("lf-b"),
        contentFormat: "html",
        content: "<p>load fail batch</p>",
        noteKey: "NOTE0204",
      };
      const bp = ok(await rpc.callTool("note_write_batch", { items: [batchItem] }));
      assert.equal(bp.items[0].eligible, false);
      assert.equal(bp.items[0].errorCode, code);
      assertNoSecrets(bp, secrets);
      const be = ok(await rpc.callTool("note_write_batch", { items: [batchItem], execute: true, expectedDigest: bp.previewDigest }));
      assert.equal(be.success, false);
      assert.equal(be.items[0].status, "failed");
      assert.equal(be.items[0].errorCode, code);
      assertNoSecrets(be, secrets);
      assert.deepEqual(fx.mutationCounts(), m0, mode + " item zero mutation");
      fx.hooks.itemLoadAllDataMode = null;

      fx.hooks.collectionLoadAllDataMode = mode;
      const createColArgs = {
        action: "create",
        requestId: nextRequestId("lf-c"),
        contentFormat: "html",
        content: "<p>load fail collection</p>",
        collectionKeys: ["COLL0204"],
      };
      const cPreviewErr = await rpc.callTool("note_write", createColArgs);
      rpcError(cPreviewErr, code);
      assertNoSecrets(cPreviewErr, ["SECRET_NATIVE_LOADALLDATA_TEXT", "SECRET_NATIVE_UNLOADED", "UnloadedDataException", "COLL0204"]);
      const cExecErr = await rpc.callTool("note_write", { ...createColArgs, execute: true, expectedDigest: "c".repeat(32) });
      rpcError(cExecErr, code);
      assertNoSecrets(cExecErr, ["SECRET_NATIVE_LOADALLDATA_TEXT", "SECRET_NATIVE_UNLOADED", "UnloadedDataException", "COLL0204"]);
      const colBatch = {
        action: "create",
        requestId: nextRequestId("lf-cb"),
        contentFormat: "html",
        content: "<p>load fail collection batch</p>",
        collectionKeys: ["COLL0204"],
      };
      const cbPreview = ok(await rpc.callTool("note_write_batch", { items: [colBatch] }));
      assert.equal(cbPreview.items[0].eligible, false);
      assert.equal(cbPreview.items[0].errorCode, code);
      const cbExec = ok(await rpc.callTool("note_write_batch", { items: [colBatch], execute: true, expectedDigest: cbPreview.previewDigest }));
      assert.equal(cbExec.success, false);
      assert.equal(cbExec.items[0].status, "failed");
      assert.equal(cbExec.items[0].errorCode, code);
      assert.deepEqual(fx.mutationCounts(), m0, mode + " collection zero mutation");
      fx.hooks.collectionLoadAllDataMode = null;
    }
    // Prototype-level native API check fails closed before any object access/mutation
    const proto = globalThis.Zotero.Item.prototype;
    const savedProtoLoad = proto.loadAllData;
    try {
      for (const value of [undefined, "not-a-function"]) {
        proto.loadAllData = value;
        const createArgs = {
          action: "create",
          requestId: nextRequestId("lf-p"),
          contentFormat: "html",
          content: "<p>proto missing</p>",
        };
        rpcError(await rpc.callTool("note_write", createArgs), "native_api_unavailable");
        rpcError(
          await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: "d".repeat(32) }),
          "native_api_unavailable",
        );
        rpcError(
          await rpc.callTool("note_write_batch", { items: [{ ...createArgs, requestId: nextRequestId("lf-pb") }] }),
          "native_api_unavailable",
          "note_write_batch",
        );
      }
    } finally {
      proto.loadAllData = savedProtoLoad;
    }
    assert.deepEqual(fx.mutationCounts(), m0);
    assert.equal(fx.logs.join("\n").includes("SECRET_NATIVE"), false);
  } finally {
    fx.hooks.itemLoadAllDataMode = null;
    fx.hooks.collectionLoadAllDataMode = null;
  }
});

test("lookupCollectionByKey loads unloaded collections before reading deleted state, handles trash and stale transitions, and keeps identity checks", async () => {
  const { fx, server } = await setup(true);
  const rpc = makeRpc(server);
  const col = fx.addCollection({ key: "COLL0205" });
  fx.addCollection({ key: "COLLDEL205", deleted: true });
  const base = () => ({
    action: "create",
    requestId: nextRequestId("lc"),
    contentFormat: "html",
    content: "<p>collection load</p>",
  });
  const loadsBefore = fx.calls.collectionLoadAllData;
  const createArgs = { ...base(), collectionKeys: ["COLL0205"] };
  const p = ok(await rpc.callTool("note_write", createArgs));
  assert.deepEqual(p.planned.collectionKeys, ["COLL0205"]);
  assert.ok(fx.calls.collectionLoadAllData > loadsBefore, "collection lookup loaded unloaded collection");
  const e = ok(await rpc.callTool("note_write", { ...createArgs, execute: true, expectedDigest: p.previewDigest }));
  assert.equal(e.changed, true);
  assert.equal(fx.storeItems.get(e.note.id).collectionIDs.includes(col.id), true);
  // Trashed collection is only detectable after loadAllData makes deleted readable.
  const trashErr = await rpc.callTool("note_write", { ...base(), collectionKeys: ["COLLDEL205"] });
  rpcError(trashErr, "collection_in_trash");
  assertNoSecrets(trashErr, ["SECRET_NATIVE_UNLOADED", "UnloadedDataException"]);
  // Preview then collection moved to trash -> preview_stale with causeCode.
  const staleArgs = { ...base(), collectionKeys: ["COLL0205"] };
  const p2 = ok(await rpc.callTool("note_write", staleArgs));
  fx.storeCollections.get(col.id).deleted = true;
  const stale = await rpc.callTool("note_write", { ...staleArgs, execute: true, expectedDigest: p2.previewDigest });
  rpcError(stale, "preview_stale");
  assert.equal(stale.data.causeCode, "collection_in_trash");
  fx.storeCollections.get(col.id).deleted = false;
  // Identity mismatch on lookup still fails closed before loading.
  fx.hooks.collectionLookupTransform = (rec) => ({ ...rec, key: "DIFFERENT_COL" });
  rpcError(await rpc.callTool("note_write", { ...base(), collectionKeys: ["COLL0205"] }), "identity_mismatch");
  fx.hooks.collectionLookupTransform = null;
});

test("static scan: new module has no forbidden symbols, uppercase SQL keywords or eval call", () => {
  const source = readFileSync(join(MODULES, "noteWrite.ts"), "utf8");
  const forbiddenTokens = [
    ["Zotero", ".DB"].join(""),
    ["execute", "Transaction"].join(""),
    ["new", "Function"].join(" "),
    ["fetch", "("].join(""),
    ["XML", "HttpRequest"].join(""),
    ["Hidden", "Browser"].join(""),
    ["Zotero", ".HTTP"].join(""),
    ["import", "FromURL"].join(""),
    ["download", "File"].join(""),
    ["add", "AvailablePDF"].join(""),
    ["add", "AvailableFile"].join(""),
    ["resolve", "_identifier"].join(""),
    ["Components", ".classes"].join(""),
    ["Services", ".io"].join(""),
  ];
  for (const token of forbiddenTokens) {
    assert.equal(source.includes(token), false, "forbidden token: " + token);
  }
  assert.equal(/\beval\s*\(/.test(source), false);
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(source), false);
  // New tool symbols are registered as write tools and legacy write_note schema stays untouched.
  const access = readFileSync(join(MODULES, "toolAccess.ts"), "utf8");
  assert.match(access, /note_write:\s*'write'/);
  assert.match(access, /note_write_batch:\s*'write'/);
  const server = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  const legacySchemaStart = server.indexOf("name: 'write_note'");
  assert.ok(legacySchemaStart > 0);
  const legacySchemaEnd = server.indexOf("name: 'write_tag'", legacySchemaStart);
  const legacySchema = server.slice(legacySchemaStart, legacySchemaEnd);
  assert.ok(legacySchema.includes("description: 'Create or modify Zotero notes."));
  assert.ok(legacySchema.includes("required: ['action', 'content']"));
  const legacyHandlerStart = server.indexOf("private async callWriteNote(");
  const legacyHandlerEnd = server.indexOf("private async callProtectedMetadataWrite(", legacyHandlerStart);
  const legacyHandler = server.slice(legacyHandlerStart, legacyHandlerEnd);
  assert.ok(legacyHandler.includes("markdownToNoteHtml(content)"));
  assert.ok(legacyHandler.includes("contentPreview: content.substring(0, 200)"));
  // Test files remain present and the new test file is the only new script.
  const tests = readdirSync(join(ROOT, "scripts")).filter((f) => /^test-.*\.mjs$/.test(f));
  assert.ok(tests.includes("test-note-write.mjs"));
  assert.ok(tests.includes("test-pdf-annotations.mjs"));
  assert.ok(tests.includes("test-duplicate-detection.mjs"));
  assert.ok(tests.includes("test-library-delete.mjs"));
  assert.ok(tests.includes("test-library-cite.mjs"));
  assert.ok(tests.includes("test-batch-task.mjs"));
  assert.ok(tests.includes("test-batch-task-mcp.mjs"));
  assert.ok(tests.includes("test-batch-task-rebuild.mjs"));
  assert.equal(tests.length, 66);
  for (const name of ["files", "organization", "metadata", "library"]) assert.ok(tests.includes("test-audit-" + name + ".mjs"));
  assert.ok(tests.includes("test-zotero-compatibility.mjs"));
  assert.ok(tests.includes("test-review-coverage.mjs"));
  assert.ok(tests.includes("test-record-decisions.mjs"));
});
