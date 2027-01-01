// write_item.attachmentOps synthetic tests. Memory-only Zotero/IOUtils mock;
// no real files, SQLite or network calls are made.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  createAttachmentFixture,
  loadServer,
  makeRpc,
} from "./attachment-ops-fixture.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const req = createRequire(join(ROOT, "package.json"));
const Ajv = req("ajv");
const { StreamableMCPServer } = await loadServer();

const DIR = "D:/test-data/M07-fixtures-test";
const HEX32 = /^[0-9a-f]{32}$/;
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
const ACTIONS = [
  "importFile", "linkFile", "linkUrl", "importSnapshot", "findPdf",
  "rename", "relocate", "reparent", "detach", "trash",
];
const PDF_A = "%PDF-1.4\nsynthetic-pdf-a\n";
const PDF_B = "%PDF-1.7\nsynthetic-pdf-b-different\n";
const HTML_A = "<!doctype html><html><body>synthetic snapshot</body></html>";

function setup(enabled = true) {
  const fx = createAttachmentFixture();
  fx.setPref(enabled);
  const server = new StreamableMCPServer();
  const rpc = makeRpc(server);
  return { fx, server, rpc };
}

function ok(result) {
  assert.equal(result.channel, "ok", JSON.stringify(result));
  return result.data;
}

function rpcError(result, code) {
  assert.equal(result.channel, "rpc", JSON.stringify(result));
  assert.equal(result.code, -32603, JSON.stringify(result));
  assert.equal(result.data?.code, code, result.message);
  assert.match(
    result.message,
    new RegExp("^Error executing write_item: " + code + ": "),
  );
  return result;
}

async function ops(rpc, args) {
  return rpc.raw("write_item", { attachmentOps: args });
}

function zeroMutations(fx) {
  assert.deepEqual(fx.mutationCounts(), {
    importFromFile: 0,
    linkFromFile: 0,
    linkFromURL: 0,
    importSnapshotFromFile: 0,
    renameAttachmentFile: 0,
    relinkAttachmentFile: 0,
    saveTx: 0,
    trashTx: 0,
    erase: 0,
    fileCopy: 0,
    fileMove: 0,
    fileRename: 0,
  });
}

function assertNoLeak(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(
      text.includes(secret),
      false,
      "response leaked a raw path/url/title/key/file name: " + secret,
    );
  }
}

function previewAndExecute(rpc, args) {
  return (async () => {
    const preview = ok(await ops(rpc, args));
    assert.equal(preview.success, true);
    assert.equal(preview.readOnly, true);
    assert.equal(preview.executed, false);
    assert.equal(preview.mode, "preview");
    assert.match(preview.previewDigest, HEX32);
    assert.equal(typeof preview.wouldChange, "boolean");
    assert.equal(preview.editable, true);
    assert.ok(Array.isArray(preview.warnings));
    const executed = await ops(rpc, {
      ...args,
      execute: true,
      expectedDigest: preview.previewDigest,
    });
    return { preview, executed };
  })();
}

test("setup sanity", () => {
  const { fx, server } = setup(false);
  assert.ok(StreamableMCPServer);
  assert.ok(server);
  assert.ok(fx);
});

