import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';

// Canonical order of the 51 tools as defined inline in handleToolsList(). The prior 45 preserve the baseline order and the five 2.3 read tools plus papervault_export are appended last.
const ALL_TOOLS = [
  "get_libraries",
  "search_library",
  "search_libraries",
  "search_annotations",
  "get_item_details",
  "get_annotations",
  "get_content",
  "get_collections",
  "search_collections",
  "get_collection_details",
  "get_collection_items",
  "get_subcollections",
  "create_collection",
  "update_collection",
  "delete_collection",
  "add_items_to_collection",
  "remove_items_from_collection",
  "get_item_abstract",
  "write_note",
  "write_tag",
  "write_metadata",
  "write_item",
  "get_tags",
  "get_item_types",
  "get_saved_searches",
  "preview_import",
  "preview_bibliography_import",
  "preview_identifiers",
  "write_saved_search",
  "write_library_tag",
  "note_write",
  "note_write_batch",
  "annotate_pdf",
  "reader_open",
  "library_delete",
  "library_cite",
  "library_settings",
  "write_library_settings",
  "operation_log",
  "undo",
  "review_coverage",
  "record_paper_decisions",
  "audit_library",
  "batch_task",
  "batch_task_control",
  "parse_resources",
  "papervault",
  "citation_keys",
  "handoff_candidates",
  "research_status",
  "papervault_export",
];
const WRITE_TOOLS = [
  "create_collection",
  "update_collection",
  "delete_collection",
  "add_items_to_collection",
  "remove_items_from_collection",
  "write_note",
  "write_tag",
  "write_metadata",
  "write_item",
  "write_saved_search",
  "write_library_tag",
  "note_write",
  "note_write_batch",
  "annotate_pdf",
  "reader_open",
  "library_delete",
  "write_library_settings",
  "undo",
  "record_paper_decisions",
  "batch_task_control",
  "papervault_export",
];
const READ_TOOLS = ALL_TOOLS.filter((n) => !WRITE_TOOLS.includes(n));

function readSrc(...parts) {
  return readFileSync(join(SRC, ...parts), "utf8");
}

function listSources(dir = MODULES) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

