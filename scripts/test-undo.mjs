// Synthetic tests for the undo write tool (preview, digest gate, inverse
// execution, fresh readback, compensation, conflicts and non-undo routes).
// Runs entirely on in-memory mock Zotero objects; no live Zotero, profile,
// database, file system library data or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const PREFIX = "extensions.zotero.zotero-mcp-manager.";
const RECORD_KEY = "extensions.zotero.zotero-mcp-manager.operationLog.records.v1";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';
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
const ALL_TOOLS_OLD = [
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
const ALL_TOOLS = [...ALL_TOOLS_OLD, "operation_log", "undo", "review_coverage", "record_paper_decisions", "audit_library", "batch_task", "batch_task_control", ...NEW_READS, "papervault_export"];
const HEX32 = /^[0-9a-f]{32}$/;
const SENTINEL = "M13UNDO_SENTINEL_SECRET_771";
const NATIVE_ERROR = "M13UNDO_NATIVE_SECRET_772";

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
        sourcefile: "m13-undo-entry.ts",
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

function cyrb128(text) {
  const input = String(text);
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4; h2 ^= h1; h3 ^= h1; h4 ^= h1;
  return [h1, h2, h3, h4].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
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
        if (result && result.throw) throw new Error(NATIVE_ERROR);
        if (result && Object.prototype.hasOwnProperty.call(result, "override")) return result.override;
      }
      return prefStorage.get(key);
    },
    set(key, value, global) {
      prefCalls.push({ op: "set", key, value, global });
      if (prefHooks.set) {
        const result = prefHooks.set(key, value, global, prefStorage);
        if (result && result.throw) throw new Error(NATIVE_ERROR);
        if (result && Object.prototype.hasOwnProperty.call(result, "store")) {
          prefStorage.set(key, result.store);
          return;
        }
      }
      prefStorage.set(key, value);
    },
    clear(key, global) {
      prefCalls.push({ op: "clear", key, global });
      if (prefHooks.clear) {
        const result = prefHooks.clear(key, global, prefStorage);
        if (result && result.throw) throw new Error(NATIVE_ERROR);
      }
      prefStorage.delete(key);
    },
  };
  const counters = { collectionGet: 0, itemGet: 0, itemGetAsync: 0, tagRead: 0, tagWrite: 0, saveTx: 0, addItems: 0, removeItems: 0 };
  const collectionsByKey = new Map();
  const collectionsById = new Map();
  const itemsByKey = new Map();
  const itemsById = new Map();
  let nextItemId = 300;
  let nextCollectionId = 400;

  class MockCollection {
    constructor() {
      this.id = nextCollectionId++;
      this.key = "NEWC" + String(this.id).padStart(4, "0");
      this.libraryID = 1;
      this.name = "";
      this.parentKey = false;
      this.deleted = false;
      this.members = new Set();
      collectionsByKey.set(this.key, this);
      collectionsById.set(this.id, this);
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
      this.id = nextItemId++;
      this.key = "NEWI" + String(this.id).padStart(4, "0");
      this.libraryID = 1;
      this.itemType = String(itemType || "book");
      this.deleted = false;
      this.dateAdded = "2026-01-01 00:00:00";
      this.tags = [];
      this.collectionIds = new Set();
      this.note = "";
      this.fields = {};
      itemsByKey.set(this.key, this);
      itemsById.set(this.id, this);
    }
    async saveTx() { counters.saveTx += 1; }
    setField(name, value) { this.fields[name] = value; }
    setCreators() {}
    setNote(value) { this.note = value; }
    getNote() { return this.note; }
    addTag(tag, type) { this.tags.push({ tag: String(tag), type: type || 0 }); }
    removeTag(tag) { this.tags = this.tags.filter((t) => t.tag !== tag); }
    getTags() { counters.tagRead += 1; return this.tags.map((t) => ({ ...t })); }
    setTags(rows) { counters.tagWrite += 1; this.tags = rows.map((t) => ({ tag: String(t.tag), type: t.type === 1 ? 1 : 0 })); }
    getCollections() { return [...this.collectionIds]; }
  }
  function addCollection(key, fields = {}) {
    const c = new MockCollection();
    c.key = key;
    c.name = fields.name || "Synthetic";
    c.parentKey = fields.parentKey || false;
    if (fields.id) { c.id = fields.id; collectionsById.set(c.id, c); }
    collectionsByKey.set(key, c);
    return c;
  }
  function addItem(key, fields = {}) {
    const it = new MockItem(fields.itemType || "journalArticle");
    if (fields.id) { it.id = fields.id; itemsById.set(it.id, it); }
    it.key = key;
    it.libraryID = fields.libraryID || 1;
    it.deleted = fields.deleted === true;
    if (fields.tags) it.tags = fields.tags.map((t) => ({ tag: t.tag, type: t.type }));
    if (fields.collectionIds) for (const cid of fields.collectionIds) it.collectionIds.add(cid);
    itemsByKey.set(key, it);
    return it;
  }
  function addMembership(item, collection) {
    collection.members.add(item.id);
    item.collectionIds.add(collection.id);
  }
  const zotero = {
    debug() {}, log() {}, logError() {},
    Prefs: prefs,
    Libraries: {
      userLibraryID: 1,
      get(libraryID) { return libraryID === 1 ? { libraryID: 1, editable: true, filesEditable: true } : undefined; },
      hasTrash() { return true; },
      getAll() { return [{ libraryID: 1, name: "My Library", libraryType: "user" }]; },
    },
    Collections: {
      async getByLibraryAndKeyAsync(lib, key) { counters.collectionGet += 1; return collectionsByKey.get(key) || null; },
      getByLibraryAndKey(lib, key) { counters.collectionGet += 1; return collectionsByKey.get(key) || null; },
      get(id) { return collectionsById.get(id) || null; },
      async getAsync(id) { return collectionsById.get(id) || null; },
      getByLibrary() { return []; },
    },
    Items: {
      async getByLibraryAndKeyAsync(lib, key) { counters.itemGet += 1; const it = itemsByKey.get(key); return it && it.libraryID === lib ? it : null; },
      async getAsync(id) { counters.itemGetAsync += 1; return itemsById.get(id) || null; },
      get(id) { return itemsById.get(id) || null; },
      async reload() {},
      async getAll() { return []; },
    },
    DB: { async executeTransaction(fn) { return await fn(); } },
    Collection: MockCollection,
    Item: MockItem,
    Maps: { collectionsByKey, collectionsById, itemsByKey, itemsById },
  };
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
async function start(mod, env) {
  mod.resetOperationLogStateForTests();
  return new mod.StreamableMCPServer();
}
async function logList(server, filter = {}) {
  const args = filter.operationId ? { ...filter } : { limit: 50, ...filter };
  return parseResult(await call(server, "operation_log", args));
}
function assertSafeError(res, expectedCode, extraKeys = null) {
  assert.equal(res.error?.code, -32603);
  assert.equal(res.error?.data?.code, expectedCode);
  assert.ok(String(res.error?.message).startsWith(`Error executing undo: ${expectedCode}: `));
  const dataKeys = Object.keys(res.error?.data || {}).sort();
  if (extraKeys) assert.deepEqual(dataKeys, extraKeys);
  assert.equal(JSON.stringify(res).includes(SENTINEL), false);
  assert.equal(JSON.stringify(res).includes(NATIVE_ERROR), false);
  assert.equal(JSON.stringify(res).includes("minimal"), false);
  assert.equal(JSON.stringify(res).includes("standard"), false);
  assert.equal(JSON.stringify(res).includes("ITEM0001"), false);
  assert.equal(JSON.stringify(res).includes("M13UNDO_TAG"), false);
}

