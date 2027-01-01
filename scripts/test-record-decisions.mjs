// Synthetic tests for record_paper_decisions: preview/execute gating,
// deterministic digest, idempotent replay, decision updates, conflict/stale
// detection, capacity, failure honesty, privacy, operation_log classification
// and the end-to-end coverage/reconciliation scenario. Runs entirely on
// in-memory mock Zotero objects; no live Zotero, profile, database, file
// system library data or network access.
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
const STORE_KEY = "extensions.zotero.zotero-mcp-manager.reviewDecisions.records.v1";
const OPKEY = "extensions.zotero.zotero-mcp-manager.operationLog.records.v1";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';
const READ_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings", "operation_log",
  "review_coverage",
  "audit_library",
  "batch_task",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status",
];
const WRITE_TOOLS = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings", "undo",
  "record_paper_decisions",
  "batch_task_control", "papervault_export",
];
const OLD_40 = [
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
  "write_library_settings", "operation_log", "undo",
];
const ALL_TOOLS = [...OLD_40, "review_coverage", "record_paper_decisions", "audit_library", "batch_task", "batch_task_control", "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export"];
const RECORD_KEYS = [
  "version", "libraryID", "scope", "itemKey", "decision", "reasonCode",
  "revision", "recordedAt", "updatedAt",
].sort();
const HEX32 = /^[0-9a-f]{32}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SENTINELS = [
  "M14REC_SENTINEL_TITLE_21", "M14REC_SENTINEL_TAG_22",
  "M14REC_SENTINEL_NOTE_23", "M14REC_NATIVE_SECRET_24",
  "M14REC_SENTINEL_FREETEXT_25", "M14REC_SENTINEL_PREF_26",
];