async function bundle(relPath) {
  const { outputFiles } = await build({
    entryPoints: [join(SRC, "modules", relPath)],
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

// Zotero globals: only what the read path and the permission gate touch.
const prefs = new Map();
function setPref(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}
globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
globalThis.Zotero = {
  debug() {},
  log() {},
  logError() {},
  Prefs: {
    get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback),
  },
  Libraries: {
    getAll: () => [
      { libraryID: 1, name: "My Library", libraryType: "user" },
    ],
  },
};

let serverPromise;
let accessPromise;
function loadServer() {
  serverPromise ??= bundle("streamableMCPServer.ts");
  return serverPromise;
}
function loadAccess() {
  accessPromise ??= bundle("toolAccess.ts");
  return accessPromise;
}

async function newServer() {
  const { StreamableMCPServer } = await loadServer();
  return new StreamableMCPServer();
}
const call = (server, method, params) =>
  server.processRequest({ jsonrpc: "2.0", id: 1, method, params });

test("tool registry covers exactly the 51 inline tools: 30 read, 21 write", async () => {
  const access = await loadAccess();
  assert.equal(access.WRITE_ENABLED_PREF_KEY, PREF_KEY);
  assert.equal(access.WRITE_DISABLED_MESSAGE, DISABLED_MESSAGE);
  assert.deepEqual(Object.keys(access.TOOL_ACCESS), ALL_TOOLS);
  assert.deepEqual(
    ALL_TOOLS.filter((n) => access.TOOL_ACCESS[n] === "write"),
    WRITE_TOOLS,
  );
  assert.deepEqual(
    ALL_TOOLS.filter((n) => access.TOOL_ACCESS[n] === "read"),
    READ_TOOLS,
  );
  assert.equal(Object.keys(access.TOOL_ACCESS).length, 51);
  assert.equal(access.TOOL_ACCESS.library_cite, "read");
  assert.equal(access.TOOL_ACCESS.operation_log, "read");
  assert.equal(access.TOOL_ACCESS.undo, "write");
  assert.equal(access.TOOL_ACCESS.review_coverage, "read");
  assert.equal(access.TOOL_ACCESS.record_paper_decisions, "write");
  assert.equal("library_update" in access.TOOL_ACCESS, false);
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(READ_TOOLS[19], "library_cite");
  assert.equal(READ_TOOLS[20], "library_settings");
  assert.equal(READ_TOOLS[21], "operation_log");
  assert.equal(READ_TOOLS[22], "review_coverage");
  assert.deepEqual(READ_TOOLS.slice(25), ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"]);
  assert.deepEqual(WRITE_TOOLS.length, 21);
  assert.equal(WRITE_TOOLS[17], "undo");
  assert.equal(WRITE_TOOLS[18], "record_paper_decisions");
  assert.equal(WRITE_TOOLS[20], "papervault_export");
});

test("every tool name inlined in handleToolsList is registered", async () => {
  const access = await loadAccess();
  const src = readSrc("modules", "streamableMCPServer.ts");
  const start = src.indexOf("private handleToolsList(");
  const end = src.indexOf("private async handleToolCall(");
  assert.ok(start > 0 && end > start, "handleToolsList body must exist");
  const body = src.slice(start, end);
  const inline = [...body.matchAll(/\bname:\s*'([a-z_][a-z0-9_]*)'/g)].map(
    (m) => m[1],
  );
  assert.equal(inline.length, 51, "inline tool count");
  assert.deepEqual(inline, ALL_TOOLS, "inline order");
  const unregistered = inline.filter((n) => !(n in access.TOOL_ACCESS));
  assert.deepEqual(unregistered, [], "unregistered inline tools");
});

test("isWriteEnabled keeps the strict === true pref semantics", async () => {
  const access = await loadAccess();
  setPref(true);
  assert.equal(access.isWriteEnabled(), true);
  setPref(false);
  assert.equal(access.isWriteEnabled(), false);
  setPref("true");
  assert.equal(access.isWriteEnabled(), false);
  setPref(1);
  assert.equal(access.isWriteEnabled(), false);
  setPref(undefined);
  assert.equal(access.isWriteEnabled(), true, "unset falls back to default");
});

test("listing visibility: disabled hides all 21 writes, unknown names stay hidden", async () => {
  const access = await loadAccess();
  setPref(false);
  assert.deepEqual(access.getVisibleToolNames(), READ_TOOLS);
  for (const name of WRITE_TOOLS) {
    assert.equal(access.isToolVisible(name), false, name);
  }
  assert.equal(access.isToolVisible("no_such_tool"), false);
  assert.equal(access.isToolVisible(""), false);
  const filtered = access.filterVisibleTools(
    ALL_TOOLS.map((name) => ({ name })),
  );
  assert.deepEqual(
    filtered.map((t) => t.name),
    READ_TOOLS,
  );
});

test("listing visibility: enabled keeps all 51 tools in order", async () => {
  const access = await loadAccess();
  setPref(true);
  assert.deepEqual(access.getVisibleToolNames(), ALL_TOOLS);
  for (const name of ALL_TOOLS) {
    assert.equal(access.isToolVisible(name), true, name);
  }
  assert.equal(access.isToolVisible("no_such_tool"), false);
});

test("execution gate rejects each of the 21 writes while disabled", async () => {
  const access = await loadAccess();
  setPref(false);
  for (const name of WRITE_TOOLS) {
    assert.throws(
      () => access.assertToolCallAllowed(name),
      (err) => err instanceof Error && err.message === DISABLED_MESSAGE,
      name,
    );
  }
});

test("execution gate allows reads, keeps the unknown-tool message", async () => {
  const access = await loadAccess();
  setPref(false);
  for (const name of READ_TOOLS) {
    assert.doesNotThrow(() => access.assertToolCallAllowed(name), name);
  }
  assert.throws(
    () => access.assertToolCallAllowed("no_such_tool"),
    (err) => err instanceof Error && err.message === "Unknown tool: no_such_tool",
  );
  setPref(true);
  for (const name of WRITE_TOOLS) {
    assert.doesNotThrow(() => access.assertToolCallAllowed(name), name);
  }
  assert.throws(
    () => access.assertToolCallAllowed("no_such_tool"),
    /Unknown tool: no_such_tool/,
  );
});

const WRITE_CALLS = {
  create_collection: { name: "Guarded" },
  update_collection: { collectionKey: "C0000001", name: "Renamed" },
  delete_collection: { collectionKey: "C0000001", deleteItems: false },
  add_items_to_collection: {
    collectionKey: "C0000001",
    itemKeys: ["ABCD1234"],
  },
  remove_items_from_collection: {
    collectionKey: "C0000001",
    itemKeys: ["ABCD1234"],
  },
  write_note: {
    action: "create",
    parentKey: "ABCD1234",
    content: "<p>guarded</p>",
  },
  write_tag: { action: "add", itemKey: "ABCD1234", tags: ["guarded"] },
  write_metadata: { itemKey: "ABCD1234", fields: { title: "Guarded" } },
  write_item: {
    action: "create",
    itemType: "book",
    fields: { title: "Guarded" },
  },
  write_saved_search: {
    action: "update",
    savedSearchKey: "SSSS0001",
    name: "Guarded",
  },
  write_library_tag: {
    action: "rename",
    tag: "Guarded",
    newName: "Guarded2",
  },
  note_write: {
    action: "create",
    requestId: "guarded-note-0001",
    contentFormat: "html",
    content: "<p>guarded</p>",
  },
  note_write_batch: {
    items: [
      {
        action: "create",
        requestId: "guarded-batch-0001",
        contentFormat: "html",
        content: "<p>guarded</p>",
      },
    ],
  },
  annotate_pdf: {
    action: "update",
    annotationKey: "ABCD1234",
    comment: "guarded",
  },
  reader_open: {
    attachmentKey: "ABCD1234",
  },
  library_delete: {
    action: "trash",
    targetType: "item",
    itemKey: "ABCD1234",
  },
  write_library_settings: {
    action: "set",
    changes: { "content.mode": "preview" },
  },
  undo: {
    action: "preview",
    operationId: "0".repeat(32),
  },
  record_paper_decisions: {
    scope: "guard-scope",
    decisions: [{ itemKey: "ABCD1234", decision: "checked" }],
  },
  batch_task_control: {
    action: "pause",
    taskId: "0123456789abcdef",
  },
  papervault_export: {
    action: "resume",
    jobId: "0123456789abcdef",
  },
};

test("tools/list over the real dispatch hides every write while disabled", async () => {
  const server = await newServer();
  setPref(false);
  const { result } = await call(server, "tools/list");
  const names = result.tools.map((t) => t.name);
  assert.deepEqual(names, READ_TOOLS);
  assert.equal(names.includes("library_cite"), true);
  assert.equal(names[20], "library_settings");
  assert.equal(names[21], "operation_log");
  assert.equal(names[22], "review_coverage");
  assert.equal(names[23], "audit_library");
  assert.equal(names[24], "batch_task");
  assert.deepEqual(names.slice(-5), ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"]);
  const leaked = WRITE_TOOLS.filter((n) => names.includes(n));
  assert.deepEqual(leaked, []);
  assert.equal(names.includes("write_library_settings"), false);
  assert.equal(names.includes("library_update"), false);
  const citeRes = await call(server, "tools/call", {
    name: "library_cite",
    arguments: {},
  });
  assert.equal(citeRes.error?.code, -32603);
  assert.equal(citeRes.error?.data?.code, "invalid_request");
  assert.doesNotMatch(citeRes.error?.message || "", /write operations are currently disabled/i);
});

test("tools/call rejects all 21 write tools with valid args while disabled", async () => {
  const server = await newServer();
  setPref(false);
  assert.deepEqual(Object.keys(WRITE_CALLS), WRITE_TOOLS);
  for (const [name, args] of Object.entries(WRITE_CALLS)) {
    const res = await call(server, "tools/call", { name, arguments: args });
    assert.equal(res.error?.code, -32603, name + " error code");
    assert.equal(
      res.error?.message,
      "Error executing " + name + ": " + DISABLED_MESSAGE,
      name,
    );
    assert.equal(res.result, undefined, name + " must not return a result");
  }
});

test("permission is decided before argument validation", async () => {
  const server = await newServer();
  setPref(false);
  const res = await call(server, "tools/call", {
    name: "write_note",
    arguments: {},
  });
  assert.equal(res.error?.code, -32603);
  assert.match(res.error.message, /write operations are currently disabled/i);
  assert.doesNotMatch(res.error.message, /action and content are required/);
});

test("tools/call rejects all write_item legacy and attachmentOps direct calls while disabled", async () => {
  const server = await newServer();
  setPref(false);
  const sentinel = "M07GUARD_SENTINEL_RAW_99";
  const calls = [
    ["legacy_create", { action: "create", itemType: "book", fields: { title: sentinel } }],
    ["legacy_reparent", { action: "reparent", attachmentKeys: ["ABCD1234"], parentKey: "EFGH5678" }],
    ["legacy_import", { action: "import", parentItemKey: "EFGH5678", filePath: "D:/SECRET/" + sentinel + ".pdf" }],
    ["attachmentOps_importFile", { attachmentOps: { action: "importFile", parentKey: "EFGH5678", filePath: "D:/SECRET/" + sentinel + ".pdf" } }],
    ["attachmentOps_linkFile", { attachmentOps: { action: "linkFile", parentKey: "EFGH5678", filePath: "D:/SECRET/" + sentinel + ".pdf" } }],
    ["attachmentOps_linkUrl", { attachmentOps: { action: "linkUrl", parentKey: "EFGH5678", url: "https://secret.invalid/" + sentinel } }],
    ["attachmentOps_importSnapshot", { attachmentOps: { action: "importSnapshot", parentKey: "EFGH5678", filePath: "D:/SECRET/" + sentinel + ".html", url: "https://secret.invalid/" + sentinel } }],
    ["attachmentOps_findPdf", { attachmentOps: { action: "findPdf", parentKey: "EFGH5678", candidatePaths: ["D:/SECRET/" + sentinel + ".pdf"] } }],
    ["attachmentOps_rename", { attachmentOps: { action: "rename", attachmentKey: "ABCD1234", newName: sentinel + ".pdf" } }],
    ["attachmentOps_relocate", { attachmentOps: { action: "relocate", attachmentKey: "ABCD1234", newPath: "D:/SECRET/" + sentinel + ".pdf" } }],
    ["attachmentOps_reparent", { attachmentOps: { action: "reparent", attachmentKeys: ["ABCD1234"], parentKey: "EFGH5678" } }],
    ["attachmentOps_detach", { attachmentOps: { action: "detach", attachmentKeys: ["ABCD1234"] } }],
    ["attachmentOps_trash", { attachmentOps: { action: "trash", attachmentKeys: ["ABCD1234"] } }],
    ["attachmentOps_mixed", { attachmentOps: { action: "detach", attachmentKeys: ["ABCD1234"] }, action: "create", itemType: "book" }],
    ["attachmentOps_execute_fake_digest", { attachmentOps: { action: "rename", attachmentKey: "ABCD1234", newName: "renamed.pdf", execute: true, expectedDigest: "a".repeat(32) } }],
  ];
  for (const [label, args] of calls) {
    const res = await call(server, "tools/call", { name: "write_item", arguments: args });
    assert.equal(res.error?.code, -32603, label + " error code");
    assert.equal(res.result, undefined, label + " must not return a result");
    assert.match(res.error?.message || "", /write operations are currently disabled/i, label);
    const serialized = JSON.stringify({ message: res.error?.message, data: res.error?.data });
    assert.equal(serialized.includes(sentinel), false, label + " echoed input");
    assert.equal(serialized.includes("secret.invalid"), false, label + " echoed url");
  }
});

test("tools/call rejects all note_write and note_write_batch direct calls while disabled", async () => {
  const server = await newServer();
  setPref(false);
  const sentinel = "M08GUARD_SENTINEL_RAW_99";
  const base = {
    action: "create",
    requestId: "guard-note-raw-0001",
    contentFormat: "html",
    content: "<p>" + sentinel + "</p>",
    parentKey: sentinel,
  };
  const calls = [
    ["note_write_create_preview", "note_write", base],
    ["note_write_update_preview", "note_write", { action: "update", requestId: "guard-note-raw-0002", contentFormat: "html", content: sentinel, noteKey: sentinel }],
    ["note_write_append_preview", "note_write", { action: "append", requestId: "guard-note-raw-0003", contentFormat: "markdown", content: sentinel, noteKey: sentinel }],
    ["note_write_execute_fake_digest", "note_write", { ...base, execute: true, expectedDigest: "a".repeat(32) }],
    ["note_write_invalid_request", "note_write", { action: "delete", requestId: "bad", contentFormat: "html", content: sentinel, extra: sentinel }],
    ["note_write_mixed", "note_write", { ...base, libraryRef: "user", unknown: sentinel }],
    ["note_write_non_object", "note_write", sentinel],
    ["note_write_batch_empty", "note_write_batch", { items: [] }],
    ["note_write_batch_one", "note_write_batch", { items: [base] }],
    ["note_write_batch_invalid", "note_write_batch", { items: [{ ...base, extra: sentinel }] }],
    ["note_write_batch_fake_digest", "note_write_batch", { items: [base], execute: true, expectedDigest: "a".repeat(32) }],
    ["note_write_batch_non_object", "note_write_batch", sentinel],
  ];
  for (const [label, tool, args] of calls) {
    const res = await call(server, "tools/call", { name: tool, arguments: args });
    assert.equal(res.error?.code, -32603, label + " error code");
    assert.equal(res.result, undefined, label + " must not return a result");
    assert.match(res.error?.message || "", /write operations are currently disabled/i, label);
    const serialized = JSON.stringify({ message: res.error?.message, data: res.error?.data });
    assert.equal(serialized.includes(sentinel), false, label + " echoed input");
  }
});

test("tools/call rejects all annotate_pdf and reader_open direct calls while disabled", async () => {
  const server = await newServer();
  setPref(false);
  const sentinel = "M09GUARD_SENTINEL_RAW_99";
  const calls = [
    ["annotate_pdf_update_preview", "annotate_pdf", { action: "update", annotationKey: "ABCD1234", comment: sentinel }],
    ["annotate_pdf_color_preview", "annotate_pdf", { action: "update", annotationKey: "ABCD1234", color: "#ffd400" }],
    ["annotate_pdf_locator_highlight", "annotate_pdf", { action: "update", attachmentKey: "ABCD1234", type: "highlight", pageIndex: 2, text: sentinel, comment: "x" }],
    ["annotate_pdf_locator_note", "annotate_pdf", { action: "update", attachmentKey: "ABCD1234", type: "note", pageIndex: 0, occurrence: 1, comment: sentinel }],
    ["annotate_pdf_execute_fake_digest", "annotate_pdf", { action: "update", annotationKey: "ABCD1234", comment: sentinel, execute: true, expectedDigest: "a".repeat(32) }],
    ["annotate_pdf_invalid_request", "annotate_pdf", { action: "delete", annotationKey: sentinel, extra: sentinel }],
    ["annotate_pdf_mixed", "annotate_pdf", { action: "update", annotationKey: sentinel, attachmentKey: sentinel, comment: sentinel }],
    ["annotate_pdf_non_object", "annotate_pdf", sentinel],
    ["reader_open_default", "reader_open", { attachmentKey: "ABCD1234" }],
    ["reader_open_pageIndex", "reader_open", { attachmentKey: "ABCD1234", pageIndex: 1 }],
    ["reader_open_pageLabel", "reader_open", { attachmentKey: "ABCD1234", pageLabel: "46" }],
    ["reader_open_annotation", "reader_open", { annotationKey: "ABCD1234" }],
    ["reader_open_invalid", "reader_open", { attachmentKey: sentinel, extra: sentinel }],
    ["reader_open_mixed", "reader_open", { attachmentKey: sentinel, annotationKey: sentinel }],
    ["reader_open_non_object", "reader_open", sentinel],
  ];
  for (const [label, tool, args] of calls) {
    const res = await call(server, "tools/call", { name: tool, arguments: args });
    assert.equal(res.error?.code, -32603, label + " error code");
    assert.equal(res.error?.message, "Error executing " + tool + ": " + DISABLED_MESSAGE, label);
    assert.equal(res.result, undefined, label + " must not return a result");
    const serialized = JSON.stringify({ message: res.error?.message, data: res.error?.data });
    assert.equal(serialized.includes(sentinel), false, label + " echoed input");
  }
});

test("tools/call rejects all library_delete direct calls while disabled", async () => {
  const server = await newServer();
  setPref(false);
  const sentinel = "M10GUARD_SENTINEL_RAW_99";
  const calls = [
    ["library_delete_trash_item_preview", { action: "trash", targetType: "item", itemKey: "ABCD1234" }],
    ["library_delete_trash_collection_preview", { action: "trash", targetType: "collection", collectionKey: "COL00001" }],
    ["library_delete_trash_search_preview", { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" }],
    ["library_delete_restore_item_preview", { action: "restore", targetType: "item", itemKey: "ABCD1234" }],
    ["library_delete_restore_collection_preview", { action: "restore", targetType: "collection", collectionKey: "COL00001" }],
    ["library_delete_restore_search_preview", { action: "restore", targetType: "savedSearch", savedSearchID: 70 }],
    ["library_delete_merge_preview", { action: "merge", primaryKey: "ABCD1234", otherKeys: ["EFGH5678"] }],
    ["library_delete_merge_fake_digest", { action: "merge", primaryKey: "ABCD1234", otherKeys: ["EFGH5678"], execute: true, expectedDigest: "a".repeat(32) }],
    ["library_delete_permanent", { action: "trash", targetType: "item", itemKey: "ABCD1234", permanent: true }],
    ["library_delete_erase", { action: "trash", targetType: "item", itemKey: "ABCD1234", erase: true }],
    ["library_delete_invalid_request", { action: "erase", targetType: "item", itemKey: sentinel, extra: sentinel }],
    ["library_delete_injected_field", { action: "trash", targetType: "item", itemKey: sentinel, unknown: sentinel }],
    ["library_delete_non_object", sentinel],
    ["library_delete_array", [sentinel]],
  ];
  for (const [label, args] of calls) {
    const res = await call(server, "tools/call", { name: "library_delete", arguments: args });
    assert.equal(res.error?.code, -32603, label + " error code");
    assert.equal(res.error?.message, "Error executing library_delete: " + DISABLED_MESSAGE, label);
    assert.equal(res.result, undefined, label + " must not return a result");
    const serialized = JSON.stringify({ message: res.error?.message, data: res.error?.data });
    assert.equal(serialized.includes(sentinel), false, label + " echoed input");
  }
});

test("read tools and unknown tools are unaffected while disabled", async () => {
  const server = await newServer();
  setPref(false);
  const ok = await call(server, "tools/call", {
    name: "get_libraries",
    arguments: {},
  });
  assert.equal(ok.error, undefined);
  const libraries = JSON.parse(ok.result.content[0].text);
  assert.deepEqual(libraries, [
    { libraryID: 1, name: "My Library", libraryType: "user" },
  ]);

  const unknown = await call(server, "tools/call", {
    name: "no_such_tool",
    arguments: {},
  });
  assert.equal(unknown.error?.code, -32603);
  assert.match(unknown.error.message, /Unknown tool: no_such_tool/);
  assert.doesNotMatch(unknown.error.message, /write operations are currently disabled/i);

  const missing = await call(server, "tools/call", {
    name: "get_collection_details",
    arguments: {},
  });
  assert.match(missing.error?.message, /collectionKey is required/);
});

test("enabled: tools/list, status and one write dispatch reach the business path", async () => {
  const server = await newServer();
  setPref(true);
  const { result } = await call(server, "tools/list");
  assert.deepEqual(
    result.tools.map((t) => t.name),
    ALL_TOOLS,
  );
  const writeNoteMissingArgs = await call(server, "tools/call", {
    name: "write_note",
    arguments: {},
  });
  assert.match(
    writeNoteMissingArgs.error?.message,
    /action and content are required/,
  );
});

test("getStatus().availableTools follows the same single decision", async () => {
  const server = await newServer();
  setPref(false);
  assert.deepEqual(server.getStatus().availableTools, READ_TOOLS);
  setPref(true);
  assert.deepEqual(server.getStatus().availableTools, ALL_TOOLS);
});

test("the 5 collection write handlers stay reachable only from streamableMCPServer and the approved batch task callers", () => {
  const handlers = [
    "handleCreateCollection",
    "handleUpdateCollection",
    "handleDeleteCollection",
    "handleAddItemsToCollection",
    "handleRemoveItemsFromCollection",
  ];
  const files = listSources();
  for (const handler of handlers) {
    const users = files
      .filter((f) => !f.endsWith("apiHandlers.ts"))
      .filter((f) => readFileSync(f, "utf8").includes(handler))
      .map((f) => f.slice(MODULES.length + 1).replaceAll("\\", "/"))
      .sort();
    const expectedUsers =
      handler === "handleAddItemsToCollection" ||
      handler === "handleRemoveItemsFromCollection"
        ? [
            "batchTaskEngine.ts",
            "batchTaskRollback.ts",
            "streamableMCPServer.ts",
            "undo.ts",
          ]
        : ["streamableMCPServer.ts"];
    assert.deepEqual(users, expectedUsers, handler);
  }
});

test("httpServer exposes no REST write entry besides POST /mcp", () => {
  const src = readSrc("modules", "httpServer.ts");
  const routes = [
    ...new Set(
      [...src.matchAll(/path\.startsWith\("([^"]+)"\)|path === "([^"]+)"/g)].map(
        (m) => m[1] || m[2],
      ),
    ),
  ].sort();
  assert.deepEqual(routes, [
    "/capabilities",
    "/help",
    "/mcp",
    "/mcp/",
    "/mcp/capabilities",
    "/mcp/status",
    "/ping",
    "/test/mcp",
  ]);
  assert.equal(src.split("handleMCPRequest(").length - 1, 1);
  const mcpBranch = src.slice(
    src.indexOf('if (path === "/mcp") {'),
    src.indexOf('} else if (path === "/mcp/status")'),
  );
  assert.ok(mcpBranch.includes("handleMCPRequest("));
  assert.ok(mcpBranch.includes('method === "POST"'));
  assert.equal(src.includes("tools/call"), false);
  const testSrc = readSrc("modules", "mcpTest.ts");
  const mcpTestTools = [...testSrc.matchAll(/name:\s*'([a-z_]+)'/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    mcpTestTools.filter((n) => WRITE_TOOLS.includes(n)),
    [],
  );
});