test("undo: schema/Ajv/registry and strict input validation", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: true });
  const server = await start(mod, env);
  assert.deepEqual(Object.keys(mod.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(mod.TOOL_ACCESS.operation_log, "read");
  assert.equal(mod.TOOL_ACCESS.undo, "write");
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(WRITE_TOOLS.length, 21);
  assert.equal(ALL_TOOLS.length, 51);
  assert.deepEqual(mod.getVisibleToolNames(), ALL_TOOLS);
  env.setPref(PREF_KEY, false);
  assert.deepEqual(mod.getVisibleToolNames(), READ_TOOLS);
  env.setPref(PREF_KEY, true);
  const defs = mod.StreamableMCPServer.prototype.getToolDefinitions();
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  const undoDef = defs.find((t) => t.name === "undo");
  assert.ok(undoDef);
  assert.equal(undoDef.inputSchema.additionalProperties, false);
  assert.deepEqual([...undoDef.inputSchema.required].sort(), ["action", "operationId"]);
  assert.equal(undoDef.inputSchema.properties.action.enum.join(","), "preview,execute");
  assert.equal(undoDef.inputSchema.properties.operationId.pattern, "^[0-9a-f]{32}$");
  assert.equal(undoDef.inputSchema.properties.expectedDigest.pattern, "^[0-9a-f]{32}$");
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(undoDef.inputSchema);
  assert.equal(validate({ action: "preview", operationId: "a".repeat(32) }), true);
  assert.equal(validate({ action: "execute", operationId: "a".repeat(32), expectedDigest: "b".repeat(32) }), true);
  assert.equal(validate({ action: "preview", operationId: "a".repeat(32), expectedDigest: "b".repeat(32) }), false);
  assert.equal(validate({ action: "execute", operationId: "a".repeat(32) }), false);
  assert.equal(validate({ action: "preview", operationId: "bad" }), false);
  assert.equal(validate({ action: "preview", operationId: "A".repeat(32) }), false);
  assert.equal(validate({ action: "other", operationId: "a".repeat(32) }), false);
  assert.equal(validate({ action: "preview", operationId: "a".repeat(32), extra: true }), false);

  const invalid = [
    [null, "invalid_request"], [[SENTINEL], "invalid_request"], [SENTINEL, "invalid_request"], [5, "invalid_request"],
    [{}, "invalid_request"], [{ action: "preview" }, "invalid_request"], [{ operationId: "a".repeat(32) }, "invalid_request"],
    [{ action: "other", operationId: "a".repeat(32) }, "invalid_request"],
    [{ action: "preview", operationId: "bad" }, "invalid_request"],
    [{ action: "preview", operationId: "A".repeat(32) }, "invalid_request"],
    [{ action: "preview", operationId: "a".repeat(32), expectedDigest: "b".repeat(32) }, "invalid_request"],
    [{ action: "preview", operationId: "a".repeat(32), expectedDigest: "bad" }, "invalid_request"],
    [{ action: "preview", operationId: "a".repeat(32), extra: SENTINEL }, "invalid_request"],
    [{ action: "execute", operationId: "a".repeat(32), expectedDigest: "bad" }, "invalid_request"],
    [{ action: "execute", operationId: "a".repeat(32) }, "preview_required"],
    [{ action: "execute", operationId: "a".repeat(32), extra: SENTINEL }, "invalid_request"],
  ];
  const beforeTargetSets = env.targetSetCalls().length;
  for (const [args, expected] of invalid) {
    const res = await call(server, "undo", args);
    assertSafeError(res, expected, ["code"]);
    assert.equal(JSON.stringify(res).includes("extra"), false);
  }
  assert.equal(env.targetSetCalls().length, beforeTargetSets);
  // The rejected undo calls themselves are recorded with category none.
  const list = await logList(server, { tool: "undo" });
  assert.equal(list.records.total, invalid.length);
  for (const r of list.records.items) {
    assert.equal(r.category, "none");
    assert.equal(r.route, "none");
    assert.equal(r.undoState, "not_applicable");
    assert.equal(r.outcome, "rejected");
    assert.equal(JSON.stringify(r).includes(SENTINEL), false);
  }
});

