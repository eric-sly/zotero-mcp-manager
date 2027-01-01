// Synthetic tests for review_coverage (read-only review coverage) and for the
// record_paper_decisions registration/schema/gating surface. Runs entirely on
// in-memory mock Zotero objects; no live Zotero, profile, database, file
// system library data or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const STORE_KEY = "extensions.zotero.zotero-mcp-manager.reviewDecisions.records.v1";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';
const READ_TOOLS_OLD = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings", "operation_log",
];
const WRITE_TOOLS_OLD = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings", "undo",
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
const NEW_READS = ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"];
const READ_TOOLS = [...READ_TOOLS_OLD, "review_coverage", "audit_library", "batch_task", ...NEW_READS];
const WRITE_TOOLS = [...WRITE_TOOLS_OLD, "record_paper_decisions", "batch_task_control", "papervault_export"];
const ALL_TOOLS = [...OLD_40, "review_coverage", "record_paper_decisions", "audit_library", "batch_task", "batch_task_control", ...NEW_READS, "papervault_export"];
const STATUSES = [
  "checked", "excluded", "blocked_missing_attachment", "blocked_parse_failed",
  "blocked_other", "not_processed", "unavailable",
];
const EXCLUDED_REASONS = ["duplicate", "out_of_scope", "not_relevant", "unavailable", "language", "other"];
const BLOCKED_REASONS = ["missing_attachment", "parse_failed", "other"];
const UNAVAILABLE_REASONS = ["not_found", "lookup_failed", "in_trash", "not_regular_item"];
const HEX32 = /^[0-9a-f]{32}$/;
const SENTINELS = [
  "M14COV_SENTINEL_TITLE_11", "M14COV_SENTINEL_TAG_12",
  "M14COV_SENTINEL_NOTE_13", "M14COV_NATIVE_SECRET_14",
];