let bundlePromise;
function loadAll() {
  bundlePromise ??= (async () => {
    const { outputFiles } = await build({
      stdin: {
        contents: [
          'export { StreamableMCPServer } from "./src/modules/streamableMCPServer.ts";',
          'export * from "./src/modules/reviewCoverage.ts";',
          'export * from "./src/modules/operationLog.ts";',
          'export * from "./src/modules/toolAccess.ts";',
          'export * from "./src/modules/undo.ts";',
        ].join("\n"),
        resolveDir: ROOT,
        sourcefile: "m14-record-decisions-entry.ts",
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

function makeEnv(options = {}) {
  const logs = [];
  const storage = new Map(Object.entries(options.prefs || {}));
  if (options.writeEnabled === true) storage.set(PREF_KEY, true);
  if (options.writeEnabled === false) storage.set(PREF_KEY, false);
  const calls = [];
  const hooks = { get: null, set: null, clear: null };
  const prefs = {
    get(key, global) {
      calls.push({ op: "get", key, global });
      if (hooks.get) {
        const result = hooks.get(key, global, storage);
        if (result && result.throw) throw new Error(SENTINELS[3]);
        if (result && Object.prototype.hasOwnProperty.call(result, "override")) return result.override;
      }
      return storage.get(key);
    },
    set(key, value, global) {
      calls.push({ op: "set", key, value, global });
      if (hooks.set) {
        const result = hooks.set(key, value, global, storage);
        if (result && result.throw) throw new Error(SENTINELS[3]);
      }
      storage.set(key, value);
    },
    clear(key, global) {
      calls.push({ op: "clear", key, global });
      if (hooks.clear) {
        const result = hooks.clear(key, global, storage);
        if (result && result.throw) throw new Error(SENTINELS[3]);
      }
      storage.delete(key);
    },
  };
  const counters = { lookup: 0, getAsync: 0, getAttachments: 0, getTags: 0, saveTx: 0 };
  const itemsByKey = new Map();
  const itemsById = new Map();
  let nextId = 900;
  class MockItem {
    constructor(kind, fields = {}) {
      this.id = fields.id ?? nextId++;
      this.key = fields.key;
      this.libraryID = fields.libraryID ?? 1;
      this.kind = kind;
      this.deleted = fields.deleted === true;
      this.attachments = fields.attachments ? [...fields.attachments] : [];
      this.attachmentContentType = fields.attachmentContentType ?? "";
      this.title = SENTINELS[0];
      itemsByKey.set(this.key + "@" + this.libraryID, this);
      itemsById.set(this.id, this);
    }
    async loadAllData() {}
    getAttachments() { counters.getAttachments += 1; return [...this.attachments]; }
    isRegularItem() { return this.kind === "regular"; }
    getTags() { counters.getTags += 1; return [{ tag: SENTINELS[1], type: 0 }]; }
    async saveTx() { counters.saveTx += 1; }
  }
  function addItem(kind, key, fields = {}) {
    return new MockItem(kind, { ...fields, key });
  }
  function addAttachment(key, parent, fields = {}) {
    const att = new MockItem("attachment", { ...fields, key });
    if (parent) parent.attachments.push(att.id);
    return att;
  }
  const zotero = {
    debug() {}, log() {}, logError() {},
    Prefs: prefs,
    Libraries: {
      userLibraryID: 1,
      get(id) {
        if (id === 1) return { libraryID: 1, editable: true, filesEditable: true };
        if (id === 2) return { libraryID: 2, editable: true, filesEditable: true };
        return undefined;
      },
    },
    Groups: {
      getLibraryIDFromGroupID(groupID) { return groupID === 42 ? 2 : false; },
      getGroupIDFromLibraryID(libraryID) { return libraryID === 2 ? 42 : false; },
    },
    Items: {
      async getByLibraryAndKeyAsync(lib, key) {
        counters.lookup += 1;
        return itemsByKey.get(key + "@" + lib) || null;
      },
      async getAsync(id) { counters.getAsync += 1; return itemsById.get(id) || null; },
      get(id) { return itemsById.get(id) || null; },
    },
    FullText: { getIndexedState() { throw new Error("index state must never be read"); } },
  };
  const env = {
    logs, storage, calls, hooks, counters, zotero, addItem, addAttachment,
    rawStore: () => storage.get(STORE_KEY),
    setStore: (records) => storage.set(STORE_KEY, JSON.stringify(records)),
    storeRecords: () => {
      const raw = storage.get(STORE_KEY);
      return raw === undefined ? [] : JSON.parse(raw);
    },
    getCalls: () => calls.filter((c) => c.op === "get"),
    setCalls: (key) => calls.filter((c) => c.op === "set" && (key === undefined || c.key === key)),
    clearCalls: (key) => calls.filter((c) => c.op === "clear" && (key === undefined || c.key === key)),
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
    jsonrpc: "2.0", id: ++seq, method: "tools/call",
    params: { name, arguments: args },
  });
}
function parseResult(res) {
  assert.equal(res.error, undefined, JSON.stringify(res.error || {}));
  return JSON.parse(res.result.content[0].text);
}
function assertError(res, tool, code) {
  assert.equal(res.result, undefined, "error response must not carry a result");
  assert.equal(res.error?.code, -32603);
  assert.ok(res.error.message.startsWith(`Error executing ${tool}: `), res.error.message);
  assert.equal(res.error.data?.code, code, res.error.message);
  assert.ok(res.error.message.startsWith(`Error executing ${tool}: ${code}: `), res.error.message);
}
function validateStoredRecord(record) {
  assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS);
  assert.equal(record.version, 1);
  assert.ok(Number.isSafeInteger(record.libraryID) && record.libraryID > 0);
  assert.match(record.scope, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  assert.match(record.itemKey, /^[A-Za-z0-9]{8}$/);
  assert.ok(["checked", "excluded", "blocked"].includes(record.decision));
  assert.ok(Number.isSafeInteger(record.revision) && record.revision >= 1);
  assert.match(record.recordedAt, ISO);
  assert.match(record.updatedAt, ISO);
  if (record.decision === "checked") assert.equal(record.reasonCode, null);
  if (record.decision === "excluded") {
    assert.ok(["duplicate", "out_of_scope", "not_relevant", "unavailable", "language", "other"].includes(record.reasonCode));
  }
  if (record.decision === "blocked") {
    assert.ok(["missing_attachment", "parse_failed", "other"].includes(record.reasonCode));
  }
}
function setupFourTargets(env) {
  const a = env.addItem("regular", "TGT00001");
  env.addAttachment("TGTAT001", a, { attachmentContentType: "application/pdf" });
  env.addItem("regular", "TGT00002");
  env.addItem("regular", "TGT00003");
  const d = env.addItem("regular", "TGT00004");
  env.addAttachment("TGTAT004", d, { attachmentContentType: "text/html" });
  env.addItem("regular", "TGT00005", { deleted: true }); // trashed
  env.addItem("note", "TGT00006"); // note, not regular
}
const FULL_BATCH = [
  { itemKey: "TGT00001", decision: "checked" },
  { itemKey: "TGT00002", decision: "excluded", reasonCode: "duplicate" },
  { itemKey: "TGT00003", decision: "blocked", reasonCode: "parse_failed" },
  { itemKey: "TGT00004", decision: "blocked", reasonCode: "missing_attachment" },
];
const SCOPE = "review-2026";

async function runPreviewAndExecute(server, env, body) {
  const preview = parseResult(await call(server, "record_paper_decisions", body));
  assert.equal(preview.mode, "preview");
  assert.match(preview.previewDigest, HEX32);
  const executed = parseResult(await call(server, "record_paper_decisions", {
    ...body, execute: true, expectedDigest: preview.previewDigest,
  }));
  return { preview, executed };
}

test("record_paper_decisions: registry, schema, gating and operation log classification", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const defs = mod.StreamableMCPServer.prototype.getToolDefinitions();
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  assert.equal(defs.length, 51);
  const env = makeEnv({ writeEnabled: false });
  setupFourTargets(env);
  assert.deepEqual(mod.getVisibleToolNames(), READ_TOOLS);
  assert.equal(READ_TOOLS.filter((n) => n === "review_coverage").length, 1);
  assert.equal(READ_TOOLS.some((n) => n === "record_paper_decisions"), false);
  env.storage.set(PREF_KEY, true);
  assert.deepEqual(mod.getVisibleToolNames(), ALL_TOOLS);
  env.storage.set(PREF_KEY, false);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const rec = defs.find((t) => t.name === "record_paper_decisions");
  const validate = ajv.compile(rec.inputSchema);
  assert.equal(validate({ scope: SCOPE, decisions: FULL_BATCH }), true);
  assert.equal(validate({ scope: SCOPE, decisions: FULL_BATCH, execute: true, expectedDigest: "0".repeat(32) }), true);
  assert.equal(validate({ scope: SCOPE, decisions: FULL_BATCH, execute: true }), false);
  assert.equal(validate({ scope: SCOPE, decisions: [...FULL_BATCH, FULL_BATCH[0]] }), true); // duplicates are a runtime rule

  // Disabled: hidden, rejected for valid and malformed arguments without echo
  // or any state access beyond the write preference check.
  const server = new mod.StreamableMCPServer();
  const list = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), READ_TOOLS);
  assert.equal(list.result.tools.some((t) => t.name === "record_paper_decisions"), false);
  env.calls.length = 0;
  const countersBefore = { ...env.counters };
  for (const args of [
    { scope: SCOPE, decisions: FULL_BATCH },
    { scope: SCOPE, decisions: FULL_BATCH, execute: true, expectedDigest: "0".repeat(32) },
    { scope: SENTINELS[4], decisions: [{ itemKey: SENTINELS[4], decision: "checked" }] },
    null, [], [SENTINELS[4]], 5, "x", true,
  ]) {
    const res = await call(server, "record_paper_decisions", args);
    assert.equal(res.error?.code, -32603);
    assert.equal(res.error?.message, "Error executing record_paper_decisions: " + DISABLED_MESSAGE);
    assert.equal(JSON.stringify(res).includes(SENTINELS[4]), false);
  }
  assert.ok(env.getCalls().every((c) => c.key === PREF_KEY));
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.deepEqual(env.counters, countersBefore);
  assert.equal(env.rawStore(), undefined);
});

test("record_paper_decisions: full scenario - coverage, decisions, reconciliation, replay and update", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const env = makeEnv({ writeEnabled: true });
  setupFourTargets(env);
  const server = new mod.StreamableMCPServer();

  // 1. Initial coverage: no decisions yet. TGT00001/TGT00004 have
  // attachments -> not_processed; TGT00002/TGT00003 have none ->
  // blocked_missing_attachment (plugin verified); TGT00005 trashed and
  // TGT00006 note are unavailable. Unknown key is explicitly unavailable.
  const scopeKeys = ["TGT00001", "TGT00002", "TGT00003", "TGT00004", "TGT00005", "TGT00006", "MISSING1"];
  const cov0 = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: scopeKeys }));
  assert.deepEqual(cov0.counts, {
    checked: 0, excluded: 0, blocked_missing_attachment: 2, blocked_parse_failed: 0,
    blocked_other: 0, not_processed: 2, unavailable: 3,
  });
  assert.equal(cov0.targetCount, 7);
  assert.deepEqual(cov0.decisions, { scopeTotal: 0, applied: 0 });
  assert.equal(cov0.items.find((i) => i.key === "TGT00002").source, "plugin");
  assert.equal(cov0.items.find((i) => i.key === "MISSING1").reasonCode, "not_found");

  // 2. Preview the four decisions: read-only.
  const body = { scope: SCOPE, decisions: FULL_BATCH };
  env.calls.length = 0;
  const preview = parseResult(await call(server, "record_paper_decisions", body));
  assert.equal(preview.success, true);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.action, "record");
  assert.equal(preview.version, 1);
  assert.equal(preview.scope, SCOPE);
  assert.deepEqual(preview.library, { libraryID: 1, libraryRef: "user" });
  assert.equal(preview.wouldChange, true);
  assert.match(preview.previewDigest, HEX32);
  assert.deepEqual(preview.counts, { targets: 4, create: 4, update: 0, unchanged: 0, changed: 4 });
  assert.deepEqual(preview.capacity, { limit: 500, current: 0, after: 4, exceeded: false });
  assert.deepEqual(preview.warnings, []);
  assert.deepEqual(preview.decisions.map((d) => [d.itemKey, d.change, d.before, d.after.revision]), [
    ["TGT00001", "create", null, 1],
    ["TGT00002", "create", null, 1],
    ["TGT00003", "create", null, 1],
    ["TGT00004", "create", null, 1],
  ]);
  assert.equal(env.setCalls(STORE_KEY).length, 0);
  assert.equal(env.rawStore(), undefined);
  // Determinism: same preview yields the same digest.
  const previewAgain = parseResult(await call(server, "record_paper_decisions", body));
  assert.equal(previewAgain.previewDigest, preview.previewDigest);

  // 3. Execute gating: missing digest -> preview_required; wrong digest ->
  // preview_stale with safe currentDigest; zero store writes.
  assertError(await call(server, "record_paper_decisions", { ...body, execute: true }), "record_paper_decisions", "preview_required");
  const stale = await call(server, "record_paper_decisions", { ...body, execute: true, expectedDigest: "0".repeat(32) });
  assertError(stale, "record_paper_decisions", "preview_stale");
  assert.equal(stale.error.data.currentDigest, preview.previewDigest);
  assert.equal(env.setCalls(STORE_KEY).length, 0);
  assert.equal(env.rawStore(), undefined);

  // 4. Execute with fresh digest.
  const executed = parseResult(await call(server, "record_paper_decisions", {
    ...body, execute: true, expectedDigest: preview.previewDigest,
  }));
  assert.equal(executed.success, true);
  assert.equal(executed.readOnly, false);
  assert.equal(executed.executed, true);
  assert.equal(executed.mode, "executed");
  assert.equal(executed.action, "record");
  assert.equal(executed.changed, true);
  assert.equal(executed.alreadyApplied, false);
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.equal(executed.previewDigest, preview.previewDigest);
  assert.equal(executed.expectedDigest, preview.previewDigest);
  assert.deepEqual(executed.counts, { targets: 4, created: 4, updated: 0, unchanged: 0, changed: 4, verified: 4 });
  assert.deepEqual(executed.capacity, { limit: 500, current: 0, after: 4, exceeded: false });
  assert.deepEqual(executed.recovery, { attempted: false, recovered: false });
  assert.deepEqual(executed.warnings, []);
  assert.deepEqual(executed.decisions.map((d) => [d.itemKey, d.change, d.revision, d.verified]), [
    ["TGT00001", "created", 1, true],
    ["TGT00002", "created", 1, true],
    ["TGT00003", "created", 1, true],
    ["TGT00004", "created", 1, true],
  ]);
  assert.equal(executed.decisions[0].reasonCode, null);
  assert.equal(executed.decisions[1].reasonCode, "duplicate");
  assert.equal(executed.decisions[2].reasonCode, "parse_failed");
  assert.equal(executed.decisions[3].reasonCode, "missing_attachment");
  // Persisted exactly once via Prefs.set with global=true on the fixed key.
  const storeWrites = env.setCalls(STORE_KEY);
  assert.equal(storeWrites.length, 1);
  assert.equal(storeWrites[0].global, true);
  assert.equal(storeWrites[0].key, STORE_KEY);
  const stored = env.storeRecords();
  assert.equal(stored.length, 4);
  for (const record of stored) validateStoredRecord(record);
  assert.deepEqual(stored.map((r) => r.itemKey), ["TGT00001", "TGT00002", "TGT00003", "TGT00004"]);
  assert.equal(new Set(stored.map((r) => decisionKey(r))).size, 4);
  const storeAfterFirst = env.rawStore();

  // 5. Coverage after recording: reconcile each item.
  const cov1 = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: scopeKeys }));
  assert.deepEqual(cov1.counts, {
    checked: 1, excluded: 1, blocked_missing_attachment: 1, blocked_parse_failed: 1,
    blocked_other: 0, not_processed: 0, unavailable: 3,
  });
  assert.equal(cov1.items.find((i) => i.key === "TGT00001").source, "caller");
  assert.equal(cov1.items.find((i) => i.key === "TGT00001").status, "checked");
  assert.equal(cov1.items.find((i) => i.key === "TGT00003").status, "blocked_parse_failed");
  assert.equal(cov1.items.find((i) => i.key === "TGT00003").source, "caller");
  assert.equal(cov1.items.find((i) => i.key === "TGT00003").verified.attachmentCount, 0);
  assert.equal(cov1.items.find((i) => i.key === "TGT00004").status, "blocked_missing_attachment");
  assert.equal(cov1.items.find((i) => i.key === "TGT00004").source, "caller");
  assert.equal(cov1.items.find((i) => i.key === "TGT00004").verified.attachmentCount, 1);
  assert.equal(cov1.items.find((i) => i.key === "TGT00002").reasonCode, "duplicate");
  assert.deepEqual(cov1.reasons.excluded, { duplicate: 1, out_of_scope: 0, not_relevant: 0, unavailable: 0, language: 0, other: 0 });
  assert.equal(cov1.items.find((i) => i.key === "TGT00002").verified.attachmentCount, 0);
  assert.deepEqual(cov1.decisions, { scopeTotal: 4, applied: 4 });
  assert.equal(cov1.targetCount, 7);
  assert.equal(Object.values(cov1.counts).reduce((a, b) => a + b, 0), 7);

  // 6. Replay the exact same execute request: idempotent no-op, no writes,
  // no duplicates, revisions unchanged.
  const writesBeforeReplay = env.setCalls(STORE_KEY).length;
  const replay = parseResult(await call(server, "record_paper_decisions", {
    ...body, execute: true, expectedDigest: preview.previewDigest,
  }));
  assert.equal(replay.success, true);
  assert.equal(replay.executed, true);
  assert.equal(replay.mode, "executed");
  assert.equal(replay.changed, false);
  assert.equal(replay.alreadyApplied, true);
  assert.equal(replay.verified, true);
  assert.equal(replay.readback, true);
  assert.deepEqual(replay.counts, { targets: 4, created: 0, updated: 0, unchanged: 4, changed: 0, verified: 4 });
  assert.ok(replay.decisions.every((d) => d.change === "unchanged" && d.revision === 1 && d.verified === true));
  assert.equal(env.setCalls(STORE_KEY).length, writesBeforeReplay);
  assert.equal(env.rawStore(), storeAfterFirst);
  assert.equal(env.storeRecords().length, 4);

  // 7. Update one decision: preview shows update vs unchanged, digest differs,
  // execute bumps only that record's revision and coverage reflects it.
  const updateBody = {
    scope: SCOPE,
    decisions: [
      { itemKey: "TGT00001", decision: "checked" },
      { itemKey: "TGT00002", decision: "excluded", reasonCode: "out_of_scope" },
      { itemKey: "TGT00003", decision: "blocked", reasonCode: "parse_failed" },
      { itemKey: "TGT00004", decision: "blocked", reasonCode: "missing_attachment" },
    ],
  };
  const preview2 = parseResult(await call(server, "record_paper_decisions", updateBody));
  assert.notEqual(preview2.previewDigest, preview.previewDigest);
  assert.deepEqual(preview2.counts, { targets: 4, create: 0, update: 1, unchanged: 3, changed: 1 });
  const bPlan = preview2.decisions.find((d) => d.itemKey === "TGT00002");
  assert.equal(bPlan.change, "update");
  assert.deepEqual(bPlan.before, { decision: "excluded", reasonCode: "duplicate", revision: 1 });
  assert.deepEqual(bPlan.after, { decision: "excluded", reasonCode: "out_of_scope", revision: 2 });
  // The old digest is stale for the new request.
  assertError(await call(server, "record_paper_decisions", { ...updateBody, execute: true, expectedDigest: preview.previewDigest }), "record_paper_decisions", "preview_stale");
  const exec2 = parseResult(await call(server, "record_paper_decisions", {
    ...updateBody, execute: true, expectedDigest: preview2.previewDigest,
  }));
  assert.equal(exec2.changed, true);
  assert.equal(exec2.alreadyApplied, false);
  assert.deepEqual(exec2.counts, { targets: 4, created: 0, updated: 1, unchanged: 3, changed: 1, verified: 4 });
  const bExec = exec2.decisions.find((d) => d.itemKey === "TGT00002");
  assert.equal(bExec.change, "updated");
  assert.equal(bExec.revision, 2);
  assert.equal(bExec.reasonCode, "out_of_scope");
  assert.equal(bExec.verified, true);
  assert.equal(exec2.decisions.find((d) => d.itemKey === "TGT00001").revision, 1);
  const stored2 = env.storeRecords();
  assert.equal(stored2.length, 4);
  const bRecord = stored2.find((r) => r.itemKey === "TGT00002");
  assert.equal(bRecord.revision, 2);
  assert.equal(bRecord.reasonCode, "out_of_scope");
  assert.ok(bRecord.updatedAt >= bRecord.recordedAt);
  const cov2 = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: scopeKeys }));
  assert.deepEqual(cov2.counts, cov1.counts);
  assert.equal(cov2.items.find((i) => i.key === "TGT00002").reasonCode, "out_of_scope");
  assert.equal(cov2.items.find((i) => i.key === "TGT00002").decision.revision, 2);
  assert.deepEqual(cov2.reasons.excluded, { duplicate: 0, out_of_scope: 1, not_relevant: 0, unavailable: 0, language: 0, other: 0 });
  // Replay of update #2 is again a no-op and does not bump revision.
  const replay2 = parseResult(await call(server, "record_paper_decisions", {
    ...updateBody, execute: true, expectedDigest: preview2.previewDigest,
  }));
  assert.equal(replay2.changed, false);
  assert.equal(replay2.alreadyApplied, true);
  assert.equal(env.storeRecords().find((r) => r.itemKey === "TGT00002").revision, 2);
  assert.equal(env.storeRecords().length, 4);

  // 8. Update a checked item to excluded and a blocked item to checked;
  // reconcile once more.
  const updateBody3 = {
    scope: SCOPE,
    decisions: [
      { itemKey: "TGT00001", decision: "excluded", reasonCode: "language" },
      { itemKey: "TGT00003", decision: "checked" },
    ],
  };
  const preview3 = parseResult(await call(server, "record_paper_decisions", updateBody3));
  assert.deepEqual(preview3.counts, { targets: 2, create: 0, update: 2, unchanged: 0, changed: 2 });
  const exec3 = parseResult(await call(server, "record_paper_decisions", {
    ...updateBody3, execute: true, expectedDigest: preview3.previewDigest,
  }));
  assert.equal(exec3.changed, true);
  assert.deepEqual(exec3.counts, { targets: 2, created: 0, updated: 2, unchanged: 0, changed: 2, verified: 2 });
  const cov3 = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: scopeKeys }));
  assert.deepEqual(cov3.counts, {
    checked: 1, excluded: 2, blocked_missing_attachment: 1, blocked_parse_failed: 0,
    blocked_other: 0, not_processed: 0, unavailable: 3,
  });
  assert.equal(cov3.items.find((i) => i.key === "TGT00001").status, "excluded");
  assert.equal(cov3.items.find((i) => i.key === "TGT00001").reasonCode, "language");
  assert.equal(cov3.items.find((i) => i.key === "TGT00003").status, "checked");
  assert.equal(cov3.items.find((i) => i.key === "TGT00003").decision.revision, 2);
  assert.deepEqual(cov3.reasons.excluded, { duplicate: 0, out_of_scope: 1, not_relevant: 0, unavailable: 0, language: 1, other: 0 });
  assert.equal(Object.values(cov3.counts).reduce((a, b) => a + b, 0), cov3.targetCount);

  // 9. Another scope is separate: same keys, fresh records, no interference.
  const otherScope = parseResult(await call(server, "review_coverage", { scope: "other-scope", itemKeys: ["TGT00001", "TGT00002"] }));
  assert.equal(otherScope.decisions.scopeTotal, 0);
  assert.equal(otherScope.counts.checked, 0);
  const otherPreview = parseResult(await call(server, "record_paper_decisions", {
    scope: "other-scope", decisions: [{ itemKey: "TGT00001", decision: "blocked", reasonCode: "other" }],
  }));
  assert.equal(otherPreview.counts.create, 1);
  const otherExec = parseResult(await call(server, "record_paper_decisions", {
    scope: "other-scope", decisions: [{ itemKey: "TGT00001", decision: "blocked", reasonCode: "other" }],
    execute: true, expectedDigest: otherPreview.previewDigest,
  }));
  assert.equal(otherExec.changed, true);
  assert.equal(env.storeRecords().length, 5);
  const covMainAgain = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: ["TGT00001"] }));
  assert.equal(covMainAgain.items[0].status, "excluded");
  const covOther = parseResult(await call(server, "review_coverage", { scope: "other-scope", itemKeys: ["TGT00001"] }));
  assert.equal(covOther.items[0].status, "blocked_other");
  assert.equal(covOther.items[0].source, "caller");
  assert.equal(covOther.items[0].reasonCode, "other");

  // 10. operation_log: write tool calls were recorded and classified.
  const ops = parseResult(await call(server, "operation_log", { tool: "record_paper_decisions", limit: 50 }));
  assert.ok(ops.records.total >= 10);
  const opItems = ops.records.items;
  const visibleChanges = opItems.filter((r) => r.mode === "execute" && r.changed === true && r.outcome === "success");
  assert.ok(visibleChanges.length >= 4);
  for (const record of visibleChanges) {
    assert.equal(record.tool, "record_paper_decisions");
    assert.equal(record.action, "record");
    assert.equal(record.category, "backup_only");
    assert.equal(record.route, "backup");
    assert.equal(record.undoState, "not_applicable");
    assert.equal(record.outcome, "success");
    assert.equal(record.stableCode, null);
    assert.ok(Array.isArray(record.targets) && record.targets.length >= 1 && record.targets.length <= 50);
    assert.ok(record.targets.every((t) => t.kind === "item" && /^[A-Za-z0-9]{8}$/.test(t.key)));
    assert.equal(record.readback.verified, true);
    assert.equal(record.readback.itemCount, record.readback.verifiedCount);
    assert.ok(record.readback.itemCount >= 1);
    assert.deepEqual(record.failures, []);
  }
  // Preview record: no recovery category; changed stays null.
  const previewRecord = opItems.find((r) => r.mode === "preview" && r.outcome === "success");
  assert.ok(previewRecord);
  assert.equal(previewRecord.category, "none");
  assert.equal(previewRecord.route, "none");
  // Rejected record (stale digest): rejected outcome with safe stable code.
  const rejectedRecord = opItems.find((r) => r.stableCode === "preview_stale");
  assert.ok(rejectedRecord);
  assert.equal(rejectedRecord.outcome, "rejected");
  assert.equal(rejectedRecord.category, "none");
  // Capability table: 21 write tools, backup_only grew by the record, task control and papervault export rows.
  const cap = parseResult(await call(server, "operation_log", { action: "capabilities" }));
  assert.equal(cap.categories.reversible.length, 10);
  assert.equal(cap.categories.trash_restorable.length, 15);
  assert.equal(cap.categories.backup_only.length, 28);
  assert.equal(cap.categories.undo_tool_routes.length, 5);
  const row = cap.categories.backup_only.find((r) => r.tool === "record_paper_decisions");
  assert.deepEqual(row, { tool: "record_paper_decisions", branch: "record", category: "backup_only", route: "backup" });
  const taskRow = cap.categories.backup_only.find((r) => r.tool === "batch_task_control");
  assert.deepEqual(taskRow, { tool: "batch_task_control", branch: "task_control", category: "backup_only", route: "backup" });
  const exportRows = cap.categories.backup_only.filter((r) => r.tool === "papervault_export");
  assert.deepEqual(exportRows.map((r) => r.branch).sort(), ["export", "resume"]);
  assert.ok(exportRows.every((r) => r.category === "backup_only" && r.route === "backup"));
  // Undo preview on a backup_only record: classified, not undoable.
  const undoPreview = parseResult(await call(server, "undo", { action: "preview", operationId: visibleChanges[0].operationId }));
  assert.equal(undoPreview.undoable, false);
  assert.equal(undoPreview.route, "backup");
  assert.equal(undoPreview.category, "backup_only");
  assert.deepEqual(undoPreview.warnings, ["backup_only"]);
  const undoExec = await call(server, "undo", { action: "execute", operationId: visibleChanges[0].operationId, expectedDigest: "0".repeat(32) });
  assertError(undoExec, "undo", "undo_not_reversible");
  // operation_log tool filter enum accepts the new write tool only.
  assertError(await call(server, "operation_log", { tool: "library_update" }), "operation_log", "invalid_request");
  const opsByNewTool = parseResult(await call(server, "operation_log", { tool: "record_paper_decisions", limit: 1 }));
  assert.equal(opsByNewTool.records.returned, 1);

  // 11. Privacy: no sentinel/title/tag/native error text or free text anywhere.
  for (const [key, value] of env.storage.entries()) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const sentinel of SENTINELS) assert.equal(text.includes(sentinel), false, "store leak " + key);
  }
  for (const line of env.logs) {
    for (const sentinel of SENTINELS) assert.equal(line.includes(sentinel), false);
  }
  assert.equal(env.logs.some((l) => l.includes("record_paper_decisions") && l.includes("verified changed=")), true);
  // Nothing in the library was saved or modified by decision recording.
  assert.equal(env.counters.saveTx, 0);
  assert.equal(env.counters.getTags, 0);
});

