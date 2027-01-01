import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";

const READ_TOOLS = [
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
  "get_item_abstract",
  "get_tags",
  "get_item_types",
  "get_saved_searches",
  "preview_import",
  "preview_bibliography_import",
  "preview_identifiers",
  "library_cite",
  "library_settings",
  "operation_log",
  "review_coverage",
  "audit_library",
  "batch_task",
  "parse_resources",
  "papervault",
  "citation_keys",
  "handoff_candidates",
  "research_status",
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
const NONEXISTENT_TOOLS = [
  "get_annotation_by_id",
  "get_annotations_batch",
  "get_item_pdf_content",
];

let prefValue = true;
const ztoolkitStub = { log() {}, logError() {}, debug() {} };
globalThis.ztoolkit = ztoolkitStub;
globalThis.Zotero = {
  debug() {},
  log() {},
  logError() {},
  Prefs: {
    get: (key, fallback) => (key === PREF_KEY ? prefValue : fallback),
    set: () => {},
    registerObserver: () => Symbol("observer"),
    unregisterObserver: () => {},
  },
  Libraries: {
    userLibraryID: 1,
    getAll: () => [{ libraryID: 1, name: "My Library", libraryType: "user" }],
  },
};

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

let serverPromise;
const loadServer = () => (serverPromise ??= bundle("streamableMCPServer.ts"));

// httpServer imports serverPreferences, whose module singleton starts a
// monitor timer when ztoolkit is defined. Hide ztoolkit only while the bundle
// is imported so the test process does not keep a 60s interval alive.
let httpPromise;
async function loadHttpServer() {
  if (!httpPromise) {
    httpPromise = (async () => {
      const previous = globalThis.ztoolkit;
      globalThis.ztoolkit = undefined;
      try {
        return await bundle("httpServer.ts");
      } finally {
        globalThis.ztoolkit = previous;
      }
    })();
  }
  return httpPromise;
}

async function listTools() {
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  const { result } = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  return new Map(result.tools.map((tool) => [tool.name, tool]));
}

test("search_annotations declares itemKeys with its real first-key, q-only behaviour", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("search_annotations");
  assert.ok(tool);
  const itemKeys = tool.inputSchema.properties.itemKeys;
  assert.ok(itemKeys, "itemKeys is read at runtime and must be declared");
  assert.equal(itemKeys.type, "array");
  assert.match(itemKeys.description, /first/i);
  assert.match(itemKeys.description, /\bq\b/);
  assert.match(itemKeys.description, /colors/);
  assert.match(itemKeys.description, /tags/);
  assert.match(itemKeys.description, /ignored/i);
  assert.match(itemKeys.description, /multi[- ]?key|multiple keys|set of items/i);
  assert.doesNotMatch(itemKeys.description, /no runtime effect/i);
  assert.doesNotMatch(
    tool.description,
    /itemKeys is not supported|itemKeys is ignored at runtime|has no runtime effect/i,
  );
  assert.match(tool.description, /at least one of/i);
  assert.match(tool.description, /\bq\b/);
  assert.match(tool.description, /colors/);
  assert.match(tool.description, /tags/);
  assert.match(tool.description, /minRelevance/i);
  assert.match(tool.description, /only.*q is provided/i);
  assert.match(tool.description, /defaults? to 15/i);
  assert.doesNotMatch(
    tool.description,
    /Parameters not declared in this schema are ignored|not declared in this schema are ignored/i,
  );
  assert.match(tool.description, /outputMode/);
  assert.match(tool.description, /0\s*.*0\.1|0\.1.*\b0\b/i);
  assert.equal(
    Object.prototype.hasOwnProperty.call(tool.inputSchema, "description"),
    false,
    "constraints belong in the single tool description",
  );
});

test("get_annotations merges its schema requirement into the tool description", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("get_annotations");
  assert.ok(tool);
  assert.match(tool.description, /itemKey/);
  assert.match(tool.description, /annotationId/);
  assert.match(tool.description, /annotationIds/);
  assert.equal(
    Object.prototype.hasOwnProperty.call(tool.inputSchema, "description"),
    false,
  );
});