test("schema: 51 tools with legacy order preserved; write_item has four exclusive branches and strict attachmentOps actions", async () => {
  const { server } = setup(true);
  const tools = server.getToolDefinitions();
  assert.equal(tools.length, 51);
  assert.equal(tools[21].name, "write_item");
  assert.equal(tools[29].name, "write_library_tag");
  assert.equal(tools[30].name, "note_write");
  assert.equal(tools[31].name, "note_write_batch");
  assert.equal(tools[32].name, "annotate_pdf");
  assert.equal(tools[33].name, "reader_open");
  assert.equal(tools[34].name, "library_delete");
  assert.equal(tools[35].name, "library_cite");
  const tool = tools.find((t) => t.name === "write_item");
  assert.ok(tool);
  const schema = tool.inputSchema;
  assert.equal(schema.oneOf.length, 4);
  assert.equal(schema.properties.attachmentOps.additionalProperties, false);
  assert.deepEqual(schema.properties.attachmentOps.properties.action.enum, ACTIONS);
  assert.deepEqual(schema.properties.attachmentOps.required, ["action"]);
  assert.equal(schema.properties.attachmentOps.oneOf.length, 10);
  assert.ok(schema.properties.manualCreate);
  assert.ok(schema.properties.bibliographyImport);
  assert.equal(Object.hasOwn(schema, "required"), false);
  // Legacy and protected branches are mutually exclusive.
  assert.deepEqual(schema.oneOf[0].required, ["action"]);
  assert.ok(schema.oneOf[0].not.anyOf.some((r) => r.required?.includes("manualCreate")));
  assert.ok(schema.oneOf[0].not.anyOf.some((r) => r.required?.includes("bibliographyImport")));
  assert.ok(schema.oneOf[0].not.anyOf.some((r) => r.required?.includes("attachmentOps")));
  assert.equal(schema.oneOf[1].additionalProperties, false);
  assert.deepEqual(schema.oneOf[1].required, ["manualCreate"]);
  assert.equal(schema.oneOf[2].additionalProperties, false);
  assert.deepEqual(schema.oneOf[2].required, ["bibliographyImport"]);
  assert.equal(schema.oneOf[3].additionalProperties, false);
  assert.deepEqual(schema.oneOf[3].required, ["attachmentOps"]);
  assert.ok(schema.oneOf[3].not.anyOf.some((r) => r.required?.includes("manualCreate")));
  assert.ok(schema.oneOf[3].not.anyOf.some((r) => r.required?.includes("bibliographyImport")));
  assert.ok(schema.oneOf[3].not.anyOf.some((r) => r.required?.includes("action")));
  const validate = new Ajv({ allErrors: true, logger: false }).compile(schema);
  const op = (v) => ({ attachmentOps: v });
  const good = [
    op({ action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf" }),
    op({ action: "linkFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", title: "T" }),
    op({ action: "linkUrl", parentKey: "PAR00001", url: "https://example.invalid/a" }),
    op({ action: "importSnapshot", parentKey: "PAR00001", filePath: "D:/x/a.html", url: "https://example.invalid/a" }),
    op({ action: "findPdf", parentKey: "PAR00001", candidatePaths: ["D:/x/a.pdf"] }),
    op({ action: "rename", attachmentKey: "ATT00001", newName: "b.pdf", updateTitle: true }),
    op({ action: "relocate", attachmentKey: "ATT00001", newPath: "D:/x/b.pdf" }),
    op({ action: "reparent", attachmentKeys: ["ATT00001"], parentKey: "PAR00002" }),
    op({ action: "detach", attachmentKeys: ["ATT00001"] }),
    op({ action: "trash", attachmentKeys: ["ATT00001"], execute: true, expectedDigest: "a".repeat(32) }),
    op({ action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", execute: false }),
    op({ action: "relocate", attachmentKey: "ATT00001", newPath: "D:/x/b.pdf", libraryRef: "group/77" }),
  ];
  for (const def of good) assert.equal(validate(def), true, JSON.stringify(def));
  const bad = [
    {},
    op(null),
    op([]),
    op("x"),
    op({}),
    op({ action: "unknown" }),
    op({ action: "importFile", parentKey: "PAR00001" }),
    op({ action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", extra: 1 }),
    op({ action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", attachmentKey: "ATT00001" }),
    op({ action: "linkUrl", parentKey: "PAR00001", url: "https://example.invalid", title: "T", updateTitle: true }),
    op({ action: "findPdf", parentKey: "PAR00001", candidatePaths: ["D:/x/a.pdf"], execute: true }),
    op({ action: "findPdf", parentKey: "PAR00001", candidatePaths: ["D:/x/a.pdf"], expectedDigest: "a".repeat(32) }),
    op({ action: "findPdf", parentKey: "PAR00001", candidatePaths: [] }),
    op({ action: "findPdf", parentKey: "PAR00001", candidatePaths: Array(21).fill("D:/x/a.pdf") }),
    op({ action: "detach", attachmentKeys: ["ATT00001", "ATT00001"] }),
    op({ action: "detach", attachmentKeys: [] }),
    op({ action: "detach", attachmentKeys: Array(101).fill("ATT00001") }),
    op({ action: "rename", attachmentKey: "ATT00001", newName: "b.pdf", updateTitle: "yes" }),
    op({ action: "rename", attachmentKey: "ATT00001", newName: "b.pdf", expectedDigest: "a".repeat(32) }),
    op({ action: "detach", attachmentKeys: ["ATT00001"], execute: false, expectedDigest: "a".repeat(32) }),
    op({ action: "detach", attachmentKeys: ["ATT00001"], execute: true, expectedDigest: "XYZ" }),
    op({ action: "detach", attachmentKeys: ["ATT00001"], execute: "yes" }),
    op({ action: "detach", attachmentKeys: ["ATT00001"], libraryRef: "group/0" }),
    op({ action: "detach", attachmentKeys: ["ATT00001"], libraryID: 0 }),
    op({ action: "detach", attachmentKeys: ["ATT00001"], libraryID: 1.5 }),
    { attachmentOps: { action: "detach", attachmentKeys: ["A"] }, action: "create", itemType: "book" },
    { attachmentOps: { action: "detach", attachmentKeys: ["A"] }, manualCreate: { action: "prepare", record: { itemType: "book" } } },
    { attachmentOps: { action: "detach", attachmentKeys: ["A"] }, bibliographyImport: { action: "status", requestId: "x" } },
    { attachmentOps: { action: "detach", attachmentKeys: ["A"] }, libraryID: 1 },
    { attachmentOps: { action: "detach", attachmentKeys: ["A"] }, unknown: true },
  ];
  for (const def of bad) assert.equal(validate(def), false, JSON.stringify(def));
  assert.equal(validate({ action: "create", itemType: "book", fields: { title: "X" } }), true);
  assert.equal(validate({ manualCreate: { action: "execute", approvalToken: "x".repeat(20) } }), true);
  assert.equal(validate({ manualCreate: { action: "prepare", record: { itemType: "book" } }, bibliographyImport: { action: "status", requestId: "x" } }), false);
  assert.equal(validate({}), false);
});

test("default-disabled gate: write_item hidden and all legacy/attachmentOps direct calls reject before parsing with no echo or side effects", async () => {
  const { fx, server, rpc } = setup(false);
  const listResp = await server.processRequest({
    jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
  });
  const names = listResp.result.tools.map((t) => t.name);
  assert.equal(names.length, 30);
  assert.deepEqual(names, READ_TOOLS);
  assert.equal(names.includes("write_item"), false);
  const SENTINEL = "SENTINEL_M07_RAW_PATH_77";
  const sentinelPath = "D:/SECRET_DIR/" + SENTINEL + ".pdf";
  const sentinelUrl = "https://secret.invalid/" + SENTINEL;
  const calls = [
    ["legacy_create", { action: "create", itemType: "book", fields: { title: SENTINEL } }],
    ["legacy_reparent", { action: "reparent", parentKey: "PAR00001", attachmentKeys: ["ATT00001"] }],
    ["legacy_import", { action: "import", parentItemKey: "PAR00001", filePath: sentinelPath }],
    ["importFile", { action: "importFile", parentKey: "PAR00001", filePath: sentinelPath }],
    ["linkFile", { action: "linkFile", parentKey: "PAR00001", filePath: sentinelPath }],
    ["linkUrl", { action: "linkUrl", parentKey: "PAR00001", url: sentinelUrl }],
    ["importSnapshot", { action: "importSnapshot", parentKey: "PAR00001", filePath: sentinelPath, url: sentinelUrl }],
    ["findPdf", { action: "findPdf", parentKey: "PAR00001", candidatePaths: [sentinelPath] }],
    ["rename", { action: "rename", attachmentKey: "ATT00001", newName: SENTINEL + ".pdf" }],
    ["relocate", { action: "relocate", attachmentKey: "ATT00001", newPath: sentinelPath }],
    ["reparent", { action: "reparent", attachmentKeys: ["ATT00001"], parentKey: "PAR00001" }],
    ["detach", { action: "detach", attachmentKeys: ["ATT00001"] }],
    ["trash", { action: "trash", attachmentKeys: ["ATT00001"] }],
    ["mixed", { attachmentOps: { action: "detach", attachmentKeys: ["ATT00001"] }, action: "create", itemType: "book" }],
    ["execute_fake_digest", { action: "rename", attachmentKey: "ATT00001", newName: "x.pdf", execute: true, expectedDigest: "a".repeat(32) }],
  ];
  for (const [label, args] of calls) {
    const r = await rpc.raw("write_item", args);
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.code, -32603, label);
    assert.match(r.message, /write operations are currently disabled/i, label);
    assert.doesNotMatch(r.message, /invalid_request|preview_|action is required/i, label);
    const serialized = JSON.stringify({ message: r.message, data: r.data });
    assert.equal(serialized.includes(SENTINEL), false, label + " echoed input");
    assert.equal(serialized.includes("secret.invalid"), false, label + " echoed url");
  }
  assert.equal(fx.calls.getByLibraryAndKeyAsync.length, 0);
  assert.equal(fx.calls.getAsync.length, 0);
  assert.equal(fx.calls.getAll.length, 0);
  assert.equal(fx.calls.stat.length, 0);
  assert.equal(fx.calls.md5Async.length, 0);
  assert.equal(fx.calls.read.length, 0);
  zeroMutations(fx);
});

test("strict parser rejects malformed, injected, cross-action and oversized requests before any library, object or file access", async () => {
  const { fx, rpc } = setup(true);
  const cases = [
    ["non_object", null, "invalid_request"],
    ["array", [], "invalid_request"],
    ["string", "x", "invalid_request"],
    ["empty", {}, "invalid_request"],
    ["unknown_action", { action: "delete" }, "invalid_request"],
    ["unknown_property", { action: "detach", attachmentKeys: ["ATT00001"], extra: true }, "invalid_request"],
    ["cross_action", { action: "detach", attachmentKeys: ["ATT00001"], parentKey: "PAR00001" }, "invalid_request"],
    ["findPdf_execute", { action: "findPdf", parentKey: "PAR00001", candidatePaths: ["D:/x/a.pdf"], execute: true }, "invalid_request"],
    ["findPdf_digest", { action: "findPdf", parentKey: "PAR00001", candidatePaths: ["D:/x/a.pdf"], expectedDigest: "a".repeat(32) }, "invalid_request"],
    ["findPdf_title", { action: "findPdf", parentKey: "PAR00001", candidatePaths: ["D:/x/a.pdf"], title: "x" }, "invalid_request"],
    ["execute_string", { action: "detach", attachmentKeys: ["ATT00001"], execute: "true" }, "invalid_request"],
    ["digest_bad", { action: "detach", attachmentKeys: ["ATT00001"], execute: true, expectedDigest: "XYZ" }, "invalid_request"],
    ["digest_without_execute", { action: "detach", attachmentKeys: ["ATT00001"], expectedDigest: "a".repeat(32) }, "invalid_request"],
    ["libraryID_string", { action: "detach", attachmentKeys: ["ATT00001"], libraryID: "1" }, "invalid_request"],
    ["libraryID_zero", { action: "detach", attachmentKeys: ["ATT00001"], libraryID: 0 }, "invalid_request"],
    ["libraryID_float", { action: "detach", attachmentKeys: ["ATT00001"], libraryID: 1.2 }, "invalid_request"],
    ["libraryRef_bad", { action: "detach", attachmentKeys: ["ATT00001"], libraryRef: "group/0" }, "invalid_request"],
    ["libraryRef_user_suffix", { action: "detach", attachmentKeys: ["ATT00001"], libraryRef: "user/1" }, "invalid_request"],
    ["parentKey_empty", { action: "detach", attachmentKeys: [""] }, "invalid_request"],
    ["parentKey_space", { action: "importFile", parentKey: "   ", filePath: "D:/x/a.pdf" }, "invalid_request"],
    ["parentKey_control", { action: "importFile", parentKey: "PAR\u0000X", filePath: "D:/x/a.pdf" }, "invalid_request"],
    ["parentKey_long", { action: "importFile", parentKey: "A".repeat(129), filePath: "D:/x/a.pdf" }, "invalid_request"],
    ["parentKey_number", { action: "importFile", parentKey: 5, filePath: "D:/x/a.pdf" }, "invalid_request"],
    ["relative_path", { action: "importFile", parentKey: "PAR00001", filePath: "relative/a.pdf" }, "invalid_path"],
    ["posix_path", { action: "importFile", parentKey: "PAR00001", filePath: "/tmp/a.pdf" }, "invalid_path"],
    ["path_control", { action: "importFile", parentKey: "PAR00001", filePath: "D:/x/\u0001a.pdf" }, "invalid_path"],
    ["path_long", { action: "importFile", parentKey: "PAR00001", filePath: "D:/" + "a".repeat(4095) }, "invalid_path"],
    ["path_number", { action: "importFile", parentKey: "PAR00001", filePath: 123 }, "invalid_request"],
    ["title_empty", { action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", title: "  " }, "invalid_request"],
    ["title_long", { action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", title: "x".repeat(301) }, "invalid_request"],
    ["title_control", { action: "importFile", parentKey: "PAR00001", filePath: "D:/x/a.pdf", title: "a\u0007b" }, "invalid_request"],
    ["url_javascript", { action: "linkUrl", parentKey: "PAR00001", url: "javascript:alert(1)" }, "invalid_url"],
    ["url_data", { action: "linkUrl", parentKey: "PAR00001", url: "data:text/html,x" }, "invalid_url"],
    ["url_file", { action: "linkUrl", parentKey: "PAR00001", url: "file:///C:/x" }, "invalid_url"],
    ["url_chrome", { action: "linkUrl", parentKey: "PAR00001", url: "chrome://settings" }, "invalid_url"],
    ["url_resource", { action: "linkUrl", parentKey: "PAR00001", url: "resource://x" }, "invalid_url"],
    ["url_mailto", { action: "linkUrl", parentKey: "PAR00001", url: "mailto:a@b.c" }, "invalid_url"],
    ["url_ftp", { action: "linkUrl", parentKey: "PAR00001", url: "ftp://host/x" }, "invalid_url"],
    ["url_no_host", { action: "linkUrl", parentKey: "PAR00001", url: "https:///path" }, "invalid_url"],
    ["url_userinfo", { action: "linkUrl", parentKey: "PAR00001", url: "https://user:pass@host/x" }, "invalid_url"],
    ["url_space", { action: "linkUrl", parentKey: "PAR00001", url: "https://host/a b" }, "invalid_url"],
    ["url_long", { action: "linkUrl", parentKey: "PAR00001", url: "https://host/" + "a".repeat(2000) }, "invalid_url"],
    ["url_missing", { action: "linkUrl", parentKey: "PAR00001" }, "invalid_request"],
    ["candidates_empty", { action: "findPdf", parentKey: "PAR00001", candidatePaths: [] }, "invalid_request"],
    ["candidates_too_many", { action: "findPdf", parentKey: "PAR00001", candidatePaths: Array(21).fill("D:/x/a.pdf") }, "invalid_request"],
    ["candidates_number", { action: "findPdf", parentKey: "PAR00001", candidatePaths: [1] }, "invalid_request"],
    ["candidates_relative", { action: "findPdf", parentKey: "PAR00001", candidatePaths: ["a.pdf"] }, "invalid_path"],
    ["keys_empty", { action: "detach", attachmentKeys: [] }, "invalid_request"],
    ["keys_too_many", { action: "detach", attachmentKeys: Array(101).fill("ATT00001") }, "invalid_request"],
    ["keys_number", { action: "detach", attachmentKeys: [1] }, "invalid_request"],
    ["keys_duplicate", { action: "detach", attachmentKeys: ["ATT00001", "ATT00001"] }, "duplicate_target"],
    ["rename_slash", { action: "rename", attachmentKey: "ATT00001", newName: "a/b.pdf" }, "invalid_file_name"],
    ["rename_backslash", { action: "rename", attachmentKey: "ATT00001", newName: "a\\b.pdf" }, "invalid_file_name"],
    ["rename_dot", { action: "rename", attachmentKey: "ATT00001", newName: "." }, "invalid_file_name"],
    ["rename_dotdot", { action: "rename", attachmentKey: "ATT00001", newName: ".." }, "invalid_file_name"],
    ["rename_lnk", { action: "rename", attachmentKey: "ATT00001", newName: "a.lnk" }, "invalid_file_name"],
    ["rename_control", { action: "rename", attachmentKey: "ATT00001", newName: "a\u0000b.pdf" }, "invalid_file_name"],
    ["rename_too_long", { action: "rename", attachmentKey: "ATT00001", newName: "a".repeat(256) + ".pdf" }, "invalid_file_name"],
    ["rename_update_title_string", { action: "rename", attachmentKey: "ATT00001", newName: "b.pdf", updateTitle: "true" }, "invalid_request"],
    ["relocate_relative", { action: "relocate", attachmentKey: "ATT00001", newPath: "b.pdf" }, "invalid_path"],
  ];
  for (const [label, args, code] of cases) {
    const r = await ops(rpc, args);
    rpcError(r, code);
    assert.equal(r.message.includes("D:/x"), false, label + " leaked path in message");
    assert.equal(JSON.stringify(r.data).includes("D:/x"), false, label + " leaked path in data");
  }
  assert.equal(fx.calls.getByLibraryAndKeyAsync.length, 0);
  assert.equal(fx.calls.getAsync.length, 0);
  assert.equal(fx.calls.getAll.length, 0);
  assert.equal(fx.calls.stat.length, 0);
  assert.equal(fx.calls.md5Async.length, 0);
  assert.equal(fx.calls.read.length, 0);
  zeroMutations(fx);
});

test("library permissions: unknown/conflicting library, editable/filesEditable gates and unknown flags fail closed", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const attKey = "ATT00001";
  fx.addAttachment(attKey, { parentKey: parent.key, stored: true, filename: "a.pdf", content: PDF_A });
  fx.addFile(DIR + "/a.pdf", PDF_A);
  fx.addRegular("PAR20001", { libraryID: 2 });
  fx.addAttachment("ATT20001", { libraryID: 2, parentKey: "PAR20001", stored: true, filename: "b.pdf", content: PDF_B });

  rpcError(
    await ops(rpc, { action: "rename", attachmentKey: attKey, newName: "b.pdf", libraryRef: "group/88" }),
    "library_not_editable",
  );
  rpcError(
    await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [DIR + "/a.pdf"], libraryRef: "group/88" }),
    "library_not_editable",
  );
  for (const args of [
    { action: "importFile", parentKey: "PAR20001", filePath: DIR + "/a.pdf", libraryRef: "group/77" },
    { action: "linkFile", parentKey: "PAR20001", filePath: DIR + "/a.pdf", libraryRef: "group/77" },
    { action: "importSnapshot", parentKey: "PAR20001", filePath: DIR + "/a.pdf", url: "https://example.invalid/a", libraryRef: "group/77" },
    { action: "rename", attachmentKey: "ATT20001", newName: "c.pdf", libraryRef: "group/77" },
    { action: "relocate", attachmentKey: "ATT20001", newPath: DIR + "/a.pdf", libraryRef: "group/77" },
  ]) {
    rpcError(await ops(rpc, args), "library_files_not_editable");
  }
  // Non-file operations remain available when editable is true and filesEditable is false.
  const linkPreview = ok(await ops(rpc, { action: "linkUrl", parentKey: "PAR20001", url: "https://example.invalid/a", libraryRef: "group/77" }));
  assert.equal(linkPreview.mode, "preview");
  assert.equal(linkPreview.libraryID, 2);
  const reparentPreview = ok(await ops(rpc, { action: "reparent", attachmentKeys: ["ATT20001"], parentKey: "PAR20001", libraryRef: "group/77" }));
  assert.equal(reparentPreview.wouldChange, false);
  const detachPreview = ok(await ops(rpc, { action: "detach", attachmentKeys: ["ATT20001"], libraryRef: "group/77" }));
  assert.equal(detachPreview.wouldChange, true);
  const trashPreview = ok(await ops(rpc, { action: "trash", attachmentKeys: ["ATT20001"], libraryRef: "group/77" }));
  assert.equal(trashPreview.recoverable, true);

  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [attKey], libraryRef: "group/999" }), "unknown_library");
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [attKey], libraryID: 999 }), "unknown_library");
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [attKey], libraryRef: "user", libraryID: 2 }), "conflicting_library");
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [attKey], libraryRef: "group/77", libraryID: 1 }), "conflicting_library");

  const lib1 = fx.getLibrary(1);
  const saved = { editable: lib1.editable, filesEditable: lib1.filesEditable };
  try {
    lib1.editable = "yes";
    rpcError(await ops(rpc, { action: "detach", attachmentKeys: [attKey] }), "library_permission_unknown");
    lib1.editable = saved.editable;
    lib1.filesEditable = undefined;
    rpcError(await ops(rpc, { action: "importFile", parentKey: parent.key, filePath: DIR + "/a.pdf" }), "library_permission_unknown");
    lib1.filesEditable = saved.filesEditable;
    delete fx.Zotero.Groups.getLibraryIDFromGroupID;
    rpcError(await ops(rpc, { action: "detach", attachmentKeys: [attKey], libraryRef: "group/77" }), "native_api_unavailable");
  } finally {
    lib1.editable = saved.editable;
    lib1.filesEditable = saved.filesEditable;
    fx.Zotero.Groups.getLibraryIDFromGroupID = (id) => new Map([[77, 2], [88, 3], [99, 4]]).get(id) || false;
  }
  zeroMutations(fx);
});