function decisionKey(record) {
  return `${record.libraryID}|${record.scope}|${record.itemKey}`;
}

test("record_paper_decisions: validation errors never pollute existing records", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const env = makeEnv({ writeEnabled: true });
  setupFourTargets(env);
  const server = new mod.StreamableMCPServer();
  const { executed } = await runPreviewAndExecute(server, env, { scope: SCOPE, decisions: FULL_BATCH });
  assert.equal(executed.verified, true);
  const baselineRaw = env.rawStore();
  const baselineRecords = env.storeRecords();
  const writesBefore = env.setCalls(STORE_KEY).length;

  const body = { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }] };
  const preview = parseResult(await call(server, "record_paper_decisions", body));
  const badInputs = [
    null, undefined, [], [SENTINELS[4]], 1, true, "str",
    {},
    { scope: "bad scope! " + SENTINELS[4], decisions: [{ itemKey: "TGT00001", decision: "checked" }] },
    { scope: "-bad", decisions: [{ itemKey: "TGT00001", decision: "checked" }] },
    { scope: "a".repeat(65), decisions: [{ itemKey: "TGT00001", decision: "checked" }] },
    { scope: SCOPE },
    { scope: SCOPE, decisions: [] },
    { scope: SCOPE, decisions: "x" },
    { scope: SCOPE, decisions: Array(101).fill({ itemKey: "TGT00001", decision: "checked" }) },
    { scope: SCOPE, decisions: [{ itemKey: sentinelKey(), decision: "checked" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "reviewed" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked", reasonCode: "other" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked", reasonCode: "duplicate" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "excluded" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "excluded", reasonCode: "parse_failed" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "excluded", reasonCode: "missing_attachment" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "excluded", reasonCode: SENTINELS[4] }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "blocked" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "blocked", reasonCode: "duplicate" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked", note: SENTINELS[4] }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked", extra: 1 }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }, { itemKey: "TGT00001", decision: "excluded", reasonCode: "other" }] },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], extra: true },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: "yes" },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: false, expectedDigest: "a".repeat(32) },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], expectedDigest: "a".repeat(32) },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: true },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: true, expectedDigest: "XYZ" },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: true, expectedDigest: "A".repeat(32) },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: true, expectedDigest: "a".repeat(31) },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryID: 0 },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryRef: "group/x" },
    { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryRef: "user", libraryID: 2 },
  ];
  for (const input of badInputs) {
    const res = await call(server, "record_paper_decisions", input);
    assert.equal(res.error?.code, -32603, JSON.stringify(input));
    assert.equal(res.result, undefined);
    assert.equal(JSON.stringify(res).includes(SENTINELS[4]), false);
    const code = res.error.data?.code;
    assert.ok(["invalid_request", "preview_required", "conflicting_library"].includes(code), code + " " + res.error.message);
    assert.ok(res.error.message.startsWith(`Error executing record_paper_decisions: ${code}: `));
  }
  // Specific stable codes.
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], execute: true }), "record_paper_decisions", "preview_required");
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryID: 0 }), "record_paper_decisions", "invalid_request");
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryRef: "user", libraryID: 2 }), "record_paper_decisions", "conflicting_library");
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryRef: "group/99" }), "record_paper_decisions", "unknown_library");
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }], libraryID: 9 }), "record_paper_decisions", "unknown_library");
  assertError(await call(server, "record_paper_decisions", { ...body, execute: true, expectedDigest: preview.previewDigest.slice(0, 31) }), "record_paper_decisions", "invalid_request");

  // Unavailable targets: unknown key, trashed item, note, other library.
  const goodDigest = preview.previewDigest;
  for (const badDecision of [
    { itemKey: "MISSING9", decision: "checked" },
    { itemKey: "TGT00005", decision: "checked" },
    { itemKey: "TGT00006", decision: "checked" },
  ]) {
    const req = { scope: SCOPE, decisions: [body.decisions[0], badDecision] };
    assertError(await call(server, "record_paper_decisions", req), "record_paper_decisions", "target_unavailable");
    assertError(await call(server, "record_paper_decisions", { ...req, execute: true, expectedDigest: goodDigest }), "record_paper_decisions", "target_unavailable");
  }
  assert.equal(env.rawStore(), baselineRaw);
  assert.deepEqual(env.storeRecords(), baselineRecords);
  assert.equal(env.rawStore(), baselineRaw);
  assert.equal(env.setCalls(STORE_KEY).length, writesBefore);
  // No sentinel or input text was echoed or persisted by any failed call.
  for (const res of env.logs) for (const s of SENTINELS) assert.equal(res.includes(s), false);
  for (const value of env.storage.values()) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const s of SENTINELS) assert.equal(text.includes(s), false);
  }
  function sentinelKey() { return SENTINELS[4].slice(0, 8); }
});