test("undo: four undo_tool previews are read-only, deterministic and digest-gated", async () => {
  const mod = await loadAll();
  // 1. write_library_settings.set preview
  let env = makeEnv({ writeEnabled: true });
  let server = await start(mod, env);
  const pv = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  const ex = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv.previewDigest }));
  assert.equal(ex.changed, true);
  const recSettings = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  assert.ok(recSettings);
  const setsBefore = env.targetSetCalls().length;
  const clearsBefore = env.clearCalls().length;
  const up1 = parseResult(await call(server, "undo", { action: "preview", operationId: recSettings.operationId }));
  const up2 = parseResult(await call(server, "undo", { action: "preview", operationId: recSettings.operationId }));
  for (const r of [up1, up2]) {
    assert.equal(r.success, true);
    assert.equal(r.readOnly, true);
    assert.equal(r.executed, false);
    assert.equal(r.mode, "preview");
    assert.equal(r.action, "preview");
    assert.equal(r.version, 1);
    assert.equal(r.operationId, recSettings.operationId);
    assert.equal(r.tool, "write_library_settings");
    assert.equal(r.category, "reversible");
    assert.equal(r.route, "undo_tool");
    assert.equal(r.undoable, true);
    assert.equal(r.wouldChange, true);
    assert.match(r.previewDigest, HEX32);
    assert.deepEqual(r.counts, { targets: 1, changed: 1 });
    assert.deepEqual(r.warnings, []);
  }
  assert.equal(up1.previewDigest, up2.previewDigest);
  const expectedDigest = cyrb128(JSON.stringify({
    tool: "undo", action: "execute", operationId: recSettings.operationId, category: "reversible", route: "undo_tool",
    beforeDigest: recSettings.beforeDigest, afterDigest: recSettings.afterDigest, currentDigest: recSettings.afterDigest,
    plan: { targets: 1, changes: 1 },
  }));
  assert.equal(up1.previewDigest, expectedDigest);
  assert.equal(env.targetSetCalls().length, setsBefore);
  assert.equal(env.clearCalls().length, clearsBefore);
  assert.equal(env.getPref(PREFIX + "content.mode"), "minimal");
  const recsSettingsAfterPreview = await logList(server, { operationId: recSettings.operationId });
  assert.equal(recsSettingsAfterPreview.records.items[0].undoState, "available");

  // preview_stale on wrong digest, zero target side effects.
  const stale = await call(server, "undo", { action: "execute", operationId: recSettings.operationId, expectedDigest: "0".repeat(32) });
  assertSafeError(stale, "preview_stale", ["code", "currentDigest"]);
  assert.equal(stale.error.data.currentDigest, up1.previewDigest);
  assert.equal(env.targetSetCalls().length, setsBefore);
  assert.equal(env.getPref(PREFIX + "content.mode"), "minimal");

  // 2/3. collection membership previews
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const col = env.addCollection("COL00001", { id: 10 });
  const itemA = env.addItem("ITEM0001", { id: 101 });
  const itemB = env.addItem("ITEM0002", { id: 102 });
  env.addMembership(itemB, col);
  const addRes = parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002"] }));
  assert.deepEqual(addRes.added, ["ITEM0001"]);
  const recAdd = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  const collectBefore = { ...env.counters };
  const addPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd.operationId }));
  assert.equal(addPreview.undoable, true);
  assert.equal(addPreview.category, "reversible");
  assert.equal(addPreview.route, "undo_tool");
  assert.equal(addPreview.mode, "preview");
  assert.equal(addPreview.readOnly, true);
  assert.equal(addPreview.executed, false);
  assert.deepEqual(addPreview.counts, { targets: 2, changed: 2 });
  assert.match(addPreview.previewDigest, HEX32);
  assert.equal(env.counters.addItems, collectBefore.addItems);
  assert.equal(env.counters.removeItems, collectBefore.removeItems);
  assert.equal(env.counters.saveTx, collectBefore.saveTx);
  assert.equal(cyrb128(JSON.stringify({
    tool: "undo", action: "execute", operationId: recAdd.operationId, category: "reversible", route: "undo_tool",
    beforeDigest: recAdd.beforeDigest, afterDigest: recAdd.afterDigest, currentDigest: recAdd.afterDigest,
    plan: { targets: 2, changes: 2 },
  })), addPreview.previewDigest);

  const remRes = parseResult(await call(server, "remove_items_from_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }));
  assert.deepEqual(remRes.removed, ["ITEM0001"]);
  const recRem = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "remove_items_from_collection");
  const collectBefore2 = { ...env.counters };
  const remPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recRem.operationId }));
  assert.equal(remPreview.undoable, true);
  assert.deepEqual(remPreview.counts, { targets: 1, changed: 1 });
  assert.match(remPreview.previewDigest, HEX32);
  assert.equal(env.counters.addItems, collectBefore2.addItems);
  assert.equal(env.counters.removeItems, collectBefore2.removeItems);

  // 4. write_tag add and object-remove previews
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  env.addItem("TAG00001", { id: 5, tags: [{ tag: "M13UNDO_TAG_OLD", type: 1 }] });
  const tagAdd = parseResult(await call(server, "write_tag", { action: "add", itemKey: "TAG00001", tags: [{ tag: "M13UNDO_TAG_ADD", type: 0 }, "M13UNDO_TAG_STR"] }));
  assert.equal(tagAdd.changed, true);
  const recTagAdd = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag");
  assert.equal(recTagAdd.action, "add");
  const tagBefore = { ...env.counters };
  const tagPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recTagAdd.operationId }));
  assert.equal(tagPreview.undoable, true);
  assert.deepEqual(tagPreview.counts, { targets: 1, changed: 2 });
  assert.match(tagPreview.previewDigest, HEX32);
  assert.equal(env.counters.tagWrite, tagBefore.tagWrite);
  assert.equal(JSON.stringify(tagPreview).includes("M13UNDO_TAG"), false);
  const tagRemove = parseResult(await call(server, "write_tag", { action: "remove", itemKey: "TAG00001", tags: [{ tag: "M13UNDO_TAG_OLD", type: 1 }] }));
  assert.equal(tagRemove.changed, true);
  const recTagRemove = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag" && r.action === "remove_object");
  assert.ok(recTagRemove);
  const tagBefore2 = { ...env.counters };
  const tagRemovePreview = parseResult(await call(server, "undo", { action: "preview", operationId: recTagRemove.operationId }));
  assert.equal(tagRemovePreview.undoable, true);
  assert.deepEqual(tagRemovePreview.counts, { targets: 1, changed: 1 });
  assert.equal(env.counters.tagWrite, tagBefore2.tagWrite);
  const logsSafe = env.logs.filter((l) => l.startsWith("[StreamableMCP] undo"));
  assert.ok(logsSafe.some((l) => l === "[StreamableMCP] undo preview verified changed=1 undoable=true"));
  for (const l of logsSafe) {
    assert.equal(l.includes("TAG00001"), false);
    assert.equal(l.includes("M13UNDO_TAG"), false);
    assert.equal(l.includes(SENTINEL), false);
  }
});

