// Synthetic tests for operation_log and the write-operation logging bypass.
// Runs entirely on in-memory mock Zotero objects; no live Zotero, profile,
// database, file system library data or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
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
const WHITELIST = [
  "content.mode", "ui.includeMetadata", "text.preserveFormatting",
  "text.preserveHeadings", "text.preserveLists", "text.preserveEmphasis",
  "custom.maxContentLength", "custom.maxAttachments", "custom.maxNotes",
  "custom.keywordCount", "custom.smartTruncateLength", "custom.searchItemLimit",
  "custom.maxAnnotationsPerRequest", "custom.enableCompression",
];
const HEX32 = /^[0-9a-f]{32}$/;
const ACTION = /^[a-z_]{1,32}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RECORD_KEYS = [
  "version", "operationId", "sequence", "tool", "action", "mode", "outcome",
  "stableCode", "category", "route", "undoState", "preview", "changed",
  "counts", "targets", "readback", "failures", "beforeDigest", "afterDigest",
  "createdAt", "undoneAt", "undoneBy",
].sort();
const COUNT_KEYS = [
  "targets", "changed", "created", "updated", "removed", "trashed",
  "restored", "skipped", "failed", "verified",
].sort();
const SENTINELS = [
  "M13LOG_SENTINEL_TITLE_91", "M13LOG_SENTINEL_TAG_92",
  "M13LOG_SENTINEL_NOTE_93", "M13LOG_SENTINEL_COMMENT_94",
  "M13LOG_SENTINEL_PREF_95", "M13LOG_SENTINEL_PATH_96",
  "M13LOG_SENTINEL_URL_97", "M13LOG_NATIVE_SECRET_98",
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
        sourcefile: "m13-operation-log-entry.ts",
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

function makePrefs(initial = {}) {
  const storage = new Map(Object.entries(initial));
  const calls = [];
  const hooks = { get: null, set: null, clear: null };
  const prefs = {
    get(key, global) {
      calls.push({ op: "get", key, global });
      if (hooks.get) {
        const result = hooks.get(key, global, storage);
        if (result && result.throw) throw new Error(SENTINELS[7]);
        if (result && Object.prototype.hasOwnProperty.call(result, "override")) return result.override;
      }
      return storage.get(key);
    },
    set(key, value, global) {
      calls.push({ op: "set", key, value, global });
      if (hooks.set) {
        const result = hooks.set(key, value, global, storage);
        if (result && result.throw) throw new Error(SENTINELS[7]);
      }
      storage.set(key, value);
    },
    clear(key, global) {
      calls.push({ op: "clear", key, global });
      if (hooks.clear) {
        const result = hooks.clear(key, global, storage);
        if (result && result.throw) throw new Error(SENTINELS[7]);
      }
      storage.delete(key);
    },
  };
  return { prefs, storage, calls, hooks };
}

function makeEnv(options = {}) {
  const logs = [];
  const prefMock = makePrefs(options.prefs || {});
  if (options.writeEnabled) prefMock.storage.set(PREF_KEY, true);
  if (options.writeEnabled === false) prefMock.storage.set(PREF_KEY, false);
  const counters = { collectionGet: 0, itemGet: 0, itemGetAsync: 0, tagRead: 0, saveTx: 0, addItems: 0, removeItems: 0 };
  const collectionsByKey = new Map();
  const collectionsById = new Map();
  const itemsByKey = new Map();
  const itemsById = new Map();
  let nextItemId = 100;
  let nextCollectionId = 200;

  class MockCollection {
    constructor() {
      this.id = nextCollectionId++;
      this.key = "NEWC" + String(this.id).padStart(4, "0");
      this.libraryID = 1;
      this.name = "";
      this.parentKey = false;
      this.deleted = false;
      this.members = new Set();
      this.contains = new Map();
      collectionsByKey.set(this.key, this);
      collectionsById.set(this.id, this);
    }
    async saveTx() { counters.saveTx += 1; }
    hasItem(item) { return this.members.has(item.id); }
    async addItems(ids) { counters.addItems += 1; for (const id of ids) { this.members.add(id); const it = itemsById.get(id); if (it) it.collectionIds.add(this.id); } }
    async removeItems(ids) { counters.removeItems += 1; for (const id of ids) { this.members.delete(id); const it = itemsById.get(id); if (it) it.collectionIds.delete(this.id); } }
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
    setTags(rows) { this.tags = rows.map((t) => ({ tag: String(t.tag), type: t.type === 1 ? 1 : 0 })); }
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
  function addCollectionMembership(item, collection) {
    collection.members.add(item.id);
    item.collectionIds.add(collection.id);
  }

  const zotero = {
    debug() {}, log() {}, logError() {},
    Prefs: prefMock.prefs,
    Libraries: {
      userLibraryID: 1,
      get(libraryID) { return libraryID === 1 ? { libraryID: 1, editable: true, filesEditable: true } : undefined; },
      hasTrash() { return true; },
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
    CollectionsMap: { byKey: collectionsByKey, byId: collectionsById },
    ItemsMap: { byKey: itemsByKey, byId: itemsById },
  };
  const env = {
    logs, ...prefMock, counters, zotero,
    addCollection, addItem, addCollectionMembership,
    getCalls: () => prefMock.calls.filter((c) => c.op === "get"),
    setCalls: () => prefMock.calls.filter((c) => c.op === "set"),
    clearCalls: () => prefMock.calls.filter((c) => c.op === "clear"),
    setPref: (key, value) => { prefMock.storage.set(key, value); },
  };
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    logError: (...args) => logs.push(args.map(String).join(" ")),
    debug() {},
  };
  globalThis.Zotero = zotero;
  return env;
}

async function makeServer(mod, env) {
  mod.resetOperationLogStateForTests();
  return new mod.StreamableMCPServer();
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
function validateRecordShape(record) {
  assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS);
  assert.equal(record.version, 1);
  assert.match(record.operationId, HEX32);
  assert.ok(Number.isSafeInteger(record.sequence) && record.sequence >= 1);
  assert.ok(WRITE_TOOLS.includes(record.tool));
  assert.ok(record.action === null || ACTION.test(record.action), String(record.action));
  assert.ok(["preview", "execute"].includes(record.mode));
  assert.ok(["success", "rejected", "failed"].includes(record.outcome));
  assert.ok(record.stableCode === null || CODE.test(record.stableCode));
  assert.ok(["reversible", "trash_restorable", "backup_only", "none"].includes(record.category));
  assert.ok(["undo_tool", "tool_native", "restore", "backup", "none"].includes(record.route));
  assert.ok(["available", "executed", "not_applicable"].includes(record.undoState));
  assert.deepEqual(Object.keys(record.preview).sort(), ["digest", "matched", "performed", "wouldChange"]);
  assert.equal(typeof record.preview.performed, "boolean");
  assert.ok(record.preview.digest === null || HEX32.test(record.preview.digest));
  assert.ok(record.preview.matched === null || typeof record.preview.matched === "boolean");
  assert.ok(record.preview.wouldChange === null || typeof record.preview.wouldChange === "boolean");
  assert.ok(record.changed === null || typeof record.changed === "boolean");
  assert.deepEqual(Object.keys(record.counts).sort(), COUNT_KEYS);
  for (const key of COUNT_KEYS) {
    assert.ok(Number.isInteger(record.counts[key]) && record.counts[key] >= 0 && record.counts[key] <= 1000000, key);
  }
  assert.ok(Array.isArray(record.targets) && record.targets.length <= 50);
  for (const t of record.targets) {
    assert.ok(["item", "collection", "savedSearch", "annotation", "attachment", "note", "preference", "relation", "operation", "other"].includes(t.kind));
    assert.ok(Object.keys(t).every((k) => ["kind", "key", "id"].includes(k)));
    if (t.key !== undefined) {
      assert.ok(/^[A-Za-z0-9]{8}$/.test(t.key) || WHITELIST.includes(t.key) || HEX32.test(t.key), t.key);
    }
    if (t.id !== undefined) assert.ok(Number.isSafeInteger(t.id) && t.id > 0);
  }
  assert.deepEqual(Object.keys(record.readback).sort(), ["itemCount", "items", "verified", "verifiedCount"]);
  assert.ok(record.readback.verified === null || typeof record.readback.verified === "boolean");
  assert.ok(Array.isArray(record.readback.items) && record.readback.items.length <= 50);
  for (const item of record.readback.items) {
    assert.deepEqual(Object.keys(item).sort(), ["code", "index", "verified"]);
    assert.ok(Number.isInteger(item.index) && item.index >= 0);
    assert.equal(typeof item.verified, "boolean");
    assert.ok(item.code === null || CODE.test(item.code));
  }
  assert.ok(Array.isArray(record.failures) && record.failures.length <= 20);
  for (const failure of record.failures) {
    assert.deepEqual(Object.keys(failure).sort(), ["code", "count"]);
    assert.match(failure.code, CODE);
    assert.ok(Number.isInteger(failure.count) && failure.count >= 1);
  }
  assert.ok(record.beforeDigest === null || HEX32.test(record.beforeDigest));
  assert.ok(record.afterDigest === null || HEX32.test(record.afterDigest));
  assert.match(record.createdAt, ISO);
  assert.ok(record.undoneAt === null || ISO.test(record.undoneAt));
  assert.ok(record.undoneBy === null || HEX32.test(record.undoneBy));
}

test("operation_log: registry, visibility, strict schema and disabled gating", async () => {
  const mod = await loadAll();
  assert.equal(mod.OPERATION_LOG_PREF_KEY, RECORD_KEY);
  assert.deepEqual(Object.keys(mod.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(Object.keys(mod.TOOL_ACCESS).length, 51);
  assert.equal(ALL_TOOLS.filter((n) => mod.TOOL_ACCESS[n] === "read").length, 30);
  assert.equal(ALL_TOOLS.filter((n) => mod.TOOL_ACCESS[n] === "write").length, 21);
  assert.equal(mod.TOOL_ACCESS.operation_log, "read");
  assert.equal(mod.TOOL_ACCESS.undo, "write");
  assert.equal(mod.TOOL_ACCESS.review_coverage, "read");
  assert.equal(mod.TOOL_ACCESS.record_paper_decisions, "write");
  assert.equal("library_update" in mod.TOOL_ACCESS, false);
  const env = makeEnv({ writeEnabled: false });
  mod.resetOperationLogStateForTests();
  assert.deepEqual(mod.getVisibleToolNames(), READ_TOOLS);
  env.setPref(PREF_KEY, true);
  assert.deepEqual(mod.getVisibleToolNames(), ALL_TOOLS);
  env.setPref(PREF_KEY, false);

  const defs = mod.StreamableMCPServer.prototype.getToolDefinitions();
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  assert.equal(defs.length, 51);
  const opDef = defs.find((t) => t.name === "operation_log");
  const undoDef = defs.find((t) => t.name === "undo");
  assert.ok(opDef && undoDef);
  assert.equal(opDef.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(opDef.inputSchema.properties).sort(), ["action", "category", "limit", "offset", "operationId", "outcome", "tool"].sort());
  assert.equal(undoDef.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(undoDef.inputSchema.properties).sort(), ["action", "expectedDigest", "operationId"]);
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validateOp = ajv.compile(opDef.inputSchema);
  const validateUndo = ajv.compile(undoDef.inputSchema);
  assert.equal(validateOp({}), true);
  assert.equal(validateOp({ action: "capabilities" }), true);
  assert.equal(validateOp({ action: "capabilities", limit: 1 }), false);
  assert.equal(validateOp({ operationId: "a".repeat(32), tool: "undo" }), false);
  assert.equal(validateOp({ limit: 0 }), false);
  assert.equal(validateOp({ limit: 51 }), false);
  assert.equal(validateUndo({ action: "preview", operationId: "a".repeat(32) }), true);
  assert.equal(validateUndo({ action: "preview", operationId: "a".repeat(32), expectedDigest: "a".repeat(32) }), false);
  assert.equal(validateUndo({ action: "execute", operationId: "a".repeat(32) }), false);
  assert.equal(validateUndo({ action: "execute", operationId: "a".repeat(32), expectedDigest: "a".repeat(32) }), true);

  // Disabled: read-only operation_log works without writing preferences; undo
  // is gated before parsing/access for valid and malformed arguments.
  const server = await makeServer(mod, env);
  const list = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), READ_TOOLS);
  assert.equal(list.result.tools.some((t) => t.name === "undo"), false);
  assert.equal(list.result.tools.some((t) => t.name === "library_update"), false);
  env.calls.length = 0;
  const status = await server.processRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "operation_log", arguments: {} } });
  const data = parseResult(status);
  assert.equal(data.success, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.mode, "operation_log");
  assert.equal(data.version, 1);
  assert.equal(data.action, "list");
  assert.deepEqual(data.records, { total: 0, returned: 0, offset: 0, limit: 20, hasMore: false, items: [] });
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.ok(env.getCalls().every((c) => c.key === RECORD_KEY && c.global === true));
  assert.equal(env.counters.collectionGet + env.counters.itemGet + env.counters.tagRead, 0);

  const sentinel = SENTINELS[0];
  const undoArgs = [
    {}, { action: "execute", operationId: "0".repeat(32) },
    { action: "execute", operationId: "0".repeat(32), expectedDigest: "0".repeat(32) },
    { action: "preview", operationId: "0".repeat(32) },
    { action: "bogus", operationId: sentinel, extra: sentinel },
    [sentinel], sentinel, null, 7, true,
  ];
  env.calls.length = 0;
  for (const args of undoArgs) {
    const res = await call(server, "undo", args);
    assert.equal(res.error?.code, -32603);
    assert.equal(res.error?.message, "Error executing undo: " + DISABLED_MESSAGE);
    assert.equal(res.result, undefined);
    assert.equal(JSON.stringify(res).includes(sentinel), false);
  }
  assert.ok(env.getCalls().every((c) => c.key === PREF_KEY));
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.equal(env.counters.collectionGet + env.counters.itemGet + env.counters.itemGetAsync + env.counters.tagRead, 0);
  const after = parseResult(await call(server, "operation_log", {}));
  assert.equal(after.records.total, 0);
});