test("record_paper_decisions: stale preview, corrupt store and capacity", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const env = makeEnv({ writeEnabled: true });
  setupFourTargets(env);
  const server = new mod.StreamableMCPServer();
  // Preview for TGT00001 on an empty store, then an external change records a
  // different decision for the same key; executing the old preview must be
  // rejected as stale with the fresh digest and zero writes.
  const body = { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }] };
  const preview = parseResult(await call(server, "record_paper_decisions", body));
  env.setStore([{
    version: 1, libraryID: 1, scope: SCOPE, itemKey: "TGT00001", decision: "excluded", reasonCode: "other",
    revision: 1, recordedAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
  }]);
  const externalRaw = env.rawStore();
  const stale = await call(server, "record_paper_decisions", { ...body, execute: true, expectedDigest: preview.previewDigest });
  assertError(stale, "record_paper_decisions", "preview_stale");
  assert.match(stale.error.data.currentDigest, HEX32);
  assert.notEqual(stale.error.data.currentDigest, preview.previewDigest);
  assert.equal(env.rawStore(), externalRaw);
  // A fresh preview digest computed against the changed state executes and
  // updates the external record by incrementing its revision.
  const freshPreview = parseResult(await call(server, "record_paper_decisions", body));
  assert.equal(freshPreview.previewDigest, stale.error.data.currentDigest);
  assert.deepEqual(freshPreview.counts, { targets: 1, create: 0, update: 1, unchanged: 0, changed: 1 });
  const exec = parseResult(await call(server, "record_paper_decisions", { ...body, execute: true, expectedDigest: freshPreview.previewDigest }));
  assert.equal(exec.changed, true);
  assert.equal(exec.decisions[0].revision, 2);
  assert.equal(env.storeRecords().length, 1);
  assert.equal(env.storeRecords()[0].decision, "checked");
  assert.equal(env.storeRecords()[0].revision, 2);
  // An unrelated key elsewhere in the same scope does not stale a preview for
  // other keys: the digest covers only the request keys' state.
  const pA = parseResult(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00002", decision: "checked" }] }));
  env.setStore([...env.storeRecords(), {
    version: 1, libraryID: 1, scope: "other-scope", itemKey: "TGT00003", decision: "checked", reasonCode: null,
    revision: 1, recordedAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
  }]);
  const execA = parseResult(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00002", decision: "checked" }], execute: true, expectedDigest: pA.previewDigest }));
  assert.equal(execA.changed, true);
  // Reset the store to the two scope records for the corruption checks below.
  env.setStore(env.storeRecords().filter((r) => r.scope === SCOPE));

  // Corrupt stores fail closed and are never overwritten.
  for (const corrupt of ["{bad json", "{}", "null", 42, JSON.stringify([{ version: 1 }]), JSON.stringify([{ ...env.storeRecords()[0], decision: "checked", reasonCode: "other" }])]) {
    env.storage.set(STORE_KEY, corrupt);
    assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00003", decision: "checked" }] }), "record_paper_decisions", "store_corrupt");
    assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00003", decision: "checked" }], execute: true, expectedDigest: "0".repeat(32) }), "record_paper_decisions", "store_corrupt");
    assert.equal(env.storage.get(STORE_KEY), corrupt);
  }
  // Unreadable store.
  env.storage.delete(STORE_KEY);
  env.hooks.get = (key) => (key === STORE_KEY ? { throw: true } : null);
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "TGT00003", decision: "checked" }] }), "record_paper_decisions", "store_unavailable");
  env.hooks.get = null;

  // Capacity: 499 existing records + 2 new = 501 > 500 -> preview warns,
  // execute refuses with zero changes. An update/unchanged batch still fits.
  const records = [];
  for (let i = 0; i < 499; i++) {
    records.push({
      version: 1, libraryID: 1, scope: "bulk", itemKey: "B" + String(i).padStart(7, "0"),
      decision: "checked", reasonCode: null, revision: 1,
      recordedAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
    });
  }
  records.push({
    version: 1, libraryID: 1, scope: SCOPE, itemKey: "TGT00001", decision: "checked", reasonCode: null,
    revision: 1, recordedAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
  });
  assert.equal(records.length, 500);
  env.setStore(records);
  const rawAtCapacity = env.rawStore();
  const overBody = {
    scope: SCOPE,
    decisions: [
      { itemKey: "TGT00002", decision: "checked" },
      { itemKey: "TGT00001", decision: "excluded", reasonCode: "other" },
    ],
  };
  const overPreview = parseResult(await call(server, "record_paper_decisions", overBody));
  assert.deepEqual(overPreview.capacity, { limit: 500, current: 500, after: 501, exceeded: true });
  assert.deepEqual(overPreview.warnings, ["capacity_exceeded"]);
  assert.equal(overPreview.counts.create, 1);
  assert.equal(overPreview.counts.update, 1);
  const overExec = await call(server, "record_paper_decisions", { ...overBody, execute: true, expectedDigest: overPreview.previewDigest });
  assertError(overExec, "record_paper_decisions", "capacity_exceeded");
  assert.equal(env.rawStore(), rawAtCapacity);
  // At capacity, updating an existing record needs no new slot.
  const fitBody = { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "excluded", reasonCode: "other" }] };
  const fitPreview = parseResult(await call(server, "record_paper_decisions", fitBody));
  assert.deepEqual(fitPreview.capacity, { limit: 500, current: 500, after: 500, exceeded: false });
  assert.deepEqual(fitPreview.warnings, []);
  const fitExec = parseResult(await call(server, "record_paper_decisions", { ...fitBody, execute: true, expectedDigest: fitPreview.previewDigest }));
  assert.equal(fitExec.changed, true);
  assert.equal(env.storeRecords().length, 500);
  assert.equal(env.storeRecords().find((r) => r.scope === SCOPE && r.itemKey === "TGT00001").revision, 2);
});