test("undo execute: settings inverse, readback, persisted executed state and repeat refusal", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: true });
  const server = await start(mod, env);
  const pv = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal", "custom.maxNotes": 77 } }));
  const ex = parseResult(await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal", "custom.maxNotes": 77 }, execute: true, expectedDigest: pv.previewDigest,
  }));
  assert.equal(ex.changed, true);
  assert.equal(env.getPref(PREFIX + "content.mode"), "minimal");
  assert.equal(env.getPref(PREFIX + "custom.maxNotes"), 77);
  const rec = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  assert.ok(rec);
  const preview = parseResult(await call(server, "undo", { action: "preview", operationId: rec.operationId }));
  assert.deepEqual(preview.counts, { targets: 2, changed: 2 });

  const setsBefore = env.targetSetCalls().length;
  const done = parseResult(await call(server, "undo", { action: "execute", operationId: rec.operationId, expectedDigest: preview.previewDigest }));
  assert.deepEqual(done, {
    success: true, readOnly: false, executed: true, mode: "executed", action: "execute", version: 1,
    operationId: rec.operationId, tool: "write_library_settings", category: "reversible", route: "undo_tool",
    changed: true, verified: true, readback: true,
    counts: { targets: 2, changed: 2, verified: 2 },
    recovery: { attempted: false, recovered: false }, warnings: [],
  });
  // Inverted to the old effective values (defaults for originally missing keys).
  assert.equal(env.getPref(PREFIX + "content.mode"), "standard");
  assert.equal(env.getPref(PREFIX + "custom.maxNotes"), 50);
  const targetSets = env.targetSetCalls().slice(setsBefore);
  assert.deepEqual(targetSets.map((c) => c.key), [PREFIX + "content.mode", PREFIX + "custom.maxNotes"]);
  assert.deepEqual(targetSets.map((c) => c.value), ["standard", 50]);
  assert.ok(targetSets.every((c) => c.global === true));

  // Original record now executed and marked with the undo call's operationId.
  const updated = (await logList(server, { operationId: rec.operationId })).records.items[0];
  assert.equal(updated.undoState, "executed");
  assert.match(updated.undoneAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(updated.undoneBy, HEX32);
  const persisted = JSON.parse(env.getPref(RECORD_KEY));
  assert.equal(persisted.find((r) => r.operationId === rec.operationId).undoState, "executed");
  const undoRec = (await logList(server, { tool: "undo" })).records.items.find((r) => r.operationId === updated.undoneBy);
  assert.ok(undoRec);
  assert.equal(undoRec.outcome, "success");
  assert.equal(undoRec.action, "execute");
  assert.equal(undoRec.mode, "execute");
  assert.equal(undoRec.category, "none");
  assert.equal(undoRec.route, "none");
  assert.equal(undoRec.undoState, "not_applicable");
  assert.equal(undoRec.changed, true);
  assert.deepEqual(undoRec.counts, { targets: 2, changed: 2, verified: 2, created: 0, updated: 0, removed: 0, trashed: 0, restored: 0, skipped: 0, failed: 0 });
  assert.deepEqual(undoRec.targets, [{ kind: "operation", key: rec.operationId }]);
  assert.ok(env.logs.includes("[StreamableMCP] undo execute verified changed=2 undoable=false"));

  // Repeat preview and execute -> undo_already_executed, zero target side effects.
  const targetSets2 = env.targetSetCalls().length;
  assertSafeError(await call(server, "undo", { action: "preview", operationId: rec.operationId }), "undo_already_executed", ["code"]);
  assertSafeError(await call(server, "undo", { action: "execute", operationId: rec.operationId, expectedDigest: preview.previewDigest }), "undo_already_executed", ["code"]);
  assert.equal(env.targetSetCalls().length, targetSets2);
  assert.equal(env.getPref(PREFIX + "content.mode"), "standard");
  assert.equal(env.getPref(PREFIX + "custom.maxNotes"), 50);
  const persistedAfter = JSON.parse(env.getPref(RECORD_KEY)).find((r) => r.operationId === rec.operationId);
  assert.equal(persistedAfter.undoneBy, updated.undoneBy);
});