test("search_library documents the real mode limits, limit fallback and includeAttachments defaults", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("search_library");
  assert.ok(tool);
  const props = tool.inputSchema.properties;
  assert.match(props.mode.description, /minimal.*30/i);
  assert.match(props.mode.description, /preview.*100/i);
  assert.match(props.mode.description, /standard.*200/i);
  assert.match(props.mode.description, /complete.*500/i);
  assert.doesNotMatch(props.mode.description, /adaptive|500\+/i);
  assert.match(props.limit.description, /0.*(fallback|default)|(fallback|default).*0/i);
  assert.match(props.includeAttachments.description, /fulltext/i);
  assert.match(props.includeAttachments.description, /default/i);
  assert.match(props.includeAttachments.description, /attachment/i);
  assert.doesNotMatch(props.includeAttachments.description, /Must be "true"/i);
  assert.match(tool.description, /includeAttachments/i);
  assert.match(tool.description, /creator/);
  assert.doesNotMatch(tool.description, /author, year/i);
  assert.match(tool.description, /not declared|not validated|undeclared/i);
});

test("get_content schema removes dead contentControl fields and describes the real PDF and pagination contract", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("get_content");
  assert.ok(tool);
  const props = tool.inputSchema.properties;
  const cc = props.contentControl.properties;
  for (const dead of [
    "preserveOriginal",
    "allowExtended",
    "expandIfImportant",
    "prioritizeCompleteness",
    "smartExpansion",
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(cc, dead),
      false,
      dead + " is not read at runtime",
    );
  }
  assert.ok(cc.maxContentLength, "maxContentLength stays supported");
  assert.match(cc.maxContentLength.description, /maxLength/i);

  assert.match(tool.description, /content\.attachments/);
  assert.match(tool.description, /type: "pdf"/);
  assert.match(tool.description, /no separate content\.pdf/i);
  assert.match(tool.description, /skipped/);
  assert.match(tool.description, /fulltext_cache/);
  assert.match(tool.description, /text_reading/);
  assert.match(tool.description, /attachmentKey/);
  assert.match(tool.description, /offset.*maxLength.*maxTokens/i);
  assert.match(tool.description, /contentControl\.maxContentLength/);
  assert.match(tool.description, /maxLength.*(override|precedence)/i);
  assert.match(tool.description, /JSON-encoded string/i);
  assert.match(tool.description, /content\[0\]\.text/);
  assert.match(tool.description, /metadata/);
  assert.match(tool.description, /sourceStatus/i);
  assert.doesNotMatch(
    tool.description,
    /Parameters not declared in this schema are ignored/i,
  );
  assert.match(tool.description, /not validated/i);

  // format:"text" keeps section headings and separators, it only drops
  // metadata/sourceStatus.
  assert.doesNotMatch(tool.description, /without headings/i);
  assert.match(tool.description, /ABSTRACT:/);
  assert.match(tool.description, /ATTACHMENT \(/);
  assert.match(tool.description, /NOTE \(/);
  assert.match(tool.description, /WEBPAGE:/);
  assert.match(tool.description, /---/);
  assert.doesNotMatch(
    tool.description,
    /when both are false content is an empty object/i,
  );
  assert.match(tool.description, /all five/i);

  assert.equal(props.include.properties.pdf.default, true);
  assert.equal(props.include.properties.attachments.default, true);
  assert.equal(props.include.properties.notes.default, true);
  assert.equal(props.include.properties.abstract.default, true);
  assert.equal(props.include.properties.webpage.default, false);
  assert.match(props.include.description, /all five/i);
  assert.doesNotMatch(
    props.include.description,
    /when include\.pdf and include\.attachments are both false, content is an empty object/i,
  );
  assert.match(
    props.include.properties.attachments.description,
    /notes|abstract/i,
  );
  assert.doesNotMatch(
    props.include.properties.attachments.description,
    /when (both|include\.pdf and include\.attachments) are (both )?false.*empty object/i,
  );
  assert.match(props.include.properties.pdf.description, /skipped/i);
  assert.doesNotMatch(props.format.description, /without headings/i);
  assert.match(props.format.description, /ABSTRACT:/);
  assert.equal(
    Object.prototype.hasOwnProperty.call(tool.inputSchema, "description"),
    false,
  );
});

test("get_collections documents the fixed complete limit of 500", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("get_collections");
  assert.ok(tool);
  const mode = tool.inputSchema.properties.mode.description;
  assert.match(mode, /complete \(500\)/i);
  assert.doesNotMatch(mode, /500\+/);
});