test("record_paper_decisions: write failure, read-back mismatch and recovery honesty", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const env = makeEnv({ writeEnabled: true });
  setupFourTargets(env);
  const server = new mod.StreamableMCPServer();
  const body = { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "checked" }] };
  const preview = parseResult(await call(server, "record_paper_decisions", body));
  const execArgs = { ...body, execute: true, expectedDigest: preview.previewDigest };

  // 1. Prefs.set throws: nothing written, reported as write_failed with
  // recovery attempted and confirmed (absent stays absent).
  env.hooks.set = (key) => (key === STORE_KEY ? { throw: true } : null);
  const res1 = await call(server, "record_paper_decisions", execArgs);
  assertError(res1, "record_paper_decisions", "write_failed");
  assert.deepEqual(res1.error.data.recovery, { attempted: true, recovered: true });
  assert.equal(env.rawStore(), undefined);
  assert.equal(JSON.stringify(res1).includes(SENTINELS[3]), false);
  env.hooks.set = null;

  // Establish an existing stored record to protect during recovery.
  const first = parseResult(await call(server, "record_paper_decisions", execArgs));
  assert.equal(first.changed, true);
  const goodRaw = env.rawStore();
  const updateBody = { scope: SCOPE, decisions: [{ itemKey: "TGT00001", decision: "blocked", reasonCode: "other" }, { itemKey: "TGT00002", decision: "checked" }] };
  const preview2 = parseResult(await call(server, "record_paper_decisions", updateBody));
  const exec2Args = { ...updateBody, execute: true, expectedDigest: preview2.previewDigest };

  // 2. Write throws once while a previous value exists -> the restore write
  // succeeds and the previous raw snapshot is confirmed.
  let throwOnce = true;
  env.hooks.set = (key) => {
    if (key === STORE_KEY && throwOnce) {
      throwOnce = false;
      return { throw: true };
    }
    return null;
  };
  const res2 = await call(server, "record_paper_decisions", exec2Args);
  assertError(res2, "record_paper_decisions", "write_failed");
  assert.deepEqual(res2.error.data.recovery, { attempted: true, recovered: true });
  assert.equal(env.rawStore(), goodRaw);
  env.hooks.set = null;

  // 3. Read-back mismatch: the first read after writing returns a damaged
  // value; recovery restores the previous raw snapshot, confirms it and
  // reports readback_mismatch honestly.
  let armOnce = true;
  let damageGetOnce = false;
  env.hooks.set = (key) => {
    if (key === STORE_KEY && armOnce) {
      armOnce = false;
      damageGetOnce = true;
    }
    return null;
  };
  env.hooks.get = (key) => {
    if (key === STORE_KEY && damageGetOnce) {
      damageGetOnce = false;
      const parsed = JSON.parse(env.storage.get(STORE_KEY));
      parsed[0].decision = "checked";
      parsed[0].reasonCode = null;
      return { override: JSON.stringify(parsed) };
    }
    return null;
  };
  const res3 = await call(server, "record_paper_decisions", exec2Args);
  assertError(res3, "record_paper_decisions", "readback_mismatch");
  assert.deepEqual(res3.error.data.recovery, { attempted: true, recovered: true });
  assert.equal(env.rawStore(), goodRaw);
  env.hooks.set = null;
  env.hooks.get = null;

  // 4. Recovery cannot be confirmed: set throws and get also fails while
  // recovering, reporting recovery_failed with recovered false.
  let getFailAfterWrite = false;
  env.hooks.set = (key) => {
    if (key === STORE_KEY) {
      getFailAfterWrite = true;
      return { throw: true };
    }
    return null;
  };
  env.hooks.get = (key) => (key === STORE_KEY && getFailAfterWrite ? { throw: true } : null);
  const res4 = await call(server, "record_paper_decisions", exec2Args);
  assertError(res4, "record_paper_decisions", "recovery_failed");
  assert.deepEqual(res4.error.data.recovery, { attempted: true, recovered: false });
  env.hooks.set = null;
  env.hooks.get = null;
  assert.equal(env.rawStore(), goodRaw);
  // The previous record is still intact and readable after all failures.
  const cov = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: ["TGT00001", "TGT00002"] }));
  assert.equal(cov.items[0].status, "checked");
  assert.equal(cov.items[0].decision.revision, 1);
  assert.equal(cov.items[1].status, "blocked_missing_attachment");
  assert.equal(cov.items[1].decision, null);
  // Failed calls never echo native error text.
  for (const res of [res1, res2, res3, res4]) {
    assert.equal(JSON.stringify(res).includes(SENTINELS[3]), false);
    assert.deepEqual(Object.keys(res.error.data).sort(), ["code", "recovery"]);
  }
});