test("cross-library isolation: keys from another library are not found and the other library is untouched", async () => {
  const { fx, rpc } = setup(true);
  const p1 = fx.addRegular("PAR00001", { libraryID: 1 });
  const a1 = fx.addAttachment("ATT00001", { libraryID: 1, parentKey: p1.key, stored: true, filename: "a.pdf", content: PDF_A });
  const p4 = fx.addRegular("PAR40001", { libraryID: 4 });
  const a4 = fx.addAttachment("ATT40001", { libraryID: 4, parentKey: p4.key, stored: true, filename: "b.pdf", content: PDF_B });
  fx.addFile(DIR + "/a.pdf", PDF_A);
  const before1 = JSON.stringify(fx.record(a1.id));
  const before4 = JSON.stringify(fx.record(a4.id));
  rpcError(await ops(rpc, { action: "rename", attachmentKey: "ATT00001", newName: "x.pdf", libraryRef: "group/99" }), "item_not_found");
  rpcError(await ops(rpc, { action: "reparent", attachmentKeys: ["ATT00001"], parentKey: "PAR40001", libraryRef: "group/99" }), "item_not_found");
  rpcError(await ops(rpc, { action: "importFile", parentKey: "PAR00001", filePath: DIR + "/a.pdf", libraryRef: "group/99" }), "parent_not_found");
  rpcError(await ops(rpc, { action: "linkUrl", parentKey: "PAR00001", url: "https://example.invalid/x", libraryRef: "group/99" }), "parent_not_found");
  rpcError(await ops(rpc, { action: "findPdf", parentKey: "PAR00001", candidatePaths: [DIR + "/a.pdf"], libraryRef: "group/99" }), "parent_not_found");
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: ["ATT40001"] }), "item_not_found");
  assert.equal(JSON.stringify(fx.record(a1.id)), before1);
  assert.equal(JSON.stringify(fx.record(a4.id)), before4);
  zeroMutations(fx);
});

test("importFile: read-only preview with warnings/hashes, digest gate and stale detection", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "doc.pdf", content: PDF_B });
  fx.addAttachment("ATT00002", { parentKey: parent.key, stored: true, filename: "same-copy.bin", content: PDF_A });
  const sourcePath = DIR + "/doc.pdf";
  fx.addFile(sourcePath, PDF_A);
  const args = { action: "importFile", parentKey: parent.key, filePath: sourcePath };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.success, true);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.action, "importFile");
  assert.equal(preview.libraryID, 1);
  assert.equal(preview.wouldChange, true);
  assert.equal(preview.editable, true);
  assert.match(preview.previewDigest, HEX32);
  assert.deepEqual(preview.warnings, ["same_name_existing_attachment", "identical_content_existing_attachment"]);
  assert.equal(preview.planned.linkMode, 0);
  assert.equal(preview.planned.parentKey, parent.key);
  assert.equal(preview.planned.parentId, parent.id);
  assert.equal(preview.planned.size, Buffer.byteLength(PDF_A));
  assert.equal(preview.planned.contentMd5, fx.md5(PDF_A));
  assert.equal(preview.planned.existingSameNameChildCount, 1);
  assert.equal(preview.planned.identicalContentChildCount, 1);
  assert.deepEqual(preview.existingSameNameKeys, ["ATT00001"]);
  assert.ok(Array.isArray(preview.identicalContentExistingKeys));
  assert.deepEqual(preview.identicalContentExistingKeys, ["ATT00002"]);
  assertNoLeak(preview, [sourcePath, "doc.pdf", DIR]);
  zeroMutations(fx);
  rpcError(
    await ops(rpc, { ...args, execute: true }),
    "preview_required",
  );
  const stale = await ops(rpc, { ...args, execute: true, expectedDigest: "0".repeat(32) });
  rpcError(stale, "preview_stale");
  assert.equal(stale.data.currentDigest, preview.previewDigest);
  assert.equal(stale.data.wouldChange, true);
  assert.equal(stale.data.editable, true);
  assertNoLeak(stale, [sourcePath, "doc.pdf"]);
  fx.addFile(sourcePath, PDF_A + "changed");
  const changedPreview = ok(await ops(rpc, args));
  assert.notEqual(changedPreview.previewDigest, preview.previewDigest);
  const staleContent = await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest });
  rpcError(staleContent, "preview_stale");
  zeroMutations(fx);
});

test("importFile execute: stored copy verified in storage, source untouched, native options minimal", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const sourcePath = DIR + "/paper.pdf";
  fx.addFile(sourcePath, PDF_A);
  const args = { action: "importFile", parentKey: parent.key, filePath: sourcePath, title: "Synthetic Title" };
  const { preview, executed } = await previewAndExecute(rpc, args);
  assertNoLeak(preview, [sourcePath, "paper.pdf", DIR]);
  const done = ok(executed);
  assert.equal(done.success, true);
  assert.equal(done.readOnly, false);
  assert.equal(done.executed, true);
  assert.equal(done.mode, "executed");
  assert.equal(done.action, "importFile");
  assert.equal(done.changed, true);
  assert.equal(done.verified, true);
  assert.equal(done.readback, true);
  assert.equal(done.recoverable, false);
  assert.deepEqual(done.recovery, { attempted: false, recovered: false });
  assert.equal(done.parent.key, parent.key);
  assert.equal(done.parent.id, parent.id);
  assert.equal(done.attachment.linkMode, 0);
  assert.equal(done.attachment.exists, true);
  assert.equal(done.attachment.size, Buffer.byteLength(PDF_A));
  assert.equal(done.attachment.contentMd5, fx.md5(PDF_A));
  assertNoLeak(done, [sourcePath, "paper.pdf", "Synthetic Title", DIR]);
  const options = fx.calls.importFromFile[0];
  assert.deepEqual(Object.keys(options).sort(), ["file", "parentItemID", "title"]);
  assert.equal(options.file, sourcePath);
  assert.equal(options.parentItemID, parent.id);
  assert.equal(options.title, "Synthetic Title");
  const record = fx.record(done.attachment.id);
  assert.ok(record);
  assert.equal(record._parentID, parent.id);
  assert.equal(record._parentKey, parent.key);
  assert.equal(record._linkMode, 0);
  assert.equal(record._fields.title, "Synthetic Title");
  assert.equal(record._fields.url, "");
  assert.equal(fx.fileExists(sourcePath), true);
  assert.equal(fx.fileContent(sourcePath).toString("utf8"), PDF_A);
  assert.equal(record._attachmentPath.startsWith(fx.storageRoot + "/" + record.key + "/"), true);
  assert.equal(fx.fileContent(record._attachmentPath).toString("utf8"), PDF_A);
  // Default title is delegated to native auto-title (no title option sent).
  const args2 = { action: "importFile", parentKey: parent.key, filePath: sourcePath };
  const { executed: executed2 } = await previewAndExecute(rpc, args2);
  const done2 = ok(executed2);
  const options2 = fx.calls.importFromFile[1];
  assert.deepEqual(Object.keys(options2).sort(), ["file", "parentItemID"]);
  assert.equal(typeof fx.record(done2.attachment.id)._fields.title, "string");
});

test("importFile validation errors: parent relation, file type/path errors, oversize and checksum failures", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const trashParent = fx.addRegular("PAR00002", { deleted: true });
  const note = fx.addRegular("NOT00001", { itemType: "note" });
  const sourcePath = DIR + "/a.pdf";
  fx.addFile(sourcePath, PDF_A);
  const base = { action: "importFile", parentKey: parent.key, filePath: sourcePath };
  rpcError(await ops(rpc, { ...base, parentKey: "GONE0001" }), "parent_not_found");
  rpcError(await ops(rpc, { ...base, parentKey: trashParent.key }), "parent_in_trash");
  rpcError(await ops(rpc, { ...base, parentKey: note.key }), "parent_not_regular");
  rpcError(await ops(rpc, { ...base, filePath: DIR + "/missing.pdf" }), "file_not_found");
  fx.addDir(DIR + "/folder");
  rpcError(await ops(rpc, { ...base, filePath: DIR + "/folder" }), "not_regular_file");
  fx.addSymlink(DIR + "/link.pdf");
  rpcError(await ops(rpc, { ...base, filePath: DIR + "/link.pdf" }), "not_regular_file");
  rpcError(await ops(rpc, { ...base, filePath: DIR + "/shortcut.lnk" }), "invalid_file_name");
  fx.addFile(DIR + "/big.pdf", "x");
  fx.fail.stat = async (path) => {
    if (fx.pathKey(path) === fx.pathKey(DIR + "/big.pdf")) return { type: "regular", size: 100 * 1024 * 1024 + 1 };
    return undefined;
  };
  rpcError(await ops(rpc, { ...base, filePath: DIR + "/big.pdf" }), "file_too_large");
  fx.fail.stat = undefined;
  fx.fail.md5Async = "throw";
  rpcError(await ops(rpc, base), "file_unreadable");
  fx.fail.md5Async = "bad";
  rpcError(await ops(rpc, base), "file_unreadable");
  fx.fail.md5Async = undefined;
  const savedMd5 = fx.Zotero.Utilities.Internal.md5Async;
  try {
    fx.Zotero.Utilities.Internal.md5Async = undefined;
    rpcError(await ops(rpc, base), "native_api_unavailable");
    fx.Zotero.Utilities.Internal.md5Async = savedMd5;
    const savedImport = fx.Zotero.Attachments.importFromFile;
    fx.Zotero.Attachments.importFromFile = undefined;
    rpcError(await ops(rpc, base), "native_api_unavailable");
    fx.Zotero.Attachments.importFromFile = savedImport;
    const savedErase = fx.Zotero.Items.erase;
    fx.Zotero.Items.erase = undefined;
    rpcError(await ops(rpc, base), "native_api_unavailable");
    fx.Zotero.Items.erase = savedErase;
  } finally {
    fx.Zotero.Utilities.Internal.md5Async = savedMd5;
    fx.fail.md5Async = undefined;
  }
  zeroMutations(fx);
});

test("importFile failure and readback mismatch compensate with native erase; recovery failures are reported honestly", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const sourcePath = DIR + "/paper.pdf";
  fx.addFile(sourcePath, PDF_A);
  const args = { action: "importFile", parentKey: parent.key, filePath: sourcePath };
  const preview = ok(await ops(rpc, args));
  const execArgs = { ...args, execute: true, expectedDigest: preview.previewDigest };
  const baseCount = fx.records.size;

  // Native throw before creation.
  fx.fail.importFromFile = "throw";
  let r = rpcError(await ops(rpc, execArgs), "write_failed");
  assert.equal(r.data.recovery.attempted, false);
  assert.equal(r.data.recovered, false);
  assert.equal(fx.records.size, baseCount);
  fx.fail.importFromFile = undefined;

  // Native throw after creating -> scan and erase the new matching child.
  fx.fail.importFromFile = "throwAfterCreate";
  r = rpcError(await ops(rpc, execArgs), "write_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovered, true);
  assert.equal(r.data.recovered, true);
  assert.equal(fx.records.size, baseCount);
  assert.equal(fx.calls.erase.length, 1);
  fx.fail.importFromFile = undefined;

  // Readback mismatch -> erase created attachment and its storage directory.
  fx.fail.importFromFile = async (options, doCreate) => {
    const created = await doCreate();
    fx.record(created.id)._linkMode = 2;
    return created;
  };
  r = rpcError(await ops(rpc, execArgs), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  fx.fail.importFromFile = undefined;

  // Readback mismatch + erase failure -> recovery_failed, honest.
  fx.fail.importFromFile = async (options, doCreate) => {
    const created = await doCreate();
    fx.record(created.id)._linkMode = 2;
    return created;
  };
  fx.fail.erase = "throw";
  r = rpcError(await ops(rpc, execArgs), "recovery_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, false);
  assert.equal(r.data.cause, "readback_mismatch");
  assert.equal(fx.records.size, baseCount + 1);
  fx.fail.erase = undefined;
  fx.fail.importFromFile = undefined;
  assert.equal(fx.fileExists(sourcePath), true);
});

test("linkFile: preview/execute links without copying, rejects storage targets and duplicate paths, warns identical content", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const sourcePath = DIR + "/linked.pdf";
  fx.addFile(sourcePath, PDF_A);
  // Existing attachment with identical content under a different name.
  fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "other.pdf", content: PDF_A });
  const filesBefore = fx.files.size;
  const args = { action: "linkFile", parentKey: parent.key, filePath: sourcePath };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.wouldChange, true);
  assert.equal(preview.planned.linkMode, 2);
  assert.equal(preview.planned.exists, true);
  assert.equal(preview.planned.size, Buffer.byteLength(PDF_A));
  assert.equal(preview.planned.contentMd5, fx.md5(PDF_A));
  assert.ok(preview.warnings.includes("identical_content_other_attachment"));
  assert.deepEqual(preview.identicalContentOtherKeys, ["ATT00001"]);
  assertNoLeak(preview, [sourcePath, "linked.pdf", "other.pdf", DIR]);
  zeroMutations(fx);
  const oldDigest = preview.previewDigest;
  fx.addFile(sourcePath, PDF_A + "changed");
  rpcError(await ops(rpc, { ...args, execute: true, expectedDigest: oldDigest }), "preview_stale");
  fx.addFile(sourcePath, PDF_A);
  const { preview: p2, executed } = await previewAndExecute(rpc, args);
  assert.equal(p2.previewDigest, oldDigest);
  const done = ok(executed);
  assert.equal(done.success, true);
  assert.equal(done.action, "linkFile");
  assert.equal(done.changed, true);
  assert.equal(done.verified, true);
  assert.equal(done.readback, true);
  assert.equal(done.attachment.linkMode, 2);
  assert.equal(done.attachment.exists, true);
  assert.equal(done.attachment.size, Buffer.byteLength(PDF_A));
  assert.equal(done.attachment.contentMd5, fx.md5(PDF_A));
  assertNoLeak(done, [sourcePath, "linked.pdf", DIR]);
  const options = fx.calls.linkFromFile[0];
  assert.deepEqual(Object.keys(options).sort(), ["file", "parentItemID"]);
  const record = fx.record(done.attachment.id);
  assert.equal(record._linkMode, 2);
  assert.equal(record._attachmentPath, sourcePath);
  assert.equal(fx.fileExists(sourcePath), true);
  assert.equal(fx.files.size, filesBefore);
  assert.equal(fx.dirs.has(fx.pathKey(fx.storageRoot + "/" + record.key)), false);

  // Duplicate live linked path.
  rpcError(await ops(rpc, args), "path_conflict");
  // Target inside the storage root.
  const storageFile = fx.storageRoot + "/evil.pdf";
  fx.addFile(storageFile, PDF_A);
  rpcError(await ops(rpc, { action: "linkFile", parentKey: parent.key, filePath: storageFile }), "target_inside_storage");
  // Same-name different-content warning.
  fx.addAttachment("ATT00002", { parentKey: parent.key, stored: true, filename: "second.pdf", content: PDF_B });
  fx.addFile(DIR + "/second.pdf", PDF_A);
  const warnPreview = ok(await ops(rpc, { action: "linkFile", parentKey: parent.key, filePath: DIR + "/second.pdf" }));
  assert.ok(warnPreview.warnings.includes("same_name_existing_attachment"));
  assert.deepEqual(warnPreview.existingSameNameKeys, ["ATT00002"]);
});

