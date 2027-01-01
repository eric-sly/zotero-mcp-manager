// Callable-runtime regression tests for operationLog probes/persistence.
// Real Zotero plugin runtimes expose globalThis.Zotero (and native sub-APIs)
// as callable objects (typeof === "function"). These tests run on in-memory
// mocks only; no live Zotero, profile, database, file system library data or
// network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const PREFIX = "extensions.zotero.zotero-mcp-manager.";
const RECORD_KEY = "extensions.zotero.zotero-mcp-manager.operationLog.records.v1";
const READ_TOOLS_OLD = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings",
];
const WRITE_TOOLS_OLD = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings",
];
const OLD_38 = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "create_collection", "update_collection",
  "delete_collection", "add_items_to_collection", "remove_items_from_collection",
  "get_item_abstract", "write_note", "write_tag", "write_metadata", "write_item",
  "get_tags", "get_item_types", "get_saved_searches", "preview_import",
  "preview_bibliography_import", "preview_identifiers", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "library_cite", "library_settings",
  "write_library_settings",
];
const NEW_READS = ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"];
const READ_TOOLS = [...READ_TOOLS_OLD, "operation_log", "review_coverage", "audit_library", "batch_task", ...NEW_READS];
const WRITE_TOOLS = [...WRITE_TOOLS_OLD, "undo", "record_paper_decisions", "batch_task_control", "papervault_export"];
const ALL_TOOLS = [...OLD_38, "operation_log", "undo", "review_coverage", "record_paper_decisions", "audit_library", "batch_task", "batch_task_control", ...NEW_READS, "papervault_export"];
const HEX32 = /^[0-9a-f]{32}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const SENTINELS = [
  "M13FIX_SENTINEL_TITLE_81", "M13FIX_SENTINEL_TAG_82",
  "M13FIX_SENTINEL_NOTE_83", "M13FIX_SENTINEL_COMMENT_84",
  "M13FIX_SENTINEL_PREF_85", "M13FIX_SENTINEL_PATH_86",
  "M13FIX_SENTINEL_URL_87", "M13FIX_NATIVE_SECRET_88",
  "M13FIX_SENTINEL_OLD_89", "M13FIX_SENTINEL_TAG_STR_90",
  "M13FIX_SENTINEL_TAG_CONFLICT_91", "M13FIX_SENTINEL_TAG_EXTERNAL_92",
  "M13FIX_SENTINEL_PLAIN_93",
];