let bundlePromise;
function loadAll() {
  bundlePromise ??= (async () => {
    const { outputFiles } = await build({
      stdin: {
        contents: [
          'export { StreamableMCPServer } from "./src/modules/streamableMCPServer.ts";',
          'export * from "./src/modules/reviewCoverage.ts";',
          'export * from "./src/modules/toolAccess.ts";',
          'export * from "./src/modules/librarySettings.ts";',
        ].join("\n"),
        resolveDir: ROOT,
        sourcefile: "m14-review-coverage-entry.ts",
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
  const counters = { lookup: 0, getAsync: 0, loadAllData: 0, getAttachments: 0, getTags: 0, getIndexedState: 0 };
  const itemsByKey = new Map();
  const itemsById = new Map();
  let nextId = 500;
  const lookupFailures = new Set();
  const lookupMismatch = new Set();

  class MockItem {
    constructor(kind, fields = {}) {
      this.id = fields.id ?? nextId++;
      this.key = fields.key ?? "ITEM" + String(this.id).padStart(4, "0");
      this.libraryID = fields.libraryID ?? 1;
      this.kind = kind;
      this.deleted = fields.deleted === true;
      this.attachments = fields.attachments ? [...fields.attachments] : [];
      this.title = fields.title ?? SENTINELS[0];
      this.tags = fields.tags ? [...fields.tags] : [];
      this.attachmentContentType = fields.attachmentContentType ?? "";
      if (fields.attachmentsFail) this.attachmentsFail = true;
      if (fields.loadFail) this.loadFail = true;
      itemsByKey.set(this.key + "@" + this.libraryID, this);
      itemsById.set(this.id, this);
    }
    async loadAllData() {
      counters.loadAllData += 1;
      if (this.loadFail) throw new Error(SENTINELS[3]);
    }
    async getAttachments() {
      counters.getAttachments += 1;
      if (this.attachmentsFail) throw new Error(SENTINELS[3]);
      return [...this.attachments];
    }
    isRegularItem() { return this.kind === "regular"; }
    isAttachment() { return this.kind === "attachment"; }
    isNote() { return this.kind === "note"; }
    getTags() { counters.getTags += 1; return this.tags.map((t) => ({ ...t })); }
    getCollections() { return []; }
  }
  function addItem(kind, key, fields = {}) {
    const it = new MockItem(kind, { ...fields, key });
    return it;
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
        if (lookupFailures.has(key)) throw new Error(SENTINELS[3]);
        const found = itemsByKey.get(key + "@" + lib) || null;
        if (found && lookupMismatch.has(key)) return { ...found, key: "ZZZZZZZZ" };
        return found;
      },
      async getAsync(id) { counters.getAsync += 1; return itemsById.get(id) || null; },
      get(id) { return itemsById.get(id) || null; },
    },
    FullText: {
      getIndexedState() { counters.getIndexedState += 1; throw new Error("index state must never be read"); },
    },
  };
  const env = {
    logs, storage, calls, hooks, counters, zotero,
    addItem,
    setStore: (records) => storage.set(STORE_KEY, JSON.stringify(records)),
    rawStore: () => storage.get(STORE_KEY),
    getCalls: () => calls.filter((c) => c.op === "get"),
    setCalls: () => calls.filter((c) => c.op === "set"),
    clearCalls: () => calls.filter((c) => c.op === "clear"),
    markLookupFailure: (key) => lookupFailures.add(key),
    markLookupMismatch: (key) => lookupMismatch.add(key),
  };
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    logError: (...args) => logs.push(args.map(String).join(" ")),
    debug() {},
  };
  globalThis.Zotero = zotero;
  return env;
}

function decision(overrides = {}) {
  const now = "2026-12-27T00:00:00.000Z";
  return {
    version: 1, libraryID: 1, scope: "s1", itemKey: "AAAA1111",
    decision: "checked", reasonCode: null, revision: 1,
    recordedAt: now, updatedAt: now, ...overrides,
  };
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
  if (code) {
    assert.equal(res.error.data?.code, code, res.error.message);
    assert.ok(res.error.message.startsWith(`Error executing ${tool}: ${code}: `), res.error.message);
  }
}

test("review_coverage: registry, order, strict schema, visibility and disabled gating", async () => {
  const mod = await loadAll();
  assert.equal(mod.REVIEW_DECISIONS_PREF_KEY, STORE_KEY);
  assert.deepEqual(Object.keys(mod.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(Object.keys(mod.TOOL_ACCESS).length, 51);
  assert.equal(ALL_TOOLS.filter((n) => mod.TOOL_ACCESS[n] === "read").length, 30);
  assert.equal(ALL_TOOLS.filter((n) => mod.TOOL_ACCESS[n] === "write").length, 21);
  assert.equal(mod.TOOL_ACCESS.review_coverage, "read");
  assert.equal(mod.TOOL_ACCESS.record_paper_decisions, "write");
  assert.equal(mod.TOOL_ACCESS.operation_log, "read");
  assert.equal(mod.TOOL_ACCESS.undo, "write");
  assert.equal("library_update" in mod.TOOL_ACCESS, false);
  // Old 22 read / 18 write keep their relative order as a prefix.
  const readOrder = Object.keys(mod.TOOL_ACCESS).filter((n) => mod.TOOL_ACCESS[n] === "read");
  const writeOrder = Object.keys(mod.TOOL_ACCESS).filter((n) => mod.TOOL_ACCESS[n] === "write");
  assert.deepEqual(readOrder, READ_TOOLS);
  assert.deepEqual(writeOrder, WRITE_TOOLS);
  assert.deepEqual(readOrder.slice(0, 22), READ_TOOLS_OLD);
  assert.deepEqual(writeOrder.slice(0, 18), WRITE_TOOLS_OLD);
  assert.equal(readOrder.at(-1), "research_status");
  assert.equal(readOrder.at(-5), "parse_resources");
  assert.equal(readOrder.at(-6), "batch_task");
  assert.equal(readOrder.at(-7), "audit_library");
  assert.equal(readOrder.at(-8), "review_coverage");
  assert.equal(writeOrder.at(-1), "papervault_export");
  assert.equal(writeOrder.at(-2), "batch_task_control");
  assert.equal(writeOrder.at(-3), "record_paper_decisions");

  const env = makeEnv({ writeEnabled: false });
  assert.deepEqual(mod.getVisibleToolNames(), READ_TOOLS);
  env.storage.set(PREF_KEY, true);
  assert.deepEqual(mod.getVisibleToolNames(), ALL_TOOLS);
  env.storage.set(PREF_KEY, false);

  const defs = mod.StreamableMCPServer.prototype.getToolDefinitions();
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  assert.equal(defs.length, 51);
  assert.deepEqual(defs.slice(0, 40).map((t) => t.name), OLD_40);
  const cov = defs.find((t) => t.name === "review_coverage");
  const rec = defs.find((t) => t.name === "record_paper_decisions");
  assert.ok(cov && rec);
  for (const def of [cov, rec]) {
    assert.equal(def.inputSchema.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(def), /\b[FM]\d{2}\b/);
  }
  assert.deepEqual(Object.keys(cov.inputSchema.properties).sort(), ["itemKeys", "libraryID", "libraryRef", "scope"]);
  assert.deepEqual(cov.inputSchema.required.slice().sort(), ["itemKeys", "scope"]);
  assert.deepEqual(Object.keys(rec.inputSchema.properties).sort(), ["decisions", "execute", "expectedDigest", "libraryID", "libraryRef", "scope"]);
  assert.deepEqual(rec.inputSchema.required.slice().sort(), ["decisions", "scope"]);
  const itemSchema = rec.inputSchema.properties.decisions.items;
  assert.equal(itemSchema.additionalProperties, false);
  assert.deepEqual(itemSchema.required.slice().sort(), ["decision", "itemKey"]);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validateCov = ajv.compile(cov.inputSchema);
  const validateRec = ajv.compile(rec.inputSchema);
  assert.equal(validateCov({ scope: "s1", itemKeys: ["ABCD1234"] }), true);
  assert.equal(validateCov({ scope: "s1", itemKeys: [] }), false);
  assert.equal(validateCov({ scope: "s1", itemKeys: ["ABCD1234"], extra: true }), false);
  assert.equal(validateCov({ scope: "-bad", itemKeys: ["ABCD1234"] }), false);
  assert.equal(validateCov({ scope: "s1", itemKeys: ["bad"] }), false);
  assert.equal(validateCov({ scope: "s1", itemKeys: Array(201).fill("ABCD1234") }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked" }] }), true);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked", reasonCode: "other" }] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "excluded" }] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "excluded", reasonCode: "duplicate" }] }), true);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "excluded", reasonCode: "parse_failed" }] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "blocked" }] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "blocked", reasonCode: "parse_failed" }] }), true);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "blocked", reasonCode: "duplicate" }] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked", extra: 1 }] }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked" }], execute: true }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked" }], execute: false, expectedDigest: "a".repeat(32) }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked" }], expectedDigest: "a".repeat(32) }), false);
  assert.equal(validateRec({ scope: "s1", decisions: [{ itemKey: "ABCD1234", decision: "checked" }], execute: true, expectedDigest: "a".repeat(32) }), true);

  // Disabled: review_coverage is callable and strictly read-only; the write
  // tool is rejected before parsing or state access for valid and malformed
  // arguments alike.
  env.addItem("regular", "AAAA1111");
  const server = new mod.StreamableMCPServer();
  const list = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), READ_TOOLS);
  assert.equal(list.result.tools.some((t) => t.name === "record_paper_decisions"), false);
  assert.equal(list.result.tools.some((t) => t.name === "library_update"), false);
  env.calls.length = 0;
  const status = parseResult(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"] }));
  assert.equal(status.success, true);
  assert.equal(status.readOnly, true);
  assert.equal(status.executed, false);
  assert.equal(status.mode, "review_coverage");
  assert.equal(status.version, 1);
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.ok(env.getCalls().every((c) => c.key === STORE_KEY && c.global === true));

  const sentinel = SENTINELS[0];
  const badArgs = [
    { scope: "s1", decisions: [{ itemKey: "AAAA1111", decision: "checked" }] },
    { scope: "s1", decisions: [{ itemKey: "AAAA1111", decision: "checked" }], execute: true, expectedDigest: "a".repeat(32) },
    { scope: sentinel, decisions: [] }, {}, [sentinel], sentinel, null, 7, true,
  ];
  env.calls.length = 0;
  const before = { lookup: env.counters.lookup, getAsync: env.counters.getAsync };
  for (const args of badArgs) {
    const res = await call(server, "record_paper_decisions", args);
    assert.equal(res.error?.code, -32603);
    assert.equal(res.error?.message, "Error executing record_paper_decisions: " + DISABLED_MESSAGE);
    assert.equal(res.result, undefined);
    assert.equal(JSON.stringify(res).includes(sentinel), false);
  }
  assert.ok(env.getCalls().every((c) => c.key === PREF_KEY));
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.equal(env.counters.lookup, before.lookup);
  assert.equal(env.counters.getAsync, before.getAsync);
});