test("READMEs no longer repeat corrected false statements", () => {
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(text, /has no runtime effect|在运行时不生效/i, file);
    assert.doesNotMatch(
      text,
      /Parameters not declared in the schema are ignored|未在 schema 中声明的参数都会被忽略/i,
      file,
    );
    assert.doesNotMatch(
      text,
      /when both are false `?content`? is an empty object|两者都为 `?false`? 时 `?content`? 为空对象/i,
      file,
    );
    assert.doesNotMatch(text, /without headings|不含标题/i, file);
    assert.match(text, /first key|第一个 Key/i, file);
    assert.match(text, /outputMode/i, file);
    assert.match(text, /ABSTRACT:/, file);
  }
});

test("get_item_abstract documents the inner error object and JSON-encoded text format", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("get_item_abstract");
  assert.ok(tool);
  assert.match(tool.description, /No abstract found for this item/);
  assert.match(tool.description, /error/i);
  assert.match(tool.description, /both/i);
  assert.match(tool.description, /JSON-encoded string/i);
  assert.match(
    tool.inputSchema.properties.format.description,
    /No abstract found for this item/,
  );
});

test("get_item_details mode description matches the fixed field sets", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("get_item_details");
  assert.ok(tool);
  const desc = tool.inputSchema.properties.mode.description;
  assert.match(desc, /minimal/i);
  assert.match(desc, /preview/i);
  assert.match(desc, /standard/i);
  assert.match(desc, /complete/i);
  assert.match(desc, /17/);
  assert.match(desc, /same|identical/i);
  assert.doesNotMatch(desc, /all fields/i);
});

test("write_metadata and write_item schemas state their required inputs and real behaviour", async () => {
  prefValue = true;
  const tools = await listTools();
  const metadata = tools.get("write_metadata");
  assert.ok(metadata);
  assert.match(metadata.description, /at least one of fields or creators/i);

  const item = tools.get("write_item");
  assert.ok(item);
  const action = item.inputSchema.properties.action.description;
  assert.match(action, /create.*itemType/i);
  assert.match(action, /reparent.*attachmentKeys.*parentKey/i);
  assert.match(action, /import.*filePath.*parentItemKey/i);
  assert.match(action, /parentKey/i);
  assert.match(action, /note/i);
  assert.match(
    item.inputSchema.properties.parentKey.description,
    /parentItemKey/i,
  );
  assert.match(
    item.inputSchema.properties.parentItemKey.description,
    /parentKey/i,
  );
  assert.match(item.description, /fields\.title/);
  assert.match(item.description, /import/i);
  // write_item.attachmentOps: four exclusive branches and offline scope.
  assert.match(item.description, /Four strictly exclusive top-level branches/i);
  assert.match(item.description, /attachmentOps/i);
  for (const action of [
    "importFile", "linkFile", "linkUrl", "importSnapshot", "findPdf",
    "rename", "relocate", "reparent", "detach", "trash",
  ]) {
    assert.match(item.description, new RegExp("\\b" + action + "\\b"));
    assert.ok(
      item.inputSchema.properties.attachmentOps.properties.action.enum.includes(action),
      "attachmentOps action: " + action,
    );
  }
  const opsSchema = item.inputSchema.properties.attachmentOps;
  assert.equal(opsSchema.additionalProperties, false);
  assert.equal(opsSchema.oneOf.length, 10);
  assert.match(opsSchema.description, /execute/i);
  assert.match(opsSchema.description, /expectedDigest/i);
  assert.match(opsSchema.description, /preview_stale|preview_required/i);
  assert.match(opsSchema.description, /without fetching/i);
  assert.match(opsSchema.description, /never downloads/i);
  assert.match(opsSchema.description, /filesEditable/i);
  assert.equal(item.inputSchema.oneOf.length, 4);
});