test("undo execute: collection membership and tag inverses with exact native parameters", async () => {
  const mod = await loadAll();
  // add_items_to_collection -> remove; remove_items_from_collection -> add
  const env = makeEnv({ writeEnabled: true });
  const server = await start(mod, env);
  const col = env.addCollection("COL00001", { id: 10 });
  const itemA = env.addItem("ITEM0001", { id: 101 });
  const itemB = env.addItem("ITEM0002", { id: 102 });
  env.addMembership(itemB, col);
  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }));
  const recAdd = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  const addPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd.operationId }));
  const removedCalls = [];
  const origRemove = col.removeItems.bind(col);
  col.removeItems = async (ids) => { removedCalls.push([...ids]); return origRemove(ids); };
  const addUndone = parseResult(await call(server, "undo", { action: "execute", operationId: recAdd.operationId, expectedDigest: addPreview.previewDigest }));
  assert.equal(addUndone.success, true);
  assert.equal(addUndone.executed, true);
  assert.equal(addUndone.mode, "executed");
  assert.equal(addUndone.changed, true);
  assert.equal(addUndone.verified, true);
  assert.equal(addUndone.readback, true);
  assert.deepEqual(addUndone.recovery, { attempted: false, recovered: false });
  assert.deepEqual(addUndone.counts, { targets: 1, changed: 1, verified: 1 });
  assert.deepEqual(removedCalls, [[101]]);
  assert.equal(col.members.has(101), false);
  assert.equal(itemA.collectionIds.has(col.id), false);
  assert.equal(col.members.has(102), true);
  assert.equal((await logList(server, { operationId: recAdd.operationId })).records.items[0].undoState, "executed");

  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }));
  parseResult(await call(server, "remove_items_from_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002"] }));
  const recRem = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "remove_items_from_collection" && r.outcome === "success");
  assert.ok(recRem);
  const remPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recRem.operationId }));
  const addedCalls = [];
  const origAdd = col.addItems.bind(col);
  col.addItems = async (ids) => { addedCalls.push([...ids]); return origAdd(ids); };
  const remUndone = parseResult(await call(server, "undo", { action: "execute", operationId: recRem.operationId, expectedDigest: remPreview.previewDigest }));
  assert.equal(remUndone.success, true);
  assert.equal(remUndone.changed, true);
  assert.deepEqual(addedCalls, [[101, 102]]);
  assert.equal(col.members.has(101), true);
  assert.equal(col.members.has(102), true);
  assert.deepEqual(remUndone.counts, { targets: 2, changed: 2, verified: 2 });

  // write_tag add -> remove with original tag shapes; object remove -> add with exact type.
  const env2 = makeEnv({ writeEnabled: true });
  const server2 = await start(mod, env2);
  const item = env2.addItem("TAG00001", { id: 5, tags: [{ tag: "M13UNDO_TAG_OLD", type: 1 }] });
  parseResult(await call(server2, "write_tag", { action: "add", itemKey: "TAG00001", tags: [{ tag: "M13UNDO_TAG_ADD", type: 0 }, "M13UNDO_TAG_STR"] }));
  const recTagAdd = (await logList(server2, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag" && r.action === "add");
  const tagPreview = parseResult(await call(server2, "undo", { action: "preview", operationId: recTagAdd.operationId }));
  const tagSets = [];
  const origSetTags = item.setTags.bind(item);
  item.setTags = (rows) => { tagSets.push(rows.map((r) => ({ tag: r.tag, type: r.type }))); return origSetTags(rows); };
  const tagUndone = parseResult(await call(server2, "undo", { action: "execute", operationId: recTagAdd.operationId, expectedDigest: tagPreview.previewDigest }));
  assert.equal(tagUndone.success, true);
  assert.equal(tagUndone.changed, true);
  assert.equal(tagUndone.verified, true);
  assert.equal(tagUndone.readback, true);
  assert.deepEqual(tagSets, [[{ tag: "M13UNDO_TAG_OLD", type: 1 }]]);
  assert.deepEqual(item.tags, [{ tag: "M13UNDO_TAG_OLD", type: 1 }]);
  assert.equal((await logList(server2, { operationId: recTagAdd.operationId })).records.items[0].undoState, "executed");

  // Object-form remove -> add with exact type.
  item.tags.push({ tag: "M13UNDO_TAG_REMOVE", type: 1 });
  parseResult(await call(server2, "write_tag", { action: "remove", itemKey: "TAG00001", tags: [{ tag: "M13UNDO_TAG_REMOVE", type: 1 }] }));
  const recTagRemove = (await logList(server2, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag" && r.action === "remove_object" && r.undoState === "available");
  assert.ok(recTagRemove);
  const remTagPreview = parseResult(await call(server2, "undo", { action: "preview", operationId: recTagRemove.operationId }));
  tagSets.length = 0;
  const remTagUndone = parseResult(await call(server2, "undo", { action: "execute", operationId: recTagRemove.operationId, expectedDigest: remTagPreview.previewDigest }));
  assert.equal(remTagUndone.success, true);
  assert.equal(remTagUndone.changed, true);
  assert.equal(tagSets.length, 1);
  assert.deepEqual(tagSets[0].find((t) => t.tag === "M13UNDO_TAG_REMOVE"), { tag: "M13UNDO_TAG_REMOVE", type: 1 });
  assert.equal(item.tags.some((t) => t.tag === "M13UNDO_TAG_REMOVE" && t.type === 1), true);
});

test("undo: conflict, probe availability, missing context and non-executed records", async () => {
  const mod = await loadAll();
  // settings conflict after external state change
  let env = makeEnv({ writeEnabled: true });
  let server = await start(mod, env);
  const pv = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv.previewDigest }));
  const rec = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  const preview = parseResult(await call(server, "undo", { action: "preview", operationId: rec.operationId }));
  env.setPref(PREFIX + "content.mode", "complete");
  const setsBefore = env.targetSetCalls().length;
  const conflicts = [];
  for (const args of [
    { action: "preview", operationId: rec.operationId },
    { action: "execute", operationId: rec.operationId, expectedDigest: preview.previewDigest },
  ]) {
    const res = await call(server, "undo", args);
    assertSafeError(res, "undo_conflict", ["code", "currentDigest", "expectedDigest"]);
    assert.match(res.error.data.currentDigest, HEX32);
    assert.equal(res.error.data.expectedDigest, rec.afterDigest);
    assert.notEqual(res.error.data.currentDigest, rec.afterDigest);
    conflicts.push(res);
  }
  assert.equal(conflicts[0].error.data.currentDigest, conflicts[1].error.data.currentDigest);
  assert.equal(env.targetSetCalls().length, setsBefore);
  assert.equal(env.getPref(PREFIX + "content.mode"), "complete");
  assert.ok(env.logs.includes("[StreamableMCP] undo rejected: undo_conflict"));

  // membership conflict
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  let col = env.addCollection("COL00001", { id: 10 });
  let itemA = env.addItem("ITEM0001", { id: 101 });
  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }));
  const recAdd = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  const addPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd.operationId }));
  // External edit removes membership.
  col.members.delete(itemA.id); itemA.collectionIds.delete(col.id);
  const cBefore = { ...env.counters };
  const memberConflict = await call(server, "undo", { action: "execute", operationId: recAdd.operationId, expectedDigest: addPreview.previewDigest });
  assertSafeError(memberConflict, "undo_conflict", ["code", "currentDigest", "expectedDigest"]);
  assert.equal(env.counters.addItems, cBefore.addItems);
  assert.equal(env.counters.removeItems, cBefore.removeItems);

  // tag conflict
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  let tagItem = env.addItem("TAG00001", { id: 5, tags: [{ tag: "M13UNDO_TAG_OLD", type: 1 }] });
  parseResult(await call(server, "write_tag", { action: "add", itemKey: "TAG00001", tags: ["M13UNDO_TAG_ADD"] }));
  const recTag = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_tag");
  const tagPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recTag.operationId }));
  tagItem.tags.push({ tag: "M13UNDO_TAG_EXTERNAL", type: 0 });
  const tBefore = { ...env.counters };
  const tagConflict = await call(server, "undo", { action: "execute", operationId: recTag.operationId, expectedDigest: tagPreview.previewDigest });
  assertSafeError(tagConflict, "undo_conflict", ["code", "currentDigest", "expectedDigest"]);
  assert.equal(env.counters.tagWrite, tBefore.tagWrite);

  // probe failure -> undo_state_unavailable
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const pv2 = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv2.previewDigest }));
  const rec2 = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  env.prefHooks.get = (key) => (key === PREFIX + "content.mode" ? { throw: true } : null);
  assertSafeError(await call(server, "undo", { action: "preview", operationId: rec2.operationId }), "undo_state_unavailable", ["code"]);
  assertSafeError(await call(server, "undo", { action: "execute", operationId: rec2.operationId, expectedDigest: "a".repeat(32) }), "undo_state_unavailable", ["code"]);
  env.prefHooks.get = null;

  // unknown operation -> operation_not_found
  assertSafeError(await call(server, "undo", { action: "preview", operationId: "f".repeat(32) }), "operation_not_found", ["code"]);
  assertSafeError(await call(server, "undo", { action: "execute", operationId: "f".repeat(32), expectedDigest: "a".repeat(32) }), "operation_not_found", ["code"]);

  // preview / non-changed records -> operation_not_executed
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const previewOnly = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  const previewRec = (await logList(server)).records.items.find((r) => r.mode === "preview");
  assert.ok(previewRec);
  assertSafeError(await call(server, "undo", { action: "preview", operationId: previewRec.operationId }), "operation_not_executed", ["code"]);
  assertSafeError(await call(server, "undo", { action: "execute", operationId: previewRec.operationId, expectedDigest: "a".repeat(32) }), "operation_not_executed", ["code"]);
  // Changed false noop record -> operation_not_executed.
  env.setPref(PREFIX + "content.mode", "minimal");
  const noopPreview = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  const noopWrite = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: noopPreview.previewDigest }));
  assert.equal(noopWrite.changed, false);
  const noopRec = (await logList(server)).records.items.find((r) => r.tool === "write_library_settings" && r.mode === "execute" && r.changed === false);
  assert.ok(noopRec);
  assert.equal(noopRec.category, "none");
  assertSafeError(await call(server, "undo", { action: "preview", operationId: noopRec.operationId }), "operation_not_executed", ["code"]);

  // Restart simulation: persisted record is readable but in-memory context is gone.
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const pv3 = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv3.previewDigest }));
  const rec3 = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  mod.resetOperationLogStateForTests(); // new process: memory/contexts empty, persisted pref survives
  const serverRestart = new mod.StreamableMCPServer();
  const persistedList = await logList(serverRestart, { operationId: rec3.operationId });
  assert.equal(persistedList.records.total, 1);
  assert.equal(persistedList.records.items[0].undoState, "available");
  assertSafeError(await call(serverRestart, "undo", { action: "preview", operationId: rec3.operationId }), "undo_context_unavailable", ["code"]);
  assertSafeError(await call(serverRestart, "undo", { action: "execute", operationId: rec3.operationId, expectedDigest: "a".repeat(32) }), "undo_context_unavailable", ["code"]);
});