test("review_coverage: classification, priority, dedupe, reasons and conservation", async () => {
  const mod = await loadAll();
  const env = makeEnv({
    writeEnabled: false,
    prefs: {
      // Applied for scope s1 in library 1
      [STORE_KEY]: JSON.stringify([
        decision({ itemKey: "AAAA0001", decision: "checked", reasonCode: null }),
        decision({ itemKey: "AAAA0002", decision: "excluded", reasonCode: "duplicate", revision: 2 }),
        decision({ itemKey: "AAAA0003", decision: "blocked", reasonCode: "missing_attachment" }),
        decision({ itemKey: "AAAA0004", decision: "blocked", reasonCode: "parse_failed" }),
        decision({ itemKey: "AAAA0005", decision: "blocked", reasonCode: "other" }),
        decision({ itemKey: "AAAA0010", decision: "checked", reasonCode: null }), // trashed below
        // Other scope / other library must not leak into s1@1.
        decision({ scope: "s2", itemKey: "AAAA0006", decision: "excluded", reasonCode: "out_of_scope" }),
        decision({ libraryID: 2, itemKey: "AAAA0007", decision: "checked", reasonCode: null }),
      ]),
    },
  });
  const pdf = env.addItem("attachment", "PDF00001", { attachmentContentType: "application/pdf" });
  const html = env.addItem("attachment", "HTM00001", { attachmentContentType: "text/html" });
  const trashedAtt = env.addItem("attachment", "PDF00002", { attachmentContentType: "application/pdf", deleted: true });
  // AAAA0001: checked by caller, has a PDF attachment.
  env.addItem("regular", "AAAA0001", { attachments: [pdf.id, html.id, trashedAtt.id] });
  // AAAA0002: excluded duplicate, has attachment.
  env.addItem("regular", "AAAA0002", { attachments: [pdf.id] });
  // AAAA0003: blocked/missing_attachment recorded, actually has an attachment.
  env.addItem("regular", "AAAA0003", { attachments: [html.id] });
  env.addItem("regular", "AAAA0004"); // blocked/parse_failed, no attachment
  env.addItem("regular", "AAAA0005"); // blocked/other
  // AAAA0006: no decision in s1, has PDF (s2 decision must not apply) -> not_processed.
  env.addItem("regular", "AAAA0006", { attachments: [pdf.id], tags: [{ tag: "#MinerU-Parsed", type: 0 }] });
  // AAAA0007: no decision in library 1, has attachment, library-2 decision ignored.
  env.addItem("regular", "AAAA0007", { attachments: [html.id] });
  // AAAA0008: no decision, no attachment -> plugin missing_attachment.
  env.addItem("regular", "AAAA0008");
  // AAAA0009: no decision, attachment enumeration fails -> attachmentCount null, not_processed.
  env.addItem("regular", "AAAA0009", { attachmentsFail: true });
  // AAAA0010: trashed with a recorded checked decision -> unavailable in_trash.
  env.addItem("regular", "AAAA0010", { deleted: true, attachments: [pdf.id] });
  // AAAA0011: note (not regular) -> unavailable not_regular_item.
  env.addItem("note", "AAAA0011");
  // AAAA0012: unknown key -> not_found.
  // AAAA0013: lookup throws -> lookup_failed.
  env.markLookupFailure("AAAA0013");
  // AAAA0014: lookup identity mismatch -> lookup_failed.
  env.addItem("regular", "AAAA0014", { attachments: [pdf.id] });
  env.markLookupMismatch("AAAA0014");
  const server = new mod.StreamableMCPServer();
  env.calls.length = 0;
  const inputKeys = [
    "AAAA0001", "AAAA0002", "AAAA0003", "AAAA0004", "AAAA0005",
    "AAAA0006", "AAAA0007", "AAAA0009", "AAAA0008",
    "AAAA0010", "AAAA0011", "AAAA0012", "AAAA0013", "AAAA0014",
    "AAAA0001", "AAAA0008", // duplicates
  ];
  const data = parseResult(await call(server, "review_coverage", { scope: "s1", itemKeys: inputKeys }));
  // Explicit scope only; all decisions are for (library 1, scope s1): 6 records.
  assert.equal(data.scope, "s1");
  assert.deepEqual(data.library, { libraryID: 1, libraryRef: "user" });
  assert.deepEqual(data.targets, { inputCount: 16, uniqueCount: 14, duplicateCount: 2 });
  assert.equal(data.targetCount, 14);
  assert.deepEqual(data.statusModel, STATUSES);
  const expectedByKey = {
    AAAA0001: ["checked", null, "caller"],
    AAAA0002: ["excluded", "duplicate", "caller"],
    AAAA0003: ["blocked_missing_attachment", "missing_attachment", "caller"],
    AAAA0004: ["blocked_parse_failed", "parse_failed", "caller"],
    AAAA0005: ["blocked_other", "other", "caller"],
    AAAA0006: ["not_processed", null, "plugin"],
    AAAA0007: ["not_processed", null, "plugin"],
    AAAA0009: ["not_processed", null, "plugin"],
    AAAA0008: ["blocked_missing_attachment", "missing_attachment", "plugin"],
    AAAA0010: ["unavailable", "in_trash", "plugin"],
    AAAA0011: ["unavailable", "not_regular_item", "plugin"],
    AAAA0012: ["unavailable", "not_found", "plugin"],
    AAAA0013: ["unavailable", "lookup_failed", "plugin"],
    AAAA0014: ["unavailable", "lookup_failed", "plugin"],
  };
  // Order = first occurrence order after dedupe.
  assert.deepEqual(
    data.items.map((i) => i.key),
    ["AAAA0001", "AAAA0002", "AAAA0003", "AAAA0004", "AAAA0005", "AAAA0006", "AAAA0007", "AAAA0009", "AAAA0008", "AAAA0010", "AAAA0011", "AAAA0012", "AAAA0013", "AAAA0014"],
  );
  for (const item of data.items) {
    const [status, reason, source] = expectedByKey[item.key];
    assert.equal(item.status, status, item.key);
    assert.equal(item.reasonCode, reason, item.key);
    assert.equal(item.source, source, item.key);
  }
  const expectedCounts = {
    checked: 1, excluded: 1, blocked_missing_attachment: 2, blocked_parse_failed: 1,
    blocked_other: 1, not_processed: 3, unavailable: 5,
  };
  assert.deepEqual(data.counts, expectedCounts);
  assert.equal(Object.values(data.counts).reduce((a, b) => a + b, 0), data.targetCount);
  assert.deepEqual(data.reasons.excluded, { duplicate: 1, out_of_scope: 0, not_relevant: 0, unavailable: 0, language: 0, other: 0 });
  assert.deepEqual(data.reasons.blocked, { missing_attachment: 2, parse_failed: 1, other: 1 });
  assert.deepEqual(data.reasons.unavailable, { not_found: 1, lookup_failed: 2, in_trash: 1, not_regular_item: 1 });
  // Decisions: 6 records for this scope, only 5 applied (trashed target excluded).
  assert.deepEqual(data.decisions, { scopeTotal: 6, applied: 5 });
  const byKey = new Map(data.items.map((i) => [i.key, i]));
  // AAAA0001: caller-recorded checked; plugin verified the attachment facts.
  assert.deepEqual(byKey.get("AAAA0001").decision, { decision: "checked", reasonCode: null, revision: 1, updatedAt: "2026-12-27T00:00:00.000Z" });
  assert.deepEqual(byKey.get("AAAA0001").verified, { found: true, regularItem: true, deleted: false, attachmentCount: 2, pdfAttachmentCount: 1 });
  // Attachment presence never implies reviewed: no decision + PDF -> not_processed.
  assert.equal(byKey.get("AAAA0006").decision, null);
  assert.equal(byKey.get("AAAA0006").status, "not_processed");
  assert.equal(byKey.get("AAAA0006").source, "plugin");
  // Parse tags are never read or trusted.
  assert.equal(env.counters.getTags, 0);
  assert.equal(env.counters.getIndexedState, 0);
  // Missing attachment verified by plugin only when enumeration succeeded with 0.
  assert.deepEqual(byKey.get("AAAA0008").verified, { found: true, regularItem: true, deleted: false, attachmentCount: 0, pdfAttachmentCount: 0 });
  // Enumeration failure cannot be claimed as missing.
  assert.deepEqual(byKey.get("AAAA0009").verified, { found: true, regularItem: true, deleted: false, attachmentCount: null, pdfAttachmentCount: null });
  // Trashed item keeps its recorded decision visible but does not apply.
  assert.equal(byKey.get("AAAA0010").status, "unavailable");
  assert.equal(byKey.get("AAAA0010").decision.revision, 1);
  assert.deepEqual(byKey.get("AAAA0010").verified, { found: true, regularItem: null, deleted: true, attachmentCount: null, pdfAttachmentCount: null });
  assert.deepEqual(byKey.get("AAAA0012").verified, { found: false, regularItem: null, deleted: null, attachmentCount: null, pdfAttachmentCount: null });
  // Response body never leaks item titles/tags/native error text.
  const serialized = JSON.stringify(data);
  for (const sentinel of SENTINELS) assert.equal(serialized.includes(sentinel), false);
  // Strictly read-only: no set/clear, only reads of the decision store key.
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
  assert.ok(env.getCalls().length >= 1);
  assert.ok(env.getCalls().every((c) => c.key === STORE_KEY && c.global === true));
  assert.ok(env.logs.some((l) => l.startsWith("[StreamableMCP] review_coverage verified targets=14 checked=1 unavailable=5")));
});