test("attachmentOps documentation covers actions, offline boundary, digest errors, recovery and legacy notes", () => {
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  const section = guide.slice(guide.indexOf("## write_item.attachmentOps"));
  assert.ok(section.length > 500, "attachmentOps section present");
  for (const term of [
    "importFile", "linkFile", "linkUrl", "importSnapshot", "findPdf",
    "rename", "relocate", "reparent", "detach", "trash",
    "previewDigest", "expectedDigest", "preview_required", "preview_stale",
    "filesEditable", "library_not_editable", "library_files_not_editable",
    "conflicting_library", "unknown_library", "duplicate_target",
    "attachment_relation_invalid", "library_has_no_trash", "already_trashed",
    "recovery_failed", "same_name_existing_attachment",
    "identical_content_other_attachment", "target_inside_storage", "path_conflict",
    "readback_mismatch", "write_failed", "noNetwork", "networkUsed",
    "singleFile", "linkMode 1", "linkMode 2", "linkMode 3",
    "local .html", "without fetching", "create/reparent/import",
  ]) {
    assert.ok(section.includes(term), "compatibility.md attachmentOps: " + term);
  }
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const term of [
      "write_item", "attachmentOps", "importFile", "linkFile", "linkUrl",
      "importSnapshot", "findPdf", "rename", "relocate", "reparent",
      "detach", "trash", "previewDigest", "expectedDigest", "20", "16", "36",
      "without fetching", "never downloads", "note_write", "note_write_batch",
      "contentFormat", "requestId", "alreadyApplied",
      "annotate_pdf", "reader_open", "annotationKey", "attachmentKey", "pageIndex", "pageLabel", "occurrence", "ambiguous_target",
    ]) {
      assert.ok(text.includes(term), file + " write_item docs: " + term);
    }
  }
});

test("search_collections marks q as required without changing dispatch", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("search_collections");
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ["q"]);
});

test("delete_collection and update_collection state per-collection restore and permanent semantics", async () => {
  prefValue = true;
  const tools = await listTools();
  const del = tools.get("delete_collection");
  const upd = tools.get("update_collection");
  assert.ok(del);
  assert.ok(upd);

  assert.doesNotMatch(del.description, /Restore the collection subtree/i);
  assert.match(del.description, /only this collection/i);
  assert.match(del.description, /individually/i);
  assert.match(del.description, /descendant/i);
  assert.match(del.description, /already in the trash/i);
  assert.match(del.description, /deleteItems has no effect/i);
  assert.match(del.description, /remain in the library/i);
  assert.match(del.description, /multiCollectionItems/i);
  assert.match(del.description, /descendantCollectionKeys|affected\.collectionKeys/);
  assert.match(
    del.inputSchema.properties.deleteItems.description,
    /no effect|already in the trash/i,
  );
  assert.match(
    del.inputSchema.properties.permanent.description,
    /already in the trash/i,
  );

  assert.match(upd.description, /only this collection/i);
  assert.match(upd.description, /individually/i);
  assert.match(upd.description, /descendant/i);
  assert.match(
    upd.inputSchema.properties.deleted.description,
    /individually|descendant/i,
  );
});

test("/capabilities derives the 30 read-only tools from the live MCP server when writes are disabled", async () => {
  prefValue = false;
  const { HttpServer } = await loadHttpServer();
  const http = new HttpServer();
  http.initializeMCPServer();
  const caps = http.getCapabilities();
  const names = caps.tools.map((tool) => tool.name);
  assert.deepEqual(names, READ_TOOLS);
  for (const name of NONEXISTENT_TOOLS) {
    assert.equal(names.includes(name), false, name);
  }
  for (const tool of caps.tools) {
    assert.equal(typeof tool.description, "string", tool.name);
    assert.ok(tool.inputSchema && tool.inputSchema.type === "object", tool.name);
  }
});

test("/capabilities lists all 51 tools with the exact tools/list definitions when writes are enabled", async () => {
  prefValue = true;
  const { HttpServer } = await loadHttpServer();
  const http = new HttpServer();
  http.initializeMCPServer();
  const caps = http.getCapabilities();
  const names = caps.tools.map((tool) => tool.name);
  assert.deepEqual(names, ALL_TOOLS);
  for (const name of NONEXISTENT_TOOLS) {
    assert.equal(names.includes(name), false, name);
  }
  const listed = await listTools();
  for (const tool of caps.tools) {
    const real = listed.get(tool.name);
    assert.ok(real, tool.name);
    assert.equal(tool.description, real.description, tool.name);
    assert.deepEqual(tool.inputSchema, real.inputSchema, tool.name);
  }
  assert.ok(caps.serverInfo && caps.protocols && caps.capabilities && caps.endpoints);
});