test("undo non-undo_tool routes: tool_native (5 branches/2 tools), restore and backup previews, execute refusal", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: true });
  const server = await start(mod, env);

  async function seedViaWrapper(tool, args, value) {
    let opId = null;
    const returned = await mod.runWithOperationLog(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
      async (operationId) => { opId = operationId; return jsonResponse(value); },
    );
    assert.equal(returned.result.content[0].text, JSON.stringify(value, null, 2));
    return opId;
  }

  const nativeCases = [
    ["write_metadata", { itemKey: "ITEM0001", metadataWrite: { action: "execute" } }, { success: true, executed: true, readOnly: false, mode: "protected_metadata_write", action: "metadata_write_execute", changed: true, readBackVerified: true, verified: true }, "write_metadata", "metadata_write_execute"],
    ["write_metadata", { itemKey: "ITEM0001", typeChangeWrite: { action: "execute" } }, { success: true, executed: true, readOnly: false, mode: "protected_type_change", action: "execute", changed: true, readBackVerified: true }, "write_metadata", "type_change_write_execute"],
    ["write_metadata", { itemKey: "ITEM0001", relatedWrite: { action: "execute" } }, { success: true, executed: true, readOnly: false, mode: "protected_related_write", action: "execute", changed: true, readBackVerified: true }, "write_metadata", "related_write_execute"],
    ["write_item", { manualCreate: { action: "execute" } }, { success: true, executed: true, readOnly: false, mode: "protected_manual_create", action: "manual_create_execute", created: true, readBackVerified: true }, "write_item", "manual_create_execute"],
    ["write_item", { bibliographyImport: { action: "execute" } }, { success: true, executed: true, readOnly: false, mode: "protected_bibliography_import", action: "bibliography_import_execute", summary: { verifiedCount: 2 }, items: [{ status: "verified", verified: true }] }, "write_item", "bibliography_import_execute"],
  ];
  for (const [tool, args, value, nativeTool, action] of nativeCases) {
    const opId = await seedViaWrapper(tool, args, value);
    const rec = (await logList(server, { operationId: opId })).records.items[0];
    assert.equal(rec.tool, tool);
    assert.equal(rec.action, action);
    assert.equal(rec.category, "reversible");
    assert.equal(rec.route, "tool_native");
    assert.equal(rec.undoState, "available");
    const preview = parseResult(await call(server, "undo", { action: "preview", operationId: opId }));
    assert.equal(preview.success, true);
    assert.equal(preview.readOnly, true);
    assert.equal(preview.executed, false);
    assert.equal(preview.mode, "preview");
    assert.equal(preview.action, "preview");
    assert.equal(preview.version, 1);
    assert.equal(preview.operationId, opId);
    assert.equal(preview.tool, tool);
    assert.equal(preview.category, "reversible");
    assert.equal(preview.route, "tool_native");
    assert.equal(preview.undoable, false);
    assert.equal(preview.wouldChange, false);
    assert.equal(preview.previewDigest, null);
    assert.deepEqual(preview.warnings, ["native_undo_via_tool"]);
    if (nativeTool) assert.equal(preview.nativeTool, nativeTool);
    const exec = await call(server, "undo", { action: "execute", operationId: opId, expectedDigest: "a".repeat(32) });
    assert.equal(exec.error?.code, -32603);
    assert.equal(exec.error?.data?.code, "undo_not_reversible");
    assert.equal(exec.error?.data?.category, "reversible");
    assert.equal(exec.error?.data?.route, "tool_native");
    assert.deepEqual(Object.keys(exec.error.data).sort(), ["category", "code", "route"]);
    assert.equal(JSON.stringify(exec).includes(SENTINEL), false);
    const after = (await logList(server, { operationId: opId })).records.items[0];
    assert.equal(after.undoState, "available");
  }
  // bibliographyImport with verifiedCount 0 is not classified reversible.
  const zeroOp = await seedViaWrapper("write_item", { bibliographyImport: { action: "execute" } }, { success: true, executed: true, readOnly: false, summary: { verifiedCount: 0 } });
  const zeroRec = (await logList(server, { operationId: zeroOp })).records.items[0];
  assert.equal(zeroRec.category, "none");
  assert.equal(zeroRec.route, "none");

  // trash_restorable route (real create_collection success).
  const createRes = parseResult(await call(server, "create_collection", { name: "Synthetic" }));
  assert.equal(typeof createRes.key, "string");
  const createRec = (await logList(server, { tool: "create_collection" })).records.items[0];
  assert.equal(createRec.category, "trash_restorable");
  assert.equal(createRec.route, "restore");
  assert.equal(createRec.undoState, "not_applicable");
  const restorePreview = parseResult(await call(server, "undo", { action: "preview", operationId: createRec.operationId }));
  assert.equal(restorePreview.undoable, false);
  assert.equal(restorePreview.category, "trash_restorable");
  assert.equal(restorePreview.route, "restore");
  assert.equal(restorePreview.previewDigest, null);
  assert.equal(restorePreview.wouldChange, false);
  assert.deepEqual(restorePreview.warnings, ["restore_from_trash_required"]);
  const restoreExec = await call(server, "undo", { action: "execute", operationId: createRec.operationId, expectedDigest: "a".repeat(32) });
  assert.equal(restoreExec.error?.data?.code, "undo_not_reversible");
  assert.equal(restoreExec.error?.data?.category, "trash_restorable");
  assert.equal(restoreExec.error?.data?.route, "restore");
  assert.equal((await logList(server, { operationId: createRec.operationId })).records.items[0].undoState, "not_applicable");

  // backup_only route (real update_collection rename success).
  env.addCollection("COL00001", { id: 10, name: "Old Name" });
  parseResult(await call(server, "update_collection", { collectionKey: "COL00001", name: "New Name" }));
  const backupRec = (await logList(server, { tool: "update_collection" })).records.items[0];
  assert.equal(backupRec.category, "backup_only");
  assert.equal(backupRec.route, "backup");
  assert.equal(backupRec.undoState, "not_applicable");
  const backupPreview = parseResult(await call(server, "undo", { action: "preview", operationId: backupRec.operationId }));
  assert.equal(backupPreview.undoable, false);
  assert.equal(backupPreview.category, "backup_only");
  assert.equal(backupPreview.route, "backup");
  assert.equal(backupPreview.previewDigest, null);
  assert.deepEqual(backupPreview.warnings, ["backup_only"]);
  const backupExec = await call(server, "undo", { action: "execute", operationId: backupRec.operationId, expectedDigest: "a".repeat(32) });
  assert.equal(backupExec.error?.data?.code, "undo_not_reversible");
  assert.equal(backupExec.error?.data?.category, "backup_only");
  assert.equal(backupExec.error?.data?.route, "backup");
});