test("linkFile failure, source change and compensation never delete or move the source file", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const sourcePath = DIR + "/linked.pdf";
  fx.addFile(sourcePath, PDF_A);
  const args = { action: "linkFile", parentKey: parent.key, filePath: sourcePath };
  const preview = ok(await ops(rpc, args));
  const execArgs = { ...args, execute: true, expectedDigest: preview.previewDigest };
  const baseCount = fx.records.size;
  fx.fail.linkFromFile = "throwAfterCreate";
  let r = rpcError(await ops(rpc, execArgs), "write_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  assert.equal(fx.fileExists(sourcePath), true);
  fx.fail.linkFromFile = undefined;
  // Simulate the source file being moved/deleted by something else during the link.
  fx.fail.linkFromFile = async (options, doCreate) => {
    const created = await doCreate();
    fx.removeFile(sourcePath);
    return created;
  };
  r = rpcError(await ops(rpc, execArgs), "recovery_failed");
  assert.equal(r.data.sourceFileIntact, false);
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  assert.equal(fx.fileExists(sourcePath), false);
  fx.fail.linkFromFile = undefined;
  // Readback mismatch on the item side -> erased without touching source.
  fx.addFile(sourcePath, PDF_A);
  const preview2 = ok(await ops(rpc, args));
  fx.fail.linkFromFile = async (options, doCreate) => {
    const created = await doCreate();
    fx.record(created.id)._linkMode = 0;
    return created;
  };
  r = rpcError(await ops(rpc, { ...args, execute: true, expectedDigest: preview2.previewDigest }), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  assert.equal(fx.fileExists(sourcePath), true);
  fx.fail.linkFromFile = undefined;
});

test("linkUrl: offline metadata-only preview/execute with no fetch, no native title override, stable hashes", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const url = "https://example.invalid/papers/article.pdf";
  const args = { action: "linkUrl", parentKey: parent.key, url };
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("network must not be used");
  };
  try {
    const preview = ok(await ops(rpc, args));
    assert.equal(preview.mode, "preview");
    assert.equal(preview.wouldChange, true);
    assert.equal(preview.planned.linkMode, 3);
    assert.equal(preview.planned.urlMd5, fx.md5(url));
    assert.equal(preview.planned.hostHash, fx.md5("example.invalid"));
    assert.equal(preview.planned.titleHash, null);
    assertNoLeak(preview, [url, "example.invalid", "article.pdf"]);
    zeroMutations(fx);
    const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
    assert.equal(executed.success, true);
    assert.equal(executed.action, "linkUrl");
    assert.equal(executed.changed, true);
    assert.equal(executed.verified, true);
    assert.equal(executed.readback, true);
    assert.equal(executed.attachment.linkMode, 3);
    assert.equal(executed.attachment.exists, true);
    assert.equal(executed.attachment.urlMd5, fx.md5(url));
    assert.equal(executed.attachment.hostHash, fx.md5("example.invalid"));
    assert.match(executed.attachment.titleHash, HEX32);
    assert.equal(executed.networkUsed, false);
    assertNoLeak(executed, [url, "example.invalid", "article.pdf"]);
    const options = fx.calls.linkFromURL[0];
    assert.deepEqual(Object.keys(options).sort(), ["parentItemID", "url"]);
    assert.equal(options.url, url);
    assert.equal(options.parentItemID, parent.id);
    const record = fx.record(executed.attachment.id);
    assert.equal(record._linkMode, 3);
    assert.equal(record._fields.url, url);
    assert.ok(record._fields.title.length > 0);
    assert.equal(fetchCalls, 0);
    // Optional title is accepted and hashed but never passed to native linkFromURL.
    const previewT = ok(await ops(rpc, { ...args, title: "Requested Title" }));
    assert.equal(previewT.planned.titleHash, fx.md5("Requested Title"));
    assertNoLeak(previewT, ["Requested Title"]);
    ok(await ops(rpc, { ...args, title: "Requested Title", execute: true, expectedDigest: previewT.previewDigest }));
    assert.deepEqual(Object.keys(fx.calls.linkFromURL[1]).sort(), ["parentItemID", "url"]);
    // Stale detection when URL differs from preview digest.
    rpcError(
      await ops(rpc, { ...args, url: url + "?v=2", execute: true, expectedDigest: preview.previewDigest }),
      "preview_stale",
    );
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("linkUrl failure/readback mismatch compensate with native erase", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const url = "https://example.invalid/page";
  const args = { action: "linkUrl", parentKey: parent.key, url };
  const preview = ok(await ops(rpc, args));
  const execArgs = { ...args, execute: true, expectedDigest: preview.previewDigest };
  const baseCount = fx.records.size;
  fx.fail.linkFromURL = "throwAfterCreate";
  let r = rpcError(await ops(rpc, execArgs), "write_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  fx.fail.linkFromURL = async (options, doCreate) => {
    const created = await doCreate();
    fx.record(created.id)._fields.url = "https://other.invalid/changed";
    return created;
  };
  r = rpcError(await ops(rpc, execArgs), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  fx.fail.linkFromURL = async (options, doCreate) => {
    const created = await doCreate();
    fx.record(created.id)._fields.title = "";
    return created;
  };
  r = rpcError(await ops(rpc, execArgs), "readback_mismatch");
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  fx.fail.linkFromURL = undefined;
});

test("importSnapshot: local HTML only, stored linkMode 1 copy, url metadata and readback", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const htmlPath = DIR + "/page.html";
  fx.addFile(htmlPath, HTML_A);
  const url = "https://example.invalid/source-page";
  const args = { action: "importSnapshot", parentKey: parent.key, filePath: htmlPath, url };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.planned.linkMode, 1);
  assert.equal(preview.planned.size, Buffer.byteLength(HTML_A));
  assert.equal(preview.planned.contentMd5, fx.md5(HTML_A));
  assert.equal(preview.planned.urlMd5, fx.md5(url));
  assert.equal(preview.planned.titleHash, fx.md5("page.html"));
  assert.equal(preview.wouldChange, true);
  assertNoLeak(preview, [htmlPath, "page.html", url, "example.invalid"]);
  zeroMutations(fx);
  const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(executed.success, true);
  assert.equal(executed.action, "importSnapshot");
  assert.equal(executed.changed, true);
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.equal(executed.attachment.linkMode, 1);
  assert.equal(executed.attachment.size, Buffer.byteLength(HTML_A));
  assert.equal(executed.attachment.contentMd5, fx.md5(HTML_A));
  assert.equal(executed.attachment.urlMd5, fx.md5(url));
  assertNoLeak(executed, [htmlPath, "page.html", url, "example.invalid"]);
  const options = fx.calls.importSnapshotFromFile[0];
  assert.deepEqual(Object.keys(options).sort(), ["contentType", "file", "parentItemID", "singleFile", "title", "url"]);
  assert.equal(options.file, htmlPath);
  assert.equal(options.url, url);
  assert.equal(options.title, "page.html");
  assert.equal(options.contentType, "text/html");
  assert.equal(options.singleFile, true);
  const record = fx.record(executed.attachment.id);
  assert.equal(record._linkMode, 1);
  assert.equal(record._attachmentPath, "storage:page.html");
  assert.equal(record._contentType, "text/html");
  assert.equal(record._fields.url, url);
  assert.equal(record._fields.title, "page.html");
  assert.equal(record._attachmentPath.includes("storage:"), true);
  assert.equal(fx.fileExists(htmlPath), true);
  assert.equal(fx.fileContent(htmlPath).toString("utf8"), HTML_A);
  const storedDir = fx.storageRoot + "/" + record.key + "/page.html";
  assert.equal(fx.fileContent(storedDir).toString("utf8"), HTML_A);
  // Explicit title is passed through.
  const argsT = { ...args, title: "My Snapshot" };
  const pT = ok(await ops(rpc, argsT));
  assert.equal(pT.planned.titleHash, fx.md5("My Snapshot"));
  const exT = ok(await ops(rpc, { ...argsT, execute: true, expectedDigest: pT.previewDigest }));
  assert.equal(fx.calls.importSnapshotFromFile[1].title, "My Snapshot");
  assert.equal(fx.record(exT.attachment.id)._fields.title, "My Snapshot");
  // Non-HTML extension.
  const mdPath = DIR + "/notes.md";
  fx.addFile(mdPath, "text");
  rpcError(await ops(rpc, { ...args, filePath: mdPath }), "invalid_file_name");
  // Warnings same-name different content.
  fx.addAttachment("ATT00009", { parentKey: parent.key, stored: true, filename: "page.html", content: "<html>different</html>" });
  const warn = ok(await ops(rpc, args));
  assert.ok(warn.warnings.includes("same_name_existing_attachment"));
  assert.deepEqual(warn.existingSameNameKeys, ["ATT00009"]);
});

test("importSnapshot failure/readback mismatch compensate and remove created storage files", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const htmlPath = DIR + "/page.html";
  fx.addFile(htmlPath, HTML_A);
  const url = "https://example.invalid/source";
  const args = { action: "importSnapshot", parentKey: parent.key, filePath: htmlPath, url };
  const preview = ok(await ops(rpc, args));
  const execArgs = { ...args, execute: true, expectedDigest: preview.previewDigest };
  const baseCount = fx.records.size;
  fx.fail.importSnapshotFromFile = "throwAfterCreate";
  let r = rpcError(await ops(rpc, execArgs), "write_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  fx.fail.importSnapshotFromFile = async (options, doCreate) => {
    const created = await doCreate();
    fx.record(created.id)._contentType = "application/pdf";
    return created;
  };
  r = rpcError(await ops(rpc, execArgs), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.records.size, baseCount);
  fx.fail.importSnapshotFromFile = undefined;
  assert.equal(fx.fileExists(htmlPath), true);
});