test("review_coverage: group library scoping, empty store, callable Zotero", async () => {
  const mod = await loadAll();
  const env = makeEnv({
    writeEnabled: false,
    prefs: {
      [STORE_KEY]: JSON.stringify([
        decision({ libraryID: 2, itemKey: "GRP00001", decision: "excluded", reasonCode: "language" }),
        decision({ libraryID: 1, itemKey: "GRP00001", decision: "checked" }),
      ]),
    },
  });
  env.addItem("regular", "GRP00001", { libraryID: 2, attachments: [] });
  // Make the native Zotero global a callable object like the real runtime.
  const callable = function Zotero() {};
  for (const key of Object.keys(env.zotero)) callable[key] = env.zotero[key];
  globalThis.Zotero = callable;
  const server = new mod.StreamableMCPServer();
  const res = await server.processRequest({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "review_coverage", arguments: { scope: "s1", libraryRef: "group/42", itemKeys: ["GRP00001"] } },
  });
  const data = parseResult(res);
  assert.deepEqual(data.library, { libraryID: 2, libraryRef: "group/42" });
  assert.equal(data.items[0].status, "excluded");
  assert.equal(data.items[0].reasonCode, "language");
  assert.equal(data.items[0].source, "caller");
  assert.deepEqual(data.decisions, { scopeTotal: 1, applied: 1 });
  assert.equal(data.counts.excluded, 1);

  // Library 1 view of the same key sees only its own checked decision.
  const env1 = makeEnv({
    writeEnabled: false,
    prefs: {
      [STORE_KEY]: JSON.stringify([
        decision({ libraryID: 2, itemKey: "GRP00001", decision: "excluded", reasonCode: "language" }),
        decision({ libraryID: 1, itemKey: "GRP00001", decision: "checked" }),
      ]),
    },
  });
  env1.addItem("regular", "GRP00001", { attachments: [] });
  const server1 = new mod.StreamableMCPServer();
  const data1 = parseResult(await call(server1, "review_coverage", { scope: "s1", itemKeys: ["GRP00001"] }));
  assert.equal(data1.items[0].status, "checked");
  assert.equal(data1.decisions.scopeTotal, 1);

  // Absent store: empty decisions, never written.
  const envEmpty = makeEnv({ writeEnabled: false });
  envEmpty.addItem("regular", "EMPTY001");
  envEmpty.calls.length = 0;
  const server2 = new mod.StreamableMCPServer();
  const empty = parseResult(await call(server2, "review_coverage", { scope: "brand-new", itemKeys: ["EMPTY001"] }));
  assert.deepEqual(empty.decisions, { scopeTotal: 0, applied: 0 });
  assert.equal(empty.items[0].status, "blocked_missing_attachment");
  assert.equal(envEmpty.setCalls().length, 0);
  assert.equal(envEmpty.rawStore(), undefined);
  assert.deepEqual(envEmpty.getCalls().map((c) => c.key), [STORE_KEY]);
});