test("/capabilities falls back to the 30 read-only tools when no MCP server is attached", async () => {
  prefValue = true;
  const { HttpServer } = await loadHttpServer();
  const http = new HttpServer();
  const caps = http.getCapabilities();
  const names = caps.tools.map((tool) => tool.name);
  assert.deepEqual(names, READ_TOOLS);
  for (const name of NONEXISTENT_TOOLS) {
    assert.equal(names.includes(name), false, name);
  }
  for (const name of WRITE_TOOLS) {
    assert.equal(names.includes(name), false, name);
  }
  for (const tool of caps.tools) {
    assert.equal(typeof tool.description, "string", tool.name);
    assert.ok(tool.inputSchema && tool.inputSchema.type === "object", tool.name);
  }
});

test("httpServer source no longer declares nonexistent tools", () => {
  const src = readFileSync(join(SRC, "modules", "httpServer.ts"), "utf8");
  for (const name of NONEXISTENT_TOOLS) {
    assert.equal(src.includes(name), false, name);
  }
});


test("descriptions distinguish pass-through parameters from ignored options", async () => {
  prefValue = true;
  const tools = await listTools();
  const blanket = /the rest are ignored|(?:undeclared|unlisted) parameters are ignored|parameters not declared (?:in (?:this|the) schema|here) are ignored|其余(?:未声明)?参数被忽略|其余被忽略|未在 schema 中声明的参数都会被忽略/i;
  for (const [name, definition] of tools) {
    assert.doesNotMatch(definition.description, blanket, name);
  }
  const tool = tools.get("search_library");
  assert.ok(tool);

  const readParams = [
    "creator",
    "year",
    "doi",
    "isbn",
    "tags",
    "tag",
    "collection",
    "direction",
    "key",
    "hasAttachment",
    "hasNote",
    "includeNotes",
    "tagMode",
    "tagMatch",
  ];
  for (const name of readParams) {
    assert.match(tool.description, new RegExp(`\\b${name}\\b`), name);
  }

  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(text, blanket, file);
    const search = text.split("**`search_library`**")[1]?.split("\n### ")[0];
    assert.ok(search, file);
    for (const name of readParams) {
      assert.ok(search.includes("`" + name + "`"), file + ": " + name);
    }
  }
});

test("standalone PDF passed as itemKey keeps skipped status with both flags off", async () => {
  prefValue = true;
  const tool = (await listTools()).get("get_content");
  const include = tool.inputSchema.properties.include;
  for (const description of [
    tool.description,
    include.description,
    include.properties.pdf.description,
  ]) {
    assert.match(description, /standalone PDF[^.]*\bskipped\b/i);
  }
  for (const file of ["README.md", "README.en.md", "docs/compatibility.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    const exception = text.split("\n").find(
      (line) => /standalone PDF|独立 PDF/i.test(line) && line.includes("itemKey"),
    );
    assert.ok(exception, file);
    for (const term of ["include.pdf", "include.attachments", "false", "skipped"]) {
      assert.ok(exception.includes(term), file + ": " + term);
    }
  }
});

test("migration guide documents the actual unknown-tool JSON-RPC envelope", async () => {
  const { StreamableMCPServer } = await loadServer();
  const name = "unknown_compat_tool";
  const response = await new StreamableMCPServer().processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: {} },
  });
  const template = "Error executing <name>: Unknown tool: <name>";
  assert.equal(response.error.code, -32603);
  assert.equal(response.error.message, template.replaceAll("<name>", name));
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  assert.ok(guide.includes(template));
  assert.match(guide, /-32603/);
  for (const file of ["README.md", "README.en.md"]) {
    assert.match(readFileSync(join(ROOT, file), "utf8"), /\]\(docs\/compatibility\.md\)/, file);
  }
});