let bundlePromise;
function loadAll() {
  bundlePromise ??= (async () => {
    const { outputFiles } = await build({
      stdin: {
        contents: [
          'export { StreamableMCPServer } from "./src/modules/streamableMCPServer.ts";',
          'export * from "./src/modules/operationLog.ts";',
          'export * from "./src/modules/toolAccess.ts";',
          'export * from "./src/modules/undo.ts";',
          'export * from "./src/modules/librarySettings.ts";',
        ].join("\n"),
        resolveDir: ROOT,
        sourcefile: "m13fix-callable-runtime-entry.ts",
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
    });
    return import(
      "data:text/javascript;base64," +
        Buffer.from(outputFiles[0].contents).toString("base64")
    );
  })();
  return bundlePromise;
}

function assignFields(target, fields) {
  for (const key of Object.keys(fields)) {
    Object.defineProperty(target, key, {
      value: fields[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return target;
}

function callableObject(obj) {
  const fn = function () {};
  return assignFields(fn, obj);
}

function makeEnv(options = {}) {
  const logs = [];
  const prefStorage = new Map(Object.entries(options.prefs || {}));
  if (options.writeEnabled) prefStorage.set(PREF_KEY, true);
  if (options.writeEnabled === false) prefStorage.set(PREF_KEY, false);
  const prefCalls = [];
  const prefHooks = { get: null, set: null, clear: null };
  const prefs = {
    get(key, global) {
      prefCalls.push({ op: "get", key, global });
      if (prefHooks.get) {
        const result = prefHooks.get(key, global, prefStorage);
        if (result && result.throw) throw new Error(SENTINELS[7]);
        if (result && Object.prototype.hasOwnProperty.call(result, "override")) return result.override;
      }
      return prefStorage.get(key);
    },
    set(key, value, global) {
      prefCalls.push({ op: "set", key, value, global });
      if (prefHooks.set) {
        const result = prefHooks.set(key, value, global, prefStorage);
        if (result && result.throw) throw new Error(SENTINELS[7]);
      }
      prefStorage.set(key, value);
    },
    clear(key, global) {
      prefCalls.push({ op: "clear", key, global });
      if (prefHooks.clear) {
        const result = prefHooks.clear(key, global, prefStorage);
        if (result && result.throw) throw new Error(SENTINELS[7]);
      }
      prefStorage.delete(key);
    },
  };
  const counters = { collectionGet: 0, itemGet: 0, itemGetAsync: 0, tagRead: 0, tagWrite: 0, saveTx: 0, addItems: 0, removeItems: 0 };
  const collectionsByKey = new Map();
  const collectionsById = new Map();
  const itemsByKey = new Map();
  const itemsById = new Map();
  let nextItemId = 500;
  let nextCollectionId = 600;

  class MockCollection {
    constructor() {
      const self = function () {};
      Object.setPrototypeOf(self, MockCollection.prototype);
      assignFields(self, {
        id: nextCollectionId++,
        key: "",
        libraryID: 1,
        name: "",
        parentKey: false,
        deleted: false,
        members: new Set(),
      });
      self.key = "NEWC" + String(self.id).padStart(4, "0");
      collectionsByKey.set(self.key, self);
      collectionsById.set(self.id, self);
      return self;
    }
    async saveTx() { counters.saveTx += 1; }
    hasItem(item) { return this.members.has(item.id); }
    async addItems(ids) {
      counters.addItems += 1;
      for (const id of ids) {
        this.members.add(id);
        const it = itemsById.get(id);
        if (it) it.collectionIds.add(this.id);
      }
    }
    async removeItems(ids) {
      counters.removeItems += 1;
      for (const id of ids) {
        this.members.delete(id);
        const it = itemsById.get(id);
        if (it) it.collectionIds.delete(this.id);
      }
    }
  }
  class MockItem {
    constructor(itemType) {
      const self = function () {};
      Object.setPrototypeOf(self, MockItem.prototype);
      assignFields(self, {
        id: nextItemId++,
        key: "",
        libraryID: 1,
        itemType: String(itemType || "book"),
        deleted: false,
        dateAdded: "2026-01-01 00:00:00",
        tags: [],
        collectionIds: new Set(),
        note: "",
        fields: {},
      });
      self.key = "NEWI" + String(self.id).padStart(4, "0");
      itemsByKey.set(self.key, self);
      itemsById.set(self.id, self);
      return self;
    }
    async saveTx() { counters.saveTx += 1; }
    setField(name, value) { this.fields[name] = value; }
    setCreators() {}
    setNote(value) { this.note = value; }
    getNote() { return this.note; }
    addTag(tag, type) { this.tags.push({ tag: String(tag), type: type || 0 }); }
    removeTag(tag) { this.tags = this.tags.filter((t) => t.tag !== tag); }
    getTags() {
      counters.tagRead += 1;
      if (this.nativeTagRows) {
        return this.tags.map((t) => Object.assign(Object.create({ tagRowProto: true }), { tag: String(t.tag), type: t.type }));
      }
      return this.tags.map((t) => ({ ...t }));
    }
    setTags(rows) {
      counters.tagWrite += 1;
      this.tags = rows.map((t) => ({ tag: String(t.tag), type: t.type === 1 ? 1 : 0 }));
    }
    getCollections() { return [...this.collectionIds]; }
  }
  function addCollection(key, fields = {}) {
    const c = new MockCollection();
    c.key = key;
    c.name = fields.name || "Synthetic";
    c.parentKey = fields.parentKey || false;
    if (fields.id) {
      c.id = fields.id;
      collectionsById.set(c.id, c);
    }
    collectionsByKey.set(key, c);
    return c;
  }
  function addItem(key, fields = {}) {
    const it = new MockItem(fields.itemType || "journalArticle");
    if (fields.id) {
      it.id = fields.id;
      itemsById.set(it.id, it);
    }
    it.key = key;
    it.libraryID = fields.libraryID || 1;
    it.deleted = fields.deleted === true;
    if (fields.tags) it.tags = fields.tags.map((t) => ({ tag: t.tag, type: t.type }));
    if (fields.nativeTagRows === true) it.nativeTagRows = true;
    if (fields.collectionIds) for (const cid of fields.collectionIds) it.collectionIds.add(cid);
    itemsByKey.set(key, it);
    return it;
  }
  function addMembership(item, collection) {
    collection.members.add(item.id);
    item.collectionIds.add(collection.id);
  }

  const libraries = {
    userLibraryID: 1,
    get(libraryID) { return libraryID === 1 ? { libraryID: 1, editable: true, filesEditable: true } : undefined; },
    hasTrash() { return true; },
  };
  const collectionsApi = {
    async getByLibraryAndKeyAsync(lib, key) { counters.collectionGet += 1; return collectionsByKey.get(key) || null; },
    getByLibraryAndKey(lib, key) { counters.collectionGet += 1; return collectionsByKey.get(key) || null; },
    get(id) { return collectionsById.get(id) || null; },
    async getAsync(id) { return collectionsById.get(id) || null; },
    getByLibrary() { return []; },
  };
  const itemsApi = {
    async getByLibraryAndKeyAsync(lib, key) { counters.itemGet += 1; const it = itemsByKey.get(key); return it && it.libraryID === lib ? it : null; },
    async getAsync(id) { counters.itemGetAsync += 1; return itemsById.get(id) || null; },
    get(id) { return itemsById.get(id) || null; },
    async reload() {},
    async getAll() { return []; },
  };
  const plain = {
    debug() {}, log() {}, logError() {},
    Prefs: prefs,
    Libraries: libraries,
    Collections: collectionsApi,
    Items: itemsApi,
    DB: { async executeTransaction(fn) { return await fn(); } },
    Collection: MockCollection,
    Item: MockItem,
  };
  let zotero;
  if (options.callableRuntime) {
    plain.Prefs = callableObject(prefs);
    plain.Libraries = callableObject(libraries);
    plain.Collections = callableObject(collectionsApi);
    plain.Items = callableObject(itemsApi);
    zotero = callableObject(plain);
  } else {
    zotero = plain;
  }
  const env = {
    logs, prefStorage, prefCalls, prefHooks, counters, zotero,
    addCollection, addItem, addMembership,
    getCalls: () => prefCalls.filter((c) => c.op === "get"),
    setCalls: () => prefCalls.filter((c) => c.op === "set"),
    clearCalls: () => prefCalls.filter((c) => c.op === "clear"),
    targetSetCalls: () => prefCalls.filter((c) => c.op === "set" && c.key !== RECORD_KEY),
    setPref: (key, value) => { prefStorage.set(key, value); },
    getPref: (key) => prefStorage.get(key),
  };
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    logError: (...args) => logs.push(args.map(String).join(" ")),
    debug() {},
  };
  globalThis.Zotero = zotero;
  return env;
}

let seq = 0;
async function call(server, name, args) {
  return server.processRequest({
    jsonrpc: "2.0",
    id: ++seq,
    method: "tools/call",
    params: { name, arguments: args },
  });
}
function parseResult(res) {
  assert.equal(res.error, undefined, JSON.stringify(res.error || {}));
  return JSON.parse(res.result.content[0].text);
}
function jsonResponse(value, id = 1) {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] } };
}
async function start(mod) {
  mod.resetOperationLogStateForTests();
  return new mod.StreamableMCPServer();
}
async function logList(server, filter = {}) {
  const args = filter.operationId ? { ...filter } : { limit: 50, ...filter };
  return parseResult(await call(server, "operation_log", args));
}
function assertDigest(value, label) {
  assert.equal(typeof value, "string", label + " must be a 32hex string");
  assert.match(value, HEX32, label);
}
function assertSafeError(res, expectedCode, extraKeys = null) {
  assert.equal(res.error?.code, -32603);
  assert.equal(res.error?.data?.code, expectedCode);
  assert.ok(String(res.error?.message).startsWith(`Error executing undo: ${expectedCode}: `));
  if (extraKeys) assert.deepEqual(Object.keys(res.error?.data || {}).sort(), extraKeys);
  for (const s of SENTINELS) {
    assert.equal(JSON.stringify(res).includes(s), false, "error leaked " + s);
  }
}
function persistedRecords(env) {
  const raw = env.getPref(RECORD_KEY);
  assert.equal(typeof raw, "string");
  const parsed = JSON.parse(raw);
  assert.ok(Array.isArray(parsed));
  return parsed;
}
function assertNoSentinels(text) {
  for (const s of SENTINELS) assert.equal(String(text).includes(s), false, "leaked " + s);
}

test("callable runtime: settings records carry digests, persist via callable Prefs and read back through operation_log", async () => {
  const mod = await loadAll();
  const env = makeEnv({ callableRuntime: true, writeEnabled: true });
  assert.equal(typeof globalThis.Zotero, "function");
  assert.equal(typeof globalThis.Zotero.Prefs, "function");
  assert.equal(typeof globalThis.Zotero.Items, "function");
  assert.equal(typeof globalThis.Zotero.Collections, "function");
  assert.equal(typeof globalThis.Zotero.Libraries, "function");
  assert.equal(mod.StreamableMCPServer.prototype.getToolDefinitions().some((t) => t.name === "library_update"), false);
  const server = await start(mod);
  const preview = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  assert.equal(preview.mode, "preview");
  const executed = parseResult(await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: preview.previewDigest,
  }));
  assert.equal(executed.changed, true);
  assert.equal(executed.verified, true);

  const list = await logList(server, { tool: "write_library_settings" });
  assert.equal(list.records.total, 2);
  const previewRec = list.records.items.find((r) => r.mode === "preview");
  const execRec = list.records.items.find((r) => r.mode === "execute");
  assert.ok(previewRec && execRec);
  assertDigest(previewRec.beforeDigest, "preview beforeDigest");
  assertDigest(previewRec.afterDigest, "preview afterDigest");
  assert.equal(previewRec.beforeDigest, previewRec.afterDigest);
  assertDigest(execRec.beforeDigest, "execute beforeDigest");
  assertDigest(execRec.afterDigest, "execute afterDigest");
  assert.notEqual(execRec.beforeDigest, execRec.afterDigest);
  assert.equal(execRec.category, "reversible");
  assert.equal(execRec.route, "undo_tool");
  assert.equal(execRec.undoState, "available");
  assert.equal(execRec.preview.matched, true);

  // Persisted via Prefs.set(fixed key, JSON string, true) on the callable Prefs object.
  const recordSets = env.setCalls().filter((c) => c.key === RECORD_KEY);
  assert.ok(recordSets.length >= 1);
  assert.ok(recordSets.every((c) => c.global === true && typeof c.value === "string"));
  assert.equal(env.getPref(PREFIX + "content.mode"), "minimal");
  assert.equal(env.getPref(PREFIX + "custom.maxNotes"), undefined);
  const persisted = persistedRecords(env);
  assert.equal(persisted.length, 2);
  const persistedExec = persisted.find((r) => r.operationId === execRec.operationId);
  assert.ok(persistedExec);
  assertDigest(persistedExec.beforeDigest, "persisted beforeDigest");
  assertDigest(persistedExec.afterDigest, "persisted afterDigest");
  assert.notEqual(persistedExec.beforeDigest, persistedExec.afterDigest);
  const persistedText = env.getPref(RECORD_KEY);
  assertNoSentinels(persistedText);
  assert.equal(persistedText.includes("minimal"), false);
  assert.equal(persistedText.includes("standard"), false);
  assert.equal(persistedText.includes("operationLog.records.v1"), false);

  // operation_log reads the record preference key (memory reset keeps Prefs storage only).
  mod.resetOperationLogStateForTests();
  const restarted = new mod.StreamableMCPServer();
  const byId = await logList(restarted, { operationId: execRec.operationId });
  assert.equal(byId.records.total, 1);
  assert.equal(byId.records.returned, 1);
  assert.equal(byId.records.items[0].operationId, execRec.operationId);
  assert.equal(byId.records.items[0].beforeDigest, execRec.beforeDigest);
  assert.equal(byId.records.items[0].afterDigest, execRec.afterDigest);
  const allPersisted = await logList(restarted, { tool: "write_library_settings" });
  assert.equal(allPersisted.records.total, 2);
  assert.ok(env.getCalls().some((c) => c.key === RECORD_KEY && c.global === true));
  assert.equal(env.clearCalls().length, 0);
  assertNoSentinels(JSON.stringify(byId));
  assertNoSentinels(JSON.stringify(allPersisted));
});

