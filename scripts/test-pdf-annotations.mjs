// Synthetic tests for annotate_pdf and reader_open (M09). Runs entirely on
// in-memory mock Zotero objects; no live Zotero, profile, database, file
// system library data or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");
const HEX32 = /^[0-9a-f]{32}$/;
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';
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

const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
const toolAccess = await bundle("toolAccess.ts");
let pdfModulePromise;
function loadPdfModule() {
  pdfModulePromise ??= bundle("pdfAnnotationWrite.ts");
  return pdfModulePromise;
}

// ---------------------------------------------------------------------------
// Faithful in-memory native mock
// ---------------------------------------------------------------------------
function setup(options = {}) {
  const logs = [];
  const store = {
    logs,
    libraries: new Map([
      [1, { libraryID: 1, editable: options.editable !== undefined ? options.editable : true }],
      [2, { libraryID: 2, editable: options.editable2 !== undefined ? options.editable2 : true }],
      [3, { libraryID: 3, editable: false }],
    ]),
    groupMap: new Map([[77, 2], [88, 99], [33, 3]]),
    records: new Map(),
    keyToId: new Map(),
    cache: new Map(),
    nextId: options.nextId || 1000,
    calls: {
      getByKey: 0, getAsync: 0, getAnnotations: 0, unload: 0, register: 0,
      loadAllData: 0, saveTx: 0, setterCalls: 0, setterFields: [],
      readerOpen: 0, prefSets: 0,
    },
    failNextSaves: 0,
    rewriteOnSave: null,
    readerMode: options.readerMode || "reader",
    readerArgs: null,
    lookupOverride: null,
    freshFail: null,
    saveCalls: [],
  };
  const pref = { value: options.pref !== undefined ? options.pref : true };

  class MockAnnotation {
    constructor(rec, fresh) {
      this._store = store;
      this._recId = rec.id;
      this.id = rec.id;
      this.key = rec.key;
      this.libraryID = rec.libraryID;
      this._raw = {
        type: rec.type, text: rec.text, comment: rec.comment,
        color: rec.color, pageLabel: rec.pageLabel,
        sortIndex: rec.sortIndex, position: rec.position,
        isExternal: rec.isExternal,
      };
      this._parentItemID = rec.parentItemID;
      this._deleted = rec.deleted === true;
      this._isAnnotation = rec.isAnnotation !== false;
      this._editable = rec.editable === undefined ? true : rec.editable;
      this._loadFail = rec.loadFail === true;
      this._loaded = { annotation: false, annotationDeferred: false, childItems: false };
      this._fresh = !!fresh;
      if (rec.omitLoadAllData) this.loadAllData = undefined;
      if (rec.missingSaveTx) this.saveTx = undefined;
      if (rec.missingEditability) this.isEditable = undefined;
    }
    _require(flag) {
      if (!this._loaded[flag]) {
        throw new Error("UnloadedDataException NATIVE_SECRET_UNLOADED_TEXT");
      }
    }
    get annotationType() { this._require("annotation"); return this._raw.type; }
    set annotationType(value) { this._require("annotation"); this._raw.type = value; }
    get annotationText() { this._require("annotation"); return this._raw.text; }
    set annotationText(value) {
      this._require("annotation");
      store.calls.setterCalls++;
      store.calls.setterFields.push("annotationText");
      if (!["highlight", "underline"].includes(this._raw.type)) {
        throw new Error("NATIVE_SECRET_TEXT_ONLY");
      }
      this._raw.text = value;
    }
    get annotationComment() { this._require("annotation"); return this._raw.comment; }
    set annotationComment(value) {
      this._require("annotation");
      store.calls.setterCalls++;
      store.calls.setterFields.push("annotationComment");
      let v = value;
      if (typeof v === "string") {
        v = v.trim().normalize();
        if (v === "") v = null;
      }
      if (this._raw.comment === v) return;
      if (typeof v !== "string" && v !== null) {
        throw new Error("NATIVE_SECRET_COMMENT_TYPE");
      }
      this._raw.comment = v;
    }
    get annotationColor() { this._require("annotation"); return this._raw.color; }
    set annotationColor(value) {
      this._require("annotation");
      store.calls.setterCalls++;
      store.calls.setterFields.push("annotationColor");
      let v = value;
      if (typeof v === "string") {
        v = v.trim().normalize();
        if (v === "") v = null;
      }
      if (this._raw.color === v) return;
      if (typeof v !== "string" || !/#[a-f0-9]{6}/.test(v)) {
        throw new Error("NATIVE_SECRET_INVALID_COLOR");
      }
      this._raw.color = v;
    }
    get annotationPageLabel() { this._require("annotation"); return this._raw.pageLabel; }
    get annotationSortIndex() { this._require("annotation"); return this._raw.sortIndex; }
    get annotationIsExternal() { this._require("annotation"); return this._raw.isExternal; }
    get annotationPosition() { this._require("annotationDeferred"); return this._raw.position; }
    get parentItemID() { return this._parentItemID; }
    get deleted() { return this._deleted; }
    isAnnotation() { return this._isAnnotation; }
    isNote() { return this._isAnnotation && false; }
    isEditable(op = "edit") {
      if (this._editable === "throw") throw new Error("NATIVE_SECRET_EDIT_TEXT");
      return this._editable === true;
    }
    async loadAllData() {
      store.calls.loadAllData++;
      if (this._loadFail) throw new Error("NATIVE_SECRET_LOAD_TEXT_42");
      this._loaded.annotation = true;
      this._loaded.annotationDeferred = true;
      this._loaded.childItems = true;
    }
    async saveTx() {
      store.calls.saveTx++;
      store.saveCalls.push(this.id);
      if (store.failNextSaves > 0) {
        store.failNextSaves--;
        throw new Error("NATIVE_SECRET_SAVE_TEXT_77");
      }
      const rec = store.records.get(this.id);
      if (!rec) throw new Error("NATIVE_SECRET_NO_RECORD");
      rec.type = this._raw.type;
      rec.text = this._raw.text;
      rec.comment = this._raw.comment;
      rec.color = this._raw.color;
      rec.pageLabel = this._raw.pageLabel;
      rec.sortIndex = this._raw.sortIndex;
      rec.position = this._raw.position;
      rec.isExternal = this._raw.isExternal;
      if (store.rewriteOnSave) {
        const hook = store.rewriteOnSave;
        store.rewriteOnSave = null;
        hook(rec, store, this);
      }
      return true;
    }
  }

  class MockAttachment {
    constructor(rec) {
      this._store = store;
      this.attachRecord = rec;
      this.id = rec.id;
      this.key = rec.key;
      this.libraryID = rec.libraryID;
      this._parentItemID = rec.parentItemID ?? null;
      this._deleted = rec.deleted === true;
      this._isAttachment = rec.isAttachment !== false;
      this._isPdf = rec.isPdf !== false;
      this._loadFail = rec.loadFail === true;
      this.title = rec.title ?? "SECRET_TITLE_SENTINEL";
      this.path = rec.path ?? "SECRET_PATH_SENTINEL";
      this._loaded = { data: false };
      if (rec.omitLoadAllData) this.loadAllData = undefined;
      if (rec.missingGetAnnotations) this.getAnnotations = undefined;
    }
    get deleted() { return this._deleted; }
    get parentItemID() { return this._parentItemID; }
    get parentKey() { return this.attachRecord.parentKey ?? null; }
    get annotationIsExternal() { return undefined; }
    isAttachment() { return this._isAttachment === true; }
    isPDFAttachment() {
      if (this.attachRecord.pdfThrows) throw new Error("NATIVE_SECRET_PDF_TEXT");
      return this._isPdf === true;
    }
    isAnnotation() { return false; }
    isRegularItem() { return false; }
    getAnnotations(includeTrashed) {
      store.calls.getAnnotations++;
      const rec = store.records.get(this.id);
      if (rec.getAnnotationsThrows) throw new Error("NATIVE_SECRET_ANNOT_LIST_TEXT");
      if (rec.getAnnotationsShape !== undefined) return rec.getAnnotationsShape;
      return (rec.annotationIds || []).map((id) => store.objectFor(id))
        .filter((a) => a && (includeTrashed || !a.deleted));
    }
    async loadAllData() {
      store.calls.loadAllData++;
      if (this._loadFail || this.attachRecord.loadFail) throw new Error("NATIVE_SECRET_ATT_LOAD_55");
      this._loaded.data = true;
    }
  }

  class MockItem {
    constructor(rec) {
      this._store = store;
      this.id = rec.id;
      this.key = rec.key;
      this.libraryID = rec.libraryID;
      this._deleted = rec.deleted === true;
      this._loadFail = rec.loadFail === true;
      this.title = rec.title ?? "SECRET_ITEM_TITLE";
      if (rec.omitLoadAllData) this.loadAllData = undefined;
    }
    get deleted() { return this._deleted; }
    get parentItemID() { return rec_parent(this); }
    isAttachment() { return false; }
    isPDFAttachment() { return false; }
    isAnnotation() { return false; }
    isRegularItem() { return true; }
    async loadAllData() {
      store.calls.loadAllData++;
      if (this._loadFail) throw new Error("NATIVE_SECRET_ITEM_LOAD_66");
    }
  }
  function rec_parent(obj) { return store.records.get(obj.id)?.parentItemID ?? null; }

  function buildObject(rec) {
    if (rec.kind === "annotation") return new MockAnnotation(rec, true);
    if (rec.kind === "attachment") return new MockAttachment(rec);
    return new MockItem(rec);
  }
  store.buildObject = buildObject;
  store.objectFor = (id) => {
    if (store.cache.has(id)) return store.cache.get(id);
    const rec = store.records.get(id);
    if (!rec) return null;
    const obj = buildObject(rec);
    store.cache.set(id, obj);
    return obj;
  };
  store.addItem = (key, overrides = {}) => {
    const id = overrides.id ?? store.nextId++;
    const rec = {
      kind: "item", id, key, libraryID: overrides.libraryID ?? 1,
      deleted: false, ...overrides,
    };
    store.records.set(id, rec);
    store.keyToId.set(rec.libraryID + ":" + key, id);
    return rec;
  };
  store.addAttachment = (key, overrides = {}) => {
    const id = overrides.id ?? store.nextId++;
    const rec = {
      kind: "attachment", id, key, libraryID: overrides.libraryID ?? 1,
      parentItemID: null, isAttachment: true, isPdf: true, deleted: false,
      annotationIds: [], ...overrides,
    };
    store.records.set(id, rec);
    store.keyToId.set(rec.libraryID + ":" + key, id);
    return rec;
  };
  store.addAnnotation = (key, attachmentId, overrides = {}) => {
    const id = overrides.id ?? store.nextId++;
    const att = store.records.get(attachmentId);
    const rec = {
      kind: "annotation", id, key, libraryID: overrides.libraryID ?? att.libraryID ?? 1,
      parentItemID: overrides.parentItemID !== undefined ? overrides.parentItemID : attachmentId,
      type: "highlight", text: "Exact quote one", comment: "old comment",
      color: "#ffd400", pageLabel: "12", sortIndex: "00001|000001|00001",
      position: '{"pageIndex":2,"rects":[[1,2,3,4]]}', isExternal: false,
      deleted: false, editable: true, ...overrides,
    };
    store.records.set(id, rec);
    store.keyToId.set(rec.libraryID + ":" + key, id);
    if (att) {
      att.annotationIds ??= [];
      if (!att.annotationIds.includes(id)) att.annotationIds.push(id);
    }
    return rec;
  };
  store.patch = (id, changes = {}) => {
    const rec = store.records.get(id);
    if (!rec) throw new Error("patch missing " + id);
    Object.assign(rec, changes);
    store.cache.delete(id);
  };

  const Items = {
    async getByLibraryAndKeyAsync(libraryID, key) {
      store.calls.getByKey++;
      if (store.lookupOverride) {
        const r = await store.lookupOverride(libraryID, key);
        if (r !== undefined) return r;
      }
      const id = store.keyToId.get(libraryID + ":" + key);
      if (id === undefined) return null;
      const rec = store.records.get(id);
      if (!rec || rec.libraryID !== libraryID) return null;
      return store.objectFor(id);
    },
    async getAsync(id, opts) {
      store.calls.getAsync++;
      if (opts && opts.noCache) {
        if (store.freshFail === "null") return null;
        const rec = store.records.get(id);
        if (!rec) return null;
        return buildObject(rec);
      }
      const rec = store.records.get(id);
      if (!rec) return null;
      return store.objectFor(id);
    },
    unload(id) {
      store.calls.unload++;
      store.cache.delete(id);
    },
    registerObject(obj) {
      store.calls.register++;
      if (obj && obj.id !== undefined) store.cache.set(obj.id, obj);
    },
  };

  const Zotero = {
    Prefs: {
      get(key, fallback) {
        return key === PREF_KEY ? pref.value : fallback;
      },
      set(key) {
        if (key === PREF_KEY) store.calls.prefSets++;
        return true;
      },
    },
    Libraries: {
      userLibraryID: 1,
      get(id) {
        return store.libraries.get(id);
      },
    },
    Groups: {
      getLibraryIDFromGroupID(groupID) {
        if (options.groupsMissing) throw new Error("NATIVE_SECRET_GROUP_TEXT");
        return store.groupMap.get(groupID) ?? null;
      },
    },
    Items,
    Item: function MockItemCtor() {},
  };
  Zotero.Item.prototype.loadAllData = async function () {};

  const readerBehavior = store.readerMode;
  Zotero.Reader = {
    async open(...args) {
      store.calls.readerOpen++;
      store.readerArgs = args;
      if (readerBehavior === "throw") throw new Error("NATIVE_SECRET_READER_TEXT_99");
      if (readerBehavior === "undefined") return undefined;
      if (readerBehavior === "null") return null;
      if (readerBehavior === "number") return 42;
      if (readerBehavior === "string") return "reader-string";
      if (readerBehavior === "function") return function () {};
      return { fakeReader: true };
    },
  };
  if (options.noReader) delete Zotero.Reader;
  if (options.readerOpenMissing) Zotero.Reader = {};
  if (options.readerOpenNotFunction) Zotero.Reader = { open: "nope" };

  store.Zotero = Zotero;
  store.pref = pref;
  let seq = 0;
  store.server = new StreamableMCPServer();
  store.rpc = async (method, params = {}) => {
    const id = ++seq;
    return store.server.processRequest({ jsonrpc: "2.0", id, method, params });
  };
  store.call = async (name, args) => {
    const body = await store.rpc("tools/call", { name, arguments: args });
    if (body.error) {
      return {
        channel: "rpc", code: body.error.code, message: body.error.message,
        data: body.error.data, body,
      };
    }
    const content = body.result && body.result.content && body.result.content[0];
    let data = null;
    try { data = JSON.parse(content.text); } catch {}
    return { channel: "ok", data, body };
  };

  globalThis.Zotero = Zotero;
  globalThis.ztoolkit = {
    log: (...parts) => { logs.push(parts.map(String).join(" ")); },
    logError: (...parts) => { logs.push(parts.map(String).join(" ")); },
    debug() {},
  };
  return store;
}