test("public docs drop internal milestone labels and the unlimited-erase claim", async () => {
  prefValue = true;
  const tools = await listTools();
  for (const [name, tool] of tools) {
    assert.doesNotMatch(JSON.stringify(tool), /\b[FM]\d{2}\b/, name);
  }
  for (const file of ["README.md", "README.en.md", "docs/compatibility.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(text, /\b[FM]\d{2}\b/, file);
    assert.doesNotMatch(text, /never erases them/i, file);
  }
  const del = tools.get("delete_collection");
  assert.doesNotMatch(del.description, /never erases them/i);
  assert.doesNotMatch(
    del.inputSchema.properties.permanent.description,
    /never erases them/i,
  );
  assert.match(del.description, /itemsErased/);
});

test("read-only discovery tools document their native semantics, count scope and read-only guarantee", async () => {
  prefValue = true;
  const tools = await listTools();
  const tags = tools.get("get_tags");
  assert.ok(tags);
  assert.match(tags.description, /read-only/i);
  assert.match(tags.description, /manual/i);
  assert.match(tags.description, /automatic/i);
  assert.match(tags.description, /itemCount/i);
  assert.match(tags.description, /trash/i);
  assert.match(tags.description, /100.*500/i);
  const types = tools.get("get_item_types");
  assert.ok(types);
  assert.doesNotMatch(JSON.stringify(types), /\b[FM]\d{2}\b/);
  assert.match(types.description, /read-only/i);
  assert.match(types.description, /regular/i);
  assert.match(types.description, /attachment.*note.*annotation/i);
  assert.match(types.description, /webpage/i);
  assert.match(types.description, /fields/i);
  assert.match(types.description, /creatorTypes/i);
  assert.match(types.description, /localized/i);
  const saved = tools.get("get_saved_searches");
  assert.ok(saved);
  assert.match(saved.description, /read-only/i);
  assert.match(saved.description, /Never creates, updates, deletes, trashes or restores/i);
  assert.match(saved.description, /unsupportedConditions/i);
  assert.match(saved.description, /savedSearchKey/i);
  assert.match(saved.description, /savedSearchID/i);
  assert.match(saved.description, /conditions/i);
  assert.match(saved.description, /non-empty/i);
  assert.match(saved.description, /whitespace/i);
  assert.match(saved.description, /childNote/);
  assert.match(saved.description, /migrated note/i);
  const search = tools.get("search_library");
  assert.match(search.description, /savedSearchKey/i);
  assert.match(search.description, /savedSearchID/i);
  assert.match(search.description, /never fall back to ordinary search/i);
  assert.match(search.description, /malformed native/i);
  assert.match(search.inputSchema.properties.savedSearchKey.description, /savedSearchID/i);
  assert.match(search.inputSchema.properties.savedSearchKey.description, /saved search/i);
  assert.match(search.inputSchema.properties.savedSearchKey.description, /non-empty/i);
  assert.match(search.inputSchema.properties.savedSearchKey.description, /never fall back to ordinary search/i);
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const term of ["get_tags", "get_item_types", "get_saved_searches", "savedSearchKey", "unsupportedConditions"]) {
      assert.ok(text.includes(term), file + ": " + term);
    }
  }
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  for (const term of ["get_tags", "get_item_types", "get_saved_searches", "savedSearchKey", "unsupportedConditions"]) {
    assert.ok(guide.includes(term), "compatibility.md: " + term);
  }
});

test("search_library documents structured conditions fields, limits, scope and mixing rules", async () => {
  prefValue = true;
  const tools = await listTools();
  const tool = tools.get("search_library");
  assert.ok(tool);
  assert.match(tool.description, /conditions/i);
  assert.match(tool.description, /AND.*OR.*NOT/);
  const conditions = tool.inputSchema.properties.conditions;
  assert.ok(conditions);
  assert.equal(conditions.type, "object");
  const desc = conditions.description;
  for (const term of [
    "all", "any", "not", "field", "operator", "value", "collectionID",
    "title", "author", "creator", "year", "itemType", "tag", "collection",
    "isNot", "contains", "startsWith", "endsWith", "lt", "lte", "gt", "gte",
    "depth", "100", "trashed", "attachment", "note", "annotation",
    "Conflicting collection", "Cannot combine",
    "canonical program name", "attachment relation", "Failures reading",
    "unfiled", "hasTags", "hasPDF", "dateAdded", "dateModified",
    "timezone", "millisecond", "trashScope", "deleted", "isPDFAttachment",
  ]) {
    assert.ok(desc.includes(term), "conditions schema: " + term);
  }
  const trashScope = tool.inputSchema.properties.trashScope;
  assert.ok(trashScope, "trashScope schema present");
  assert.deepEqual(trashScope.enum, ["active", "trashed", "all"]);
  assert.match(tool.description, /trashScope/);
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const term of [
      "conditions", "collectionID", "searchFeatures", "trashScope",
      "unfiled", "hasTags", "hasPDF", "dateAdded", "dateModified",
      "deleted", "isPDFAttachment",
    ]) {
      assert.ok(text.includes(term), file + ": " + term);
    }
  }
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  for (const term of [
    "conditions",
    "Cannot combine conditions with search parameter",
    "Conflicting collection value",
    "Condition search returned items outside the selected library",
    "searchFeatures",
    "trashScope", "unfiled", "hasTags", "hasPDF",
    "dateAdded", "dateModified", "deleted",
  ]) {
    assert.ok(guide.includes(term), "compatibility.md: " + term);
  }
});