test("findPdf: offline local candidate verification, groups, summary, header check and no mutation/network", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const existing = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "paper.pdf", content: PDF_A });
  const dA = DIR + "/dirA";
  const dB = DIR + "/dirB";
  fx.addFile(dA + "/paper.pdf", PDF_A);
  fx.addFile(dB + "/paper.pdf", PDF_B);
  fx.addFile(dA + "/other.pdf", "%PDF-2.0\nother\n");
  fx.addFile(dA + "/fake.pdf", "NOTPDF-content");
  fx.addFile(dA + "/notes.md", "notes");
  fx.addDir(dA + "/folder");
  fx.addSymlink(dA + "/symlink.pdf");
  const candidates = [
    dA + "/paper.pdf",       // 0: matches existing child content/name
    dB + "/paper.pdf",       // 1: same name different content
    dA + "/other.pdf",       // 2: unique valid pdf
    dA + "/fake.pdf",        // 3: header mismatch
    dA + "/notes.md",        // 4: non-pdf
    dA + "/missing.pdf",     // 5: missing
    dA + "/folder",          // 6: directory
    dA + "/symlink.pdf",     // 7: symlink
    dA + "/paper.pdf",       // 8: duplicate path/content of 0
  ];
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => { fetchCalls += 1; throw new Error("no network"); };
  try {
    const r = ok(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: candidates }));
    assert.equal(r.success, true);
    assert.equal(r.readOnly, true);
    assert.equal(r.executed, false);
    assert.equal(r.mode, "lookup");
    assert.equal(r.action, "findPdf");
    assert.equal(r.libraryID, 1);
    assert.equal(r.noNetwork, true);
    assert.equal(r.downloaded, 0);
    assert.equal(r.networkUsed, false);
    assert.equal(r.candidates.length, 9);
    assert.deepEqual(r.candidates.map((c) => c.index), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const c0 = r.candidates[0];
    assert.equal(c0.nameHash, fx.md5("paper.pdf"));
    assert.equal(c0.extension, "pdf");
    assert.equal(c0.exists, true);
    assert.equal(c0.regularFile, true);
    assert.equal(c0.isSymlink, false);
    assert.equal(c0.readable, true);
    assert.equal(c0.size, Buffer.byteLength(PDF_A));
    assert.equal(c0.contentMd5, fx.md5(PDF_A));
    assert.equal(c0.pdfExtension, true);
    assert.equal(c0.pdfHeaderValid, true);
    assert.equal(c0.pdfCandidate, true);
    assert.equal(c0.alreadyAttachedSameContent, true);
    assert.deepEqual(c0.matchingAttachmentKeys, [existing.key]);
    assert.equal(c0.alreadyAttachedSameName, true);
    assert.deepEqual(c0.warnings, []);
    const c1 = r.candidates[1];
    assert.equal(c1.pdfCandidate, true);
    assert.equal(c1.alreadyAttachedSameContent, false);
    assert.equal(c1.alreadyAttachedSameName, true);
    assert.equal(c1.size, Buffer.byteLength(PDF_B));
    const c2 = r.candidates[2];
    assert.equal(c2.pdfCandidate, true);
    assert.equal(c2.alreadyAttachedSameContent, false);
    const c3 = r.candidates[3];
    assert.equal(c3.pdfExtension, true);
    assert.equal(c3.pdfHeaderValid, false);
    assert.equal(c3.pdfCandidate, false);
    assert.deepEqual(c3.warnings, ["pdf_header_mismatch"]);
    const c4 = r.candidates[4];
    assert.equal(c4.extension, "md");
    assert.equal(c4.pdfExtension, false);
    assert.equal(c4.pdfCandidate, false);
    const c5 = r.candidates[5];
    assert.equal(c5.exists, false);
    assert.equal(c5.regularFile, false);
    assert.equal(c5.readable, false);
    assert.equal(c5.size, null);
    assert.equal(c5.contentMd5, null);
    assert.equal(c5.pdfCandidate, false);
    const c6 = r.candidates[6];
    assert.equal(c6.exists, true);
    assert.equal(c6.regularFile, false);
    assert.equal(c6.pdfCandidate, false);
    const c7 = r.candidates[7];
    assert.equal(c7.exists, true);
    assert.equal(c7.isSymlink, true);
    assert.equal(c7.regularFile, false);
    const c8 = r.candidates[8];
    assert.equal(c8.alreadyAttachedSameContent, true);
    assert.equal(c8.pdfCandidate, true);
    assert.deepEqual(r.sameNameGroups, [
      { nameHash: fx.md5("paper.pdf"), indexes: [0, 1, 8], identicalContent: false, sameNameDifferentContent: true },
    ]);
    assert.equal(r.identicalContentGroups.length, 1);
    assert.equal(r.identicalContentGroups[0].contentMd5, fx.md5(PDF_A));
    assert.equal(r.identicalContentGroups[0].size, Buffer.byteLength(PDF_A));
    assert.deepEqual(r.identicalContentGroups[0].indexes, [0, 8]);
    assert.deepEqual(r.summary, {
      candidateCount: 9,
      pdfCandidateCount: 4,
      existingMatchCount: 2,
      sameNameDifferentContent: true,
      identicalContentDuplicateCount: true,
      missingCount: 1,
      unreadableCount: 2,
      ambiguousCount: 3,
    });
    assert.ok(r.warnings.includes("pdf_header_mismatch"));
    assert.ok(r.warnings.includes("ambiguous_same_name_different_content"));
    assert.ok(r.warnings.includes("identical_content_duplicates"));
    assertNoLeak(r, [DIR, "dirA", "dirB", "paper.pdf", "other.pdf", "fake.pdf", "notes.md", "M07-fixtures-test"]);
    zeroMutations(fx);
    assert.equal(fx.calls.read.length > 0, true);
    for (const read of fx.calls.read) assert.equal(read.opts.maxBytes, 5);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = savedFetch;
  }
  // findPdf rejects execute/expectedDigest/title fields.
  rpcError(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [dA + "/paper.pdf"], execute: true }), "invalid_request");
  rpcError(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [dA + "/paper.pdf"], expectedDigest: "a".repeat(32) }), "invalid_request");
  // Parent errors.
  rpcError(await ops(rpc, { action: "findPdf", parentKey: "GONE0001", candidatePaths: [dA + "/paper.pdf"] }), "parent_not_found");
  // Invalid child relation fails closed.
  fx.record(existing.id)._parentID = 999999;
  fx.fail.getAttachments = () => [existing.id];
  rpcError(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [dA + "/paper.pdf"] }), "attachment_relation_invalid");
  fx.fail.getAttachments = "throw";
  rpcError(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [dA + "/paper.pdf"] }), "attachment_relation_invalid");
  fx.fail.getAttachments = undefined;
});

test("rename: preview, same-name no-op, execute with and without updateTitle, case-only rename", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "old.pdf", content: PDF_A, title: "old.pdf" });
  const oldPath = att._attachmentPath;
  const newPath = DIR + "/old-dir/new.pdf";
  // Move not needed: target is same directory as current file.
  const dir = oldPath.slice(0, oldPath.lastIndexOf("/"));
  const targetName = "new.pdf";
  const targetPath = dir + "/" + targetName;
  const args = { action: "rename", attachmentKey: att.key, newName: targetName };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.wouldChange, true);
  assert.equal(preview.planned.newNameHash, fx.md5(targetName));
  assert.equal(preview.planned.oldNameHash, fx.md5("old.pdf"));
  assert.equal(preview.planned.sameName, false);
  assert.equal(preview.planned.targetExists, false);
  assert.equal(preview.planned.extension, "pdf");
  assert.equal(preview.planned.linkMode, 0);
  assert.equal(preview.planned.fileSize, Buffer.byteLength(PDF_A));
  assert.equal(preview.planned.contentMd5, fx.md5(PDF_A));
  assert.equal(preview.titleWillUpdate, false);
  assertNoLeak(preview, ["old.pdf", "new.pdf", oldPath]);
  zeroMutations(fx);
  const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(executed.success, true);
  assert.equal(executed.action, "rename");
  assert.equal(executed.changed, true);
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.equal(executed.attachment.linkMode, 0);
  assert.equal(executed.attachment.nameHash, fx.md5(targetName));
  assert.equal(executed.attachment.oldNameHash, fx.md5("old.pdf"));
  assert.equal(executed.attachment.exists, true);
  assert.equal(executed.attachment.size, Buffer.byteLength(PDF_A));
  assert.equal(executed.attachment.contentMd5, fx.md5(PDF_A));
  assert.equal(executed.attachment.titleUpdated, false);
  assertNoLeak(executed, ["old.pdf", "new.pdf", oldPath]);
  assert.equal(fx.fileExists(oldPath), false);
  assert.equal(fx.fileExists(targetPath), true);
  assert.equal(fx.fileContent(targetPath).toString("utf8"), PDF_A);
  assert.equal(fx.record(att.id)._attachmentPath, targetPath);
  assert.equal(fx.record(att.id)._fields.title, "old.pdf");
  const opts = fx.calls.renameAttachmentFile[0];
  assert.equal(opts.newName, targetName);
  assert.equal(opts.options.overwrite, false);
  assert.equal(opts.options.unique, false);
  assert.equal(opts.options.updateTitle, false);

  // Exact same name preview -> wouldChange false, execute without native rename.
  const beforeCalls = fx.calls.renameAttachmentFile.length;
  const samePreview = ok(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: targetName }));
  assert.equal(samePreview.wouldChange, false);
  assert.equal(samePreview.planned.sameName, true);
  const sameExec = ok(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: targetName, execute: true, expectedDigest: samePreview.previewDigest }));
  assert.equal(sameExec.executed, true);
  assert.equal(sameExec.mode, "executed");
  assert.equal(sameExec.changed, false);
  assert.equal(sameExec.verified, true);
  assert.equal(sameExec.readback, true);
  assert.equal(sameExec.attachment.titleUpdated, false);
  assert.equal(fx.calls.renameAttachmentFile.length, beforeCalls);

  // updateTitle true with title equal to the old filename updates title.
  const att2 = fx.addAttachment("ATT00002", { parentKey: parent.key, stored: true, filename: "second.pdf", content: PDF_B, title: "second.pdf" });
  const dir2 = att2._attachmentPath.slice(0, att2._attachmentPath.lastIndexOf("/"));
  const args2 = { action: "rename", attachmentKey: att2.key, newName: "renamed.pdf", updateTitle: true };
  const p2 = ok(await ops(rpc, args2));
  assert.equal(p2.titleWillUpdate, true);
  assert.equal(p2.planned.updateTitle, true);
  const e2 = ok(await ops(rpc, { ...args2, execute: true, expectedDigest: p2.previewDigest }));
  assert.equal(e2.attachment.titleUpdated, true);
  assert.equal(fx.record(att2.id)._fields.title, "renamed.pdf");
  assert.equal(fx.record(att2.id)._attachmentPath, dir2 + "/renamed.pdf");
  assert.equal(fx.calls.renameAttachmentFile[1].options.updateTitle, true);

  // updateTitle true with custom title does not change title.
  const att3 = fx.addAttachment("ATT00003", { parentKey: parent.key, stored: true, filename: "third.pdf", content: PDF_A, title: "Custom" });
  const args3 = { action: "rename", attachmentKey: att3.key, newName: "third-renamed.pdf", updateTitle: true };
  const p3 = ok(await ops(rpc, args3));
  assert.equal(p3.titleWillUpdate, false);
  const e3 = ok(await ops(rpc, { ...args3, execute: true, expectedDigest: p3.previewDigest }));
  assert.equal(e3.attachment.titleUpdated, false);
  assert.equal(fx.record(att3.id)._fields.title, "Custom");

  // Case-only rename is allowed and not a conflict with itself.
  const att4 = fx.addAttachment("ATT00004", { parentKey: parent.key, stored: true, filename: "Case.pdf", content: PDF_A, title: "Case.pdf" });
  const args4 = { action: "rename", attachmentKey: att4.key, newName: "case.pdf" };
  const p4 = ok(await ops(rpc, args4));
  assert.equal(p4.wouldChange, true);
  assert.equal(p4.planned.sameName, false);
  const e4 = ok(await ops(rpc, { ...args4, execute: true, expectedDigest: p4.previewDigest }));
  assert.equal(e4.changed, true);
  assert.equal(e4.attachment.nameHash, fx.md5("case.pdf"));
  assert.equal(fx.fileContent(att4._attachmentPath).toString("utf8"), PDF_A);

  // Same-name same-case preview after case rename is no-op.
  const p4b = ok(await ops(rpc, { action: "rename", attachmentKey: att4.key, newName: "case.pdf", updateTitle: true }));
  assert.equal(p4b.wouldChange, false);
});

test("rename conflicts and validation: existing target, linked reference, extension change, native sanitize, link modes", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "a.pdf", content: PDF_A });
  const dir = att._attachmentPath.slice(0, att._attachmentPath.lastIndexOf("/"));
  fx.addFile(dir + "/exists.pdf", "occupied");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "exists.pdf" }), "path_conflict");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "a.txt" }), "extension_change_unsupported");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "bad:name.pdf" }), "invalid_file_name");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "a.lnk" }), "invalid_file_name");
  // Another live linked attachment references the target path.
  const targetPath = dir + "/shared.pdf";
  const att2 = fx.addAttachment("ATT00002", { parentKey: parent.key, linkMode: 2, filename: "linked.pdf", linkPath: targetPath, content: PDF_B });
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "shared.pdf" }), "path_conflict");
  // Trashed attachment, linked-url and embedded link modes.
  const trashed = fx.addAttachment("ATT00003", { parentKey: parent.key, stored: true, filename: "t.pdf", content: PDF_A, deleted: true });
  rpcError(await ops(rpc, { action: "rename", attachmentKey: trashed.key, newName: "t2.pdf" }), "attachment_in_trash");
  const urlAtt = fx.addAttachment("ATT00004", { parentKey: parent.key, linkMode: 3, url: "https://example.invalid/a", title: "u" });
  rpcError(await ops(rpc, { action: "rename", attachmentKey: urlAtt.key, newName: "u.pdf" }), "unsupported_link_mode");
  const embedded = fx.addAttachment("ATT00005", { parentKey: parent.key, linkMode: 4, filename: "img.png", stored: false });
  rpcError(await ops(rpc, { action: "rename", attachmentKey: embedded.key, newName: "img2.png" }), "unsupported_link_mode");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: parent.key, newName: "b.pdf" }), "not_attachment");
  // Stale when a blocking target appears between preview and execute.
  const preview = ok(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "late.pdf" }));
  fx.addFile(dir + "/late.pdf", "appeared");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "late.pdf", execute: true, expectedDigest: preview.previewDigest }), "preview_stale");
  // Stale when source file content changes.
  fx.removeFile(dir + "/late.pdf");
  const preview2 = ok(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "fresh.pdf" }));
  fx.addFile(dir + "/a.pdf", PDF_A + "changed");
  rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "fresh.pdf", execute: true, expectedDigest: preview2.previewDigest }), "preview_stale");
  zeroMutations(fx);
});