test("callable runtime: undo preview/execute restores preferences and detects manual-edit conflicts", async () => {
  const mod = await loadAll();
  const env = makeEnv({ callableRuntime: true, writeEnabled: true });
  const server = await start(mod);
  const pv = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal", "custom.maxNotes": 77 } }));
  parseResult(await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal", "custom.maxNotes": 77 }, execute: true, expectedDigest: pv.previewDigest,
  }));
  assert.equal(env.getPref(PREFIX + "content.mode"), "minimal");
  assert.equal(env.getPref(PREFIX + "custom.maxNotes"), 77);
  const rec = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  assert.ok(rec);
  assertDigest(rec.beforeDigest, "record beforeDigest");
  assertDigest(rec.afterDigest, "record afterDigest");
  assert.notEqual(rec.beforeDigest, rec.afterDigest);

  const setsBefore = env.targetSetCalls().length;
  const preview = parseResult(await call(server, "undo", { action: "preview", operationId: rec.operationId }));
  assert.equal(preview.undoable, true);
  assert.equal(preview.category, "reversible");
  assert.equal(preview.route, "undo_tool");
  assert.match(preview.previewDigest, HEX32);
  assert.equal(env.targetSetCalls().length, setsBefore);

  const done = parseResult(await call(server, "undo", {
    action: "execute", operationId: rec.operationId, expectedDigest: preview.previewDigest,
  }));
  assert.equal(done.success, true);
  assert.equal(done.executed, true);
  assert.equal(done.changed, true);
  assert.equal(done.verified, true);
  assert.equal(done.readback, true);
  assert.deepEqual(done.recovery, { attempted: false, recovered: false });
  assert.equal(env.getPref(PREFIX + "content.mode"), "standard");
  assert.equal(env.getPref(PREFIX + "custom.maxNotes"), 50);
  const targetSets = env.targetSetCalls().slice(setsBefore);
  assert.deepEqual(targetSets.map((c) => c.key), [PREFIX + "content.mode", PREFIX + "custom.maxNotes"]);
  assert.deepEqual(targetSets.map((c) => c.value), ["standard", 50]);
  assert.ok(targetSets.every((c) => c.global === true));
  const updated = (await logList(server, { operationId: rec.operationId })).records.items[0];
  assert.equal(updated.undoState, "executed");
  assert.match(updated.undoneAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(updated.undoneBy, HEX32);
  const persisted = persistedRecords(env);
  assert.equal(persisted.find((r) => r.operationId === rec.operationId).undoState, "executed");
  assertNoSentinels(env.getPref(RECORD_KEY));

  // Manual edit conflict: external preference change after the recorded operation.
  const pv2 = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  parseResult(await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv2.previewDigest,
  }));
  const rec2 = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings" && r.operationId !== rec.operationId);
  assert.ok(rec2);
  assertDigest(rec2.beforeDigest, "conflict record beforeDigest");
  assertDigest(rec2.afterDigest, "conflict record afterDigest");
  const preview2 = parseResult(await call(server, "undo", { action: "preview", operationId: rec2.operationId }));
  env.setPref(PREFIX + "content.mode", "complete"); // simulate later manual edit
  const setsBeforeConflict = env.targetSetCalls().length;
  for (const args of [
    { action: "preview", operationId: rec2.operationId },
    { action: "execute", operationId: rec2.operationId, expectedDigest: preview2.previewDigest },
  ]) {
    const conflict = await call(server, "undo", args);
    assertSafeError(conflict, "undo_conflict", ["code", "currentDigest", "expectedDigest"]);
    assert.match(conflict.error.data.currentDigest, HEX32);
    assert.equal(conflict.error.data.expectedDigest, rec2.afterDigest);
    assert.notEqual(conflict.error.data.currentDigest, rec2.afterDigest);
  }
  assert.equal(env.targetSetCalls().length, setsBeforeConflict);
  assert.equal(env.getPref(PREFIX + "content.mode"), "complete");
  assert.ok(env.logs.includes("[StreamableMCP] undo rejected: undo_conflict"));
});