test("operation_log: strict input, filters, pagination, capabilities and stable codes", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: true });
  const server = await makeServer(mod, env);
  const sentinel = SENTINELS[0];
  const preview1 = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }));
  assert.equal(preview1.mode, "preview");
  const preview2 = parseResult(await call(server, "write_library_settings", { action: "set", changes: { "custom.maxNotes": 77 } }));
  assert.equal(preview2.mode, "preview");
  const executed = parseResult(await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: preview1.previewDigest,
  }));
  assert.equal(executed.changed, true);
  assert.equal(executed.verified, true);

  const all = parseResult(await call(server, "operation_log", {}));
  assert.equal(all.action, "list");
  assert.equal(all.records.total, 3);
  assert.equal(all.records.returned, 3);
  assert.equal(all.records.offset, 0);
  assert.equal(all.records.limit, 20);
  assert.equal(all.records.hasMore, false);
  assert.deepEqual(all.records.items.map((r) => r.sequence), [3, 2, 1]);
  for (const r of all.records.items) {
    validateRecordShape(r);
    assert.equal(r.tool, "write_library_settings");
    assert.equal(r.action, "set");
    assert.equal(r.outcome, "success");
    const expectedPref = r.sequence === 2 ? "custom.maxNotes" : "content.mode";
    assert.deepEqual(r.targets, [{ kind: "preference", key: expectedPref }]);
    assert.equal(r.undoState, r.sequence === 3 ? "available" : "not_applicable");
  }
  const rec1 = all.records.items[2];
  const rec2 = all.records.items[1];
  const rec3 = all.records.items[0];
  assert.equal(rec1.mode, "preview");
  assert.equal(rec1.category, "none");
  assert.equal(rec1.route, "none");
  assert.equal(rec1.preview.performed, true);
  assert.equal(rec1.preview.digest, preview1.previewDigest);
  assert.equal(rec1.preview.wouldChange, true);
  assert.match(rec1.beforeDigest, HEX32);
  assert.equal(rec1.beforeDigest, rec1.afterDigest);
  assert.equal(rec2.category, "none");
  assert.deepEqual(rec2.targets, [{ kind: "preference", key: "custom.maxNotes" }]);
  assert.equal(rec3.mode, "execute");
  assert.equal(rec3.category, "reversible");
  assert.equal(rec3.route, "undo_tool");
  assert.equal(rec3.undoState, "available");
  assert.equal(rec3.changed, true);
  assert.equal(rec3.counts.changed, 1);
  assert.match(rec3.beforeDigest, HEX32);
  assert.match(rec3.afterDigest, HEX32);
  assert.notEqual(rec3.beforeDigest, rec3.afterDigest);
  assert.equal(rec3.preview.matched, true);
  assert.equal(rec3.preview.digest, preview1.previewDigest);
  const allRecordText = JSON.stringify(all);
  for (const s of [...SENTINELS, "minimal", "standard"]) assert.equal(allRecordText.includes(s), false, s);
  assert.equal(allRecordText.includes("operationLog.records.v1"), false);

  // Filters and pagination.
  const byTool = parseResult(await call(server, "operation_log", { tool: "write_library_settings" }));
  assert.equal(byTool.records.total, 3);
  const byUndo = parseResult(await call(server, "operation_log", { tool: "undo" }));
  assert.equal(byUndo.records.total, 0);
  const byCategory = parseResult(await call(server, "operation_log", { category: "reversible" }));
  assert.equal(byCategory.records.total, 1);
  assert.equal(byCategory.records.items[0].sequence, 3);
  const byOutcome = parseResult(await call(server, "operation_log", { outcome: "success" }));
  assert.equal(byOutcome.records.total, 3);
  const page = parseResult(await call(server, "operation_log", { limit: 1, offset: 1 }));
  assert.equal(page.records.total, 3);
  assert.equal(page.records.returned, 1);
  assert.equal(page.records.items[0].sequence, 2);
  assert.equal(page.records.hasMore, true);
  const byId = parseResult(await call(server, "operation_log", { operationId: rec1.operationId }));
  assert.equal(byId.records.total, 1);
  assert.equal(byId.records.returned, 1);
  assert.equal(byId.records.items[0].operationId, rec1.operationId);
  const missing = await call(server, "operation_log", { operationId: "f".repeat(32) });
  assert.equal(missing.error?.code, -32603);
  assert.equal(missing.error?.data?.code, "operation_not_found");
  assert.ok(String(missing.error?.message).startsWith("Error executing operation_log: operation_not_found: "));

  // Capabilities table matches the fixed contract counts and rows.
  const cap = parseResult(await call(server, "operation_log", { action: "capabilities" }));
  assert.equal(cap.success, true);
  assert.equal(cap.readOnly, true);
  assert.equal(cap.executed, false);
  assert.equal(cap.mode, "operation_log");
  assert.equal(cap.version, 1);
  assert.equal(cap.action, "capabilities");
  const cats = cap.categories;
  assert.equal(cats.reversible.length, 10);
  assert.equal(cats.trash_restorable.length, 15);
  assert.equal(cats.backup_only.length, 28);
  assert.equal(cats.undo_tool_routes.length, 5);
  for (const [name, rows] of Object.entries({ reversible: cats.reversible, trash_restorable: cats.trash_restorable, backup_only: cats.backup_only })) {
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ["branch", "category", "route", "tool"]);
      assert.equal(row.category, name);
      assert.ok(WRITE_TOOLS.includes(row.tool));
      assert.match(row.branch, /^[a-z_]{1,32}$/);
      assert.ok(["undo_tool", "tool_native", "restore", "backup"].includes(row.route));
    }
  }
  for (const row of cats.undo_tool_routes) {
    assert.deepEqual(Object.keys(row).sort(), ["branch", "tool"]);
    assert.ok(WRITE_TOOLS.includes(row.tool));
    assert.match(row.branch, /^[a-z_]{1,32}$/);
  }
  assert.deepEqual(new Set(cats.undo_tool_routes.map((r) => r.tool)), new Set(["write_library_settings", "add_items_to_collection", "remove_items_from_collection", "write_tag"]));
  const hasRow = (rows, tool, branch, route) => rows.some((r) => r.tool === tool && r.branch === branch && r.route === route);
  assert.equal(hasRow(cats.reversible, "write_library_settings", "set", "undo_tool"), true);
  assert.equal(hasRow(cats.reversible, "write_tag", "remove_object", "undo_tool"), true);
  assert.equal(hasRow(cats.reversible, "write_metadata", "metadata_write_execute", "tool_native"), true);
  assert.equal(hasRow(cats.reversible, "write_item", "manual_create_execute", "tool_native"), true);
  assert.equal(hasRow(cats.reversible, "write_item", "bibliography_import_execute", "tool_native"), true);
  assert.equal(hasRow(cats.trash_restorable, "write_item", "attachment_ops_import_file", "restore"), true);
  assert.equal(hasRow(cats.backup_only, "write_item", "attachment_ops_rename", "backup"), true);
  assert.equal(hasRow(cats.trash_restorable, "library_delete", "trash", "restore"), true);
  assert.equal(hasRow(cats.backup_only, "library_delete", "merge", "backup"), true);
  assert.equal(hasRow(cats.backup_only, "record_paper_decisions", "record", "backup"), true);
  assert.equal(hasRow(cats.backup_only, "batch_task_control", "task_control", "backup"), true);
  assert.equal(hasRow(cats.backup_only, "papervault_export", "export", "backup"), true);
  assert.equal(hasRow(cats.backup_only, "papervault_export", "resume", "backup"), true);
  assert.equal(cats.reversible.some((r) => r.tool === "write_item" && r.branch === "attachment_ops_find_pdf"), false);
  assert.equal(cats.reversible.some((r) => r.tool === "reader_open"), false);
  assert.ok(Array.isArray(cap.notes) && cap.notes.length > 0 && cap.notes.every((n) => typeof n === "string" && /^[a-z0-9_]{1,64}$/.test(n)));
  assert.equal(JSON.stringify(cap).includes("operationLog.records.v1"), false);

  // Invalid inputs -> stable invalid_request without echo.
  const invalid = [
    null, [], sentinel, 5, true,
    { extra: sentinel },
    { action: "bogus" }, { action: sentinel },
    { action: "capabilities", operationId: "a".repeat(32) },
    { action: "capabilities", limit: 1 }, { action: "capabilities", offset: 0 },
    { action: "capabilities", tool: "undo" }, { action: "capabilities", category: "none" },
    { action: "capabilities", outcome: "success" }, { action: "capabilities", extra: sentinel },
    { operationId: "abc" }, { operationId: "A".repeat(32) }, { operationId: "a".repeat(31) }, { operationId: sentinel },
    { operationId: "a".repeat(32), limit: 1 }, { operationId: "a".repeat(32), offset: 0 },
    { operationId: "a".repeat(32), tool: "undo" }, { operationId: "a".repeat(32), category: "none" },
    { operationId: "a".repeat(32), outcome: "success" },
    { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: "10" }, { limit: null },
    { offset: -1 }, { offset: 10001 }, { offset: 0.5 }, { offset: "0" },
    { tool: "get_tags" }, { tool: "library_update" }, { tool: sentinel }, { tool: 5 },
    { category: "other" }, { category: sentinel },
    { outcome: "other" }, { outcome: sentinel },
  ];
  for (const args of invalid) {
    const res = await call(server, "operation_log", args);
    assert.equal(res.error?.code, -32603, JSON.stringify(args));
    assert.equal(res.error?.data?.code, "invalid_request", JSON.stringify(args));
    assert.ok(String(res.error?.message).startsWith("Error executing operation_log: invalid_request: "), JSON.stringify(args));
    assert.equal(JSON.stringify(res).includes(sentinel), false, JSON.stringify(args));
  }
  const opLines = env.logs.filter((line) => line.startsWith("[StreamableMCP] operation_log"));
  assert.ok(opLines.some((line) => line === "[StreamableMCP] operation_log list verified count=3"));
  assert.ok(opLines.some((line) => line === "[StreamableMCP] operation_log rejected: invalid_request"));
  assert.ok(opLines.every((line) => !line.includes(sentinel) && !line.includes("operationId") && !line.includes("content.mode")));
});