test("rename failure/readback mismatch recover via native rename and report recovery_failed honestly", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "old.pdf", content: PDF_A, title: "old.pdf" });
  const oldPath = att._attachmentPath;
  const dir = oldPath.slice(0, oldPath.lastIndexOf("/"));
  const args = { action: "rename", attachmentKey: att.key, newName: "new.pdf" };
  const preview = ok(await ops(rpc, args));
  const execArgs = { ...args, execute: true, expectedDigest: preview.previewDigest };

  for (const mode of ["throw", "false", "-1", "-2"]) {
    fx.fail.renameAttachmentFile = mode;
    const r = rpcError(await ops(rpc, execArgs), "write_failed");
    assert.equal(r.data.recovery.recovered, true, mode);
    assert.equal(fx.fileExists(oldPath), true);
    assert.equal(fx.record(att.id)._attachmentPath, oldPath);
    fx.fail.renameAttachmentFile = undefined;
  }
  // Partial rename with title update followed by readback mismatch -> native
  // rename back and restore the old title.
  const attTitle = fx.addAttachment("ATT00010", { parentKey: parent.key, stored: true, filename: "titled.pdf", content: PDF_A, title: "titled.pdf" });
  const titledDir = attTitle._attachmentPath.slice(0, attTitle._attachmentPath.lastIndexOf("/"));
  const argsT = { action: "rename", attachmentKey: attTitle.key, newName: "retitled.pdf", updateTitle: true };
  const previewT = ok(await ops(rpc, argsT));
  let once = true;
  fx.fail.afterRename = (record, newName) => {
    if (once && newName === "retitled.pdf") {
      once = false;
      record._fields.title = "broken-title.pdf";
    }
  };
  let r = rpcError(await ops(rpc, { ...argsT, execute: true, expectedDigest: previewT.previewDigest }), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.fileExists(titledDir + "/titled.pdf"), true);
  assert.equal(fx.fileExists(titledDir + "/retitled.pdf"), false);
  assert.equal(fx.record(attTitle.id)._attachmentPath, titledDir + "/titled.pdf");
  assert.equal(fx.record(attTitle.id)._fields.title, "titled.pdf");
  fx.fail.afterRename = undefined;

  // Recovery cannot be confirmed -> recovery_failed.
  fx.fail.afterRename = (record, newName) => {
    if (newName === "new.pdf") {
      record._attachmentPath = dir + "/missing-after-rename.pdf";
    }
  };
  r = rpcError(await ops(rpc, execArgs), "recovery_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, false);
  assert.equal(r.data.cause, "readback_mismatch");
  fx.fail.afterRename = undefined;
});

test("relocate: linked-file only, preview/execute, broken link repair, conflicts, identical warning and stale", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const oldPath = DIR + "/old.md";
  const newPath = DIR + "/new.md";
  fx.addFile(oldPath, "old linked content");
  fx.addFile(newPath, "new linked content");
  const att = fx.addAttachment("ATT00001", { parentKey: parent.key, linkMode: 2, filename: "old.md", linkPath: oldPath, content: "old linked content", title: "old.md" });
  // Another attachment with identical content to newPath (different name/path).
  fx.addFile(DIR + "/same-new.md", "new linked content");
  const other = fx.addAttachment("ATT00002", { parentKey: parent.key, linkMode: 2, filename: "same-new.md", linkPath: DIR + "/same-new.md", content: "new linked content" });
  const args = { action: "relocate", attachmentKey: att.key, newPath };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.wouldChange, true);
  assert.equal(preview.planned.linkMode, 2);
  assert.equal(preview.planned.brokenBefore, false);
  assert.equal(preview.planned.old.exists, true);
  assert.equal(preview.planned.old.size, Buffer.byteLength("old linked content"));
  assert.equal(preview.planned.old.contentMd5, fx.md5("old linked content"));
  assert.equal(preview.planned.new.exists, true);
  assert.equal(preview.planned.new.size, Buffer.byteLength("new linked content"));
  assert.equal(preview.planned.new.contentMd5, fx.md5("new linked content"));
  assert.equal(preview.planned.new.nameHash, fx.md5("new.md"));
  assert.deepEqual(preview.warnings, ["identical_content_other_attachment"]);
  assert.deepEqual(preview.identicalContentOtherKeys, ["ATT00002"]);
  assertNoLeak(preview, [oldPath, newPath, "old.md", "new.md"]);
  zeroMutations(fx);
  // Stale when new file content changes.
  fx.addFile(newPath, "new linked content changed");
  rpcError(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }), "preview_stale");
  fx.addFile(newPath, "new linked content");
  const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(executed.success, true);
  assert.equal(executed.action, "relocate");
  assert.equal(executed.changed, true);
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.equal(executed.attachment.linkMode, 2);
  assert.equal(executed.attachment.exists, true);
  assert.equal(executed.attachment.size, Buffer.byteLength("new linked content"));
  assert.equal(executed.attachment.contentMd5, fx.md5("new linked content"));
  assert.equal(executed.attachment.brokenBefore, false);
  assert.equal(executed.attachment.relinked, true);
  assert.equal(executed.attachment.pathHash, fx.md5(fx.pathKey(newPath)));
  assertNoLeak(executed, [oldPath, newPath]);
  const record = fx.record(att.id);
  assert.equal(record._attachmentPath, newPath);
  assert.equal(fx.fileExists(newPath), true);
  assert.equal(fx.fileExists(oldPath), true);
  assert.equal(fx.fileContent(oldPath).toString("utf8"), "old linked content");
  assert.equal(fx.fileContent(newPath).toString("utf8"), "new linked content");
  const opts = fx.calls.relinkAttachmentFile[0];
  assert.equal(opts.newPath, newPath);

  // Same path -> wouldChange false; execute does not relink.
  const beforeCalls = fx.calls.relinkAttachmentFile.length;
  const same = ok(await ops(rpc, args));
  assert.equal(same.wouldChange, false);
  const sameExec = ok(await ops(rpc, { ...args, execute: true, expectedDigest: same.previewDigest }));
  assert.equal(sameExec.changed, false);
  assert.equal(sameExec.attachment.relinked, false);
  assert.equal(fx.calls.relinkAttachmentFile.length, beforeCalls);

  // Conflicts and link-mode validation.
  rpcError(await ops(rpc, { action: "relocate", attachmentKey: att.key, newPath: oldPath.replace("old.md", "same-new.md") }), "path_conflict");
  const storageFile = fx.storageRoot + "/x.md";
  fx.addFile(storageFile, "storage");
  rpcError(await ops(rpc, { action: "relocate", attachmentKey: att.key, newPath: storageFile }), "target_inside_storage");
  const stored = fx.addAttachment("ATT00003", { parentKey: parent.key, stored: true, filename: "s.pdf", content: PDF_A });
  rpcError(await ops(rpc, { action: "relocate", attachmentKey: stored.key, newPath }), "unsupported_link_mode");
  const linkedUrl = fx.addAttachment("ATT00004", { parentKey: parent.key, linkMode: 3, url: "https://example.invalid/x", title: "u" });
  rpcError(await ops(rpc, { action: "relocate", attachmentKey: linkedUrl.key, newPath }), "unsupported_link_mode");
  rpcError(await ops(rpc, { action: "relocate", attachmentKey: parent.key, newPath }), "not_attachment");

  // Broken link repair works; failure on repair reports recovery_failed honestly.
  const brokenPath = DIR + "/restored.md";
  fx.addFile(brokenPath, "restored content");
  const broken = fx.addAttachment("ATT00005", { parentKey: parent.key, linkMode: 2, filename: "missing.md", linkPath: DIR + "/missing.md", title: "missing.md" });
  const argsB = { action: "relocate", attachmentKey: broken.key, newPath: brokenPath };
  const pB = ok(await ops(rpc, argsB));
  assert.equal(pB.planned.brokenBefore, true);
  assert.equal(pB.planned.old, null);
  fx.fail.relinkAttachmentFile = "throw";
  const bFail = rpcError(await ops(rpc, { ...argsB, execute: true, expectedDigest: pB.previewDigest }), "recovery_failed");
  assert.equal(bFail.data.brokenBefore, true);
  assert.equal(bFail.data.recovery.attempted, false);
  assert.equal(bFail.data.recovery.recovered, false);
  fx.fail.relinkAttachmentFile = undefined;
  const eB = ok(await ops(rpc, { ...argsB, execute: true, expectedDigest: pB.previewDigest }));
  assert.equal(eB.changed, true);
  assert.equal(eB.attachment.brokenBefore, true);
  assert.equal(eB.attachment.relinked, true);
  assert.equal(fx.record(broken.id)._attachmentPath, brokenPath);

  // Readback mismatch after relink -> native relink back; recovery failure honest.
  const backPath = DIR + "/back.md";
  fx.addFile(backPath, "back content");
  const att2 = fx.addAttachment("ATT00006", { parentKey: parent.key, linkMode: 2, filename: "back-old.md", linkPath: DIR + "/back-old.md", content: "back old", title: "back-old.md" });
  fx.addFile(DIR + "/back-old.md", "back old");
  const args2 = { action: "relocate", attachmentKey: att2.key, newPath: backPath };
  const p2 = ok(await ops(rpc, args2));
  let once = true;
  fx.fail.afterRelink = (record, path) => {
    if (once && path === backPath) {
      once = false;
      record._attachmentPath = DIR + "/missing.md";
    }
  };
  let r = rpcError(await ops(rpc, { ...args2, execute: true, expectedDigest: p2.previewDigest }), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.record(att2.id)._attachmentPath, DIR + "/back-old.md");
  fx.fail.afterRelink = async (record, path) => {
    if (path === backPath || path === DIR + "/back-old.md") {
      record._attachmentPath = DIR + "/missing.md";
    }
  };
  r = rpcError(await ops(rpc, { ...args2, execute: true, expectedDigest: p2.previewDigest }), "recovery_failed");
  assert.equal(r.data.recovery.recovered, false);
  fx.fail.afterRelink = undefined;
});