test("review_coverage: strict input, stable codes, store corruption and native failures", async () => {
  const mod = await loadAll();
  const env = makeEnv({ writeEnabled: false });
  env.addItem("regular", "AAAA1111");
  const server = new mod.StreamableMCPServer();
  const sentinel = SENTINELS[0];
  const badInputs = [
    null, undefined, sentinel, 7, true, [], [sentinel], {},
    { scope: "bad scope! " + sentinel, itemKeys: ["AAAA1111"] },
    { scope: "-bad", itemKeys: ["AAAA1111"] },
    { scope: "a".repeat(65), itemKeys: ["AAAA1111"] },
    { scope: "s1" },
    { scope: "s1", itemKeys: [] },
    { scope: "s1", itemKeys: ["AAAA1111", sentinel] },
    { scope: "s1", itemKeys: ["AAAA111"] },
    { scope: "s1", itemKeys: "AAAA1111" },
    { scope: "s1", itemKeys: ["AAAA1111"], extra: true },
    { scope: "s1", itemKeys: ["AAAA1111"], libraryID: 0 },
    { scope: "s1", itemKeys: ["AAAA1111"], libraryID: 1.5 },
    { scope: "s1", itemKeys: ["AAAA1111"], libraryRef: "group/0" },
    { scope: "s1", itemKeys: Array(201).fill("AAAA1111") },
  ];
  for (const input of badInputs) {
    const res = await call(server, "review_coverage", input);
    assertError(res, "review_coverage", "invalid_request");
    assert.equal(JSON.stringify(res).includes(sentinel), false);
  }
  // Explicit library errors.
  assertError(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"], libraryRef: "user", libraryID: 2 }), "review_coverage", "conflicting_library");
  assertError(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"], libraryRef: "group/99" }), "review_coverage", "unknown_library");
  assertError(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"], libraryID: 9 }), "review_coverage", "unknown_library");
  assert.equal(env.setCalls().length, 0);

  // Corrupt stores fail closed for reads and are never overwritten.
  const corruptValues = [
    "not-json", "{}", "null", "7", JSON.stringify([{ version: 1 }]),
    JSON.stringify([decision({ decision: "excluded", reasonCode: null })]),
    JSON.stringify([decision({ scope: "bad scope!" })]),
    JSON.stringify([decision(), decision()]),
    42,
  ];
  for (const value of corruptValues) {
    env.storage.set(STORE_KEY, value);
    const res = await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"] });
    assertError(res, "review_coverage", "store_corrupt");
    assert.equal(env.storage.get(STORE_KEY), value);
  }
  env.hooks.get = (key) => (key === STORE_KEY ? { throw: true } : null);
  assertError(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"] }), "review_coverage", "store_unavailable");
  env.hooks.get = null;
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);

  // Native Items API missing -> lookup cannot be verified, reported explicitly.
  env.storage.delete(STORE_KEY);
  const savedItems = globalThis.Zotero.Items;
  delete globalThis.Zotero.Items;
  const missingItems = parseResult(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"] }));
  assert.equal(missingItems.items[0].status, "unavailable");
  assert.equal(missingItems.items[0].reasonCode, "lookup_failed");
  globalThis.Zotero.Items = savedItems;
  // Successful response shape (log line).
  const ok = parseResult(await call(server, "review_coverage", { scope: "s1", itemKeys: ["AAAA1111"] }));
  assert.equal(ok.targetCount, 1);
});

test("review_coverage static boundary and whitelist isolation", async () => {
  const source = readFileSync(join(ROOT, "src", "modules", "reviewCoverage.ts"), "utf8");
  for (const token of [
    "Zotero.DB", "executeTransaction", "new Function", "fetch(", "XMLHttpRequest",
    "Zotero.HTTP", "saveTx", "eraseTx", "setField", "addTag", "setTags", "setNote",
    "mergeItems", "addToCollection", "setLocation", "eval(", "Services.io", "OS.File",
    "Zotero.File.putContents", "importFromURL", "downloadFile", "window.open",
    "deleted =", ".deleted=", "Services.prefs", "Components.classes", "HiddenBrowser",
    "addAvailablePDF", "addAvailableFile",
  ]) {
    assert.equal(source.includes(token), false, "forbidden token: " + token);
  }
  assert.doesNotMatch(source, /\b(SELECT|INSERT|UPDATE|DELETE)\b/);
  const settings = readFileSync(join(ROOT, "src", "modules", "librarySettings.ts"), "utf8");
  assert.equal(settings.includes("reviewDecisions"), false);
  assert.equal(settings.includes("reviewDecisions.records.v1" + '"'), false);
  // The module performs preference access only through the native Prefs API.
  assert.match(source, /getFn\.call\(prefs, REVIEW_DECISIONS_PREF_KEY, true\)/);
  assert.match(source, /setFn\.call\(prefs, REVIEW_DECISIONS_PREF_KEY/);
  const mod = await loadAll();
  // Non-whitelisted store key is rejected by the settings write whitelist.
  const env = makeEnv({ writeEnabled: true });
  env.addItem("regular", "AAAA1111");
  const server = new mod.StreamableMCPServer();
  const res = await call(server, "write_library_settings", {
    action: "set",
    changes: { "reviewDecisions.records.v1": "[]" },
  });
  assertError(res, "write_library_settings", "forbidden_preference");
  const settingsRead = parseResult(await call(server, "library_settings", {}));
  assert.equal(JSON.stringify(settingsRead).includes("reviewDecisions"), false);
});