test("write bypass: all 21 write tools recorded, classification table matches contract, responses unchanged", async () => {
  const mod = await loadAll();
  // Exhaustive pure classification table from the contract.
  const classify = (tool, request, data, outcome = "success", mode = "execute", changed = true) =>
    mod.classifyOperation({ tool, request, data, outcome, mode, changed });
  const eqRow = (tool, request, data, category, route, extra = {}) => {
    const row = classify(tool, request, data, extra.outcome, extra.mode, extra.changed);
    assert.equal(row.category, category, tool + " category");
    assert.equal(row.route, route, tool + " route");
    assert.match(row.action, ACTION, tool + " action");
    return row;
  };
  eqRow("create_collection", {}, {}, "trash_restorable", "restore");
  eqRow("update_collection", { collectionKey: "COL00001", name: "x" }, {}, "backup_only", "backup");
  eqRow("update_collection", { collectionKey: "COL00001", deleted: false }, { restored: true }, "none", "none");
  eqRow("delete_collection", { collectionKey: "COL00001" }, {}, "trash_restorable", "restore");
  eqRow("delete_collection", { collectionKey: "COL00001", permanent: true }, { mode: "permanent" }, "backup_only", "backup");
  eqRow("add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }, {}, "reversible", "undo_tool");
  eqRow("remove_items_from_collection", { collectionKey: "COL00001", itemKeys: ["ITEM0001"] }, {}, "reversible", "undo_tool");
  eqRow("write_note", { action: "create" }, {}, "trash_restorable", "restore");
  eqRow("write_note", { action: "update" }, {}, "backup_only", "backup");
  eqRow("write_note", { action: "append" }, {}, "backup_only", "backup");
  eqRow("write_tag", { action: "add", tags: ["x"] }, {}, "reversible", "undo_tool");
  eqRow("write_tag", { action: "remove", tags: [{ tag: "x", type: 0 }] }, {}, "reversible", "undo_tool");
  eqRow("write_tag", { action: "remove", tags: [{ tag: "x", type: 0 }, "y"] }, {}, "backup_only", "backup");
  eqRow("write_tag", { action: "set", tags: [{ tag: "x", type: 0 }] }, {}, "backup_only", "backup");
  eqRow("write_metadata", { itemKey: "ITEM0001", fields: { title: "x" } }, {}, "backup_only", "backup");
  eqRow("write_metadata", { metadataWrite: { action: "execute" } }, {}, "reversible", "tool_native");
  eqRow("write_metadata", { typeChangeWrite: { action: "execute" } }, {}, "reversible", "tool_native");
  eqRow("write_metadata", { relatedWrite: { action: "execute" } }, {}, "reversible", "tool_native");
  eqRow("write_metadata", { metadataWrite: { action: "prepare" } }, {}, "none", "none", { mode: "preview" });
  eqRow("write_item", { manualCreate: { action: "execute" } }, {}, "reversible", "tool_native");
  eqRow("write_item", { bibliographyImport: { action: "execute" } }, { summary: { verifiedCount: 1 } }, "reversible", "tool_native");
  eqRow("write_item", { bibliographyImport: { action: "execute" } }, { summary: { verifiedCount: 0 } }, "none", "none");
  for (const action of ["importFile", "linkFile", "linkUrl", "importSnapshot", "trash"]) {
    eqRow("write_item", { attachmentOps: { action } }, {}, "trash_restorable", "restore");
  }
  for (const action of ["rename", "relocate", "reparent", "detach"]) {
    eqRow("write_item", { attachmentOps: { action } }, {}, "backup_only", "backup");
  }
  eqRow("write_item", { attachmentOps: { action: "findPdf" } }, {}, "none", "none");
  eqRow("write_item", { action: "create" }, {}, "trash_restorable", "restore");
  eqRow("write_item", { action: "import" }, {}, "trash_restorable", "restore");
  eqRow("write_item", { action: "reparent" }, {}, "backup_only", "backup");
  eqRow("write_saved_search", { action: "create" }, {}, "trash_restorable", "restore");
  eqRow("write_saved_search", { action: "delete" }, {}, "trash_restorable", "restore");
  eqRow("write_saved_search", { action: "update" }, {}, "backup_only", "backup");
  eqRow("write_saved_search", { action: "restore" }, {}, "none", "none");
  for (const action of ["rename", "merge", "delete", "color", "sort"]) {
    eqRow("write_library_tag", { action }, {}, "backup_only", "backup");
  }
  eqRow("note_write", { action: "create" }, {}, "trash_restorable", "restore");
  eqRow("note_write", { action: "update" }, {}, "backup_only", "backup");
  eqRow("note_write", { action: "append" }, {}, "backup_only", "backup");
  eqRow("note_write_batch", { items: [{ action: "create" }, { action: "create" }] }, {}, "trash_restorable", "restore");
  eqRow("note_write_batch", { items: [{ action: "update" }, { action: "append" }] }, {}, "backup_only", "backup");
  eqRow("note_write_batch", { items: [{ action: "create" }, { action: "update" }] }, {}, "backup_only", "backup");
  eqRow("note_write_batch", { items: [] }, {}, "none", "none");
  eqRow("annotate_pdf", { action: "update" }, {}, "backup_only", "backup");
  eqRow("reader_open", { attachmentKey: "ITEM0001" }, {}, "none", "none");
  eqRow("library_delete", { action: "trash" }, {}, "trash_restorable", "restore");
  eqRow("library_delete", { action: "restore" }, {}, "none", "none");
  eqRow("library_delete", { action: "merge" }, {}, "backup_only", "backup");
  eqRow("write_library_settings", { action: "set" }, { changed: true }, "reversible", "undo_tool");
  eqRow("write_library_settings", { action: "set" }, { changed: false }, "none", "none", { changed: false });
  eqRow("write_library_settings", { action: "set" }, {}, "none", "none", { mode: "preview", changed: null });
  eqRow("undo", { action: "execute" }, { changed: true }, "none", "none");
  eqRow("undo", { action: "preview" }, {}, "none", "none", { mode: "preview", changed: null });
  eqRow("record_paper_decisions", { scope: "s1", decisions: [{ itemKey: "ITEM0001", decision: "checked" }] }, { changed: true }, "backup_only", "backup");
  eqRow("record_paper_decisions", { scope: "s1", decisions: [{ itemKey: "ITEM0001", decision: "checked" }] }, { mode: "preview", wouldChange: true }, "none", "none", { mode: "preview", changed: null });
  eqRow("record_paper_decisions", { scope: "s1", decisions: [{ itemKey: "ITEM0001", decision: "checked" }] }, { changed: false }, "none", "none", { changed: false });
  eqRow("record_paper_decisions", { scope: "s1", decisions: [{ itemKey: "ITEM0001", decision: "checked" }] }, {}, "none", "none", { outcome: "rejected" });
  eqRow("papervault_export", { action: "execute" }, {}, "backup_only", "backup");
  eqRow("papervault_export", { action: "resume" }, {}, "backup_only", "backup");
  eqRow("papervault_export", { action: "execute" }, {}, "none", "none", { mode: "preview", changed: null });
  eqRow("create_collection", {}, {}, "none", "none", { mode: "preview", changed: null });
  eqRow("create_collection", {}, {}, "none", "none", { outcome: "rejected" });
  eqRow("create_collection", {}, {}, "none", "none", { changed: false });
  eqRow("write_tag", { action: "add", tags: ["x"] }, {}, "none", "none", { outcome: "failed" });

  // Wrapper returns the exact same response object while recording.
  const env = makeEnv({ writeEnabled: true });
  let server = await makeServer(mod, env);
  const originalResponse = jsonResponse({ success: true, message: "forced", secret: SENTINELS[0] });
  let passedId = null;
  const returned = await mod.runWithOperationLog(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_collection", arguments: { name: SENTINELS[0] } } },
    async (operationId) => { passedId = operationId; return originalResponse; },
  );
  assert.equal(returned, originalResponse);
  assert.match(passedId, HEX32);
  const firstList = parseResult(await call(server, "operation_log", {}));
  assert.equal(firstList.records.total, 1);
  assert.equal(firstList.records.items[0].operationId, passedId);

  // Real representative calls for every write tool with write enabled.
  env.addCollection("COL00001", { id: 10, name: "Old Name" });
  env.addItem("TAG00001", { id: 5, tags: [{ tag: "M13LOG_SENTINEL_TAG_OLD", type: 1 }] });
  const col = env.zotero.CollectionsMap.byKey.get("COL00001");
  const tagItem = env.zotero.ItemsMap.byKey.get("TAG00001");
  const calls = [
    ["create_collection", { name: SENTINELS[0] }],
    ["update_collection", { collectionKey: "COL00001", name: SENTINELS[0] }],
    ["delete_collection", { collectionKey: "MISSING1" }],
    ["add_items_to_collection", { collectionKey: "COL00001", itemKeys: ["TAG00001"] }],
    ["remove_items_from_collection", { collectionKey: "COL00001", itemKeys: ["TAG00001"] }],
    ["write_note", { action: "create", parentKey: "PARENT01", content: "<p>" + SENTINELS[2] + "</p>" }],
    ["write_tag", { action: "add", itemKey: "TAG00001", tags: ["M13LOG_SENTINEL_TAG_NEW", { tag: SENTINELS[1], type: 0 }] }],
    ["write_metadata", { itemKey: "TAG00001", metadataWrite: { action: "execute" } }],
    ["write_item", { manualCreate: { action: "execute" } }],
    ["write_saved_search", { action: "create" }],
    ["write_library_tag", { action: "bogus" }],
    ["note_write", { action: "create" }],
    ["note_write_batch", { items: [] }],
    ["annotate_pdf", { action: "update" }],
    ["reader_open", {}],
    ["library_delete", { action: "bogus" }],
    ["write_library_settings", { action: "set", changes: { "content.mode": "minimal" } }],
    ["record_paper_decisions", { scope: "s1", decisions: [{ itemKey: "TAG00001", decision: "checked" }] }],
    ["batch_task_control", { action: "bogus" }],
    ["papervault_export", { action: "bogus" }],
  ];
  const responses = {};
  for (const [name, args] of calls) responses[name] = await call(server, name, args);
  const previewData = parseResult(responses.write_library_settings);
  responses.write_library_settings_exec = await call(server, "write_library_settings", {
    action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: previewData.previewDigest,
  });
  assert.equal(parseResult(responses.write_library_settings_exec).changed, true);

  let list = parseResult(await call(server, "operation_log", { limit: 50 }));
  const bySeq = [...list.records.items].sort((a, b) => a.sequence - b.sequence);
  for (const r of list.records.items) validateRecordShape(r);
  const firstByTool = new Map();
  for (const r of bySeq) if (!firstByTool.has(r.tool)) firstByTool.set(r.tool, r);
  // create_collection success (the first forced create_collection was wrapper; real call later)
  const createRecs = bySeq.filter((r) => r.tool === "create_collection");
  assert.equal(createRecs.length, 2);
  assert.equal(createRecs[1].outcome, "success");
  assert.equal(createRecs[1].category, "trash_restorable");
  assert.equal(createRecs[1].route, "restore");
  assert.equal(createRecs[1].changed, true);
  assert.equal(createRecs[1].undoState, "not_applicable");
  const updateRec = firstByTool.get("update_collection");
  assert.equal(updateRec.outcome, "success");
  assert.equal(updateRec.category, "backup_only");
  assert.equal(updateRec.route, "backup");
  assert.equal(updateRec.changed, true);
  assert.deepEqual(updateRec.targets, [{ kind: "collection", key: "COL00001" }]);
  const deleteRec = firstByTool.get("delete_collection");
  assert.equal(deleteRec.outcome, "failed");
  assert.equal(deleteRec.category, "none");
  const addRec = firstByTool.get("add_items_to_collection");
  assert.equal(addRec.outcome, "success");
  assert.equal(addRec.category, "reversible");
  assert.equal(addRec.route, "undo_tool");
  assert.equal(addRec.undoState, "available");
  assert.match(addRec.beforeDigest, HEX32);
  assert.match(addRec.afterDigest, HEX32);
  assert.notEqual(addRec.beforeDigest, addRec.afterDigest);
  assert.deepEqual(addRec.targets, [{ kind: "item", key: "TAG00001" }, { kind: "collection", key: "COL00001" }]);
  const removeRec = firstByTool.get("remove_items_from_collection");
  assert.equal(removeRec.category, "reversible");
  assert.equal(removeRec.route, "undo_tool");
  assert.notEqual(removeRec.beforeDigest, removeRec.afterDigest);
  const noteRec = firstByTool.get("write_note");
  assert.equal(noteRec.outcome, "failed");
  assert.equal(noteRec.action, "create");
  assert.equal(noteRec.category, "none");
  const tagRec = firstByTool.get("write_tag");
  assert.equal(tagRec.outcome, "success");
  assert.equal(tagRec.action, "add");
  assert.equal(tagRec.category, "reversible");
  assert.equal(tagRec.route, "undo_tool");
  assert.equal(tagRec.undoState, "available");
  assert.equal(tagRec.changed, true);
  assert.match(tagRec.beforeDigest, HEX32);
  assert.match(tagRec.afterDigest, HEX32);
  assert.notEqual(tagRec.beforeDigest, tagRec.afterDigest);
  assert.deepEqual(tagRec.targets, [{ kind: "item", key: "TAG00001" }]);
  const metaRec = firstByTool.get("write_metadata");
  assert.equal(metaRec.outcome, "rejected");
  assert.equal(metaRec.stableCode, "invalid_request");
  assert.equal(metaRec.category, "none");
  const itemRec = firstByTool.get("write_item");
  assert.equal(itemRec.outcome, "rejected");
  assert.equal(itemRec.category, "none");
  const settingsPreview = bySeq.find((r) => r.tool === "write_library_settings" && r.mode === "preview");
  const settingsExec = bySeq.find((r) => r.tool === "write_library_settings" && r.mode === "execute");
  assert.equal(settingsPreview.category, "none");
  assert.equal(settingsExec.category, "reversible");
  assert.equal(settingsExec.route, "undo_tool");
  assert.equal(settingsExec.undoState, "available");

  // Undo preview is itself recorded as category none.
  const undoPreview = await call(server, "undo", { action: "preview", operationId: settingsExec.operationId });
  assert.equal(undoPreview.error, undefined);
  assert.equal(parseResult(undoPreview).undoable, true);
  list = parseResult(await call(server, "operation_log", { tool: "undo" }));
  assert.equal(list.records.total, 1);
  const undoRec = list.records.items[0];
  validateRecordShape(undoRec);
  assert.equal(undoRec.action, "preview");
  assert.equal(undoRec.mode, "preview");
  assert.equal(undoRec.outcome, "success");
  assert.equal(undoRec.category, "none");
  assert.equal(undoRec.route, "none");
  assert.equal(undoRec.undoState, "not_applicable");
  assert.deepEqual(undoRec.targets, [{ kind: "operation", key: settingsExec.operationId }]);
  assert.equal(undoRec.preview.performed, true);
  assert.match(undoRec.preview.digest, HEX32);
  assert.equal(undoRec.preview.matched, null);

  // No raw sentinel leaks through memory, persisted JSON or operation_log.
  const finalList = parseResult(await call(server, "operation_log", { limit: 50 }));
  const recordedTools = new Set(finalList.records.items.map((r) => r.tool));
  for (const tool of WRITE_TOOLS) assert.equal(recordedTools.has(tool), true, "recorded " + tool);
  for (const r of finalList.records.items) validateRecordShape(r);
  for (const s of SENTINELS) {
    assert.equal(JSON.stringify(finalList).includes(s), false, "list leaked " + s);
    assert.equal(String(env.storage.get(RECORD_KEY)).includes(s), false, "persisted leaked " + s);
  }
  assert.equal(env.storage.has(RECORD_KEY), true);
  for (const line of env.logs.filter((l) => l.startsWith("[StreamableMCP] operation_log"))) {
    for (const s of SENTINELS) assert.equal(line.includes(s), false);
  }
});

test("sanitizer: targets, counts, readback and failure aggregation refuse raw values", async () => {
  const mod = await loadAll();
  const s = SENTINELS;
  const request = {
    itemKey: "ABCD1234",
    itemKeys: ["EFGH5678", "ABCD1234", "bad", "EFGH5678", s[0]],
    itemID: 42,
    collectionKey: "COL00001",
    collectionKeys: ["COL00001", "COL00002"],
    collectionID: 9,
    parentKey: "PARENT01",
    parentCollectionKey: "COL00003",
    noteKey: "NOTE0001",
    noteKeys: ["NOTE0002"],
    attachmentKey: "ATT00001",
    attachmentKeys: ["ATT00002"],
    annotationKey: "ANN00001",
    annotationKeys: ["ANN00002"],
    savedSearchKey: "SRS00001",
    libraryID: 1,
    title: s[0], tags: [s[1]], content: s[2], comment: s[3], url: s[6], filePath: s[5],
    metadataWrite: { action: "execute", fields: { title: s[0] } },
  };
  const targets = mod.extractSafeTargets("write_metadata", request);
  assert.ok(targets.length <= 50);
  for (const t of targets) {
    const text = JSON.stringify(t);
    for (const sentinel of SENTINELS) assert.equal(text.includes(sentinel), false);
    assert.ok(Object.keys(t).every((k) => ["kind", "key", "id"].includes(k)));
  }
  assert.equal(targets.some((t) => t.kind === "item" && t.key === "ABCD1234"), true);
  assert.equal(targets.some((t) => t.kind === "item" && t.id === 42), true);
  assert.equal(targets.some((t) => t.kind === "collection" && t.key === "COL00002"), true);
  assert.equal(targets.some((t) => t.kind === "preference"), false);
  assert.equal(targets.filter((t) => t.kind === "item" && t.key === "ABCD1234").length, 1);

  assert.deepEqual(
    mod.extractSafeTargets("write_library_settings", { action: "set", changes: { "content.mode": "minimal", "not.whitelist": s[4], "ui.includeMetadata": false } }),
    [{ kind: "preference", key: "content.mode" }, { kind: "preference", key: "ui.includeMetadata" }],
  );
  assert.deepEqual(
    mod.extractSafeTargets("write_item", { manualCreate: { record: { collectionKeys: ["COL00001", "bad", s[0]] } } }),
    [{ kind: "collection", key: "COL00001" }],
  );
  assert.deepEqual(mod.extractSafeTargets("undo", { operationId: "a".repeat(32) }), [{ kind: "operation", key: "a".repeat(32) }]);
  assert.deepEqual(mod.extractSafeTargets("undo", { operationId: s[0] }), []);
  const many = { itemKeys: Array.from({ length: 80 }, (_, i) => String(i).padStart(8, "A")) };
  assert.equal(mod.extractSafeTargets("write_metadata", many).length, 50);

  const data = {
    created: 2, updated: 1, deleted: 3, removed: 4, trashed: 5, restored: 6,
    skipped: 7, failed: 8, verified: 9, changed: 10, itemCount: 11, targetCount: 12,
    verifiedCount: 13, changedCount: 14, failureCount: 15, wouldChangeCount: 16,
    counts: { created: 1, bogus: 99, failed: -1, verified: 1000001.5 },
    summary: { created: 20, skipped: 2, verified: 3, text: s[0] },
    affected: { removed: 6, changed: 7 },
    deleted: { trashed: 8, keys: [s[0]] },
    permanent: { restored: 2 },
    plan: { updated: 4, title: s[0] },
    rawTitle: s[0],
  };
  const counts = mod.extractSafeCounts(data, targets, true);
  assert.deepEqual(Object.keys(counts).sort(), COUNT_KEYS);
  for (const v of Object.values(counts)) assert.ok(Number.isInteger(v) && v >= 0 && v <= 1000000);
  assert.equal(counts.created, 20);
  assert.equal(counts.updated, 4);
  assert.equal(counts.removed, 6);
  assert.equal(counts.trashed, 8);
  assert.equal(counts.restored, 6);
  assert.equal(counts.skipped, 7);
  assert.equal(counts.failed, 15);
  assert.equal(counts.changed, 16);
  assert.equal(counts.verified, 13);
  assert.ok(counts.targets >= 12 && counts.targets <= 1000000);
  assert.equal(JSON.stringify(counts).includes(s[0]), false);
  assert.equal(mod.extractSafeCounts({ changed: true }, [], true).changed, 1);
  assert.equal(mod.extractSafeCounts({ changed: false }, [], false).changed, 0);

  const items = [
    { index: 0, verified: true, status: "verified", raw: s[0] },
    { index: 1, verified: false, status: "failed", errorCode: "item_failed", title: s[0] },
    { index: 2, readBackVerified: true, status: "verified", tag: s[1] },
    { index: 3, readback: false, status: "conflict", code: "BAD CODE!", text: s[2] },
    { index: 4, status: "uncertain", code: "x".repeat(70) },
    { index: 5, status: "skipped" },
    { index: 6, status: "undone" },
    { index: 7, status: "unverified" },
  ];
  const readback = mod.extractSafeReadback({ verified: true, raw: s[0], items }, null);
  assert.equal(readback.verified, false);
  assert.equal(readback.itemCount, 8);
  assert.equal(readback.verifiedCount, 2);
  assert.equal(readback.items.length, 8);
  for (const item of readback.items) {
    assert.deepEqual(Object.keys(item).sort(), ["code", "index", "verified"]);
    assert.ok(item.code === null || CODE.test(item.code));
    assert.equal(JSON.stringify(item).includes(s[0]), false);
    assert.equal(JSON.stringify(item).includes("BAD CODE"), false);
  }
  assert.equal(readback.items[0].verified, true);
  assert.equal(readback.items[1].verified, false);
  assert.equal(readback.items[1].code, "item_failed");
  assert.equal(readback.items[2].verified, true);
  assert.equal(readback.items[3].verified, false);
  assert.equal(readback.items[4].code, null);
  assert.equal(readback.items[6].verified, false);
  const single = mod.extractSafeReadback({ verified: true, title: s[0] }, null);
  assert.deepEqual(single, { verified: true, itemCount: 1, verifiedCount: 1, items: [{ index: 0, verified: true, code: null }] });
  const singleFalse = mod.extractSafeReadback({ readBackVerified: false }, "readback_mismatch");
  assert.equal(singleFalse.verified, false);
  assert.deepEqual(singleFalse.items, [{ index: 0, verified: false, code: "readback_mismatch" }]);
  assert.deepEqual(mod.extractSafeReadback({}, null), { verified: null, itemCount: 0, verifiedCount: 0, items: [] });
  const cappedItems = Array.from({ length: 70 }, (_, i) => ({ status: "verified", verified: true, idx: i }));
  const capped = mod.extractSafeReadback({ items: cappedItems }, null);
  assert.equal(capped.itemCount, 70);
  assert.equal(capped.verifiedCount, 70);
  assert.equal(capped.items.length, 50);
  assert.equal(capped.verified, true);

  const failuresData = {
    failures: [{ code: "write_failed", count: 2, message: s[0] }, { code: "BAD", message: s[0] }, { code: "tag_type_conflict" }],
    errors: [{ code: "write_failed", detail: s[0] }, { code: "x".repeat(80) }, "not-an-object"],
    conflicts: [{ code: "undo_conflict", expected: s[0] }],
    diagnostics: [{ code: "native_api_unavailable", raw: s[7] }, { code: "tag_type_conflict" }],
    items: [
      { status: "failed", errorCode: "item_failed" }, { status: "failed", errorCode: "write_failed" },
      { status: "conflict" }, { status: "uncertain" }, { status: "skipped" },
      { status: "verified" }, { status: "applied" },
    ],
    rawError: s[7],
  };
  const failures = mod.extractSafeFailures(failuresData, "invalid_request");
  assert.ok(failures.length <= 20);
  assert.deepEqual(failures.map((f) => f.code), [...failures.map((f) => f.code)].sort());
  for (const f of failures) {
    assert.deepEqual(Object.keys(f).sort(), ["code", "count"]);
    assert.match(f.code, CODE);
    assert.equal(JSON.stringify(f).includes(s[0]), false);
  }
  const countOf = (code) => failures.filter((f) => f.code === code).reduce((sum, f) => sum + f.count, 0);
  assert.equal(countOf("invalid_request"), 1);
  assert.equal(countOf("write_failed"), 2);
  assert.equal(countOf("undo_conflict"), 1);
  assert.equal(countOf("native_api_unavailable"), 1);
  assert.equal(countOf("tag_type_conflict"), 2);
  assert.equal(countOf("item_failed"), 2);
  assert.equal(countOf("item_conflict"), 1);
  assert.equal(countOf("item_uncertain"), 1);
  assert.equal(countOf("item_skipped"), 1);
  assert.equal(failures.some((f) => f.code === "item_verified" || f.code === "item_applied" || f.code === "item_failed" && f.code !== "item_failed"), false);
  assert.deepEqual(mod.extractSafeFailures({}, null), []);
  assert.deepEqual(mod.extractSafeFailures({}, "BAD CODE!"), []);
  const manyCodes = { failures: Array.from({ length: 30 }, (_, i) => ({ code: "code_" + String(i).padStart(2, "0") })) };
  assert.equal(mod.extractSafeFailures(manyCodes, null).length, 20);
});

test("persistence: fixed key/global, ring caps, sequence, corrupt storage and failure safety", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: true });
  const server = await makeServer(mod, env);
  const previewArgs = { action: "set", changes: { "content.mode": "minimal" } };
  for (let i = 0; i < 210; i++) {
    const res = await call(server, "write_library_settings", previewArgs);
    assert.equal(res.error, undefined);
  }
  assert.equal(env.storage.has(RECORD_KEY), true);
  assert.equal(env.setCalls().every((c) => c.key === RECORD_KEY && c.global === true), true);
  assert.equal(env.setCalls().every((c) => typeof c.value === "string"), true);
  const persisted = JSON.parse(env.storage.get(RECORD_KEY));
  assert.equal(Array.isArray(persisted), true);
  assert.equal(persisted.length, 80);
  assert.deepEqual(persisted.map((r) => r.sequence), Array.from({ length: 80 }, (_, i) => i + 131));
  for (const r of persisted) validateRecordShape(r);
  const pageDefault = parseResult(await call(server, "operation_log", {}));
  assert.equal(pageDefault.records.total, 200);
  assert.equal(pageDefault.records.returned, 20);
  assert.equal(pageDefault.records.hasMore, true);
  assert.deepEqual(pageDefault.records.items.map((r) => r.sequence), Array.from({ length: 20 }, (_, i) => 210 - i));
  const oldest = parseResult(await call(server, "operation_log", { limit: 10, offset: 190 }));
  assert.equal(oldest.records.total, 200);
  assert.equal(oldest.records.returned, 10);
  assert.equal(oldest.records.hasMore, false);
  assert.equal(oldest.records.items[0].sequence, 20);
  assert.equal(oldest.records.items[9].sequence, 11);
  const evictedId = pageDefault.records.items[0].operationId;
  const oldOp = persisted.find((r) => r.sequence === 131).operationId;
  assert.equal(parseResult(await call(server, "operation_log", { operationId: oldOp })).records.total, 1);
  assert.equal((await call(server, "operation_log", { operationId: "0".repeat(32) })).error?.data?.code, "operation_not_found");

  // operation_log itself never writes the record key or migrates it.
  env.calls.length = 0;
  parseResult(await call(server, "operation_log", {}));
  parseResult(await call(server, "operation_log", { action: "capabilities" }));
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.ok(env.getCalls().every((c) => c.key === RECORD_KEY && c.global === true));
  assert.equal(env.storage.get(RECORD_KEY).includes(evictedId), true);

  // Corrupt or non-array persisted JSON is treated as empty, never thrown.
  for (const bad of ["{not-json", "{}", "null", "42", JSON.stringify([{ operationId: "bad", secret: SENTINELS[0] }])]) {
    const env2 = makeEnv({ writeEnabled: true, prefs: { [RECORD_KEY]: bad } });
    mod.resetOperationLogStateForTests();
    const server2 = new mod.StreamableMCPServer();
    const res = await call(server2, "operation_log", {});
    assert.equal(res.error, undefined);
    const data = parseResult(res);
    assert.equal(data.records.total, 0);
    assert.equal(JSON.stringify(data).includes(SENTINELS[0]), false);
  }

  // Prefs.get/set throwing or missing keeps memory records and responses intact.
  const env3 = makeEnv({ writeEnabled: true });
  mod.resetOperationLogStateForTests();
  const server3 = new mod.StreamableMCPServer();
  env3.hooks.get = (key) => (key === RECORD_KEY ? { throw: true } : null);
  env3.hooks.set = (key) => (key === RECORD_KEY ? { throw: true } : null);
  const ok = await call(server3, "write_library_settings", previewArgs);
  assert.equal(ok.error, undefined);
  assert.equal(parseResult(ok).mode, "preview");
  env3.hooks.get = null;
  const mem = parseResult(await call(server3, "operation_log", {}));
  assert.equal(mem.records.total, 1);
  assert.equal(mem.records.items[0].outcome, "success");
  assert.equal(env3.storage.has(RECORD_KEY), false);

  const env4 = makeEnv({ writeEnabled: true });
  mod.resetOperationLogStateForTests();
  const server4 = new mod.StreamableMCPServer();
  env4.zotero.Prefs.set = undefined;
  env4.zotero.Prefs.get = (key) => (key === PREF_KEY ? true : undefined);
  const ok4 = await call(server4, "write_library_settings", previewArgs);
  assert.equal(ok4.error, undefined);
  assert.equal(parseResult(ok4).mode, "preview");
  const mem4 = parseResult(await call(server4, "operation_log", {}));
  assert.equal(mem4.records.total, 1);
  assert.equal(mem4.records.items[0].tool, "write_library_settings");

  // The record key is not whitelisted or exposed by library_settings tools.
  assert.throws(
    () => mod.parseWriteLibrarySettingsRequest({ action: "set", changes: { "operationLog.records.v1": "[]" } }),
    (err) => err && err.code === "forbidden_preference",
  );
  assert.throws(
    () => mod.parseWriteLibrarySettingsRequest({ action: "set", changes: { [RECORD_KEY]: "[]" } }),
    (err) => err && err.code === "forbidden_preference",
  );
  const env5 = makeEnv({ writeEnabled: true });
  mod.resetOperationLogStateForTests();
  const server5 = new mod.StreamableMCPServer();
  const ls = parseResult(await call(server5, "library_settings", {}));
  assert.equal(ls.preferences.count, 14);
  assert.equal(JSON.stringify(ls).includes("operationLog"), false);
  assert.equal(JSON.stringify(ls).includes(RECORD_KEY), false);
  assert.deepEqual(ls.preferences.items.map((i) => i.key), WHITELIST);
});