test("callable runtime: collection membership and tag probes, reversible records and undo succeed", async () => {
  const mod = await loadAll();
  // Collection add -> undo removes membership.
  let env = makeEnv({ callableRuntime: true, writeEnabled: true });
  let server = await start(mod);
  let col = env.addCollection("COL00001", { id: 10 });
  let itemA = env.addItem("ITEM0001", { id: 101 });
  let itemB = env.addItem("ITEM0002", { id: 102 });
  env.addMembership(itemB, col);
  const addRes = parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }));
  assert.equal(addRes.success, true);
  const recAdd = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  assert.ok(recAdd);
  assertDigest(recAdd.beforeDigest, "add beforeDigest");
  assertDigest(recAdd.afterDigest, "add afterDigest");
  assert.notEqual(recAdd.beforeDigest, recAdd.afterDigest);
  const addPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd.operationId }));
  assert.equal(addPreview.undoable, true);
  assert.equal(addPreview.category, "reversible");
  assert.equal(addPreview.route, "undo_tool");
  assert.match(addPreview.previewDigest, HEX32);
  const addUndone = parseResult(await call(server, "undo", { action: "execute", operationId: recAdd.operationId, expectedDigest: addPreview.previewDigest }));
  assert.equal(addUndone.success, true);
  assert.equal(addUndone.changed, true);
  assert.equal(col.members.has(itemA.id), false);
  assert.equal(itemA.collectionIds.has(col.id), false);
  assert.equal(col.members.has(itemB.id), true);

  // Collection remove -> undo restores membership.
  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }));
  const removeRes = parseResult(await call(server, "remove_items_from_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002"] }));
  assert.equal(removeRes.success, true);
  const recRem = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "remove_items_from_collection" && r.outcome === "success");
  assert.ok(recRem);
  assertDigest(recRem.beforeDigest, "remove beforeDigest");
  assertDigest(recRem.afterDigest, "remove afterDigest");
  assert.notEqual(recRem.beforeDigest, recRem.afterDigest);
  const remPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recRem.operationId }));
  const remUndone = parseResult(await call(server, "undo", { action: "execute", operationId: recRem.operationId, expectedDigest: remPreview.previewDigest }));
  assert.equal(remUndone.success, true);
  assert.equal(col.members.has(itemA.id), true);
  assert.equal(col.members.has(itemB.id), true);

  // Tag add -> undo removes the added tags; manual tag edit -> undo_conflict.
  const tagEnv = makeEnv({ callableRuntime: true, writeEnabled: true });
  const tagServer = await start(mod);
  const tagItem = tagEnv.addItem("TAG00001", { id: 5, tags: [{ tag: "M13FIX_SENTINEL_OLD_89", type: 1 }] });
  const tagAdd = parseResult(await call(tagServer, "write_tag", {
    action: "add", itemKey: "TAG00001", tags: [{ tag: SENTINELS[1], type: 0 }, "M13FIX_SENTINEL_TAG_STR_90"],
  }));
  assert.equal(tagAdd.changed, true);
  const recTagAdd = (await logList(tagServer, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag" && r.action === "add");
  assert.ok(recTagAdd);
  assertDigest(recTagAdd.beforeDigest, "tag add beforeDigest");
  assertDigest(recTagAdd.afterDigest, "tag add afterDigest");
  assert.notEqual(recTagAdd.beforeDigest, recTagAdd.afterDigest);
  const persistedBeforeUndo = tagEnv.getPref(RECORD_KEY);
  assertNoSentinels(persistedBeforeUndo);
  const tagPreview = parseResult(await call(tagServer, "undo", { action: "preview", operationId: recTagAdd.operationId }));
  assert.equal(tagPreview.undoable, true);
  assert.match(tagPreview.previewDigest, HEX32);
  assertNoSentinels(JSON.stringify(tagPreview));
  const tagUndone = parseResult(await call(tagServer, "undo", { action: "execute", operationId: recTagAdd.operationId, expectedDigest: tagPreview.previewDigest }));
  assert.equal(tagUndone.success, true);
  assert.deepEqual(tagItem.tags, [{ tag: "M13FIX_SENTINEL_OLD_89", type: 1 }]);
  assert.equal((await logList(tagServer, { operationId: recTagAdd.operationId })).records.items[0].undoState, "executed");

  // Tag add followed by a manual second tag edit -> undo_conflict, zero side effects.
  parseResult(await call(tagServer, "write_tag", { action: "add", itemKey: "TAG00001", tags: [{ tag: "M13FIX_SENTINEL_TAG_CONFLICT_91", type: 0 }] }));
  const recTagConflict = (await logList(tagServer, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag" && r.undoState === "available");
  assert.ok(recTagConflict);
  const tagConflictPreview = parseResult(await call(tagServer, "undo", { action: "preview", operationId: recTagConflict.operationId }));
  tagItem.tags.push({ tag: "M13FIX_SENTINEL_TAG_EXTERNAL_92", type: 1 }); // simulate external edit
  const tagWritesBefore = tagEnv.counters.tagWrite;
  const tagConflict = await call(tagServer, "undo", {
    action: "execute", operationId: recTagConflict.operationId, expectedDigest: tagConflictPreview.previewDigest,
  });
  assertSafeError(tagConflict, "undo_conflict", ["code", "currentDigest", "expectedDigest"]);
  assert.equal(tagEnv.counters.tagWrite, tagWritesBefore);
  assert.equal(tagItem.tags.some((t) => t.tag === "M13FIX_SENTINEL_TAG_CONFLICT_91"), true);
  assert.equal(tagItem.tags.some((t) => t.tag === "M13FIX_SENTINEL_TAG_EXTERNAL_92" && t.type === 1), true);

  // Object-form tag remove -> undo restores the exact original type.
  parseResult(await call(tagServer, "write_tag", {
    action: "remove", itemKey: "TAG00001", tags: [{ tag: "M13FIX_SENTINEL_TAG_CONFLICT_91", type: 0 }],
  }));
  const recTagRemove = (await logList(tagServer, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag" && r.action === "remove_object" && r.undoState === "available");
  assert.ok(recTagRemove);
  assertDigest(recTagRemove.beforeDigest, "tag remove beforeDigest");
  assertDigest(recTagRemove.afterDigest, "tag remove afterDigest");
  assert.notEqual(recTagRemove.beforeDigest, recTagRemove.afterDigest);
  const remTagPreview = parseResult(await call(tagServer, "undo", { action: "preview", operationId: recTagRemove.operationId }));
  const remTagUndone = parseResult(await call(tagServer, "undo", {
    action: "execute", operationId: recTagRemove.operationId, expectedDigest: remTagPreview.previewDigest,
  }));
  assert.equal(remTagUndone.success, true);
  assert.equal(tagItem.tags.some((t) => t.tag === "M13FIX_SENTINEL_TAG_CONFLICT_91" && t.type === 0), true);
  assertNoSentinels(JSON.stringify(await logList(tagServer, { limit: 50 })));
  assertNoSentinels(tagEnv.getPref(RECORD_KEY));
  for (const line of tagEnv.logs.filter((l) => l.startsWith("[StreamableMCP] operation_log") || l.startsWith("[StreamableMCP] undo"))) {
    assertNoSentinels(line);
  }
});

test("plain-object Zotero runtime keeps prior behavior (probes, persistence, undo)", async () => {
  const mod = await loadAll();
  const env = makeEnv({ callableRuntime: false, writeEnabled: true });
  assert.equal(typeof globalThis.Zotero, "object");
  assert.equal(Array.isArray(globalThis.Zotero), false);
  const server = await start(mod);
  const pv = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  parseResult(await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv.previewDigest,
  }));
  const rec = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  assert.ok(rec);
  assertDigest(rec.beforeDigest, "plain beforeDigest");
  assertDigest(rec.afterDigest, "plain afterDigest");
  assert.notEqual(rec.beforeDigest, rec.afterDigest);
  assert.ok(persistedRecords(env).some((r) => r.operationId === rec.operationId));
  const preview = parseResult(await call(server, "undo", { action: "preview", operationId: rec.operationId }));
  assert.equal(preview.undoable, true);
  const done = parseResult(await call(server, "undo", { action: "execute", operationId: rec.operationId, expectedDigest: preview.previewDigest }));
  assert.equal(done.success, true);
  assert.equal(env.getPref(PREFIX + "content.mode"), "standard");

  // Collection and tag probes also work with plain objects.
  const col = env.addCollection("COL00001", { id: 10 });
  const item = env.addItem("ITEM0001", { id: 101 });
  env.addItem("TAG00001", { id: 5, tags: [{ tag: "M13FIX_SENTINEL_PLAIN_93", type: 1 }] });
  const collDigest1 = await mod.probeCollectionMembershipDigest({ collectionKey: "COL00001", itemKeys: ["ITEM0001"], libraryID: 1 });
  env.addMembership(item, col);
  const collDigest2 = await mod.probeCollectionMembershipDigest({ collectionKey: "COL00001", itemKeys: ["ITEM0001"], libraryID: 1 });
  assertDigest(collDigest1, "plain collection digest 1");
  assertDigest(collDigest2, "plain collection digest 2");
  assert.notEqual(collDigest1, collDigest2);
  const tagDigest1 = await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 });
  assertDigest(tagDigest1, "plain tag digest");
  const prefDigest1 = await mod.probePreferencesDigest();
  const prefDigest2 = await mod.probePreferencesDigest();
  assertDigest(prefDigest1, "plain pref digest");
  assert.equal(prefDigest1, prefDigest2);
});