function defaultFixture(options = {}) {
  const store = setup(options);
  const item = store.addItem("ITEM0001", { id: 500 });
  const att = store.addAttachment("PDFATT01", { id: 600, parentItemID: item.id });
  const ann = store.addAnnotation("ANN00001", att.id, { id: 700 });
  return { store, item, att, ann };
}

async function okCall(store, tool, args) {
  const r = await store.call(tool, args);
  assert.equal(r.channel, "ok", `${tool} ${JSON.stringify(args)} -> ${r.message} ${JSON.stringify(r.data)}`);
  return r.data;
}
async function rpcCode(store, tool, args, code) {
  const r = await store.call(tool, args);
  assert.equal(r.channel, "rpc", `${tool} ${JSON.stringify(args)} expected rpc ${code}`);
  assert.equal(r.code, -32603);
  assert.equal(r.data?.code, code, `${tool} expected ${code}, got ${JSON.stringify(r.data)}`);
  assert.ok(
    r.message.startsWith(`Error executing ${tool}: ${code}: `),
    "message template: " + r.message,
  );
  return r;
}
function assertNoLeak(value, sentinels, label = "") {
  const text = JSON.stringify(value);
  for (const s of sentinels) assert.equal(text.includes(s), false, `${label} leaked ${s}`);
}
function noMutations(store, label = "") {
  assert.equal(store.calls.saveTx, 0, label + " saveTx");
  assert.equal(store.calls.setterCalls, 0, label + " setter");
}

// ---------------------------------------------------------------------------
// Registry, gating, early branch and schema
// ---------------------------------------------------------------------------
test("registry and lists: 20 read (old 19 order unchanged + library_cite), 16 writes appended annotate_pdf 14th, reader_open 15th and library_delete 16th", async () => {
  assert.deepEqual(Object.keys(toolAccess.TOOL_ACCESS), ALL_TOOLS);
  assert.deepEqual(
    ALL_TOOLS.filter((n) => toolAccess.TOOL_ACCESS[n] === "read"),
    READ_TOOLS,
  );
  assert.deepEqual(
    ALL_TOOLS.filter((n) => toolAccess.TOOL_ACCESS[n] === "write"),
    WRITE_TOOLS,
  );
  assert.equal(WRITE_TOOLS.length, 21);
  assert.equal(WRITE_TOOLS[18], "record_paper_decisions");
  assert.equal(WRITE_TOOLS[13], "annotate_pdf");
  assert.equal(WRITE_TOOLS[14], "reader_open");
  assert.equal(WRITE_TOOLS[15], "library_delete");
  assert.equal(WRITE_TOOLS[17], "undo");
  assert.equal(WRITE_TOOLS[20], "papervault_export");
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(READ_TOOLS[19], "library_cite");
  assert.equal(READ_TOOLS[21], "operation_log");
  assert.equal(READ_TOOLS[22], "review_coverage");
  assert.deepEqual(READ_TOOLS.slice(25), ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"]);

  const store = setup({ pref: true });
  const enabled = await store.rpc("tools/list", {});
  assert.deepEqual(enabled.result.tools.map((t) => t.name), ALL_TOOLS);
  assert.equal(enabled.result.tools.length, 51);
  assert.equal(store.server.getStatus().availableTools.length, 51);
  assert.deepEqual(store.server.getStatus().availableTools, ALL_TOOLS);
  const defs = store.server.getToolDefinitions();
  assert.equal(defs.length, 51);
  assert.equal(defs[32].name, "annotate_pdf");
  assert.equal(defs[33].name, "reader_open");
  assert.equal(defs[34].name, "library_delete");
  assert.equal(defs[35].name, "library_cite");
  const annotate = defs.find((t) => t.name === "annotate_pdf");
  const reader = defs.find((t) => t.name === "reader_open");
  assert.equal(annotate.inputSchema.additionalProperties, false);
  assert.equal(reader.inputSchema.additionalProperties, false);
  assert.equal(annotate.inputSchema.properties.action.enum[0], "update");
  assert.equal(JSON.stringify(annotate).match(/\b[FM]\d{2}\b/), null);
  assert.equal(JSON.stringify(reader).match(/\b[FM]\d{2}\b/), null);
  assert.deepEqual(annotate.inputSchema.properties.type.enum, ["highlight", "underline", "note"]);

  store.pref.value = false;
  const disabled = await store.rpc("tools/list", {});
  assert.deepEqual(disabled.result.tools.map((t) => t.name), READ_TOOLS);
  assert.deepEqual(store.server.getStatus().availableTools, READ_TOOLS);
});

test("write gate rejects annotate_pdf and reader_open before parsing with no echo and no lookup", async () => {
  const { store } = defaultFixture({ pref: false });
  const sentinel = "M09GUARD_SENTINEL_RAW_91";
  const cases = [
    ["annotate_pdf", { action: "update", annotationKey: "ANN00001", comment: sentinel }],
    ["annotate_pdf", { action: "update", annotationKey: "ANN00001", comment: sentinel, execute: true, expectedDigest: "a".repeat(32) }],
    ["annotate_pdf", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, color: "#112233" }],
    ["annotate_pdf", { action: "update", annotationKey: sentinel, extra: sentinel }],
    ["annotate_pdf", sentinel],
    ["reader_open", { attachmentKey: "PDFATT01" }],
    ["reader_open", { attachmentKey: "PDFATT01", pageIndex: 2 }],
    ["reader_open", { annotationKey: "ANN00001" }],
    ["reader_open", { attachmentKey: sentinel, extra: sentinel }],
    ["reader_open", sentinel],
  ];
  for (const [tool, args] of cases) {
    const r = await store.call(tool, args);
    assert.equal(r.channel, "rpc", tool);
    assert.equal(r.code, -32603);
    assert.equal(r.message, `Error executing ${tool}: ${DISABLED_MESSAGE}`);
    assert.equal(r.body.result, undefined);
    assertNoLeak(r, [sentinel], tool);
  }
  assert.equal(store.calls.getByKey, 0);
  assert.equal(store.calls.setterCalls, 0);
  assert.equal(store.calls.saveTx, 0);
  assert.equal(store.calls.readerOpen, 0);
  noMutations(store);
});

test("new tools branch before resolveLocators and describeLocators injection", () => {
  const serverSrc = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  const resolvers = serverSrc.indexOf("const args = await resolveLocators(name, input)");
  const annotateBranch = serverSrc.indexOf("if (name === 'annotate_pdf' || name === 'reader_open')");
  assert.ok(resolvers > 0 && annotateBranch > 0 && annotateBranch < resolvers, "early branch before locators");
  const locatorSrc = readFileSync(join(MODULES, "objectLocator.ts"), "utf8");
  const pairsBlock = locatorSrc.slice(locatorSrc.indexOf("const pairs"), locatorSrc.indexOf("function libraryList"));
  assert.equal(pairsBlock.includes("annotate_pdf"), false);
  assert.equal(pairsBlock.includes("reader_open"), false);
  const store = setup({ pref: true });
  const defs = store.server.getToolDefinitions();
  const annotate = defs.find((t) => t.name === "annotate_pdf");
  const reader = defs.find((t) => t.name === "reader_open");
  for (const tool of [annotate, reader]) {
    assert.equal(tool.inputSchema.properties.annotationID, undefined);
    assert.equal(tool.inputSchema.properties.attachmentID, undefined);
    assert.doesNotMatch(tool.inputSchema.properties.libraryRef.description || "", /Local numeric|Must agree with libraryID/);
  }
});