test("probes: deterministic read-only digests for preferences, membership and tags", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: true });
  mod.resetOperationLogStateForTests();

  // preferences
  env.calls.length = 0;
  const d1 = await mod.probePreferencesDigest();
  assert.match(d1, HEX32);
  const prefCalls = env.calls.slice();
  assert.equal(prefCalls.length, 14);
  assert.ok(prefCalls.every((c) => c.op === "get" && c.global === true && WHITELIST.some((k) => c.key === PREFIX + k)));
  const d2 = await mod.probePreferencesDigest();
  assert.equal(d1, d2);
  const fullItems = mod.readPreferenceState(env.zotero).items;
  assert.equal(d1, cyrb128(JSON.stringify(fullItems.map((i) => [i.key, i.value, i.valid]))));
  env.setPref(PREFIX + "content.mode", "complete");
  const d3 = await mod.probePreferencesDigest();
  assert.notEqual(d3, d1);
  env.hooks.get = (key) => (key === PREFIX + "content.mode" ? { throw: true } : null);
  assert.equal(await mod.probePreferencesDigest(), null);
  env.hooks.get = null;
  env.setPref(PREFIX + "content.mode", "not-a-mode");
  const dInvalid = await mod.probePreferencesDigest();
  assert.match(dInvalid, HEX32);
  assert.notEqual(dInvalid, d3);

  // collection membership
  const col = env.addCollection("COL00001", { id: 10 });
  const it1 = env.addItem("ITEM0001", { id: 101 });
  const it2 = env.addItem("ITEM0002", { id: 102, deleted: true });
  env.addCollectionMembership(it1, col);
  const cBefore = { ...env.counters };
  const m1 = await mod.probeCollectionMembershipDigest({ collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002", "MISSING1"] });
  assert.match(m1, HEX32);
  const m2 = await mod.probeCollectionMembershipDigest({ collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002", "MISSING1"] });
  assert.equal(m1, m2);
  assert.equal(env.counters.collectionGet - cBefore.collectionGet, 2);
  assert.equal(env.counters.itemGet - cBefore.itemGet, 6);
  assert.equal(m1, cyrb128(JSON.stringify([
    ["ITEM0001", true, false, true],
    ["ITEM0002", true, true, false],
    ["MISSING1", false, false, false],
  ])));
  col.members.delete(it1.id);
  it1.collectionIds.delete(col.id);
  const m3 = await mod.probeCollectionMembershipDigest({ collectionKey: "COL00001", itemKeys: ["ITEM0001", "ITEM0002", "MISSING1"] });
  assert.notEqual(m3, m1);
  env.zotero.Items.getByLibraryAndKeyAsync = async () => { throw new Error(SENTINELS[7]); };
  assert.equal(await mod.probeCollectionMembershipDigest({ collectionKey: "COL00001", itemKeys: ["ITEM0001"] }), null);

  // item tags
  const env2 = makeEnv({ writeEnabled: true });
  mod.resetOperationLogStateForTests();
  const item = env2.addItem("TAG00001", { id: 5, tags: [{ tag: "M13LOG_SENTINEL_TAG_B", type: 1 }, { tag: "M13LOG_SENTINEL_TAG_A", type: 0 }] });
  const tBefore = { ...env2.counters };
  const t1 = await mod.probeItemTagsDigest({ itemKey: "TAG00001" });
  assert.match(t1, HEX32);
  const t2 = await mod.probeItemTagsDigest({ itemKey: "TAG00001" });
  assert.equal(t1, t2);
  assert.equal(t1, cyrb128(JSON.stringify([["M13LOG_SENTINEL_TAG_A", 0], ["M13LOG_SENTINEL_TAG_B", 1]])));
  assert.equal(env2.counters.tagRead - tBefore.tagRead, 2);
  assert.equal(env2.counters.saveTx, 0);
  item.tags.push({ tag: "M13LOG_SENTINEL_TAG_C", type: 0 });
  const t3 = await mod.probeItemTagsDigest({ itemKey: "TAG00001" });
  assert.notEqual(t3, t1);
  const t4 = await mod.probeItemTagsDigest({ itemID: 5 });
  assert.equal(t4, t3);
  assert.equal(await mod.probeItemTagsDigest({ itemKey: "MISSING1" }), null);
  assert.equal(await mod.probeItemTagsDigest({}), null);
  env2.zotero.Items.getByLibraryAndKeyAsync = async () => { throw new Error(SENTINELS[7]); };
  assert.equal(await mod.probeItemTagsDigest({ itemKey: "TAG00001" }), null);
  env2.zotero.Items.getByLibraryAndKeyAsync = async () => ({ getTags() { throw new Error(SENTINELS[7]); } });
  assert.equal(await mod.probeItemTagsDigest({ itemKey: "TAG00001" }), null);
  assert.equal(JSON.stringify(env2.logs).includes(SENTINELS[7]), false);
});