test("undo failure honesty: write_failed, readback_mismatch and recovery_failed with safe data", async () => {
  const mod = await loadAll();
  // settings inverse failure -> write_failed, compensation succeeds (attempted true, recovered true)
  let env = makeEnv({ writeEnabled: true });
  let server = await start(mod, env);
  const pv = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: pv.previewDigest }));
  const rec = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "write_library_settings");
  const preview = parseResult(await call(server, "undo", { action: "preview", operationId: rec.operationId }));
  let failedOnce = false;
  env.prefHooks.set = (key, value) => {
    if (key === PREFIX + "content.mode" && value === "standard" && !failedOnce) { failedOnce = true; return { throw: true }; }
    return null;
  };
  const wf = await call(server, "undo", { action: "execute", operationId: rec.operationId, expectedDigest: preview.previewDigest });
  assertSafeError(wf, "write_failed", ["code", "recovery"]);
  assert.deepEqual(wf.error.data.recovery, { attempted: true, recovered: true });
  assert.equal(env.getPref(PREFIX + "content.mode"), "minimal");
  const recAfterFail = (await logList(server, { operationId: rec.operationId })).records.items[0];
  assert.equal(recAfterFail.undoState, "available");
  env.prefHooks.set = null;

  // collection inverse failure -> write_failed, compensation succeeds; state unchanged
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const col = env.addCollection("COL00001", { id: 10 });
  const itemA = env.addItem("ITEM0001", { id: 101 });
  const itemB = env.addItem("ITEM0002", { id: 102 });
  env.addMembership(itemB, col);
  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002"] }));
  const recAdd = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  const addPreview = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd.operationId }));
  const origRemove = col.removeItems.bind(col);
  let removeFailed = false;
  col.removeItems = async (ids) => {
    if (!removeFailed) { removeFailed = true; throw new Error(NATIVE_ERROR); }
    return origRemove(ids);
  };
  const wfAdd = await call(server, "undo", { action: "execute", operationId: recAdd.operationId, expectedDigest: addPreview.previewDigest });
  assertSafeError(wfAdd, "write_failed", ["code", "recovery"]);
  assert.deepEqual(wfAdd.error.data.recovery, { attempted: true, recovered: true });
  assert.equal(col.members.has(101), true);
  assert.equal(col.members.has(102), true);
  assert.equal((await logList(server, { operationId: recAdd.operationId })).records.items[0].undoState, "available");

  // readback mismatch -> compensation succeeds -> readback_mismatch recovery true
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const col2 = env.addCollection("COL00001", { id: 10 });
  const iA = env.addItem("ITEM0001", { id: 101 });
  const iB = env.addItem("ITEM0002", { id: 102 });
  env.addMembership(iB, col2);
  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002"] }));
  const recAdd2 = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  const addPreview2 = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd2.operationId }));
  const origRemove2 = col2.removeItems.bind(col2);
  col2.removeItems = async (ids) => {
    // Inverse removes the requested item and also an unrelated member (corruption).
    const result = await origRemove2([...ids, iB.id]);
    return result;
  };
  const rb = await call(server, "undo", { action: "execute", operationId: recAdd2.operationId, expectedDigest: addPreview2.previewDigest });
  assertSafeError(rb, "readback_mismatch", ["code", "recovery"]);
  assert.deepEqual(rb.error.data.recovery, { attempted: true, recovered: true });
  assert.equal(col2.members.has(iA.id), true);
  assert.equal(col2.members.has(iB.id), true);
  assert.equal((await logList(server, { operationId: recAdd2.operationId })).records.items[0].undoState, "available");

  // readback mismatch and compensation fails -> recovery_failed, recovered false
  env = makeEnv({ writeEnabled: true });
  server = await start(mod, env);
  const col3 = env.addCollection("COL00001", { id: 10 });
  const jA = env.addItem("ITEM0001", { id: 101 });
  const jB = env.addItem("ITEM0002", { id: 102 });
  env.addMembership(jB, col3);
  parseResult(await call(server, "add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002"] }));
  const recAdd3 = (await logList(server, { category: "reversible" })).records.items.find((r) => r.tool === "add_items_to_collection");
  const addPreview3 = parseResult(await call(server, "undo", { action: "preview", operationId: recAdd3.operationId }));
  const origRemove3 = col3.removeItems.bind(col3);
  let addCallCount = 0;
  col3.removeItems = async (ids) => origRemove3([...ids, jB.id]);
  col3.addItems = async (ids) => {
    addCallCount += 1;
    if (addCallCount >= 1) throw new Error(NATIVE_ERROR);
    return [];
  };
  const rf = await call(server, "undo", { action: "execute", operationId: recAdd3.operationId, expectedDigest: addPreview3.previewDigest });
  assertSafeError(rf, "recovery_failed", ["code", "recovery"]);
  assert.deepEqual(rf.error.data.recovery, { attempted: true, recovered: false });
  assert.equal((await logList(server, { operationId: recAdd3.operationId })).records.items[0].undoState, "available");
  const undoRecs = (await logList(server, { tool: "undo" })).records.items;
  for (const r of undoRecs) {
    assert.equal(r.category, "none");
    assert.equal(r.route, "none");
    assert.equal(r.undoState, "not_applicable");
    assert.equal(JSON.stringify(r).includes(NATIVE_ERROR), false);
  }
  const undoLines = env.logs.filter((l) => l.startsWith("[StreamableMCP] undo"));
  assert.ok(undoLines.some((l) => l === "[StreamableMCP] undo rejected: recovery_failed"));
  for (const l of undoLines) assert.equal(l.includes(NATIVE_ERROR), false);
});