test("strict schema under Ajv matches runtime parsing for annotate_pdf and reader_open", async () => {
  const mod = await loadPdfModule();
  const annotateSchema = mod.buildAnnotatePdfInputSchema();
  const readerSchema = mod.buildReaderOpenInputSchema();
  const validateA = new Ajv({ allErrors: true, logger: false }).compile(annotateSchema);
  const validateR = new Ajv({ allErrors: true, logger: false }).compile(readerSchema);
  const parseA = (args) => {
    try { mod.parseAnnotatePdfRequest(args); return null; } catch (e) { return e.code || "error"; }
  };
  const parseR = (args) => {
    try { mod.parseReaderOpenRequest(args); return null; } catch (e) { return e.code || "error"; }
  };
  const goodA = [
    { action: "update", annotationKey: "ANN00001", comment: "hello" },
    { action: "update", annotationKey: "ANN00001", color: "#ffd400" },
    { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 0, text: "a", comment: "x" },
    { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 3, occurrence: 2, comment: "", color: "#000000", pageLabel: "iv", execute: false, libraryID: 1, libraryRef: "user" },
    { action: "update", annotationKey: "ANN00001", comment: "x", execute: true, expectedDigest: "a".repeat(32) },
  ];
  for (const args of goodA) {
    assert.equal(validateA(args), true, "ajv good annotate " + JSON.stringify(args) + " " + JSON.stringify(validateA.errors));
    assert.equal(parseA(args), null, "runtime good annotate " + JSON.stringify(args));
  }
  const badA = [
    {}, { action: "create", annotationKey: "A", comment: "x" },
    { action: "update", annotationKey: "A" },
    { action: "update", annotationKey: "A", comment: "x", extra: 1 },
    { action: "update", annotationKey: "A", comment: "x", attachmentKey: "B" },
    { action: "update", annotationKey: "A", comment: "x", type: "highlight" },
    { action: "update", annotationKey: "A", comment: "x", pageIndex: 1 },
    { action: "update", annotationKey: "A", comment: "x", pageLabel: "1" },
    { action: "update", annotationKey: "A", comment: "x", text: "t" },
    { action: "update", annotationKey: "A", comment: "x", occurrence: 1 },
    { action: "update", attachmentKey: "B", type: "highlight", pageIndex: 1 },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1, text: "x" },
    { action: "update", attachmentKey: "B", type: "image", pageIndex: 1, text: "x" },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: -1 },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1.5 },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: "1" },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1000001 },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1, pageLabel: "" },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1, pageLabel: "x".repeat(65) },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1, occurrence: 0 },
    { action: "update", attachmentKey: "B", type: "note", pageIndex: 1, occurrence: 10001 },
    { action: "update", annotationKey: "A", comment: 5 },
    { action: "update", annotationKey: "A", color: 5 },
    { action: "update", annotationKey: "", comment: "x" },
    { action: "update", annotationKey: "x".repeat(129), comment: "x" },
    { action: "update", annotationKey: "A", comment: "x", execute: "yes" },
    { action: "update", annotationKey: "A", comment: "x", execute: false, expectedDigest: "a".repeat(32) },
    { action: "update", annotationKey: "A", comment: "x", execute: true, expectedDigest: "A".repeat(32) },
    { action: "update", annotationKey: "A", comment: "x", execute: true, expectedDigest: "abc" },
    { action: "update", annotationKey: "A", comment: "x", libraryID: 0 },
    { action: "update", annotationKey: "A", comment: "x", libraryID: "1" },
    { action: "update", annotationKey: "A", comment: "x", libraryRef: "group/0" },
    { action: "update", annotationKey: "A", comment: "x", libraryRef: "team" },
    null, [], "x", 3,
  ];
  for (const args of badA) {
    assert.equal(validateA(args), false, "ajv bad annotate " + JSON.stringify(args));
    assert.equal(parseA(args), "invalid_request", "runtime bad annotate " + JSON.stringify(args));
  }
  // execute:true without expectedDigest parses structurally; preview_required is gated later.
  assert.equal(validateA({ action: "update", annotationKey: "A", comment: "x", execute: true }), true);
  assert.equal(parseA({ action: "update", annotationKey: "A", comment: "x", execute: true }), null);
  // Content-level rules are runtime-only invalid_content / invalid_color; the schema still rejects the color pattern.
  assert.equal(parseA({ action: "update", annotationKey: "A", comment: "bad\u0001" }), "invalid_content");
  for (const color of ["#ABCDEF", "red"]) {
    assert.equal(validateA({ action: "update", annotationKey: "A", color }), false, "ajv bad color " + color);
    assert.equal(parseA({ action: "update", annotationKey: "A", color }), "invalid_color", "runtime bad color " + color);
  }

  const goodR = [
    { attachmentKey: "PDFATT01" },
    { attachmentKey: "PDFATT01", pageIndex: 0 },
    { attachmentKey: "PDFATT01", pageIndex: 1000000 },
    { attachmentKey: "PDFATT01", pageLabel: "46" },
    { annotationKey: "ANN00001" },
    { annotationKey: "ANN00001", libraryID: 1, libraryRef: "user" },
  ];
  for (const args of goodR) {
    assert.equal(validateR(args), true, "ajv good reader " + JSON.stringify(args) + " " + JSON.stringify(validateR.errors));
    assert.equal(parseR(args), null, "runtime good reader " + JSON.stringify(args));
  }
  const badR = [
    {}, { attachmentKey: "A", annotationKey: "B" },
    { annotationKey: "A", pageIndex: 1 }, { annotationKey: "A", pageLabel: "1" },
    { annotationKey: "A", attachmentKey: "B", pageIndex: 1 },
    { attachmentKey: "A", pageIndex: 1, pageLabel: "1" },
    { attachmentKey: "" }, { attachmentKey: "A", pageIndex: -1 },
    { attachmentKey: "A", pageIndex: 1000001 }, { attachmentKey: "A", pageIndex: 1.2 },
    { attachmentKey: "A", pageIndex: "1" }, { attachmentKey: "A", pageLabel: "" },
    { attachmentKey: "A", pageLabel: "x".repeat(65) }, { attachmentKey: "A", pageLabel: 1 },
    { attachmentKey: "A", execute: true }, { attachmentKey: "A", expectedDigest: "a".repeat(32) },
    { attachmentKey: "A", preview: true }, { attachmentKey: "A", extra: 1 },
    { attachmentKey: "A", libraryID: 0 }, { attachmentKey: "A", libraryRef: "bad" },
    null, [], "x",
  ];
  for (const args of badR) {
    assert.equal(validateR(args), false, "ajv bad reader " + JSON.stringify(args));
    assert.equal(parseR(args), "invalid_request", "runtime bad reader " + JSON.stringify(args));
  }
});

test("new module static scan: no forbidden native/network/SQL/eval symbols or private reader fields", async () => {
  const modPath = join(MODULES, "pdfAnnotationWrite.ts");
  assert.equal(existsSync(modPath), true, "pdfAnnotationWrite.ts must exist");
  const src = readFileSync(modPath, "utf8");
  const forbidden = [
    "Zotero" + ".DB", "execute" + "Transaction", "new" + " Function",
    "fetch" + "(", "XML" + "HttpRequest", "Hidden" + "Browser",
    "Zotero" + ".HTTP", "import" + "FromURL", "download" + "File",
    "add" + "AvailablePDF", "add" + "AvailableFile", "resolve" + "_identifier",
    "Components" + ".classes", "Services" + ".io",
    "window" + ".open", "_readers", "_internalReader", "M09",
  ];
  for (const token of forbidden) assert.equal(src.includes(token), false, "forbidden " + token);
  assert.equal(/\beval\s*\(/.test(src), false);
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(src), false, "uppercase SQL keyword");
  const mod = await loadPdfModule();
  for (const name of [
    "buildAnnotatePdfInputSchema", "buildReaderOpenInputSchema",
    "parseAnnotatePdfRequest", "parseReaderOpenRequest",
    "handleAnnotatePdf", "handleReaderOpen", "isPdfAnnotationError",
  ]) {
    assert.equal(typeof mod[name] === "function" || typeof mod[name] === "object", true, name);
  }
});