test("reparent: preview/execute, no-op, missing/trashed current parent, all-or-nothing validation and batch readback", async () => {
  const { fx, rpc } = setup(true);
  const target = fx.addRegular("PAR00002");
  const p1 = fx.addRegular("PAR00001");
  const a1 = fx.addAttachment("ATT00001", { parentKey: p1.key, stored: true, filename: "a.pdf", content: PDF_A });
  const a2 = fx.addAttachment("ATT00002", { stored: true, filename: "b.pdf", content: PDF_B });
  const note = fx.addRegular("NOT00001", { itemType: "note" });
  const trashedAtt = fx.addAttachment("ATT00003", { parentKey: p1.key, stored: true, filename: "c.pdf", content: PDF_A, deleted: true });
  const embedded = fx.addAttachment("ATT00004", { parentKey: p1.key, linkMode: 4, filename: "img.png", stored: false });
  const args = { action: "reparent", attachmentKeys: [a1.key, a2.key], parentKey: target.key };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.wouldChange, true);
  assert.deepEqual(preview.affected, { total: 2, keys: [a1.key, a2.key], truncated: false });
  assert.equal(preview.before.length, 2);
  assert.equal(preview.before[0].parentKey, p1.key);
  assert.equal(preview.before[0].parentId, p1.id);
  assert.equal(preview.before[1].parentKey, null);
  assert.equal(preview.before[1].parentId, null);
  assert.equal(preview.after[0].parentKey, target.key);
  assert.equal(preview.after[1].parentKey, target.key);
  assert.equal(preview.currentParentMissingOrTrashed, false);
  zeroMutations(fx);
  const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(executed.success, true);
  assert.equal(executed.action, "reparent");
  assert.equal(executed.changed.keys.length, 2);
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.equal(fx.record(a1.id)._parentID, target.id);
  assert.equal(fx.record(a1.id)._parentKey, target.key);
  assert.equal(fx.record(a2.id)._parentID, target.id);
  assert.equal(fx.record(a2.id)._parentKey, target.key);
  assert.equal(fx.itemByKey(target.key).getAttachments().includes(a1.id), true);
  assert.equal(fx.itemByKey(target.key).getAttachments().includes(a2.id), true);
  // All already at target -> no-op.
  const same = ok(await ops(rpc, args));
  assert.equal(same.wouldChange, false);
  const beforeSaves = fx.calls.saveTx.length;
  const sameExec = ok(await ops(rpc, { ...args, execute: true, expectedDigest: same.previewDigest }));
  assert.equal(sameExec.changed.keys.length, 0);
  assert.equal(sameExec.verified, true);
  assert.equal(fx.calls.saveTx.length, beforeSaves);
  // Mixed no-op + change.
  const a3 = fx.addAttachment("ATT00005", { parentKey: p1.key, stored: true, filename: "d.pdf", content: PDF_B });
  const mixed = ok(await ops(rpc, { action: "reparent", attachmentKeys: [a1.key, a3.key], parentKey: target.key }));
  assert.equal(mixed.wouldChange, true);
  assert.deepEqual(mixed.noOpKeys, [a1.key]);
  const mixedExec = ok(await ops(rpc, { action: "reparent", attachmentKeys: [a1.key, a3.key], parentKey: target.key, execute: true, expectedDigest: mixed.previewDigest }));
  assert.deepEqual(mixedExec.changed.keys, [a3.key]);
  // Validation rejections are all-or-nothing and change nothing.
  const beforeA1 = fx.record(a1.id)._parentID;
  const badCases = [
    [{ attachmentKeys: [a1.key, "GONE0001"], parentKey: target.key }, "item_not_found"],
    [{ attachmentKeys: [a1.key, note.key], parentKey: target.key }, "unsupported_item_type"],
    [{ attachmentKeys: [a1.key, trashedAtt.key], parentKey: target.key }, "attachment_in_trash"],
    [{ attachmentKeys: [a1.key, embedded.key], parentKey: target.key }, "unsupported_link_mode"],
    [{ attachmentKeys: [a1.key, a1.key], parentKey: target.key }, "duplicate_target"],
    [{ attachmentKeys: [a3.key], parentKey: "GONE0001" }, "parent_not_found"],
    [{ attachmentKeys: [a3.key], parentKey: note.key }, "parent_not_regular"],
  ];
  for (const [partial, code] of badCases) {
    rpcError(await ops(rpc, { action: "reparent", ...partial }), code);
  }
  const trashedParent = fx.addRegular("PAR00003", { deleted: true });
  rpcError(await ops(rpc, { action: "reparent", attachmentKeys: [a3.key], parentKey: trashedParent.key }), "parent_in_trash");
  assert.equal(fx.record(a1.id)._parentID, beforeA1);
  // Current parent in trash -> allowed repair with preview flag.
  const childOfTrashed = fx.addAttachment("ATT00006", { parentKey: trashedParent.key, stored: true, filename: "e.pdf", content: PDF_A });
  const repair = ok(await ops(rpc, { action: "reparent", attachmentKeys: [childOfTrashed.key], parentKey: target.key }));
  assert.equal(repair.wouldChange, true);
  assert.equal(repair.currentParentMissingOrTrashed, true);
  assert.ok(repair.warnings.includes("current_parent_missing_or_trashed"));
  const repairExec = ok(await ops(rpc, { action: "reparent", attachmentKeys: [childOfTrashed.key], parentKey: target.key, execute: true, expectedDigest: repair.previewDigest }));
  assert.equal(repairExec.changed.keys[0], childOfTrashed.key);
  assert.equal(fx.record(childOfTrashed.id)._parentID, target.id);
});

test("reparent failure and readback mismatch restore previous parents; recovery failure is honest", async () => {
  const { fx, rpc } = setup(true);
  const p1 = fx.addRegular("PAR00001");
  const target = fx.addRegular("PAR00002");
  const a1 = fx.addAttachment("ATT00001", { parentKey: p1.key, stored: true, filename: "a.pdf", content: PDF_A });
  const a2 = fx.addAttachment("ATT00002", { parentKey: p1.key, stored: true, filename: "b.pdf", content: PDF_B });
  const args = { action: "reparent", attachmentKeys: [a1.key, a2.key], parentKey: target.key };
  const preview = ok(await ops(rpc, args));
  const execArgs = { ...args, execute: true, expectedDigest: preview.previewDigest };
  // Throw on second save -> first restored.
  let saveCount = 0;
  fx.fail.saveTx = (record) => {
    saveCount += 1;
    if (saveCount === 2) return false;
  };
  let r = rpcError(await ops(rpc, execArgs), "write_failed");
  assert.equal(r.data.partial, true);
  assert.equal(r.data.changedCount, 1);
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.record(a1.id)._parentID, p1.id);
  assert.equal(fx.record(a2.id)._parentID, p1.id);
  fx.fail.saveTx = undefined;
  // Readback mismatch after first save (corrupt record) -> all restored.
  let firstCorrupt = true;
  fx.fail.saveTx = (record) => {
    if (firstCorrupt && record.key === a1.key) {
      firstCorrupt = false;
      record._parentID = null;
      record._parentKey = null;
    }
  };
  r = rpcError(await ops(rpc, execArgs), "readback_mismatch");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.record(a1.id)._parentID, p1.id);
  assert.equal(fx.record(a2.id)._parentID, p1.id);
  fx.fail.saveTx = undefined;
  // Recovery failure: attachment had a dangling parent reference (no parent ID).
  const dangling = fx.addAttachment("ATT00003", { parentKey: p1.key, stored: true, filename: "c.pdf", content: PDF_A });
  fx.record(dangling.id)._parentKey = "MISS0001";
  fx.record(dangling.id)._parentID = null;
  const pD = ok(await ops(rpc, { action: "reparent", attachmentKeys: [dangling.key], parentKey: target.key }));
  assert.equal(pD.currentParentMissingOrTrashed, true);
  let danglingCorrupt = true;
  fx.fail.saveTx = (record) => {
    if (danglingCorrupt && record.key === dangling.key) {
      danglingCorrupt = false;
      record._parentID = null;
    }
  };
  r = rpcError(await ops(rpc, { action: "reparent", attachmentKeys: [dangling.key], parentKey: target.key, execute: true, expectedDigest: pD.previewDigest }), "recovery_failed");
  assert.equal(r.data.recovery.attempted, true);
  assert.equal(r.data.recovery.recovered, false);
  fx.fail.saveTx = undefined;
});

test("detach: preview/execute, standalone no-op, batch partial no-op, missing/trashed parent rules and recovery", async () => {
  const { fx, rpc } = setup(true);
  const p1 = fx.addRegular("PAR00001");
  const a1 = fx.addAttachment("ATT00001", { parentKey: p1.key, stored: true, filename: "a.pdf", content: PDF_A });
  const standalone = fx.addAttachment("ATT00002", { stored: true, filename: "b.pdf", content: PDF_B });
  const args = { action: "detach", attachmentKeys: [a1.key] };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.wouldChange, true);
  assert.deepEqual(preview.affected, { total: 1, keys: [a1.key], truncated: false });
  assert.equal(preview.before[0].parentKey, p1.key);
  assert.equal(preview.after[0].parentKey, null);
  assert.equal(preview.after[0].parentId, null);
  zeroMutations(fx);
  const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(executed.success, true);
  assert.equal(executed.action, "detach");
  assert.equal(executed.changed.keys[0], a1.key);
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.equal(fx.record(a1.id)._parentID, null);
  assert.equal(fx.record(a1.id)._parentKey, null);
  // Standalone no-op.
  const noop = ok(await ops(rpc, { action: "detach", attachmentKeys: [standalone.key] }));
  assert.equal(noop.wouldChange, false);
  assert.deepEqual(noop.noOpKeys, [standalone.key]);
  const noopExec = ok(await ops(rpc, { action: "detach", attachmentKeys: [standalone.key], execute: true, expectedDigest: noop.previewDigest }));
  assert.equal(noopExec.changed.keys.length, 0);
  // Mixed with-parent and standalone.
  const a3 = fx.addAttachment("ATT00003", { parentKey: p1.key, stored: true, filename: "c.pdf", content: PDF_A });
  const mixed = ok(await ops(rpc, { action: "detach", attachmentKeys: [a3.key, standalone.key] }));
  assert.equal(mixed.wouldChange, true);
  assert.deepEqual(mixed.noOpKeys, [standalone.key]);
  const mixedExec = ok(await ops(rpc, { action: "detach", attachmentKeys: [a3.key, standalone.key], execute: true, expectedDigest: mixed.previewDigest }));
  assert.deepEqual(mixedExec.changed.keys, [a3.key]);
  assert.equal(fx.record(a3.id)._parentID, null);
  // Parent in trash is rejected; missing parent is cleared with flag.
  const trashedParent = fx.addRegular("PAR00003", { deleted: true });
  const childTrashedParent = fx.addAttachment("ATT00004", { parentKey: trashedParent.key, stored: true, filename: "d.pdf", content: PDF_A });
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [childTrashedParent.key] }), "parent_in_trash");
  const orphan = fx.addAttachment("ATT00005", { parentKey: p1.key, stored: true, filename: "e.pdf", content: PDF_A });
  fx.record(orphan.id)._parentKey = "MISS0001";
  fx.record(orphan.id)._parentID = null;
  const orphanPreview = ok(await ops(rpc, { action: "detach", attachmentKeys: [orphan.key] }));
  assert.equal(orphanPreview.currentParentMissing, true);
  assert.ok(orphanPreview.warnings.includes("current_parent_missing"));
  const orphanExec = ok(await ops(rpc, { action: "detach", attachmentKeys: [orphan.key], execute: true, expectedDigest: orphanPreview.previewDigest }));
  assert.equal(orphanExec.changed.keys[0], orphan.key);
  // Validation.
  const note = fx.addRegular("NOT00001", { itemType: "note" });
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [note.key] }), "unsupported_item_type");
  const embedded = fx.addAttachment("ATT00006", { parentKey: p1.key, linkMode: 4, filename: "i.png", stored: false });
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [embedded.key] }), "unsupported_link_mode");
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: ["ATT00001", "ATT00001"] }), "duplicate_target");
  // Failure and readback mismatch restore previous parent; missing parent recovery fails honestly.
  const a7 = fx.addAttachment("ATT00007", { parentKey: p1.key, stored: true, filename: "f.pdf", content: PDF_B });
  const a8 = fx.addAttachment("ATT00008", { parentKey: p1.key, stored: true, filename: "g.pdf", content: PDF_A });
  const pBatch = ok(await ops(rpc, { action: "detach", attachmentKeys: [a7.key, a8.key] }));
  let saves = 0;
  fx.fail.saveTx = () => {
    saves += 1;
    if (saves === 2) return false;
  };
  let r = rpcError(await ops(rpc, { action: "detach", attachmentKeys: [a7.key, a8.key], execute: true, expectedDigest: pBatch.previewDigest }), "write_failed");
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.record(a7.id)._parentID, p1.id);
  assert.equal(fx.record(a8.id)._parentID, p1.id);
  fx.fail.saveTx = undefined;
  let detachCorrupt = true;
  fx.fail.saveTx = (record) => {
    if (detachCorrupt && record.key === a7.key) {
      detachCorrupt = false;
      record._parentID = p1.id;
    }
  };
  r = rpcError(await ops(rpc, { action: "detach", attachmentKeys: [a7.key, a8.key], execute: true, expectedDigest: pBatch.previewDigest }), "readback_mismatch");
  assert.equal(r.data.recovery.recovered, true);
  assert.equal(fx.record(a7.id)._parentID, p1.id);
  fx.fail.saveTx = undefined;
  // Dangling parent detach succeeds normally, but readback mismatch cannot restore -> recovery_failed.
  const orphan2 = fx.addAttachment("ATT00009", { parentKey: p1.key, stored: true, filename: "h.pdf", content: PDF_A });
  fx.record(orphan2.id)._parentKey = "MISS0002";
  fx.record(orphan2.id)._parentID = null;
  const pO = ok(await ops(rpc, { action: "detach", attachmentKeys: [orphan2.key] }));
  let orphanCorrupt = true;
  fx.fail.saveTx = (record) => {
    if (orphanCorrupt && record.key === orphan2.key) {
      orphanCorrupt = false;
      record._parentKey = "MISS0002";
    }
  };
  r = rpcError(await ops(rpc, { action: "detach", attachmentKeys: [orphan2.key], execute: true, expectedDigest: pO.previewDigest }), "recovery_failed");
  assert.equal(r.data.recovery.recovered, false);
  fx.fail.saveTx = undefined;
});