test("undo static/regression: forbidden tokens absent, old tools/whitelist unchanged, no library_update", async () => {
  const mod = await loadAll();
  const opSource = readFileSync(join(SRC, "modules", "operationLog.ts"), "utf8");
  const undoSource = readFileSync(join(SRC, "modules", "undo.ts"), "utf8");
  const settingsSource = readFileSync(join(SRC, "modules", "librarySettings.ts"), "utf8");
  const serverSource = readFileSync(join(SRC, "modules", "streamableMCPServer.ts"), "utf8");
  const accessSource = readFileSync(join(SRC, "modules", "toolAccess.ts"), "utf8");
  const locatorSource = readFileSync(join(SRC, "modules", "objectLocator.ts"), "utf8");
  for (const file of ["operationLog.ts", "undo.ts"]) assert.equal(existsSync(join(SRC, "modules", file)), true, file);
  const forbidden = [
    ["Zotero", ".DB"].join(""), ["execute", "Transaction"].join(""), ["new", "Function"].join(" "),
    ["fetch", "("].join(""), ["XML", "HttpRequest"].join(""), ["Zotero", ".HTTP"].join(""),
    ["import", "FromURL"].join(""), ["download", "File"].join(""), ["eval", "("].join(""),
    ["Components", ".classes"].join(""), ["Services", ".io"].join(""), ["Services", ".prefs"].join(""),
    ["window", ".open"].join(""), ["Zotero", ".File.putContents"].join(""), "OS.File",
    "saveTx", "eraseTx", "mergeItems", ["Zotero", ".Items.merge"].join(""), "setLocation",
    "addToCollection", "setField", "addTag", "setTags", "setNote", "deleted =", ".deleted=",
    "library_update",
  ];
  for (const [name, source] of [["operationLog.ts", opSource], ["undo.ts", undoSource]]) {
    for (const token of forbidden) assert.equal(source.includes(token), false, name + " contains " + token);
    assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(source), false, name + " sql keyword");
    assert.equal(source.includes("node:"), false, name + " node import");
    assert.equal(/\brequire\s*\(/.test(source), false, name + " require");
  }
  assert.equal(/Zotero\.Prefs/.test(undoSource), false, "undo has no direct preference access");
  for (const match of opSource.matchAll(/Zotero\.Prefs\.(\w+)/g)) {
    assert.ok(match[1] === "get" || match[1] === "set", "operationLog Prefs op " + match[1]);
  }
  assert.equal(opSource.includes(".operationLog.records.v1"), true);
  assert.equal(settingsSource.includes("operationLog"), false, "record key must not be in librarySettings whitelist");
  assert.equal(/name:\s*['"]library_update['"]/.test(serverSource + accessSource), false);
  assert.equal(/library_update\s*:/.test(accessSource), false);
  assert.ok(/tool\.name === "operation_log"/.test(locatorSource) && /tool\.name === "undo"/.test(locatorSource));
  assert.ok(/name === "operation_log"/.test(locatorSource) && /name === "undo"/.test(locatorSource));
  assert.ok(serverSource.includes("if (name === 'operation_log')") || serverSource.includes('if (name === "operation_log")'));
  assert.ok(serverSource.includes("if (name === 'undo')") || serverSource.includes('if (name === "undo")'));

  // Old read/write tool names and relative order unchanged; new tools appended.
  const defs = mod.StreamableMCPServer.prototype.getToolDefinitions();
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  assert.deepEqual(ALL_TOOLS.slice(0, 38), ALL_TOOLS_OLD);
  const LATER_TOOLS = new Set(["operation_log", "undo", "review_coverage", "record_paper_decisions", "audit_library", "batch_task", "batch_task_control", ...NEW_READS, "papervault_export"]);
  assert.deepEqual(defs.filter((t) => !LATER_TOOLS.has(t.name)).map((t) => t.name), ALL_TOOLS_OLD);

  // Old whitelist/forbidden behaviour unchanged (mock, write enabled).
  const env = makeEnv({ writeEnabled: true });
  mod.resetOperationLogStateForTests();
  const server = new mod.StreamableMCPServer();
  const forbiddenPref = await call(server, "write_library_settings", { action: "set", changes: { "sync.autoSync": true, "operationLog.records.v1": "[]" } });
  assert.equal(forbiddenPref.error?.code, -32603);
  assert.equal(forbiddenPref.error?.data?.code, "forbidden_preference");
  assert.equal(env.targetSetCalls().length, 0);
  const ls = parseResult(await call(server, "library_settings", {}));
  assert.equal(ls.preferences.count, 14);
  assert.deepEqual(ls.preferences.items.map((i) => i.key), [
    "content.mode", "ui.includeMetadata", "text.preserveFormatting", "text.preserveHeadings",
    "text.preserveLists", "text.preserveEmphasis", "custom.maxContentLength", "custom.maxAttachments",
    "custom.maxNotes", "custom.keywordCount", "custom.smartTruncateLength", "custom.searchItemLimit",
    "custom.maxAnnotationsPerRequest", "custom.enableCompression",
  ]);
  assert.equal(JSON.stringify(ls).includes("operationLog"), false);

  // Old read tool output unchanged in mock; old hidden write gate unchanged.
  env.setPref(PREF_KEY, false);
  env.prefStorage.delete(RECORD_KEY);
  mod.resetOperationLogStateForTests();
  const server2 = new mod.StreamableMCPServer();
  const libs = parseResult(await call(server2, "get_libraries", {}));
  assert.ok(Array.isArray(libs));
  const gated = await call(server2, "write_tag", { action: "add", itemKey: "TAG00001", tags: ["x"] });
  assert.equal(gated.error?.code, -32603);
  assert.equal(gated.error?.message, "Error executing write_tag: " + DISABLED_MESSAGE);
  const opLog = parseResult(await call(server2, "operation_log", {}));
  assert.equal(opLog.records.total, 0);
  // The new distribution code does not use Node APIs.
  const bundled = await build({
    entryPoints: [join(SRC, "modules", "streamableMCPServer.ts")],
    bundle: true, write: false, format: "esm", platform: "browser",
  });
  assert.ok(bundled.outputFiles[0].contents.length > 0);
});