// ---------------------------------------------------------------------------
// annotate_pdf validation
// ---------------------------------------------------------------------------
test("annotate_pdf structure and content validation errors before any lookup", async () => {
  const { store } = defaultFixture();
  const base = { action: "update", annotationKey: "ANN00001" };
  const structural = [
    ["unknown", { ...base, comment: "x", extra: 1 }],
    ["action missing", { annotationKey: "ANN00001", comment: "x" }],
    ["action wrong", { action: "create", annotationKey: "ANN00001", comment: "x" }],
    ["comment and color both missing", base],
    ["comment non-string", { ...base, comment: 4 }],
    ["color non-string", { ...base, color: ["#112233"] }],
    ["mixed annotationKey attachmentKey", { action: "update", annotationKey: "ANN00001", attachmentKey: "PDFATT01", comment: "x" }],
    ["mixed annotationKey type", { ...base, type: "highlight", comment: "x" }],
    ["mixed annotationKey pageIndex", { ...base, pageIndex: 2, comment: "x" }],
    ["mixed annotationKey pageLabel", { ...base, pageLabel: "12", comment: "x" }],
    ["mixed annotationKey text", { ...base, text: "q", comment: "x" }],
    ["mixed annotationKey occurrence", { ...base, occurrence: 1, comment: "x" }],
    ["locator missing attachmentKey", { action: "update", type: "highlight", pageIndex: 2, text: "q", comment: "x" }],
    ["locator missing type", { action: "update", attachmentKey: "PDFATT01", pageIndex: 2, text: "q", comment: "x" }],
    ["locator missing pageIndex", { action: "update", attachmentKey: "PDFATT01", type: "highlight", text: "q", comment: "x" }],
    ["locator missing text highlight", { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 2, comment: "x" }],
    ["locator missing text underline", { action: "update", attachmentKey: "PDFATT01", type: "underline", pageIndex: 2, comment: "x" }],
    ["locator note with text", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, text: "q", comment: "x" }],
    ["type image", { action: "update", attachmentKey: "PDFATT01", type: "image", pageIndex: 2, comment: "x" }],
    ["type text", { action: "update", attachmentKey: "PDFATT01", type: "text", pageIndex: 2, text: "q", comment: "x" }],
    ["pageIndex -1", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: -1, comment: "x" }],
    ["pageIndex fraction", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 1.5, comment: "x" }],
    ["pageIndex string", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: "2", comment: "x" }],
    ["pageIndex too large", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 1000001, comment: "x" }],
    ["pageLabel empty", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, pageLabel: "", comment: "x" }],
    ["pageLabel padded", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, pageLabel: " 12 ", comment: "x" }],
    ["pageLabel too long", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, pageLabel: "x".repeat(65), comment: "x" }],
    ["pageLabel control", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, pageLabel: "1\u0001", comment: "x" }],
    ["text empty", { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 2, text: "", comment: "x" }],
    ["text whitespace", { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 2, text: "   ", comment: "x" }],
    ["text too long", { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 2, text: "x".repeat(10001), comment: "x" }],
    ["text control", { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 2, text: "a\u0007b", comment: "x" }],
    ["text lone surrogate", { action: "update", attachmentKey: "PDFATT01", type: "highlight", pageIndex: 2, text: "a\ud800b", comment: "x" }],
    ["occurrence zero", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, occurrence: 0, comment: "x" }],
    ["occurrence negative", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, occurrence: -2, comment: "x" }],
    ["occurrence fraction", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, occurrence: 1.5, comment: "x" }],
    ["occurrence string", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, occurrence: "1", comment: "x" }],
    ["occurrence too large", { action: "update", attachmentKey: "PDFATT01", type: "note", pageIndex: 2, occurrence: 10001, comment: "x" }],
    ["annotationKey empty", { action: "update", annotationKey: "", comment: "x" }],
    ["annotationKey padded", { action: "update", annotationKey: " ANN00001", comment: "x" }],
    ["annotationKey control", { action: "update", annotationKey: "ANN\u0001", comment: "x" }],
    ["annotationKey long", { action: "update", annotationKey: "A".repeat(129), comment: "x" }],
    ["attachmentKey padded", { action: "update", attachmentKey: " PDFATT01", type: "note", pageIndex: 2, comment: "x" }],
    ["libraryID zero", { ...base, comment: "x", libraryID: 0 }],
    ["libraryID string", { ...base, comment: "x", libraryID: "1" }],
    ["libraryRef bad", { ...base, comment: "x", libraryRef: "group/0" }],
    ["libraryRef bad2", { ...base, comment: "x", libraryRef: "users" }],
    ["execute non-bool", { ...base, comment: "x", execute: "true" }],
    ["expectedDigest short", { ...base, comment: "x", execute: true, expectedDigest: "abc" }],
    ["expectedDigest upper", { ...base, comment: "x", execute: true, expectedDigest: "A".repeat(32) }],
    ["expectedDigest non-hex", { ...base, comment: "x", execute: true, expectedDigest: "g".repeat(32) }],
    ["execute false digest", { ...base, comment: "x", execute: false, expectedDigest: "a".repeat(32) }],
    ["digest without execute", { ...base, comment: "x", expectedDigest: "a".repeat(32) }],
  ];
  for (const [label, args] of structural) {
    await rpcCode(store, "annotate_pdf", args, "invalid_request");
  }
  for (const args of [null, [], "x", 7]) await rpcCode(store, "annotate_pdf", args, "invalid_request");
  await rpcCode(store, "annotate_pdf", { ...base, comment: "x", execute: true }, "preview_required");
  assert.equal(store.calls.getByKey, 0);
  assert.equal(store.calls.getAsync, 0);
  noMutations(store);

  const contentCases = [
    ["nul", "a\u0000b"], ["bell", "a\u0007b"], ["vertical tab", "a\u000bb"],
    ["form feed", "a\u000cb"], ["us", "a\u001fb"], ["del", "a\u007fb"],
    ["lone high", "a\ud800b"], ["lone low", "a\udc00b"],
    ["non NFC", "e\u0301"], ["leading space", " x"], ["trailing space", "x "],
    ["leading newline", "\nx"], ["trailing tab", "x\t"],
    ["too long", "x".repeat(10001)],
  ];
  for (const [label, comment] of contentCases) {
    await rpcCode(store, "annotate_pdf", { ...base, comment }, "invalid_content");
  }
  for (const color of ["#ABCDEF", "#abc", "red", "", "#12345g", "#1234567", "112233", "#112233\u0000"]) {
    await rpcCode(store, "annotate_pdf", { ...base, color }, "invalid_color");
  }
  assert.equal(store.calls.getByKey, 0);
  // Valid content forms parse (interior tab/newline comment, empty comment, lowercase hex).
  const good = await okCall(store, "annotate_pdf", { ...base, comment: "a\tb\nc" });
  assert.equal(good.mode, "preview");
  await okCall(store, "annotate_pdf", { ...base, comment: "" });
  await okCall(store, "annotate_pdf", { ...base, color: "#abcdef" });
});

test("annotate_pdf library and permission errors happen before target lookup", async () => {
  const { store } = defaultFixture();
  const base = { action: "update", annotationKey: "ANN00001", comment: "x" };
  await rpcCode(store, "annotate_pdf", { ...base, libraryID: 99 }, "unknown_library");
  await rpcCode(store, "annotate_pdf", { ...base, libraryRef: "group/99" }, "unknown_library");
  await rpcCode(store, "annotate_pdf", { ...base, libraryID: 2, libraryRef: "user" }, "conflicting_library");
  await rpcCode(store, "annotate_pdf", { ...base, libraryRef: "group/77", libraryID: 1 }, "conflicting_library");
  await rpcCode(store, "annotate_pdf", { ...base, libraryID: 3 }, "library_not_editable");
  assert.equal(store.calls.getByKey, 0);
  // Permission flag missing or non-boolean.
  for (const badFlag of [undefined, "yes", 1, null, "throw"]) {
    const s = setup();
    const lib = s.libraries.get(1);
    if (badFlag === "throw") {
      Object.defineProperty(lib, "editable", { get() { throw new Error("NATIVE_SECRET_EDITABLE"); } });
    } else if (badFlag === undefined) {
      delete lib.editable;
    } else {
      lib.editable = badFlag;
    }
    const item = s.addItem("ITEM0001", { id: 500 });
    const att = s.addAttachment("PDFATT01", { id: 600, parentItemID: item.id });
    s.addAnnotation("ANN00001", att.id, { id: 700 });
    await rpcCode(s, "annotate_pdf", base, "library_permission_unknown");
    assert.equal(s.calls.getByKey, 0);
    await rpcCode(s, "annotate_pdf", { ...base, comment: "bad\u0001" }, "invalid_content");
    await rpcCode(s, "annotate_pdf", { ...base, execute: true }, "preview_required");
  }
  // Group library editable true resolves; group read-only false rejected.
  const s2 = setup();
  const item2 = s2.addItem("GITEM001", { id: 500, libraryID: 2 });
  const att2 = s2.addAttachment("GPDF0001", { id: 600, libraryID: 2, parentItemID: item2.id });
  s2.addAnnotation("GANN0001", att2.id, { id: 700, libraryID: 2 });
  const preview = await okCall(s2, "annotate_pdf", { action: "update", annotationKey: "GANN0001", comment: "x", libraryRef: "group/77" });
  assert.equal(preview.libraryID, 2);
});

test("annotate_pdf direct target validation: not found, trash, non-annotation, unsupported type, external and editability", async () => {
  const { store, ann, att, item } = defaultFixture();
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: "NOPE0001", comment: "x" }, "annotation_not_found");
  // Non-annotation target.
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: item.key, comment: "x" }, "not_an_annotation");
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: att.key, comment: "x" }, "not_an_annotation");
  // Trashed annotation.
  store.patch(ann.id, { deleted: true });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "annotation_in_trash");
  store.patch(ann.id, { deleted: false });
  // Unsupported types.
  for (const type of ["image", "ink", "text"]) {
    store.patch(ann.id, { type });
    await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "unsupported_annotation_type");
  }
  store.patch(ann.id, { type: "highlight" });
  // External read-only.
  store.patch(ann.id, { isExternal: true });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "annotation_read_only");
  store.patch(ann.id, { isExternal: false });
  // Native editability false (e.g. group annotation by another user).
  store.patch(ann.id, { editable: false });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "annotation_read_only");
  store.patch(ann.id, { editable: true });
  // annotationIsExternal non-boolean shape.
  store.patch(ann.id, { isExternal: "no" });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "native_api_shape_unexpected");
  store.patch(ann.id, { isExternal: false });
  // Missing position is tolerated for direct mode (pageIndex null, no guessing).
  store.patch(ann.id, { position: null });
  const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "new" });
  assert.equal(preview.target.pageIndex, null);
  assert.equal(preview.target.pageLabel, "12");
  noMutations(store);
});

test("annotate_pdf direct target parent attachment validation codes", async () => {
  const { store, ann, att, item } = defaultFixture();
  // Parent is missing.
  store.patch(ann.id, { parentItemID: 999999 });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "attachment_not_found");
  store.patch(ann.id, { parentItemID: att.id });
  // Parent is a regular item, not an attachment.
  const other = store.addItem("ITEM0002", { id: 505 });
  store.patch(ann.id, { parentItemID: other.id });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "not_a_pdf_attachment");
  store.patch(ann.id, { parentItemID: att.id });
  // Parent is a non-PDF attachment.
  store.patch(att.id, { isPdf: false });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "not_a_pdf_attachment");
  store.patch(att.id, { isPdf: true });
  // Parent attachment in trash.
  store.patch(att.id, { deleted: true });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "attachment_in_trash");
  store.patch(att.id, { deleted: false });
  // Attachment's parent regular item in trash.
  store.patch(item.id, { deleted: true });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "attachment_in_trash");
  store.patch(item.id, { deleted: false });
  // Trashed non-PDF: trash is evaluated after type (documented).
  // Identity mismatch from lookup.
  store.lookupOverride = () => store.objectFor(att.id);
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "identity_mismatch");
  store.lookupOverride = null;
  // Missing/failing native loading APIs.
  store.patch(ann.id, { omitLoadAllData: true });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "native_api_unavailable");
  store.patch(ann.id, { omitLoadAllData: false, loadFail: true });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "native_api_shape_unexpected");
  store.patch(ann.id, { loadFail: false });
  const savedGetByKey = store.Zotero.Items.getByLibraryAndKeyAsync;
  store.Zotero.Items.getByLibraryAndKeyAsync = undefined;
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "x" }, "native_api_unavailable");
  store.Zotero.Items.getByLibraryAndKeyAsync = savedGetByKey;
  noMutations(store);
});

test("annotate_pdf locator target validation for attachment errors, identity and missing APIs", async () => {
  const { store, att, item } = defaultFixture();
  const loc = { action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2, text: "Exact quote one", comment: "x" };
  await rpcCode(store, "annotate_pdf", { ...loc, attachmentKey: "NOPDF001" }, "attachment_not_found");
  // Non-attachment key.
  await rpcCode(store, "annotate_pdf", { ...loc, attachmentKey: item.key }, "not_an_attachment");
  // Non-PDF attachment.
  const htmlAtt = store.addAttachment("HTMLATT1", { id: 601, isPdf: false, parentItemID: item.id });
  await rpcCode(store, "annotate_pdf", { ...loc, attachmentKey: htmlAtt.key }, "not_a_pdf_attachment");
  // Trashed attachment.
  store.patch(att.id, { deleted: true });
  await rpcCode(store, "annotate_pdf", loc, "attachment_in_trash");
  store.patch(att.id, { deleted: false });
  // Parent trashed.
  store.patch(item.id, { deleted: true });
  await rpcCode(store, "annotate_pdf", loc, "attachment_in_trash");
  store.patch(item.id, { deleted: false });
  // Lookup identity mismatch.
  store.lookupOverride = () => store.objectFor(item.id);
  await rpcCode(store, "annotate_pdf", loc, "identity_mismatch");
  store.lookupOverride = null;
  // getAnnotations API missing / throws / bad shape.
  store.patch(att.id, { missingGetAnnotations: true });
  await rpcCode(store, "annotate_pdf", loc, "native_api_unavailable");
  store.patch(att.id, { missingGetAnnotations: false, getAnnotationsThrows: true });
  await rpcCode(store, "annotate_pdf", loc, "native_api_shape_unexpected");
  store.patch(att.id, { getAnnotationsThrows: false, getAnnotationsShape: "bad" });
  await rpcCode(store, "annotate_pdf", loc, "native_api_shape_unexpected");
  store.patch(att.id, { getAnnotationsShape: undefined });
  // Attachment load failure.
  store.patch(att.id, { loadFail: true });
  await rpcCode(store, "annotate_pdf", loc, "native_api_shape_unexpected");
  store.patch(att.id, { loadFail: false });
  // Cross-library annotation returned as child fails closed.
  const crossAnn = store.addAnnotation("ANN00009", att.id, { id: 709, libraryID: 2 });
  await rpcCode(store, "annotate_pdf", loc, "identity_mismatch");
  store.patch(crossAnn.id, { libraryID: 1, parentItemID: 999999 });
  await rpcCode(store, "annotate_pdf", loc, "identity_mismatch");
  store.patch(crossAnn.id, { parentItemID: att.id, isAnnotation: false });
  await rpcCode(store, "annotate_pdf", loc, "native_api_shape_unexpected");
  store.records.get(att.id).annotationIds = store.records.get(att.id).annotationIds.filter((id) => id !== crossAnn.id);
  noMutations(store);
});