test("invalid runtime shapes and missing native sub-APIs fail safe; manifest counts remain 30/21/51", async () => {
  const mod = await loadAll();
  // Registry/manifest assertions: 30 reads, 21 writes, 51 enabled, no library_update.
  assert.deepEqual(Object.keys(mod.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(Object.keys(mod.TOOL_ACCESS).length, 51);
  assert.equal(ALL_TOOLS.filter((n) => mod.TOOL_ACCESS[n] === "read").length, 30);
  assert.equal(ALL_TOOLS.filter((n) => mod.TOOL_ACCESS[n] === "write").length, 21);
  assert.equal(mod.TOOL_ACCESS.operation_log, "read");
  assert.equal(mod.TOOL_ACCESS.undo, "write");
  assert.equal(mod.TOOL_ACCESS.review_coverage, "read");
  assert.equal(mod.TOOL_ACCESS.record_paper_decisions, "write");
  assert.equal("library_update" in mod.TOOL_ACCESS, false);
  const defs = mod.StreamableMCPServer.prototype.getToolDefinitions();
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  assert.equal(defs.length, 51);
  assert.equal(defs.some((t) => t.name === "library_update"), false);
  const ajv = new Ajv({ allErrors: true, strict: false });
  for (const name of ["operation_log", "undo", "review_coverage", "record_paper_decisions"]) {
    const def = defs.find((t) => t.name === name);
    assert.ok(def);
    assert.equal(def.inputSchema.additionalProperties, false);
    assert.equal(typeof ajv.compile(def.inputSchema), "function");
  }
  const visibleDisabled = (() => {
    const env = makeEnv({ callableRuntime: true, writeEnabled: false });
    return { env, names: mod.getVisibleToolNames() };
  })();
  assert.deepEqual(visibleDisabled.names, READ_TOOLS);
  visibleDisabled.env.setPref(PREF_KEY, true);
  assert.deepEqual(mod.getVisibleToolNames(), ALL_TOOLS);
  visibleDisabled.env.setPref(PREF_KEY, false);

  const collectionProbe = { collectionKey: "COL00001", itemKeys: ["ITEM0001"], libraryID: 1 };
  const tagProbe = { itemKey: "TAG00001", libraryID: 1 };
  const badShapes = [null, undefined, 0, 7, "", "Zotero", true, false, [], ["Zotero"]];
  for (const shape of badShapes) {
    const env = makeEnv({ callableRuntime: true, writeEnabled: true });
    mod.resetOperationLogStateForTests();
    globalThis.Zotero = shape;
    assert.equal(await mod.probePreferencesDigest(), null);
    assert.equal(await mod.probeCollectionMembershipDigest(collectionProbe), null);
    assert.equal(await mod.probeItemTagsDigest(tagProbe), null);
    const original = jsonResponse({ success: true, written: true });
    let opId = null;
    let returned = null;
    let threw = false;
    try {
      returned = await mod.runWithOperationLog(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_library_settings", arguments: { action: "set", changes: { "content.mode": "minimal" } } } },
        async (id) => { opId = id; return original; },
      );
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(returned, original);
    assert.equal(opId, null);
    assert.equal(env.setCalls().length, 0);
    assert.equal(env.getPref(RECORD_KEY), undefined);
    const list = await mod.handleOperationLog({});
    assert.equal(list.records.total, 0);
  }

  // Callable Zotero with Prefs missing: probes null, no preference access/persistence,
  // response unchanged and no throw.
  {
    const env = makeEnv({ callableRuntime: true, writeEnabled: true });
    mod.resetOperationLogStateForTests();
    const original = jsonResponse({ success: true, written: true });
    delete globalThis.Zotero.Prefs;
    assert.equal(typeof globalThis.Zotero, "function");
    assert.equal(await mod.probePreferencesDigest(), null);
    let opId = null;
    let returned = null;
    let threw = false;
    try {
      returned = await mod.runWithOperationLog(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_library_settings", arguments: { action: "set", changes: { "content.mode": "minimal" } } } },
        async (id) => { opId = id; return original; },
      );
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(returned, original);
    assert.equal(opId, null);
    assert.equal(env.setCalls().length, 0);
    assert.equal(env.getCalls().length, 0);
    const list = await mod.handleOperationLog({});
    assert.equal(list.records.total, 0);
  }

  // Callable Zotero with Items/Collections missing: collection/tag probes null,
  // write bypass still records safely and returns the original response unchanged.
  {
    const env = makeEnv({ callableRuntime: true, writeEnabled: true });
    mod.resetOperationLogStateForTests();
    delete globalThis.Zotero.Items;
    delete globalThis.Zotero.Collections;
    assert.equal(typeof globalThis.Zotero, "function");
    assert.equal(await mod.probeCollectionMembershipDigest(collectionProbe), null);
    assert.equal(await mod.probeItemTagsDigest(tagProbe), null);
    const original = jsonResponse({ success: true, changed: true });
    let opId = null;
    let returned = null;
    let threw = false;
    try {
      returned = await mod.runWithOperationLog(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_items_to_collection", arguments: { collectionKey: "COL00001", itemKeys: ["ITEM0001"] } } },
        async (id) => { opId = id; return original; },
      );
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(returned, original);
    assert.match(opId, HEX32);
    const list = await mod.handleOperationLog({});
    assert.equal(list.records.total, 1);
    assert.equal(list.records.items[0].operationId, opId);
    assert.equal(list.records.items[0].beforeDigest, null);
    assert.equal(list.records.items[0].afterDigest, null);
    assert.equal(env.getPref(PREFIX + "M13FIX_SENTINEL_PREF_85"), undefined);
  }
});

test("M13-FIX2 callable runtime: native non-default-prototype tag rows yield digests and undo; malformed entries probe null safely", async () => {
  const mod = await loadAll();
  const env = makeEnv({ callableRuntime: true, writeEnabled: true });
  const server = await start(mod);
  const tagItem = env.addItem("TAG00001", {
    id: 5, nativeTagRows: true, tags: [{ tag: "M13FIX_SENTINEL_OLD_89", type: 1 }],
  });
  // Sanity: the mock mirrors real Zotero tag rows (prototype is not Object.prototype).
  const sampleRows = tagItem.getTags();
  assert.equal(typeof sampleRows[0], "object");
  assert.equal(sampleRows[0] !== null, true);
  assert.equal(Array.isArray(sampleRows[0]), false);
  assert.notEqual(Object.getPrototypeOf(sampleRows[0]), Object.prototype);
  const beforeDigest = await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 });
  assertDigest(beforeDigest, "native tag probe before digest");
  assertDigest(await mod.probeItemTagsDigest({ itemID: 5, libraryID: 1 }), "native tag probe by itemID");

  const tagAdd = parseResult(await call(server, "write_tag", {
    action: "add", itemKey: "TAG00001",
    tags: [{ tag: SENTINELS[1], type: 0 }, "M13FIX_SENTINEL_TAG_STR_90"],
  }));
  assert.equal(tagAdd.success, true);
  assert.equal(tagAdd.changed, true);
  const recTagAdd = (await logList(server, { category: "reversible" })).records.items.find(
    (r) => r.tool === "write_tag" && r.action === "add",
  );
  assert.ok(recTagAdd);
  assertDigest(recTagAdd.beforeDigest, "native tag add beforeDigest");
  assertDigest(recTagAdd.afterDigest, "native tag add afterDigest");
  assert.notEqual(recTagAdd.beforeDigest, recTagAdd.afterDigest);
  const persisted = persistedRecords(env).find((r) => r.operationId === recTagAdd.operationId);
  assert.ok(persisted);
  assertDigest(persisted.beforeDigest, "persisted native tag beforeDigest");
  assertDigest(persisted.afterDigest, "persisted native tag afterDigest");
  assertNoSentinels(env.getPref(RECORD_KEY));

  const tagPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recTagAdd.operationId }));
  assert.equal(tagPreview.undoable, true);
  assert.equal(tagPreview.category, "reversible");
  assert.equal(tagPreview.route, "undo_tool");
  assert.match(tagPreview.previewDigest, HEX32);
  const tagUndone = parseResult(await call(server, "undo", {
    action: "execute", operationId: recTagAdd.operationId, expectedDigest: tagPreview.previewDigest,
  }));
  assert.equal(tagUndone.success, true);
  assert.equal(tagUndone.changed, true);
  assert.equal(tagUndone.verified, true);
  // Fresh readback: the native-row tag list is back to the pre-add state.
  const freshRows = tagItem.getTags();
  assert.deepEqual(freshRows.map((t) => ({ tag: t.tag, type: t.type })), [{ tag: "M13FIX_SENTINEL_OLD_89", type: 1 }]);
  assert.equal(await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 }), beforeDigest);
  const recExecuted = (await logList(server, { operationId: recTagAdd.operationId })).records.items[0];
  assert.equal(recExecuted.undoState, "executed");
  assert.equal((persistedRecords(env).find((r) => r.operationId === recTagAdd.operationId)).undoState, "executed");

  // Malformed row entries: probe returns null safely.
  const nativeRow = (fields) => Object.assign(Object.create({ tagRowProto: true }), fields);
  const malformedCases = [
    [null],
    [[nativeRow({ tag: "X", type: 0 })]],
    [nativeRow({ tag: 42, type: 0 })],
    [nativeRow({ tag: "", type: 0 })],
    [nativeRow({ tag: "X", type: 2 })],
    [nativeRow({ tag: "X", type: "1" }), nativeRow({ tag: 7, type: 0 })],
  ];
  const originalGetTags = tagItem.getTags.bind(tagItem);
  for (const rows of malformedCases) {
    tagItem.getTags = () => rows;
    assert.equal(await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 }), null);
    assert.equal(await mod.probeItemTagsDigest({ itemID: 5, libraryID: 1 }), null);
  }
  // Non-array getTags result and throwing getTags also probe null.
  tagItem.getTags = () => ({ tag: "X", type: 0 });
  assert.equal(await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 }), null);
  tagItem.getTags = () => { throw new Error("synthetic"); };
  assert.equal(await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 }), null);

  // Malformed entries do not affect the wrapped tool response and are recorded safely.
  tagItem.getTags = () => [null];
  const original = jsonResponse({ success: true, changed: true });
  let opId = null;
  let returned = null;
  let threw = false;
  try {
    returned = await mod.runWithOperationLog(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_tag", arguments: { action: "add", itemKey: "TAG00001", tags: ["X"] } } },
      async (id) => { opId = id; return original; },
    );
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
  assert.equal(returned, original);
  assert.match(opId, HEX32);
  const malformedRec = (await logList(server, { operationId: opId })).records.items[0];
  assert.equal(malformedRec.beforeDigest, null);
  assert.equal(malformedRec.afterDigest, null);
  // Ordinary plain-object rows still work.
  tagItem.getTags = () => [{ tag: "M13FIX_SENTINEL_PLAIN_93", type: 0 }];
  assertDigest(await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 }), "plain tag rows digest");
  tagItem.getTags = originalGetTags;
  assertDigest(await mod.probeItemTagsDigest({ itemKey: "TAG00001", libraryID: 1 }), "restored native tag digest");
});