test("target mapping and annotation target view are documented in schemas and guides", async () => {
  prefValue = true;
  const tools = await listTools();
  const search = tools.get("search_library");
  const targetMode = search.inputSchema.properties.targetMode;
  assert.ok(targetMode, "targetMode schema present");
  assert.deepEqual(targetMode.enum, ["source", "target"]);
  assert.match(targetMode.description, /hitSources/);
  assert.match(targetMode.description, /mapping/);
  assert.match(search.description, /targetMode/);
  const annotations = tools.get("search_annotations");
  const resultMode = annotations.inputSchema.properties.resultMode;
  assert.ok(resultMode, "resultMode schema present");
  assert.deepEqual(resultMode.enum, ["annotations", "targets"]);
  assert.match(resultMode.description, /sourceItemKey/);
  assert.match(resultMode.description, /mapping/);
  assert.match(annotations.description, /resultMode/);
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const term of [
      "targetMode", "hitSources", "sourceCounts", "targetKey", "mapping",
      "resultMode", "targets", "sourceItemKey",
    ]) {
      assert.ok(text.includes(term), file + ": " + term);
    }
  }
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  for (const term of [
    "targetMode", "hitSources", "sourceCounts", "mapping",
    "resultMode", "sourceItemKey", "Attachment parent not found",
    "Annotation parent not found",
  ]) {
    assert.ok(guide.includes(term), "compatibility.md: " + term);
  }
});
test("annotate_pdf and reader_open documentation covers locating, printed page label vs page index, gating, stable codes and limits", async () => {
  prefValue = true;
  const tools = await listTools();
  const annotate = tools.get("annotate_pdf");
  const reader = tools.get("reader_open");
  assert.ok(annotate && reader);
  for (const tool of [annotate, reader]) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(tool), /\b[FM]\d{2}\b/);
  }
  assert.match(annotate.description, /ambiguous_target/);
  assert.match(annotate.description, /page_label_mismatch/);
  assert.match(annotate.description, /annotation_read_only/);
  assert.match(annotate.description, /previewDigest/);
  assert.match(annotate.description, /preview_required/);
  assert.match(reader.description, /reader_api_unavailable/);
  assert.match(reader.description, /existingTabSelected/);
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  const section = guide.slice(guide.indexOf("## annotate_pdf 与 reader_open"));
  assert.ok(section.length > 2000, "annotate_pdf/reader_open section present");
  for (const term of [
    "annotate_pdf", "reader_open", "19 读 / 15 写隐藏（启写 34）",
    "annotationKey", "attachmentKey", "pageIndex", "pageLabel", "occurrence",
    "ambiguous_target", "occurrence_out_of_range", "target_not_found",
    "page_label_mismatch", "annotation_read_only", "unsupported_annotation_type",
    "previewDigest", "expectedDigest", "preview_required", "preview_stale",
    "write_failed", "readback_mismatch", "recovery_failed",
    "reader_api_unavailable", "reader_open_failed", "existingTabSelected",
    "library_update", "不创建新批注", "不猜坐标", "外部批注",
  ]) {
    assert.ok(section.includes(term), "compatibility.md annotate section: " + term);
  }
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const term of ["annotate_pdf", "reader_open", "library_delete", "duplicateDetection", "library_cite", "36"]) {
      assert.ok(text.includes(term), file + " tool docs: " + term);
    }
  }
});