// ---------------------------------------------------------------------------
// annotate_pdf locating, disambiguation, page index vs page label
// ---------------------------------------------------------------------------
test("annotate_pdf direct preview shape, safe before/after digests and zero mutations", async () => {
  const { store, ann, att } = defaultFixture();
  const secretComment = "SECRET_OLD_COMMENT_991";
  const secretText = "SECRET_QUOTE_TEXT_992";
  store.patch(ann.id, { comment: secretComment, text: secretText });
  const preview = await okCall(store, "annotate_pdf", {
    action: "update", annotationKey: ann.key, comment: "new safe comment", color: "#00ff00",
  });
  assert.equal(preview.success, true);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.action, "update");
  assert.equal(preview.libraryID, 1);
  assert.match(preview.previewDigest, HEX32);
  assert.equal(preview.wouldChange, true);
  assert.deepEqual(preview.warnings, []);
  assert.deepEqual(
    Object.keys(preview.target).sort(),
    ["annotationId", "annotationKey", "attachmentId", "attachmentKey", "matchCount", "matchedBy", "occurrence", "pageIndex", "pageLabel", "type"],
  );
  assert.equal(preview.target.annotationKey, ann.key);
  assert.equal(preview.target.annotationId, ann.id);
  assert.equal(preview.target.attachmentKey, att.key);
  assert.equal(preview.target.attachmentId, att.id);
  assert.equal(preview.target.type, "highlight");
  assert.equal(preview.target.pageIndex, 2);
  assert.equal(preview.target.pageLabel, "12");
  assert.equal(preview.target.matchedBy, "annotationKey");
  assert.equal(preview.target.occurrence, null);
  assert.equal(preview.target.matchCount, null);
  assert.equal(preview.before.commentLength, secretComment.length);
  assert.match(preview.before.commentDigest, HEX32);
  assert.equal(preview.before.color, "#ffd400");
  assert.equal(preview.before.isExternal, false);
  assert.equal(preview.after.commentLength, "new safe comment".length);
  assert.match(preview.after.commentDigest, HEX32);
  assert.equal(preview.after.color, "#00ff00");
  assert.notEqual(preview.after.commentDigest, preview.before.commentDigest);
  assertNoLeak(preview, [secretComment, secretText, "new safe comment", "Exact quote"], "preview");
  noMutations(store);
});

test("annotate_pdf locator unique match, occurrence, ambiguity and ordering by sortIndex then key then id", async () => {
  const { store, ann, att } = defaultFixture();
  const preview = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Exact quote one", comment: "x",
  });
  assert.equal(preview.target.matchedBy, "locator");
  assert.equal(preview.target.occurrence, 1);
  assert.equal(preview.target.matchCount, 1);
  assert.equal(preview.target.annotationKey, ann.key);

  // Duplicate text on the same page/type.
  const dupB = store.addAnnotation("ANN00003", att.id, { id: 703, sortIndex: "00001|000001|00003", comment: "dupB" });
  const dupA = store.addAnnotation("ANN00002", att.id, { id: 702, sortIndex: "00001|000001|00002", comment: "dupA" });
  const dupEmpty = store.addAnnotation("ANN00004", att.id, { id: 704, sortIndex: null, comment: "dupEmpty" });
  const ambiguous = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2, text: "Exact quote one", comment: "x",
  }, "ambiguous_target");
  assert.equal(ambiguous.data.matchCount, 4);
  assertNoLeak(ambiguous, ["Exact quote one", "dupA", "dupB"], "ambiguous");
  // Sort order: ANN00001(sort ...001), ANN00002(...002), ANN00003(...003), ANN00004(empty=max).
  for (const [k, expected] of [[1, "ANN00001"], [2, "ANN00002"], [3, "ANN00003"], [4, "ANN00004"]]) {
    const p = await okCall(store, "annotate_pdf", {
      action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
      text: "Exact quote one", occurrence: k, comment: "x",
    });
    assert.equal(p.target.annotationKey, expected, "occurrence " + k);
    assert.equal(p.target.occurrence, k);
    assert.equal(p.target.matchCount, 4);
  }
  // Tie on sortIndex -> key then id ascending.
  const tieZ = store.addAnnotation("ANN00009", att.id, { id: 709, sortIndex: "00001|000001|00002" });
  const tieA = store.addAnnotation("ANN00005", att.id, { id: 705, sortIndex: "00001|000001|00002" });
  const p5 = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Exact quote one", occurrence: 2, comment: "x",
  });
  // ANN00002 still 2nd; keys tie after it: ANN00005 (id705) then ANN00009 (id709)
  assert.equal(p5.target.annotationKey, "ANN00002");
  const p6 = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Exact quote one", occurrence: 3, comment: "x",
  });
  assert.equal(p6.target.annotationKey, "ANN00005");
  const p7 = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Exact quote one", occurrence: 4, comment: "x",
  });
  assert.equal(p7.target.annotationKey, "ANN00009");

  const out = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Exact quote one", occurrence: 9, comment: "x",
  }, "occurrence_out_of_range");
  assert.equal(out.data.matchCount, 6);
  assertNoLeak(out, ["Exact quote one"], "occurrence out");
  // occurrence 1 for a single match is valid.
  const singleType = store.addAnnotation("ANN00006", att.id, { id: 706, type: "underline", text: "only underline", sortIndex: "00001|000001|00006" });
  const single = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "underline", pageIndex: 2,
    text: "only underline", occurrence: 1, comment: "x",
  });
  assert.equal(single.target.annotationKey, singleType.key);
  assert.equal(single.target.occurrence, 1);
  assert.equal(single.target.matchCount, 1);
  noMutations(store);
});

test("annotate_pdf locator text/type/page separation and numeric pageLabel is not a page index", async () => {
  const { store, att } = defaultFixture();
  // Remove default annotation to isolate.
  store.records.get(att.id).annotationIds = [];
  const numericLabel = store.addAnnotation("ANN00010", att.id, {
    id: 710, type: "highlight", text: "Same quote", pageLabel: "46",
    position: '{"pageIndex":4}', sortIndex: "00001|000001|00010",
  });
  const underlineSameText = store.addAnnotation("ANN00011", att.id, {
    id: 711, type: "underline", text: "Same quote", pageLabel: "46",
    position: '{"pageIndex":4}', sortIndex: "00001|000001|00011",
  });
  const otherPageSameText = store.addAnnotation("ANN00012", att.id, {
    id: 712, type: "highlight", text: "Same quote", pageLabel: "46",
    position: '{"pageIndex":5}', sortIndex: "00001|000001|00012",
  });
  const otherText = store.addAnnotation("ANN00013", att.id, {
    id: 713, type: "highlight", text: "Other quote", pageLabel: "46",
    position: '{"pageIndex":4}', sortIndex: "00001|000001|00013",
  });
  const hit = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 4,
    text: "Same quote", pageLabel: "46", comment: "x",
  });
  assert.equal(hit.target.annotationKey, numericLabel.key);
  assert.equal(hit.target.pageIndex, 4);
  assert.equal(hit.target.pageLabel, "46");
  // pageIndex=46 must NOT use the numeric pageLabel "46".
  await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 46,
    text: "Same quote", comment: "x",
  }, "target_not_found");
  // Wrong type does not match the same text.
  const under = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "underline", pageIndex: 4,
    text: "Same quote", comment: "x",
  });
  assert.equal(under.target.annotationKey, underlineSameText.key);
  // Wrong page does not match the same text on page 4.
  await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 6,
    text: "Same quote", comment: "x",
  }, "target_not_found");
  assert.ok(otherPageSameText && otherText);

  // pageLabel assertion is applied to the selected target only and never changes cardinality.
  const second = store.addAnnotation("ANN00014", att.id, {
    id: 714, type: "highlight", text: "Same quote", pageLabel: "47",
    position: '{"pageIndex":4}', sortIndex: "00001|000001|00014",
  });
  const amb = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 4,
    text: "Same quote", comment: "x", pageLabel: "46",
  }, "ambiguous_target");
  assert.equal(amb.data.matchCount, 2, "pageLabel does not reduce occurrence count");
  const mismatch = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 4,
    text: "Same quote", occurrence: 1, pageLabel: "47", comment: "x",
  }, "page_label_mismatch");
  assert.equal(mismatch.data.matchCount, 2);
  const selectSecond = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 4,
    text: "Same quote", occurrence: 2, pageLabel: "47", comment: "x",
  });
  assert.equal(selectSecond.target.annotationKey, second.key);
  assert.equal(selectSecond.target.occurrence, 2);
  assert.equal(selectSecond.target.matchCount, 2);
  const notFound = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 4,
    text: "Missing quote", comment: "x",
  }, "target_not_found");
  assert.equal(notFound.data.matchCount, 0);
  assertNoLeak(notFound, ["Missing quote", "Same quote"], "not found");
  noMutations(store);
});

test("annotate_pdf invalid or missing position never participates in locator matching; direct reports null", async () => {
  const { store, att } = defaultFixture();
  store.records.get(att.id).annotationIds = [];
  const badPositions = [
    null, undefined, "", "not-json", "[]", "{}", '{"pageIndex":"2"}',
    '{"pageIndex":2.5}', '{"pageIndex":-1}', '{"pageIndex":null}', "42",
  ];
  const made = [];
  for (let i = 0; i < badPositions.length; i++) {
    const key = "BADP000" + i;
    made.push(store.addAnnotation(key, att.id, {
      id: 720 + i, text: "Pos quote", position: badPositions[i],
      sortIndex: "00001|000001|00" + (100 + i),
    }));
  }
  await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Pos quote", comment: "x",
  }, "target_not_found");
  // Direct annotation with bad position still previews; pageIndex is null (no guessing).
  for (const rec of made.slice(0, 4)) {
    const p = await okCall(store, "annotate_pdf", { action: "update", annotationKey: rec.key, comment: "x" });
    assert.equal(p.target.pageIndex, null, rec.key);
  }
  // Valid position among invalid ones can still be found uniquely.
  const good = store.addAnnotation("GOODPOS1", att.id, {
    id: 760, text: "Pos quote", position: '{"pageIndex":2,"other":1}',
    sortIndex: "00001|000001|00100",
  });
  const p = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2,
    text: "Pos quote", comment: "x",
  });
  assert.equal(p.target.annotationKey, good.key);
  assert.equal(p.target.pageIndex, 2);
  noMutations(store);
});