test("trash: preview/execute uses native trashTx for attachments only, recoverable, never erases, failure readback", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const a1 = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "a.pdf", content: PDF_A });
  const a2 = fx.addAttachment("ATT00002", { parentKey: parent.key, stored: true, filename: "b.pdf", content: PDF_B });
  const args = { action: "trash", attachmentKeys: [a1.key, a2.key] };
  const preview = ok(await ops(rpc, args));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.wouldChange, true);
  assert.deepEqual(preview.affected, { total: 2, keys: [a1.key, a2.key], truncated: false });
  assert.deepEqual(preview.before, { deleted: false });
  assert.deepEqual(preview.after, { deleted: true });
  assert.equal(preview.recoverable, true);
  assert.equal(preview.permanent, false);
  assert.equal(preview.planned.recoverable, true);
  assert.equal(preview.planned.permanent, false);
  zeroMutations(fx);
  const executed = ok(await ops(rpc, { ...args, execute: true, expectedDigest: preview.previewDigest }));
  assert.equal(executed.success, true);
  assert.equal(executed.action, "trash");
  assert.equal(executed.changed, true);
  assert.equal(executed.recoverable, true);
  assert.equal(executed.permanent, false);
  assert.deepEqual(executed.trashed, { total: 2, keys: [a1.key, a2.key], truncated: false });
  assert.equal(executed.verified, true);
  assert.equal(executed.readback, true);
  assert.deepEqual(fx.calls.trashTx[0], [a1.id, a2.id]);
  assert.equal(fx.record(a1.id).deleted, true);
  assert.equal(fx.record(a2.id).deleted, true);
  assert.equal(fx.records.has(a1.id), true);
  assert.equal(fx.fileExists(a1._attachmentPath), true);
  assert.equal(fx.calls.erase.length, 0);
  // Already trashed rejects.
  rpcError(await ops(rpc, args), "already_trashed");
  // Non-attachments, duplicates, library without trash, read-only library, stale.
  const note = fx.addRegular("NOT00001", { itemType: "note" });
  rpcError(await ops(rpc, { action: "trash", attachmentKeys: [note.key] }), "unsupported_item_type");
  rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a1.key, a1.key] }), "duplicate_target");
  const a3 = fx.addAttachment("ATT00003", { parentKey: parent.key, stored: true, filename: "c.pdf", content: PDF_A });
  rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a3.key], libraryRef: "group/99" }), "library_has_no_trash");
  rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a3.key], libraryRef: "group/88" }), "library_not_editable");
  const p3 = ok(await ops(rpc, { action: "trash", attachmentKeys: [a3.key] }));
  fx.record(a3.id).deleted = true;
  rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a3.key], execute: true, expectedDigest: p3.previewDigest }), "already_trashed");
  fx.record(a3.id).deleted = false;
  // Failure paths; no erase, no retry.
  const beforeTrashCalls = fx.calls.trashTx.length;
  fx.fail.trashTx = "throw";
  let r = rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a3.key], execute: true, expectedDigest: p3.previewDigest }), "write_failed");
  assert.equal(r.data.trashedCount, 0);
  assert.equal(r.data.recovery.attempted, false);
  assert.equal(fx.calls.trashTx.length, beforeTrashCalls + 1);
  fx.fail.trashTx = "throwAfter";
  r = rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a3.key], execute: true, expectedDigest: p3.previewDigest }), "write_failed");
  assert.equal(r.data.trashedCount, 1);
  assert.equal(r.data.verified, false);
  fx.record(a3.id).deleted = false;
  fx.fail.trashTx = undefined;
  // Partial trash -> readback mismatch.
  const a4 = fx.addAttachment("ATT00004", { parentKey: parent.key, stored: true, filename: "d.pdf", content: PDF_A });
  const p4 = ok(await ops(rpc, { action: "trash", attachmentKeys: [a3.key, a4.key] }));
  fx.fail.trashTx = (ids, records) => {
    records.get(a3.id).deleted = true;
    return "throw";
  };
  r = rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a3.key, a4.key], execute: true, expectedDigest: p4.previewDigest }), "readback_mismatch");
  assert.equal(r.data.trashedCount, 1);
  assert.equal(fx.calls.erase.length, 0);
  fx.fail.trashTx = undefined;
  // Native API missing.
  const savedTrash = fx.Zotero.Items.trashTx;
  fx.Zotero.Items.trashTx = undefined;
  rpcError(await ops(rpc, { action: "trash", attachmentKeys: [a4.key] }), "native_api_unavailable");
  fx.Zotero.Items.trashTx = savedTrash;
});

test("every preview/execute action enforces missing and mismatched expectedDigest without mutations", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const other = fx.addRegular("PAR00002");
  const stored = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "stored.pdf", content: PDF_A });
  fx.addFile(DIR + "/src-import.pdf", PDF_A);
  fx.addFile(DIR + "/src-link.pdf", PDF_B);
  fx.addFile(DIR + "/src-relocate.md", "relocate target");
  fx.addFile(DIR + "/page.html", HTML_A);
  const linked = fx.addAttachment("ATT00002", { parentKey: parent.key, linkMode: 2, filename: "linked.md", linkPath: DIR + "/linked-old.md", content: "linked old" });
  fx.addFile(DIR + "/linked-old.md", "linked old");
  const cases = [
    { action: "importFile", parentKey: parent.key, filePath: DIR + "/src-import.pdf" },
    { action: "linkFile", parentKey: parent.key, filePath: DIR + "/src-link.pdf" },
    { action: "linkUrl", parentKey: parent.key, url: "https://example.invalid/digest" },
    { action: "importSnapshot", parentKey: parent.key, filePath: DIR + "/page.html", url: "https://example.invalid/snap" },
    { action: "rename", attachmentKey: stored.key, newName: "renamed-digest.pdf" },
    { action: "relocate", attachmentKey: linked.key, newPath: DIR + "/src-relocate.md" },
    { action: "reparent", attachmentKeys: [stored.key], parentKey: other.key },
    { action: "detach", attachmentKeys: [stored.key] },
    { action: "trash", attachmentKeys: [stored.key] },
  ];
  for (const args of cases) {
    const preview = ok(await ops(rpc, args));
    assert.equal(preview.mode, "preview", args.action);
    assert.match(preview.previewDigest, HEX32, args.action);
    const noDigest = await ops(rpc, { ...args, execute: true });
    rpcError(noDigest, "preview_required");
    const wrong = preview.previewDigest === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32);
    const stale = await ops(rpc, { ...args, execute: true, expectedDigest: wrong });
    rpcError(stale, "preview_stale");
    assert.equal(stale.data.currentDigest, preview.previewDigest, args.action);
    assert.equal(stale.data.editable, true, args.action);
    assert.equal(typeof stale.data.wouldChange, "boolean", args.action);
    zeroMutations(fx);
  }
});

test("native API missing or shape-abnormal lookups fail closed before any mutation", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "a.pdf", content: PDF_A });
  fx.addFile(DIR + "/a.pdf", PDF_A);
  fx.addFile(DIR + "/page.html", HTML_A);
  fx.addFile(DIR + "/b.md", "b");
  // Lookup shape/identity failures.
  fx.fail.getByLibraryAndKeyAsync = async () => ({ id: 0, key: "PAR00001", libraryID: 1 });
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [parent.key] }), "identity_mismatch");
  fx.fail.getByLibraryAndKeyAsync = async () => ({ id: 101, key: "PAR00001", libraryID: 2 });
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [parent.key] }), "identity_mismatch");
  fx.fail.getByLibraryAndKeyAsync = async () => { throw new Error("lookup exploded"); };
  rpcError(await ops(rpc, { action: "detach", attachmentKeys: [parent.key] }), "native_api_shape_unexpected");
  fx.fail.getByLibraryAndKeyAsync = undefined;
  // Missing native methods fail closed with native_api_unavailable.
  const checks = [
    ["Attachments", "linkFromFile", { action: "linkFile", parentKey: parent.key, filePath: DIR + "/a.pdf" }],
    ["Attachments", "linkFromURL", { action: "linkUrl", parentKey: parent.key, url: "https://example.invalid/x" }],
    ["Attachments", "importSnapshotFromFile", { action: "importSnapshot", parentKey: parent.key, filePath: DIR + "/page.html", url: "https://example.invalid/x" }],
    ["Attachments", "getStorageDirectory", { action: "rename", attachmentKey: att.key, newName: "b.pdf" }],
  ];
  for (const [ns, method, args] of checks) {
    const saved = fx.Zotero[ns][method];
    try {
      fx.Zotero[ns][method] = undefined;
      rpcError(await ops(rpc, args), "native_api_unavailable");
    } finally {
      fx.Zotero[ns][method] = saved;
    }
  }
  const savedValid = fx.Zotero.File.getValidFileName;
  try {
    fx.Zotero.File.getValidFileName = undefined;
    rpcError(await ops(rpc, { action: "rename", attachmentKey: att.key, newName: "b.pdf" }), "native_api_unavailable");
  } finally {
    fx.Zotero.File.getValidFileName = savedValid;
  }
  const savedGetStorage = fx.Zotero.getStorageDirectory;
  try {
    fx.Zotero.getStorageDirectory = undefined;
    rpcError(await ops(rpc, { action: "relocate", attachmentKey: att.key, newPath: DIR + "/a.pdf" }), "native_api_unavailable");
  } finally {
    fx.Zotero.getStorageDirectory = savedGetStorage;
  }
  // Missing file APIs fail closed too.
  const savedStat = fx.IOUtils.stat;
  try {
    fx.IOUtils.stat = undefined;
    rpcError(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [DIR + "/a.pdf"] }), "native_api_unavailable");
  } finally {
    fx.IOUtils.stat = savedStat;
  }
  const savedRead = fx.IOUtils.read;
  try {
    fx.IOUtils.read = undefined;
    const r = ok(await ops(rpc, { action: "findPdf", parentKey: parent.key, candidatePaths: [DIR + "/a.pdf"] }));
    assert.equal(r.candidates[0].pdfHeaderValid, false);
    assert.equal(r.candidates[0].pdfCandidate, false);
  } finally {
    fx.IOUtils.read = savedRead;
  }
  zeroMutations(fx);
});

test("error privacy: stable codes and logs never echo raw paths, urls, titles, file names or keys", async () => {
  const { fx, rpc } = setup(true);
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", { parentKey: parent.key, stored: true, filename: "secret-file.pdf", content: PDF_A, title: "secret-file.pdf" });
  const secretDir = "D:/SECRET_USER_DIR/M07PRIVACY";
  fx.addFile(secretDir + "/source-secret.pdf", PDF_A);
  const secrets = [secretDir, "source-secret.pdf", "secret-file.pdf", "ATT00001", "PAR00001", "secret-user.invalid", "SECRET_TITLE"];
  const calls = [
    { action: "importFile", parentKey: "PAR00001", filePath: secretDir + "/missing-secret.pdf", title: "SECRET_TITLE" },
    { action: "importFile", parentKey: parent.key, filePath: secretDir + "/source-secret.pdf", title: "SECRET_TITLE", execute: true, expectedDigest: "0".repeat(32) },
    { action: "linkUrl", parentKey: parent.key, url: "https://secret-user.invalid/private/path.pdf", title: "SECRET_TITLE", execute: true, expectedDigest: "0".repeat(32) },
    { action: "rename", attachmentKey: att.key, newName: "secret-file.pdf", execute: true, expectedDigest: "0".repeat(32) },
    { action: "relocate", attachmentKey: att.key, newPath: secretDir + "/source-secret.pdf", execute: true, expectedDigest: "0".repeat(32) },
    { action: "reparent", attachmentKeys: ["ATT00001"], parentKey: "PAR00001", execute: true, expectedDigest: "0".repeat(32) },
    { action: "detach", attachmentKeys: ["ATT00001"], execute: true, expectedDigest: "0".repeat(32) },
    { action: "trash", attachmentKeys: ["ATT00001"], libraryRef: "group/88" },
  ];
  fx.fail.renameAttachmentFile = "throw";
  for (const args of calls) {
    const r = await ops(rpc, args);
    assert.equal(r.channel, "rpc");
    assert.equal(r.code, -32603);
    assert.ok(typeof r.data?.code === "string");
    const serialized = JSON.stringify({ message: r.message, data: r.data });
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, "error leaked " + secret + " for " + args.action);
    }
  }
  fx.fail.renameAttachmentFile = undefined;
  const logsText = fx.logs.join("\n");
  for (const secret of secrets) {
    assert.equal(logsText.includes(secret), false, "log leaked " + secret);
  }
  for (const line of fx.logs) {
    assert.match(line, /\[StreamableMCP\] write_item attachmentOps/);
  }

  // Static source safety check for the new module.
  const modulePath = join(ROOT, "src", "modules", "attachmentOps.ts");
  assert.equal(existsSync(modulePath), true, "attachmentOps.ts must exist");
  const source = readFileSync(modulePath, "utf8");
  const forbidden = [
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
  ];
  for (const token of forbidden) {
    assert.equal(source.includes(token), false, "forbidden token in attachmentOps.ts: " + token);
  }
  assert.equal(/\beval\s*\(/.test(source), false);
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(source), false);
  // Other write modules and the server remain free of the new forbidden paths.
  const serverSrc = readFileSync(join(ROOT, "src", "modules", "streamableMCPServer.ts"), "utf8");
  assert.equal(serverSrc.includes("attachmentOps"), true);
  assert.equal(serverSrc.includes(["M0", "7"].join("")), false);
});