test("review_coverage and record_paper_decisions documentation covers states, priority, storage, limits, gating and stable codes", async () => {
  prefValue = true;
  const tools = await listTools();
  const cov = tools.get("review_coverage");
  const rec = tools.get("record_paper_decisions");
  assert.ok(cov && rec);
  for (const tool of [cov, rec]) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(tool), /\b[FM]\d{2}\b/);
  }
  assert.match(cov.description, /read-only/i);
  for (const term of [
    "checked", "excluded", "blocked_missing_attachment", "blocked_parse_failed",
    "blocked_other", "not_processed", "unavailable", "missing_attachment",
    "parse_failed", "not_found", "lookup_failed", "in_trash", "not_regular_item",
    "caller", "plugin", "Never infers",
  ]) {
    assert.ok(cov.description.includes(term), "coverage description: " + term);
  }
  assert.equal(cov.inputSchema.properties.itemKeys.maxItems, 200);
  assert.equal(rec.inputSchema.properties.decisions.maxItems, 100);
  for (const term of [
    "previewDigest", "expectedDigest", "preview_required", "preview_stale",
    "target_unavailable", "capacity_exceeded", "store_corrupt", "write_failed",
    "readback_mismatch", "recovery_failed", "alreadyApplied", "backup_only",
    "500",
  ]) {
    assert.ok(rec.description.includes(term), "record description: " + term);
  }
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  const section = guide.slice(guide.indexOf("## review_coverage 与 record_paper_decisions"));
  assert.ok(section.length > 2000, "review coverage section present");
  for (const term of [
    "review_coverage", "record_paper_decisions",
    "24 读（旧 23 同序 + `audit_library` 末尾）/ 19 写隐藏（`record_paper_decisions` 为最后一个写工具；启写 43）",
    "scope", "itemKeys", "reasonCode", "duplicate", "out_of_scope",
    "missing_attachment", "parse_failed", "blocked_parse_failed",
    "blocked_missing_attachment", "blocked_other", "not_processed", "unavailable",
    "reviewDecisions.records.v1", "500", "capacity_exceeded", "target_unavailable",
    "store_corrupt", "previewDigest", "expectedDigest", "preview_required",
    "preview_stale", "backup_only", "undo_not_reversible", "library_update",
    "不默认承诺可撤销", "重启后读回",
  ]) {
    assert.ok(section.includes(term), "compatibility section: " + term);
  }
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const term of ["review_coverage", "record_paper_decisions", "30 读", "21 写隐藏", "51", "reviewDecisions.records.v1", "backup_only"]) {
    assert.ok(zh.includes(term), "README.md: " + term);
  }
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  for (const term of ["review_coverage", "record_paper_decisions", "30 read", "21 write hidden", "51", "reviewDecisions.records.v1", "backup_only"]) {
    assert.ok(en.includes(term), "README.en.md: " + term);
  }
  const matrix = readFileSync(join(ROOT, "docs", "compatibility-matrix.md"), "utf8");
  const rows = matrix.split(/\r?\n/).filter((line) => line.startsWith("| `"));
  assert.equal(rows.length, 51);
  assert.ok(rows.some((line) => line.startsWith("| `review_coverage` |")));
  assert.ok(rows.some((line) => line.startsWith("| `record_paper_decisions` |")));
  assert.ok(rows.some((line) => line.startsWith("| `batch_task` |")));
  assert.ok(rows.some((line) => line.startsWith("| `batch_task_control` |")));
});

test("batch_task and batch_task_control documentation covers scope, digest gating, recovery, rollback, storage, limits and operation_log/undo relation", async () => {
  prefValue = true;
  const tools = await listTools();
  const read = tools.get("batch_task");
  const control = tools.get("batch_task_control");
  assert.ok(read && control);
  assert.equal(read.inputSchema.additionalProperties, false);
  assert.equal(control.inputSchema.additionalProperties, false);
  assert.match(read.description, /read-only/i);
  assert.match(control.description, /default-hidden/i);
  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  const section = guide.slice(guide.indexOf("## batch_task / batch_task_control"));
  assert.ok(section.length > 2000, "batch task section present");
  for (const term of [
    "batch_task", "batch_task_control", "30 读", "21 写隐藏", "启写 51",
    "add_note", "add_tag", "remove_tag", "add_to_collection", "remove_from_collection", "update_metadata",
    "previewDigest", "expectedDigest", "preview_stale", "alreadyExists",
    "batchTasks.v1", "store_corrupt", "capacity_exceeded", "1000", "3000",
    "in_flight", "recovery_readback", "unknown_state", "interrupted",
    "failureKind", "retry", "rollback_preview", "partial", "preservedFields",
    "backup_only", "undo_not_reversible", "library_update", "不覆盖", "受保护字段",
  ]) {
    assert.ok(section.includes(term), "batch task section: " + term);
  }
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const term of ["batch_task", "batch_task_control", "batchTasks.v1", "30 读", "21 写隐藏", "51"]) {
    assert.ok(zh.includes(term), "README.md batch: " + term);
  }
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  for (const term of ["batch_task", "batch_task_control", "batchTasks.v1", "30 read", "21 write hidden", "51"]) {
    assert.ok(en.includes(term), "README.en.md batch: " + term);
  }
});