test("annotate_pdf note annotations locate only by page/occurrence, reject text, and ambiguity disambiguates", async () => {
  const { store, att } = defaultFixture();
  store.records.get(att.id).annotationIds = [];
  const noteA = store.addAnnotation("NOTE0001", att.id, {
    id: 730, type: "note", text: null, comment: "note A", pageLabel: "3",
    position: '{"pageIndex":2,"x":1}', sortIndex: "00001|000001|00031",
  });
  const noteB = store.addAnnotation("NOTE0002", att.id, {
    id: 731, type: "note", text: null, comment: "note B", pageLabel: "3",
    position: '{"pageIndex":2,"x":2}', sortIndex: "00001|000001|00032",
  });
  const noteOtherPage = store.addAnnotation("NOTE0003", att.id, {
    id: 732, type: "note", text: null, comment: "note C", pageLabel: "4",
    position: '{"pageIndex":3,"x":1}', sortIndex: "00001|000001|00033",
  });
  const noteBadPos = store.addAnnotation("NOTE0004", att.id, {
    id: 733, type: "note", text: null, comment: "note D", pageLabel: "3",
    position: null, sortIndex: "00001|000001|00030",
  });
  await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "note", pageIndex: 2,
    text: "x", comment: "new",
  }, "invalid_request");
  const amb = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "note", pageIndex: 2, comment: "new",
  }, "ambiguous_target");
  assert.equal(amb.data.matchCount, 2);
  const first = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "note", pageIndex: 2,
    occurrence: 1, comment: "new",
  });
  assert.equal(first.target.annotationKey, noteA.key);
  assert.equal(first.target.type, "note");
  assert.equal(first.target.pageIndex, 2);
  assert.equal(first.target.pageLabel, "3");
  const second = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "note", pageIndex: 2,
    occurrence: 2, comment: "new",
  });
  assert.equal(second.target.annotationKey, noteB.key);
  const labelMismatch = await rpcCode(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "note", pageIndex: 2,
    occurrence: 1, pageLabel: "99", comment: "new",
  }, "page_label_mismatch");
  assert.equal(labelMismatch.data.matchCount, 2);
  const unique = await okCall(store, "annotate_pdf", {
    action: "update", attachmentKey: att.key, type: "note", pageIndex: 3, comment: "new",
  });
  assert.equal(unique.target.annotationKey, noteOtherPage.key);
  assert.ok(noteBadPos && unique);
  noMutations(store);
});

// ---------------------------------------------------------------------------
// Digest determinism, sensitivity, stale and execute/recovery
// ---------------------------------------------------------------------------
async function previewOf(store, args) {
  return okCall(store, "annotate_pdf", args);
}
test("previewDigest is deterministic and sensitive to target state, position, request values and locator text", async () => {
  const { store, ann, att } = defaultFixture();
  const reqA = { action: "update", annotationKey: ann.key, comment: "new comment", color: "#112233" };
  const p1 = await previewOf(store, reqA);
  const p2 = await previewOf(store, reqA);
  assert.equal(p1.previewDigest, p2.previewDigest);
  const digests = new Set([p1.previewDigest]);
  // Request value changes.
  for (const req of [
    { ...reqA, comment: "new comment 2" },
    { ...reqA, color: "#112234" },
    { action: "update", annotationKey: ann.key, comment: "" },
    { action: "update", annotationKey: ann.key, color: "#112233" },
  ]) {
    const p = await previewOf(store, req);
    assert.equal(digests.has(p.previewDigest), false, "request digest collision " + JSON.stringify(req));
    digests.add(p.previewDigest);
  }
  // Target state changes: comment, color, text, position (same pageIndex), pageLabel, sortIndex.
  const mutations = [
    { comment: "different old comment" },
    { color: "#abcdef" },
    { text: "Different quote" },
    { position: '{"pageIndex":2,"rects":[[9,9,9,9]]}' },
    { pageLabel: "13" },
    { sortIndex: "00001|000002|00001" },
  ];
  const patches = [{ comment: "old comment" }, { color: "#ffd400" }, { text: "Exact quote one" },
    { position: '{"pageIndex":2,"rects":[[1,2,3,4]]}' }, { pageLabel: "12" },
    { sortIndex: "00001|000001|00001" }];
  for (let i = 0; i < mutations.length; i++) {
    store.patch(ann.id, mutations[i]);
    const p = await previewOf(store, reqA);
    assert.equal(digests.has(p.previewDigest), false, "state digest collision " + JSON.stringify(mutations[i]));
    digests.add(p.previewDigest);
    store.patch(ann.id, patches[i]);
  }
  // Locator text digest matters.
  const loc = { action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2, text: "Exact quote one", comment: "n" };
  const lp = await okCall(store, "annotate_pdf", loc);
  store.patch(ann.id, { text: "Exact quote two" });
  const lp2 = await okCall(store, "annotate_pdf", { ...loc, text: "Exact quote two" });
  assert.notEqual(lp.previewDigest, lp2.previewDigest);
  noMutations(store);
});

test("preview wouldChange true/false and no-op execute changes nothing", async () => {
  const { store, ann } = defaultFixture();
  const same = await okCall(store, "annotate_pdf", {
    action: "update", annotationKey: ann.key, comment: "old comment", color: "#ffd400",
  });
  assert.equal(same.wouldChange, false);
  // Only the unchanged field provided.
  const sameOne = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "old comment" });
  assert.equal(sameOne.wouldChange, false);
  assert.equal(sameOne.after.commentDigest, sameOne.before.commentDigest);
  const exec = await okCall(store, "annotate_pdf", {
    action: "update", annotationKey: ann.key, comment: "old comment",
    execute: true, expectedDigest: sameOne.previewDigest,
  });
  assert.equal(exec.success, true);
  assert.equal(exec.readOnly, false);
  assert.equal(exec.executed, true);
  assert.equal(exec.mode, "executed");
  assert.equal(exec.changed, false);
  assert.equal(exec.wouldChange, false);
  assert.equal(exec.verified, true);
  assert.equal(exec.readback, true);
  assert.deepEqual(exec.recovery, { attempted: false, recovered: false });
  noMutations(store);
  // Color only, same color -> no-op.
  const colorSame = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, color: "#ffd400" });
  assert.equal(colorSame.after.commentDigest, colorSame.before.commentDigest);
  assert.equal(colorSame.after.commentLength, "old comment".length);
  assert.equal(colorSame.wouldChange, false);
});

test("execute gate: preview_required, invalid digest, wrong digest preview_stale with currentDigest and zero setters", async () => {
  const { store, ann } = defaultFixture();
  const req = { action: "update", annotationKey: ann.key, comment: "updated" };
  await rpcCode(store, "annotate_pdf", { ...req, execute: true }, "preview_required");
  assert.equal(store.calls.getByKey, 0);
  const preview = await okCall(store, "annotate_pdf", req);
  const wrong = preview.previewDigest === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32);
  const stale = await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: wrong }, "preview_stale");
  assert.equal(stale.data.currentDigest, preview.previewDigest);
  assert.equal(stale.data.wouldChange, true);
  assertNoLeak(stale, ["old comment", "updated"], "stale");
  noMutations(store);
  // Correct digest executes.
  const exec = await okCall(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest });
  assert.equal(exec.changed, true);
});

test("execute preview_stale when target state changed between preview and execute", async () => {
  const cases = [
    ["comment changed", { comment: "changed elsewhere" }],
    ["color changed", { color: "#010203" }],
    ["text changed", { text: "Different quote" }],
    ["position changed same page", { position: '{"pageIndex":2,"rects":[[7,7,7,7]]}' }],
    ["pageLabel changed", { pageLabel: "99" }],
    ["sortIndex changed", { sortIndex: "00001|000009|00001" }],
    ["trashed annotation", { deleted: true }],
    ["became external", { isExternal: true }],
    ["became read only", { editable: false }],
  ];
  for (const [label, change] of cases) {
    const { store, ann, att } = defaultFixture();
    const req = { action: "update", annotationKey: ann.key, comment: "new comment" };
    const preview = await okCall(store, "annotate_pdf", req);
    store.patch(ann.id, change);
    const stale = await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest }, "preview_stale");
    const unresolved = ["trashed annotation", "became external", "became read only"].includes(label);
    if (unresolved) {
      assert.equal(stale.data.currentDigest, null, label);
      assert.equal(typeof stale.data.causeCode, "string", label);
    } else {
      assert.match(String(stale.data.currentDigest || ""), HEX32, label);
      assert.equal(stale.data.causeCode, undefined, label);
    }
    assert.equal(stale.data.wouldChange, true, label);
    noMutations(store, label);
    assert.ok(att);
  }
  // Attachment trashed between preview and execute.
  {
    const { store, ann, att } = defaultFixture();
    const req = { action: "update", annotationKey: ann.key, comment: "new comment" };
    const preview = await okCall(store, "annotate_pdf", req);
    store.patch(att.id, { deleted: true });
    const stale = await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest }, "preview_stale");
    assert.equal(stale.data.causeCode, "attachment_in_trash");
    noMutations(store);
  }
  // Locator target text changed -> preview_stale with cause.
  {
    const { store, ann, att } = defaultFixture();
    const req = { action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2, text: "Exact quote one", comment: "x" };
    const preview = await okCall(store, "annotate_pdf", req);
    store.patch(ann.id, { text: "Changed quote" });
    const stale = await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest }, "preview_stale");
    assert.equal(stale.data.causeCode, "target_not_found");
    noMutations(store);
  }
  // Locator becomes ambiguous -> preview_stale.
  {
    const { store, att } = defaultFixture();
    const req = { action: "update", attachmentKey: att.key, type: "highlight", pageIndex: 2, text: "Exact quote one", comment: "x" };
    const preview = await okCall(store, "annotate_pdf", req);
    store.addAnnotation("ANN00020", att.id, { id: 720, sortIndex: "00001|000001|00020" });
    const stale = await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest }, "preview_stale");
    assert.equal(stale.data.causeCode, "ambiguous_target");
    noMutations(store);
  }
});