test("record_paper_decisions: other library and other scope isolation", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const env = makeEnv({ writeEnabled: true });
  const lib2Item = env.addItem("regular", "LIB20001", { libraryID: 2 });
  env.addItem("regular", "LIB10001");
  const server = new mod.StreamableMCPServer();
  // Same scope, different library records go to that library only.
  const body = { scope: SCOPE, libraryRef: "group/42", decisions: [{ itemKey: "LIB20001", decision: "excluded", reasonCode: "not_relevant" }] };
  const preview = parseResult(await call(server, "record_paper_decisions", body));
  assert.deepEqual(preview.library, { libraryID: 2, libraryRef: "group/42" });
  const exec = parseResult(await call(server, "record_paper_decisions", { ...body, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(exec.changed, true);
  assert.deepEqual(exec.library, { libraryID: 2, libraryRef: "group/42" });
  const stored = env.storeRecords();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].libraryID, 2);
  assert.equal(stored[0].scope, SCOPE);
  // Library 1 does not see library 2's decision for the same scope; the same
  // key does not exist there at all.
  const covUser = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: ["LIB10001"] }));
  assert.equal(covUser.decisions.scopeTotal, 0);
  assert.equal(covUser.items[0].status, "blocked_missing_attachment");
  // Library 2 view shows the excluded decision.
  const covGroup = parseResult(await call(server, "review_coverage", { scope: SCOPE, libraryRef: "group/42", itemKeys: ["LIB20001"] }));
  assert.equal(covGroup.items[0].status, "excluded");
  assert.equal(covGroup.items[0].reasonCode, "not_relevant");
  assert.deepEqual(covGroup.decisions, { scopeTotal: 1, applied: 1 });
  // Recording for a library-2 key without a library selector uses the user
  // library and fails closed as target_unavailable.
  assertError(await call(server, "record_paper_decisions", { scope: SCOPE, decisions: [{ itemKey: "LIB20001", decision: "checked" }] }), "record_paper_decisions", "target_unavailable");
  // Library-2 coverage looked up in library 1 reports explicitly unavailable.
  const cross = parseResult(await call(server, "review_coverage", { scope: SCOPE, itemKeys: ["LIB20001"] }));
  assert.equal(cross.items[0].status, "unavailable");
  assert.equal(cross.items[0].reasonCode, "not_found");
  void lib2Item;
});

test("record_paper_decisions: old tools keep their order and behaviour", async () => {
  const mod = await loadAll();
  mod.resetOperationLogStateForTests();
  const env = makeEnv({ writeEnabled: true });
  setupFourTargets(env);
  const server = new mod.StreamableMCPServer();
  const defs = server.getToolDefinitions();
  assert.deepEqual(defs.slice(0, 40).map((t) => t.name), OLD_40);
  assert.equal(defs[40].name, "review_coverage");
  assert.equal(defs[41].name, "record_paper_decisions");
  assert.equal(defs.some((t) => t.name === "library_update"), false);
  // Old operation_log still reads records and validates its full filter.
  const logEmpty = parseResult(await call(server, "operation_log", {}));
  assert.equal(logEmpty.records.total, 0);
  const cap = parseResult(await call(server, "operation_log", { action: "capabilities" }));
  assert.equal(cap.categories.reversible.length + cap.categories.trash_restorable.length + cap.categories.backup_only.length, 53);
  // Old read tool still works.
  const settings = parseResult(await call(server, "library_settings", {}));
  assert.equal(settings.preferences.count, 14);
  const list = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ALL_TOOLS);
  assert.equal(list.result.tools.length, 51);
});