test("execute updates comment, color, both and clears comment with one saveTx and fresh readback", async () => {
  // comment only
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "new text" });
    const exec = await okCall(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "new text",
      execute: true, expectedDigest: preview.previewDigest,
    });
    assert.equal(exec.success, true);
    assert.equal(exec.executed, true);
    assert.equal(exec.changed, true);
    assert.equal(exec.wouldChange, true);
    assert.equal(exec.verified, true);
    assert.equal(exec.readback, true);
    assert.deepEqual(exec.recovery, { attempted: false, recovered: false });
    assert.equal(exec.before.commentLength, "old comment".length);
    assert.equal(exec.after.commentLength, "new text".length);
    assert.equal(exec.after.color, "#ffd400");
    assert.equal(exec.before.color, "#ffd400");
    assert.equal(store.calls.saveTx, 1);
    assert.deepEqual(store.calls.setterFields, ["annotationComment"]);
    assert.equal(store.records.get(ann.id).comment, "new text");
    assert.equal(store.records.get(ann.id).color, "#ffd400");
    assert.equal(store.calls.unload, 1);
    assert.equal(store.calls.register, 1);
    assertNoLeak(exec, ["new text", "old comment", "Exact quote one"], "exec");
  }
  // color only
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, color: "#00ff00" });
    const exec = await okCall(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, color: "#00ff00",
      execute: true, expectedDigest: preview.previewDigest,
    });
    assert.equal(exec.changed, true);
    assert.equal(store.calls.saveTx, 1);
    assert.deepEqual(store.calls.setterFields, ["annotationColor"]);
    assert.equal(store.records.get(ann.id).comment, "old comment");
    assert.equal(store.records.get(ann.id).color, "#00ff00");
  }
  // both atomically
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "both", color: "#123456" });
    const exec = await okCall(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "both", color: "#123456",
      execute: true, expectedDigest: preview.previewDigest,
    });
    assert.equal(exec.changed, true);
    assert.equal(store.calls.saveTx, 1);
    assert.deepEqual(store.calls.setterFields, ["annotationComment", "annotationColor"]);
    assert.equal(store.records.get(ann.id).comment, "both");
    assert.equal(store.records.get(ann.id).color, "#123456");
  }
  // clear comment: empty string -> native null, read back equals ""
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "" });
    assert.equal(preview.after.commentLength, 0);
    assert.match(preview.after.commentDigest, HEX32);
    assert.equal(preview.before.commentLength, "old comment".length);
    const exec = await okCall(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "",
      execute: true, expectedDigest: preview.previewDigest,
    });
    assert.equal(exec.changed, true);
    assert.equal(exec.after.commentLength, 0);
    assert.equal(store.records.get(ann.id).comment, null);
    assert.equal(store.calls.saveTx, 1);
  }
  // note annotation update works
  {
    const { store, att } = defaultFixture();
    store.records.get(att.id).annotationIds = [];
    const note = store.addAnnotation("NOTE0001", att.id, {
      id: 780, type: "note", text: null, comment: "note old", pageLabel: "3", position: '{"pageIndex":0}',
    });
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: note.key, comment: "note new", color: "#000000" });
    const exec = await okCall(store, "annotate_pdf", {
      action: "update", annotationKey: note.key, comment: "note new", color: "#000000",
      execute: true, expectedDigest: preview.previewDigest,
    });
    assert.equal(exec.changed, true);
    assert.equal(store.records.get(note.id).comment, "note new");
    assert.equal(store.records.get(note.id).text, null);
    assert.equal(store.calls.saveTx, 1);
  }
});

test("execute retry is idempotent: old digest preview_stale, new preview no-op with zero setters", async () => {
  const { store, ann } = defaultFixture();
  const req = { action: "update", annotationKey: ann.key, comment: "changed" };
  const preview = await okCall(store, "annotate_pdf", req);
  const exec = await okCall(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest });
  assert.equal(exec.changed, true);
  assert.equal(store.calls.saveTx, 1);
  const setterBefore = store.calls.setterCalls;
  const stale = await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest }, "preview_stale");
  assert.equal(stale.data.currentDigest !== null, true);
  assert.equal(store.calls.saveTx, 1);
  assert.equal(store.calls.setterCalls, setterBefore);
  const preview2 = await okCall(store, "annotate_pdf", req);
  assert.equal(preview2.wouldChange, false);
  const exec2 = await okCall(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview2.previewDigest });
  assert.equal(exec2.changed, false);
  assert.equal(exec2.verified, true);
  assert.equal(exec2.readback, true);
  assert.equal(store.calls.saveTx, 1);
  assert.equal(store.calls.setterCalls, setterBefore);
});

test("save failure compensates old comment/color: write_failed recovered and recovery_failed unrecovered", async () => {
  // First save throws, compensation succeeds.
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "new", color: "#123456" });
    store.failNextSaves = 1;
    const r = await rpcCode(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "new", color: "#123456",
      execute: true, expectedDigest: preview.previewDigest,
    }, "write_failed");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
    assert.equal(r.data.changed, false);
    assert.equal(r.data.verified, false);
    assert.equal(r.data.readback, false);
    assert.equal(store.calls.saveTx, 2);
    assert.equal(store.records.get(ann.id).comment, "old comment");
    assert.equal(store.records.get(ann.id).color, "#ffd400");
    assertNoLeak(r, ["NATIVE_SECRET_SAVE_TEXT", "new", "old comment"], "write_failed");
    assert.equal(store.logs.some((l) => l.includes("NATIVE_SECRET")), false);
  }
  // Both first save and compensation save throw.
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "new" });
    store.failNextSaves = 2;
    const r = await rpcCode(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "new",
      execute: true, expectedDigest: preview.previewDigest,
    }, "recovery_failed");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
    assert.equal(store.calls.saveTx, 2);
    assertNoLeak(r, ["NATIVE_SECRET_SAVE_TEXT", "new", "old comment"], "recovery_failed");
  }
});

test("post-save readback mismatch triggers native restore: readback_mismatch recovered and recovery_failed", async () => {
  // Native rewrites comment after first save; compensation restores old values.
  {
    const { store, ann } = defaultFixture();
    const reqComment = "M09REQ_COMMENT_881";
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: reqComment });
    store.rewriteOnSave = (rec) => { rec.comment = "M09REWRITE_TEXT_882"; };
    const r = await rpcCode(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: reqComment,
      execute: true, expectedDigest: preview.previewDigest,
    }, "readback_mismatch");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
    assert.equal(r.data.readback, false);
    assert.equal(store.calls.saveTx, 2);
    assert.equal(store.records.get(ann.id).comment, "old comment");
    assert.equal(store.records.get(ann.id).color, "#ffd400");
    assertNoLeak(r, [reqComment, "M09REWRITE_TEXT_882", "old comment"], "readback_mismatch");
  }
  // Rewrite plus compensation failure -> recovery_failed.
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "M09REQ_COMMENT_883" });
    store.rewriteOnSave = (rec, s) => { rec.comment = "M09REWRITE_TEXT_884"; s.failNextSaves = 1; };
    const r = await rpcCode(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "M09REQ_COMMENT_883",
      execute: true, expectedDigest: preview.previewDigest,
    }, "recovery_failed");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
    assert.equal(store.calls.saveTx, 2);
  }
  // Native changes immutable position/text etc; compensation only restores comment/color so recovery cannot verify.
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "M09REQ_COMMENT_885" });
    store.rewriteOnSave = (rec) => { rec.position = '{"pageIndex":9}'; };
    const r = await rpcCode(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "M09REQ_COMMENT_885",
      execute: true, expectedDigest: preview.previewDigest,
    }, "recovery_failed");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
    assert.equal(store.calls.saveTx, 2);
  }
  // Fresh read-back returns null after save -> mismatch -> compensation restores on fresh object.
  {
    const { store, ann } = defaultFixture();
    const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "M09REQ_COMMENT_886" });
    let firstFresh = true;
    const origGet = store.Zotero.Items.getAsync;
    store.Zotero.Items.getAsync = async (id, opts) => {
      if (opts && opts.noCache && firstFresh) { firstFresh = false; return null; }
      return origGet.call(store.Zotero.Items, id, opts);
    };
    const r = await rpcCode(store, "annotate_pdf", {
      action: "update", annotationKey: ann.key, comment: "M09REQ_COMMENT_886",
      execute: true, expectedDigest: preview.previewDigest,
    }, "readback_mismatch");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
    assert.equal(store.records.get(ann.id).comment, "old comment");
    store.Zotero.Items.getAsync = origGet;
  }
});

test("native API missing or setter unavailable fails closed before mutation with safe errors", async () => {
  const { store, ann } = defaultFixture();
  const req = { action: "update", annotationKey: ann.key, comment: "new" };
  const preview = await okCall(store, "annotate_pdf", req);
  // Missing unload/registerObject at common API check.
  const savedUnload = store.Zotero.Items.unload;
  store.Zotero.Items.unload = undefined;
  await rpcCode(store, "annotate_pdf", req, "native_api_unavailable");
  store.Zotero.Items.unload = savedUnload;
  const savedReg = store.Zotero.Items.registerObject;
  store.Zotero.Items.registerObject = undefined;
  await rpcCode(store, "annotate_pdf", req, "native_api_unavailable");
  store.Zotero.Items.registerObject = savedReg;
  const savedLoad = store.Zotero.Item.prototype.loadAllData;
  store.Zotero.Item.prototype.loadAllData = undefined;
  await rpcCode(store, "annotate_pdf", req, "native_api_unavailable");
  store.Zotero.Item.prototype.loadAllData = savedLoad;
  // Missing saveTx on the loaded annotation.
  store.patch(ann.id, { missingSaveTx: true });
  await rpcCode(store, "annotate_pdf", { ...req, execute: true, expectedDigest: preview.previewDigest }, "native_api_unavailable");
  noMutations(store);
  store.patch(ann.id, { missingSaveTx: false, missingEditability: true });
  await rpcCode(store, "annotate_pdf", req, "native_api_unavailable");
  store.patch(ann.id, { missingEditability: false, editable: "throw" });
  await rpcCode(store, "annotate_pdf", req, "native_api_shape_unexpected");
  assert.equal(store.logs.some((l) => l.includes("NATIVE_SECRET")), false);
});

// ---------------------------------------------------------------------------
// reader_open
// ---------------------------------------------------------------------------
test("reader_open opens default attachment with exact native call shape and reports nativeResult honestly", async () => {
  for (const [mode, expected] of [
    ["reader", "reader"], ["undefined", "existingTabSelected"],
    ["null", "unknown"], ["number", "unknown"], ["string", "unknown"], ["function", "unknown"],
  ]) {
    const { store, att } = defaultFixture({ readerMode: mode });
    const r = await okCall(store, "reader_open", { attachmentKey: att.key });
    assert.equal(r.success, true);
    assert.equal(r.executed, true);
    assert.equal(r.mode, "executed");
    assert.equal(r.action, "open");
    assert.equal(r.libraryID, 1);
    assert.equal(r.attachmentKey, att.key);
    assert.equal(r.attachmentId, att.id);
    assert.equal(r.annotationKey, null);
    assert.equal(r.annotationId, null);
    assert.equal(r.nativeResult, expected, mode);
    assert.deepEqual(r.location, { kind: "default", pageIndex: null, pageLabel: null, annotationKey: null });
    assert.equal(store.calls.readerOpen, 1);
    assert.equal(store.readerArgs.length, 1, "default location passes only itemID");
    assert.equal(store.readerArgs[0], att.id);
    assertNoLeak(r, ["SECRET_TITLE_SENTINEL", "SECRET_PATH_SENTINEL", "Exact quote one", "old comment"], "reader default");
    noMutations(store);
    assert.equal(store.calls.prefSets, 0);
  }
});

test("reader_open passes exact pageIndex and pageLabel locations (0-based index vs printed label)", async () => {
  const { store, att } = defaultFixture();
  const pIndex = await okCall(store, "reader_open", { attachmentKey: att.key, pageIndex: 0 });
  assert.equal(pIndex.location.kind, "pageIndex");
  assert.equal(pIndex.location.pageIndex, 0);
  assert.equal(pIndex.location.pageLabel, null);
  assert.equal(pIndex.location.annotationKey, null);
  assert.equal(store.readerArgs.length, 2);
  assert.equal(store.readerArgs[0], att.id);
  assert.deepEqual(store.readerArgs[1], { pageIndex: 0 });
  assert.deepEqual(Object.keys(store.readerArgs[1]), ["pageIndex"]);

  const pLabel = await okCall(store, "reader_open", { attachmentKey: att.key, pageLabel: "46" });
  assert.equal(pLabel.location.kind, "pageLabel");
  assert.equal(pLabel.location.pageLabel, "46");
  assert.equal(pLabel.location.pageIndex, null);
  assert.equal(pLabel.location.annotationKey, null);
  assert.equal(store.readerArgs.length, 2);
  assert.deepEqual(store.readerArgs[1], { pageLabel: "46" });
  assert.deepEqual(Object.keys(store.readerArgs[1]), ["pageLabel"]);

  const pMax = await okCall(store, "reader_open", { attachmentKey: att.key, pageIndex: 1000000 });
  assert.equal(pMax.location.pageIndex, 1000000);
  noMutations(store);
  assert.equal(store.calls.prefSets, 0);
});

test("reader_open opens by annotationKey for all six annotation types including external, and rejects read-only target states", async () => {
  const { store, att } = defaultFixture();
  store.records.get(att.id).annotationIds = [];
  for (const [i, type] of ["highlight", "underline", "note", "text", "image", "ink"].entries()) {
    const rec = store.addAnnotation("RANN000" + (i + 1), att.id, {
      id: 800 + i, type, text: type === "highlight" || type === "underline" ? "q" : null,
      isExternal: i === 5, position: '{"pageIndex":1}',
    });
    const r = await okCall(store, "reader_open", { annotationKey: rec.key });
    assert.equal(r.annotationKey, rec.key);
    assert.equal(r.annotationId, rec.id);
    assert.equal(r.attachmentKey, att.key);
    assert.equal(r.attachmentId, att.id);
    assert.deepEqual(r.location, { kind: "annotation", pageIndex: null, pageLabel: null, annotationKey: rec.key });
    assert.equal(store.readerArgs.length, 2);
    assert.equal(store.readerArgs[0], att.id);
    assert.deepEqual(store.readerArgs[1], { annotationID: rec.key });
    assert.deepEqual(Object.keys(store.readerArgs[1]), ["annotationID"]);
    assertNoLeak(r, ["SECRET_TITLE_SENTINEL", "SECRET_PATH_SENTINEL"], "reader annotation " + type);
  }
  // Errors by annotationKey.
  await rpcCode(store, "reader_open", { annotationKey: "NOPE0001" }, "annotation_not_found");
  const item = store.addItem("ITEM0001", { id: 500 });
  await rpcCode(store, "reader_open", { annotationKey: item.key }, "not_an_annotation");
  const ann = store.addAnnotation("RANN0010", att.id, { id: 810 });
  store.patch(ann.id, { deleted: true });
  await rpcCode(store, "reader_open", { annotationKey: ann.key }, "annotation_in_trash");
  store.patch(ann.id, { deleted: false });
  // Parent attachment validation for annotation target.
  store.patch(att.id, { isPdf: false });
  await rpcCode(store, "reader_open", { annotationKey: ann.key }, "not_a_pdf_attachment");
  store.patch(att.id, { isPdf: true, deleted: true });
  await rpcCode(store, "reader_open", { annotationKey: ann.key }, "attachment_in_trash");
  store.patch(att.id, { deleted: false });
  store.patch(item.id, { deleted: true });
  await rpcCode(store, "reader_open", { annotationKey: ann.key }, "attachment_in_trash");
  store.patch(item.id, { deleted: false });
  store.patch(ann.id, { parentItemID: 999999 });
  await rpcCode(store, "reader_open", { annotationKey: ann.key }, "attachment_not_found");
  store.patch(ann.id, { parentItemID: item.id });
  await rpcCode(store, "reader_open", { annotationKey: ann.key }, "not_a_pdf_attachment");
  assert.equal(store.calls.readerOpen, 6);
  noMutations(store);
});

test("reader_open strict validation and library rules (read-only libraries allowed, no editable requirement)", async () => {
  const { store, att } = defaultFixture();
  const base = { attachmentKey: att.key };
  const bad = [
    {}, { attachmentKey: att.key, annotationKey: "ANN00001" },
    { annotationKey: "ANN00001", pageIndex: 1 }, { annotationKey: "ANN00001", pageLabel: "1" },
    { attachmentKey: att.key, pageIndex: 1, pageLabel: "1" },
    { attachmentKey: "" }, { attachmentKey: " " + att.key },
    { attachmentKey: att.key, pageIndex: -1 }, { attachmentKey: att.key, pageIndex: 1000001 },
    { attachmentKey: att.key, pageIndex: 1.5 }, { attachmentKey: att.key, pageIndex: "1" },
    { attachmentKey: att.key, pageLabel: "" }, { attachmentKey: att.key, pageLabel: "x".repeat(65) },
    { attachmentKey: att.key, pageLabel: " 46 " }, { attachmentKey: att.key, pageLabel: "4\u00016" },
    { attachmentKey: att.key, pageLabel: 4 }, { attachmentKey: att.key, execute: true },
    { attachmentKey: att.key, expectedDigest: "a".repeat(32) }, { attachmentKey: att.key, preview: true },
    { attachmentKey: att.key, extra: 1 }, { attachmentKey: att.key, libraryID: 0 },
    { attachmentKey: att.key, libraryID: "1" }, { attachmentKey: att.key, libraryRef: "group/0" },
    { attachmentKey: att.key, libraryRef: "team" }, null, [], "x", 5,
  ];
  for (const args of bad) await rpcCode(store, "reader_open", args, "invalid_request");
  await rpcCode(store, "reader_open", { ...base, libraryID: 99 }, "unknown_library");
  await rpcCode(store, "reader_open", { ...base, libraryRef: "group/99" }, "unknown_library");
  await rpcCode(store, "reader_open", { ...base, libraryID: 2, libraryRef: "user" }, "conflicting_library");
  assert.equal(store.calls.readerOpen, 0);
  // Read-only group library (editable false) and a library with unknown permission flag still open.
  const ro = setup();
  const gItem = ro.addItem("GITEM001", { id: 500, libraryID: 3 });
  const gAtt = ro.addAttachment("GPDF0001", { id: 600, libraryID: 3, parentItemID: gItem.id });
  const r = await okCall(ro, "reader_open", { attachmentKey: gAtt.key, libraryRef: "group/33" });
  assert.equal(r.libraryID, 3);
  assert.equal(ro.calls.readerOpen, 1);
  const missingFlag = setup();
  delete missingFlag.libraries.get(1).editable;
  const mfItem = missingFlag.addItem("ITEM0001", { id: 500 });
  const mfAtt = missingFlag.addAttachment("PDFATT01", { id: 600, parentItemID: mfItem.id });
  await okCall(missingFlag, "reader_open", { attachmentKey: mfAtt.key });
  assert.equal(missingFlag.calls.readerOpen, 1);
});

test("reader_open attachment target errors and unavailable/failing Reader API are safe", async () => {
  const { store, att, item } = defaultFixture();
  const item2 = store.addItem("ITEM0002", { id: 505 });
  const html = store.addAttachment("HTMLATT1", { id: 601, parentItemID: item2.id, isPdf: false });
  await rpcCode(store, "reader_open", { attachmentKey: "NOPDF001" }, "attachment_not_found");
  await rpcCode(store, "reader_open", { attachmentKey: item2.key }, "not_an_attachment");
  await rpcCode(store, "reader_open", { attachmentKey: html.key }, "not_a_pdf_attachment");
  store.patch(att.id, { deleted: true });
  await rpcCode(store, "reader_open", { attachmentKey: att.key }, "attachment_in_trash");
  store.patch(att.id, { deleted: false });
  store.patch(item.id, { deleted: true });
  await rpcCode(store, "reader_open", { attachmentKey: att.key }, "attachment_in_trash");
  store.patch(item.id, { deleted: false });
  store.lookupOverride = () => store.objectFor(item.id);
  await rpcCode(store, "reader_open", { attachmentKey: att.key }, "identity_mismatch");
  store.lookupOverride = null;
  store.patch(att.id, { missingGetAnnotations: true }); // irrelevant for reader
  store.patch(att.id, { missingGetAnnotations: false });
  assert.equal(store.calls.readerOpen, 0);

  // Reader API missing / non-function.
  for (const opts of [{ noReader: true }, { readerOpenMissing: true }, { readerOpenNotFunction: true }]) {
    const s = defaultFixture(opts).store;
    const r = await rpcCode(s, "reader_open", { attachmentKey: "PDFATT01" }, "reader_api_unavailable");
    assertNoLeak(r, ["SECRET_TITLE_SENTINEL", "SECRET_PATH_SENTINEL"], "reader api");
  }
  // open throws: safe code and no native error text.
  {
    const s = defaultFixture({ readerMode: "throw" }).store;
    const r = await rpcCode(s, "reader_open", { attachmentKey: "PDFATT01" }, "reader_open_failed");
    assertNoLeak(r, ["NATIVE_SECRET_READER_TEXT", "SECRET_TITLE_SENTINEL"], "reader throw");
    assert.equal(s.logs.some((l) => l.includes("NATIVE_SECRET")), false);
    assert.equal(s.calls.setterCalls, 0);
    assert.equal(s.calls.saveTx, 0);
    assert.equal(s.calls.prefSets, 0);
  }
  // Loading API failures for reader target.
  {
    const s = defaultFixture().store;
    s.patch(600, { loadFail: true });
    await rpcCode(s, "reader_open", { attachmentKey: "PDFATT01" }, "native_api_shape_unexpected");
    s.patch(600, { loadFail: false, omitLoadAllData: true });
    await rpcCode(s, "reader_open", { attachmentKey: "PDFATT01" }, "native_api_unavailable");
    assert.equal(s.calls.readerOpen, 0);
  }
});

test("logs contain only tool, action/mode and stable codes; no keys, comments, quotes or native errors", async () => {
  const { store, ann } = defaultFixture();
  const secret = "M09LOG_SECRET_SENTINEL_77";
  store.patch(ann.id, { comment: secret, text: secret + "_TEXT" });
  await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: secret + "_NEW" });
  const preview = await okCall(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: secret + "_NEW" });
  await okCall(store, "annotate_pdf", {
    action: "update", annotationKey: ann.key, comment: secret + "_NEW",
    execute: true, expectedDigest: preview.previewDigest,
  });
  await okCall(store, "reader_open", { annotationKey: ann.key });
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: ann.key, comment: "bad\u0001" }, "invalid_content");
  await rpcCode(store, "annotate_pdf", { action: "update", annotationKey: "M09ABSENTKEY", comment: "x" }, "annotation_not_found");
  await rpcCode(store, "reader_open", { annotationKey: "M09ABSENTKEY" }, "annotation_not_found");
  assert.ok(store.logs.length > 0);
  for (const line of store.logs) {
    for (const s of [secret, secret + "_NEW", secret + "_TEXT", "ANN00001", "PDFATT01", "M09ABSENTKEY", "NATIVE_SECRET"]) {
      assert.equal(line.includes(s), false, "log leaked " + s + ": " + line);
    }
  }
  assert.equal(store.logs.some((l) => l.includes("annotate_pdf update preview verified")), true);
  assert.equal(store.logs.some((l) => l.includes("annotate_pdf update executed verified")), true);
  assert.equal(store.logs.some((l) => l.includes("reader_open open executed verified")), true);
  assert.equal(store.logs.some((l) => l.includes("annotate_pdf rejected: invalid_content")), true);
  assert.equal(store.logs.some((l) => l.includes("reader_open rejected: annotation_not_found")), true);
});
