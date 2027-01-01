// Synthetic tests for search_library.duplicateDetection (M10). Runs entirely
// on in-memory mock Zotero objects; no live Zotero, profile, database, file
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
let dupeModulePromise;
function loadDupeModule() {
  dupeModulePromise ??= bundle("duplicateDetection.ts");
  return dupeModulePromise;
}

// ---------------------------------------------------------------------------
// Faithful in-memory native mock for duplicate detection
// ---------------------------------------------------------------------------
const ITEM_TYPES = {
  1: "journalArticle",
  2: "conferencePaper",
  3: "book",
  4: "manuscript",
  5: "report",
  6: "attachment",
  7: "note",
  8: "annotation",
  9: "book",
};
const FIELDS = {
  title: 1, date: 2, abstractNote: 3, language: 4, shortTitle: 5, extra: 6,
  DOI: 7, ISBN: 8, ISSN: 9, PMID: 10,
};
const VALID_FIELDS = {
  journalArticle: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISSN", "PMID"],
  conferencePaper: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISSN"],
  book: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "ISBN"],
  manuscript: ["title", "date", "abstractNote", "language", "shortTitle", "extra"],
  report: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISSN", "PMID"],
};
const TYPE_ID_BY_NAME = Object.fromEntries(Object.entries(ITEM_TYPES).map(([k, v]) => [v, Number(k)]));
const ALLOWLIST = ["title", "date", "abstractNote", "language", "shortTitle", "extra"];

function textDigest(value) {
  // Independent reference digest for assertions: deterministic cyrb128.
  const input = String(value);
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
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
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
}
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}
function refGroupId(keys, signals) {
  return textDigest(JSON.stringify(sortKeys({ candidates: keys, signals })));
}

function setup(options = {}) {
  const logs = [];
  const store = {
    logs,
    libraries: new Map([
      [1, { libraryID: 1, editable: true, hasTrash: true }],
      [2, { libraryID: 2, editable: options.editable2 !== undefined ? options.editable2 : false, hasTrash: true }],
      [3, { libraryID: 3, editable: true, hasTrash: true }],
    ]),
    groupMap: new Map([[77, 2], [33, 3]]),
    records: new Map(),
    keyToId: new Map(),
    cache: new Map(),
    nextId: options.nextId || 100,
    calls: { getAll: 0, loadAllData: 0, getField: 0, getNotes: 0, getAttachments: 0, saveTx: 0, setterCalls: 0 },
    fieldReads: [],
    getAllFails: options.getAllFails === true,
    getAllShape: options.getAllShape,
    itemsApiOverride: options.itemsApiOverride,
    lookupLibraryForGroup: null,
  };
  const pref = { value: options.pref !== undefined ? options.pref : false };

  class MockItem {
    constructor(rec) {
      this._store = store;
      this._recId = rec.id;
      this.id = rec.id;
      this.key = rec.key;
      this.libraryID = rec.libraryID;
      this.itemTypeID = rec.itemTypeID;
      this._loaded = false;
      this._loadFail = rec.loadFail === true;
      if (rec.omitLoadAllData) this.loadAllData = undefined;
      if (rec.missingGetField) this.getField = undefined;
    }
    _require() {
      if (!this._loaded) throw new Error("NATIVE_SECRET_UNLOADED_41");
    }
    get deleted() {
      const rec = store.records.get(this._recId);
      return rec.deleted === true;
    }
    get dateAdded() {
      const rec = store.records.get(this._recId);
      return rec.dateAdded !== undefined ? rec.dateAdded : null;
    }
    get itemType() {
      const rec = store.records.get(this._recId);
      return rec.itemType;
    }
    isRegularItem() {
      const rec = store.records.get(this._recId);
      return rec.isRegular !== false && rec.kind === "item";
    }
    isAttachment() { return store.records.get(this._recId).kind === "attachment"; }
    isNote() { return store.records.get(this._recId).kind === "note"; }
    isAnnotation() { return store.records.get(this._recId).kind === "annotation"; }
    async loadAllData() {
      store.calls.loadAllData++;
      if (this._loadFail) throw new Error("NATIVE_SECRET_LOAD_17");
      this._loaded = true;
    }
    getField(field, ...rest) {
      this._require();
      const rec = store.records.get(this._recId);
      store.calls.getField++;
      store.fieldReads.push({ id: rec.id, field, rest });
      if (rec.fieldThrows && rec.fieldThrows.includes(field)) {
        throw new Error("NATIVE_SECRET_FIELD_29");
      }
      if (typeof rec.getFieldOverride === "function") {
        return rec.getFieldOverride(field);
      }
      return rec.fields && Object.prototype.hasOwnProperty.call(rec.fields, field)
        ? rec.fields[field]
        : "";
    }
    getCreators() {
      this._require();
      const rec = store.records.get(this._recId);
      if (rec.creatorsThrow) throw new Error("NATIVE_SECRET_CREATORS_55");
      return Array.isArray(rec.creators) ? rec.creators.map((c) => ({ ...c })) : [];
    }
    getNotes(includeTrashed) {
      this._require();
      store.calls.getNotes++;
      const rec = store.records.get(this._recId);
      return [...store.records.values()]
        .filter((r) => r.kind === "note" && r.parentItemID === rec.id && (includeTrashed || !r.deleted))
        .map((r) => r.id);
    }
    getAttachments(includeTrashed) {
      this._require();
      store.calls.getAttachments++;
      const rec = store.records.get(this._recId);
      return [...store.records.values()]
        .filter((r) => r.kind === "attachment" && r.parentItemID === rec.id && (includeTrashed || !r.deleted))
        .map((r) => r.id);
    }
    getCollections(includeTrashed) {
      this._require();
      const rec = store.records.get(this._recId);
      return (rec.collectionIds || []).filter((cid) => includeTrashed || !store.collections.get(cid)?.deleted);
    }
    getTags() {
      this._require();
      const rec = store.records.get(this._recId);
      return (rec.tags || []).map((t) => ({ ...t }));
    }
    getRelations() {
      this._require();
      const rec = store.records.get(this._recId);
      return (rec.relations || []).map((r) => ({ ...r }));
    }
  }

  store.collections = new Map();
  store.addCollection = (id, overrides = {}) => {
    const rec = { id, key: overrides.key || "COL" + id, libraryID: 1, deleted: false, ...overrides };
    store.collections.set(id, rec);
    return rec;
  };

  store.addItem = (key, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextId++;
    const itemType = overrides.itemType || "journalArticle";
    const rec = {
      kind: "item",
      id, key,
      libraryID: overrides.libraryID ?? 1,
      itemType,
      itemTypeID: overrides.itemTypeID ?? TYPE_ID_BY_NAME[itemType] ?? 1,
      deleted: overrides.deleted === true,
      fields: { ...(overrides.fields || {}) },
      creators: overrides.creators !== undefined ? overrides.creators : [],
      collectionIds: overrides.collectionIds || [],
      tags: overrides.tags || [],
      relations: overrides.relations || [],
      dateAdded: overrides.dateAdded !== undefined ? overrides.dateAdded : "2024-01-01T00:00:00Z",
      fieldThrows: overrides.fieldThrows || null,
      getFieldOverride: overrides.getFieldOverride || null,
      loadFail: overrides.loadFail === true,
      omitLoadAllData: overrides.omitLoadAllData === true,
      creatorsThrow: overrides.creatorsThrow === true,
      missingGetField: overrides.missingGetField === true,
      isRegular: overrides.isRegular,
    };
    store.records.set(id, rec);
    if (!store.keyToId.has(rec.libraryID + ":" + key)) {
      store.keyToId.set(rec.libraryID + ":" + key, id);
    }
    return rec;
  };
  store.addNote = (key, parentId, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextId++;
    const rec = { kind: "note", id, key, libraryID: overrides.libraryID ?? 1, parentItemID: overrides.parentItemID !== undefined ? overrides.parentItemID : parentId, deleted: overrides.deleted === true, isRegular: false };
    store.records.set(id, rec);
    return rec;
  };
  store.addAttachment = (key, parentId, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextId++;
    const rec = { kind: "attachment", id, key, libraryID: overrides.libraryID ?? 1, parentItemID: overrides.parentItemID !== undefined ? overrides.parentItemID : parentId, deleted: overrides.deleted === true, isRegular: false };
    store.records.set(id, rec);
    return rec;
  };

  store.objectFor = (id) => {
    if (store.cache.has(id)) return store.cache.get(id);
    const rec = store.records.get(id);
    if (!rec) return null;
    const obj = new MockItem(rec);
    store.cache.set(id, obj);
    return obj;
  };

  const Items = {
    async getAll(libraryID, onlyTopLevel, includeDeleted, asIDs) {
      store.calls.getAll++;
      if (store.getAllFails) throw new Error("NATIVE_SECRET_GETALL_88");
      if (store.getAllShape !== undefined) return store.getAllShape;
      const rows = [...store.records.values()]
        .filter((r) => r.libraryID === libraryID)
        .filter((r) => includeDeleted || r.deleted !== true)
        .sort((a, b) => a.id - b.id);
      return asIDs ? rows.map((r) => r.id) : rows.map((r) => store.objectFor(r.id));
    },
  };
  if (store.itemsApiOverride !== "noGetAll") {
    // replace per test when needed
  }
  store.Items = Items;

  const Zotero = {
    Prefs: { get(key, fallback) { return key === PREF_KEY ? pref.value : fallback; } },
    Libraries: {
      userLibraryID: 1,
      get(id) {
        if (store.librariesMissing) throw new Error("NATIVE_SECRET_LIB_72");
        return store.libraries.get(id);
      },
    },
    Groups: {
      getLibraryIDFromGroupID(groupID) {
        if (store.groupsMissing) throw new Error("NATIVE_SECRET_GROUP_72");
        return store.groupMap.get(groupID) ?? null;
      },
    },
    Items,
    ItemTypes: {
      getName(id) { return ITEM_TYPES[id] ?? null; },
      getID(name) { return TYPE_ID_BY_NAME[name] ?? false; },
    },
    ItemFields: {
      getID(name) { return FIELDS[name] ?? false; },
      isValidForType(fieldID, itemTypeID) {
        const typeName = ITEM_TYPES[itemTypeID];
        const fieldName = Object.keys(FIELDS).find((k) => FIELDS[k] === fieldID);
        return !!typeName && !!fieldName && (VALID_FIELDS[typeName] || []).includes(fieldName);
      },
    },
  };
  store.Zotero = Zotero;
  store.pref = pref;
  store.rpcSeq = 0;
  store.server = new StreamableMCPServer();
  store.rpc = async (method, params = {}) => {
    const id = ++store.rpcSeq;
    return store.server.processRequest({ jsonrpc: "2.0", id, method, params });
  };
  store.call = async (name, args) => {
    const body = await store.rpc("tools/call", { name, arguments: args });
    if (body.error) {
      return { channel: "rpc", code: body.error.code, message: body.error.message, data: body.error.data, body };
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

function addFixture(store, key, overrides = {}) {
  return store.addItem(key, {
    fields: {
      title: "Synthetic Title " + key,
      date: "2020",
      ...(overrides.fields || {}),
    },
    creators: overrides.creators !== undefined ? overrides.creators : [{ firstName: "Ada", lastName: "Lovelace", creatorType: "author" }],
    ...overrides,
    fields: {
      title: "Synthetic Title " + key,
      date: "2020",
      ...(overrides.fields || {}),
    },
  });
}

async function okDupe(store, args) {
  const r = await store.call("search_library", args);
  assert.equal(r.channel, "ok", `${JSON.stringify(args)} -> ${r.message} ${JSON.stringify(r.data)}`);
  return r.data;
}
async function rpcCode(store, args, code) {
  const r = await store.call("search_library", args);
  assert.equal(r.channel, "rpc", `${JSON.stringify(args)} expected rpc ${code}, got ${JSON.stringify(r.data)}`);
  assert.equal(r.code, -32603);
  assert.equal(r.data?.code, code, `expected ${code}, got ${JSON.stringify(r.data)}`);
  assert.ok(
    r.message.startsWith(`Error executing search_library: ${code}: `),
    "message template: " + r.message,
  );
  return r;
}
function noInputEcho(r, sentinels) {
  const text = JSON.stringify({ message: r.message, data: r.data });
  for (const s of sentinels) assert.equal(text.includes(s), false, "echoed input sentinel " + s);
}
function noMutations(store, label = "") {
  assert.equal(store.calls.saveTx, 0, label + " saveTx");
  assert.equal(store.calls.setterCalls, 0, label + " setter");
}

// ---------------------------------------------------------------------------
// Registry, schema, strict validation
// ---------------------------------------------------------------------------
test("M10 duplicateDetection: registry/schema/Ajv keeps 30 read order (old reads + 2.3 reads) and adds optional strict duplicateDetection", async () => {
  assert.deepEqual(Object.keys(toolAccess.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(READ_TOOLS[19], "library_cite");
  assert.equal(READ_TOOLS[21], "operation_log");
  assert.equal(READ_TOOLS[22], "review_coverage");
  assert.match(toolAccess.TOOL_ACCESS.library_delete, /write/);
  assert.equal(toolAccess.TOOL_ACCESS.library_cite, "read");
  const store = setup({ pref: false });
  const res = await store.rpc("tools/list", {});
  const tools = res.result.tools;
  assert.deepEqual(tools.map((t) => t.name), READ_TOOLS);
  const search = tools.find((t) => t.name === "search_library");
  assert.ok(search);
  const props = search.inputSchema.properties;
  assert.equal(typeof props.q.description, "string");
  assert.equal(typeof props.title.description, "string");
  assert.equal(typeof props.conditions.description, "string");
  assert.equal(typeof props.contentSearch.description, "string");
  assert.ok(props.duplicateDetection, "duplicateDetection property present");
  assert.equal(props.duplicateDetection.type, "object");
  assert.equal(props.duplicateDetection.additionalProperties, false);
  assert.deepEqual(Object.keys(props.duplicateDetection.properties).sort(), ["includeWeak", "limit", "offset", "scanLimit"]);
  assert.equal(props.duplicateDetection.properties.includeWeak.type, "boolean");
  assert.equal(props.duplicateDetection.properties.limit.minimum, 1);
  assert.equal(props.duplicateDetection.properties.limit.maximum, 100);
  assert.equal(props.duplicateDetection.properties.limit.default, 20);
  assert.equal(props.duplicateDetection.properties.offset.minimum, 0);
  assert.equal(props.duplicateDetection.properties.offset.maximum, 100000);
  assert.equal(props.duplicateDetection.properties.offset.default, 0);
  assert.equal(props.duplicateDetection.properties.scanLimit.minimum, 1);
  assert.equal(props.duplicateDetection.properties.scanLimit.maximum, 10000);
  assert.equal(props.duplicateDetection.properties.scanLimit.default, 5000);
  assert.equal(search.inputSchema.required, undefined);
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(search.inputSchema);
  const valid = [
    { duplicateDetection: {} },
    { duplicateDetection: { includeWeak: false } },
    { duplicateDetection: { limit: 100, offset: 100000, scanLimit: 10000 }, libraryID: 1, libraryRef: "user" },
    { duplicateDetection: { limit: 1, offset: 0, scanLimit: 1 }, libraryRef: "group/77" },
  ];
  for (const arg of valid) assert.equal(validate(arg), true, JSON.stringify(arg) + " " + JSON.stringify(validate.errors));
  const invalid = [
    { duplicateDetection: [] },
    { duplicateDetection: null },
    { duplicateDetection: { extra: 1 } },
    { duplicateDetection: { limit: 0 } },
    { duplicateDetection: { limit: 101 } },
    { duplicateDetection: { limit: 1.5 } },
    { duplicateDetection: { offset: -1 } },
    { duplicateDetection: { offset: 100001 } },
    { duplicateDetection: { scanLimit: 0 } },
    { duplicateDetection: { scanLimit: 10001 } },
    { duplicateDetection: { includeWeak: "true" } },
    { duplicateDetection: "x" },
    { duplicateDetection: {}, libraryRef: "group/0" },
  ];
  for (const arg of invalid) assert.equal(validate(arg), false, JSON.stringify(arg));
});

test("M10 duplicateDetection: strict runtime validation rejects malformed and mixed requests before any library scan", async () => {
  const store = setup();
  const sentinel = "M10DUPE_SENTINEL_RAW_77";
  const bad = [
    ["duplicateDetection_missing_value", { duplicateDetection: undefined }],
    ["duplicateDetection_array", { duplicateDetection: [sentinel] }],
    ["duplicateDetection_null", { duplicateDetection: null }],
    ["duplicateDetection_string", { duplicateDetection: sentinel }],
    ["unknown_inner", { duplicateDetection: { extra: sentinel } }],
    ["unknown_top_q", { duplicateDetection: {}, q: sentinel }],
    ["unknown_top_title", { duplicateDetection: {}, title: sentinel }],
    ["unknown_top_limit", { duplicateDetection: {}, limit: 10 }],
    ["unknown_top_offset", { duplicateDetection: {}, offset: 0 }],
    ["unknown_top_mode", { duplicateDetection: {}, mode: "complete" }],
    ["unknown_top_conditions", { duplicateDetection: {}, conditions: { all: [] } }],
    ["unknown_top_contentSearch", { duplicateDetection: {}, contentSearch: { groups: [["x"]] } }],
    ["unknown_top_key", { duplicateDetection: {}, key: sentinel }],
    ["unknown_top_savedSearchKey", { duplicateDetection: {}, savedSearchKey: sentinel }],
    ["includeWeak_string", { duplicateDetection: { includeWeak: sentinel } }],
    ["includeWeak_number", { duplicateDetection: { includeWeak: 1 } }],
    ["limit_zero", { duplicateDetection: { limit: 0 } }],
    ["limit_high", { duplicateDetection: { limit: 101 } }],
    ["limit_float", { duplicateDetection: { limit: 2.5 } }],
    ["limit_string", { duplicateDetection: { limit: "5" } }],
    ["limit_null", { duplicateDetection: { limit: null } }],
    ["offset_negative", { duplicateDetection: { offset: -1 } }],
    ["offset_high", { duplicateDetection: { offset: 100001 } }],
    ["offset_float", { duplicateDetection: { offset: 0.1 } }],
    ["scanLimit_zero", { duplicateDetection: { scanLimit: 0 } }],
    ["scanLimit_high", { duplicateDetection: { scanLimit: 10001 } }],
    ["scanLimit_string", { duplicateDetection: { scanLimit: "10" } }],
    ["libraryID_zero", { duplicateDetection: {}, libraryID: 0 }],
    ["libraryID_negative", { duplicateDetection: {}, libraryID: -1 }],
    ["libraryID_float", { duplicateDetection: {}, libraryID: 1.5 }],
    ["libraryID_string", { duplicateDetection: {}, libraryID: "1" }],
    ["libraryRef_bad", { duplicateDetection: {}, libraryRef: "group/0" }],
    ["libraryRef_unknown_form", { duplicateDetection: {}, libraryRef: sentinel }],
  ];
  for (const [label, args] of bad) {
    const r = await rpcCode(store, args, "invalid_request");
    assert.equal(r.result, undefined, label + " no result");
    noInputEcho(r, [sentinel]);
  }
  assert.equal(store.calls.getAll, 0, "strict validation must not scan");
  noMutations(store);
});

test("M10 duplicateDetection: library resolution rules (default, group, conflict, unknown, read-only group allowed)", async () => {
  const store = setup({ editable2: false });
  store.addItem("AAAA0001", { id: 10, libraryID: 1, fields: { title: "One", DOI: "10.1234/same" } });
  store.addItem("AAAA0002", { id: 11, libraryID: 1, fields: { title: "Two", DOI: "10.1234/same" } });
  store.addItem("BBBB0001", { id: 20, libraryID: 2, fields: { title: "G1", DOI: "10.1234/group" } });
  store.addItem("BBBB0002", { id: 21, libraryID: 2, fields: { title: "G2", DOI: "10.1234/group" } });
  const def = await okDupe(store, { duplicateDetection: {} });
  assert.equal(def.duplicateDetection.libraryID, 1);
  assert.equal(def.duplicateDetection.pagination.totalGroups, 1);
  const byId = await okDupe(store, { duplicateDetection: {}, libraryID: 2 });
  assert.equal(byId.duplicateDetection.libraryID, 2);
  assert.equal(byId.duplicateDetection.pagination.totalGroups, 1);
  assert.deepEqual(byId.duplicateDetection.groups[0].candidates.map((c) => c.itemKey), ["BBBB0001", "BBBB0002"]);
  const byRef = await okDupe(store, { duplicateDetection: {}, libraryRef: "group/77" });
  assert.equal(byRef.duplicateDetection.libraryID, 2);
  await rpcCode(store, { duplicateDetection: {}, libraryID: 1, libraryRef: "group/77" }, "conflicting_library");
  await rpcCode(store, { duplicateDetection: {}, libraryID: 999 }, "unknown_library");
  await rpcCode(store, { duplicateDetection: {}, libraryRef: "group/88" }, "unknown_library");
  store.groupsMissing = true;
  await rpcCode(store, { duplicateDetection: {}, libraryRef: "group/77" }, "unknown_library");
  store.groupsMissing = false;
  store.librariesMissing = true;
  await rpcCode(store, { duplicateDetection: {} }, "native_api_unavailable");
  store.librariesMissing = false;
  noMutations(store);
});

// ---------------------------------------------------------------------------
// Signals, grouping, classification
// ---------------------------------------------------------------------------
test("M10 duplicateDetection: DOI normalization forms form a strong same-type group eligible for review", async () => {
  const store = setup();
  store.addItem("DOI00002", { id: 30, fields: { title: "Alpha study", date: "2021", DOI: "doi: 10.1000/ABC.123", author: "" } });
  store.addItem("DOI00001", { id: 20, fields: { title: "Alpha study", date: "2021", DOI: "https://doi.org/10.1000/abc.123", abstractNote: "An abstract" } });
  const out = await okDupe(store, { duplicateDetection: {} });
  assert.equal(out.success, true);
  assert.equal(out.readOnly, true);
  assert.equal(out.executed, false);
  assert.equal(out.mode, "duplicateDetection");
  assert.equal(out.results, undefined);
  assert.equal(out.pagination, undefined);
  const d = out.duplicateDetection;
  assert.equal(d.version, 1);
  assert.equal(d.libraryID, 1);
  assert.equal(d.scannedCount, 2);
  assert.equal(d.regularItemCount, 2);
  assert.equal(d.truncated, false);
  assert.equal(d.complete, true);
  assert.equal(d.unreadableCount, 0);
  assert.equal(d.malformedDoiCount, 0);
  assert.deepEqual(d.warnings, []);
  assert.equal(d.groups.length, 1);
  const g = d.groups[0];
  assert.equal(g.matchStrength, "strong");
  assert.equal(g.versionClass, "same_item_type");
  assert.equal(g.conferenceJournalVariant, false);
  assert.equal(g.autoMergeEligible, true);
  assert.deepEqual(g.signals, ["normalized_doi_exact", "normalized_title_exact", "year_match"]);
  assert.equal(g.candidateCount, 2);
  assert.equal(g.candidatesTruncated, false);
  assert.match(g.groupId, HEX32);
  assert.equal(g.groupId, refGroupId(["DOI00001", "DOI00002"], ["normalized_doi_exact", "normalized_title_exact", "year_match"]));
  assert.deepEqual(g.candidates.map((c) => c.itemKey), ["DOI00001", "DOI00002"]);
  const first = g.candidates[0];
  assert.equal(first.itemType, "journalArticle");
  assert.equal(first.dateAdded, "2024-01-01T00:00:00Z");
  assert.deepEqual(first.matchSignals, ["normalized_doi_exact", "normalized_title_exact", "year_match"]);
  assert.equal(first.identifiers.DOI, "10.1000/abc.123");
  assert.equal(first.identifiers.ISBN, null);
  assert.equal(first.identifiers.PMID, null);
  assert.equal(first.fields.title, "Alpha study");
  assert.equal(first.fields.abstractNote, "An abstract");
  assert.equal(first.fields.shortTitle, null);
  assert.equal(g.recommendedPrimaryKey, "DOI00001");
  assert.equal(g.recommendedPrimaryReason, "metadata_completeness");
  assert.equal(d.pagination.totalGroups, 1);
  assert.equal(d.pagination.offset, 0);
  assert.equal(d.pagination.limit, 20);
  assert.equal(d.pagination.hasMore, false);
  assert.equal(d.pagination.nextOffset, null);
  const fc = g.fieldComparison;
  assert.equal(fc.length, 10);
  assert.deepEqual(fc.map((x) => x.field), ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISBN", "ISSN", "PMID"]);
  for (const entry of fc) {
    assert.equal(typeof entry.differs, "boolean");
    assert.equal(entry.values.length, 2);
    for (const v of entry.values) {
      assert.match(v.digest, HEX32);
      assert.equal(typeof v.present, "boolean");
      assert.equal(typeof v.length, "number");
    }
  }
  const titleCmp = fc.find((x) => x.field === "title");
  assert.equal(titleCmp.differs, false);
  assert.equal(titleCmp.values[0].length, "Alpha study".length);
  assert.equal(titleCmp.values[0].present, true);
  assert.equal(titleCmp.values[0].digest, textDigest("Alpha study"));
  const absCmp = fc.find((x) => x.field === "abstractNote");
  assert.equal(absCmp.differs, true);
  assert.equal(absCmp.values[1].present, false);
  assert.equal(absCmp.values[1].length, 0);
  assert.equal(absCmp.values[1].digest, textDigest(""));
  assert.equal(g.candidates[1].identifiers.DOI, "10.1000/abc.123");
  noMutations(store);
});

test("M10 duplicateDetection: ISBN and PMID strong groups; ISSN alone never forms an item-level strong group", async () => {
  const store = setup();
  store.addItem("BOOK0001", { id: 1, itemType: "book", fields: { title: "Book A", ISBN: "978-0-306-40615-7" } });
  store.addItem("BOOK0002", { id: 2, itemType: "book", fields: { title: "Book B", ISBN: "9780306406157" } });
  store.addItem("PMID0001", { id: 3, fields: { title: "Paper A", PMID: " 12345678 " } });
  store.addItem("PMID0002", { id: 4, fields: { title: "Paper B", PMID: "12345678" } });
  store.addItem("ISSN0001", { id: 5, fields: { title: "Journal article one", ISSN: "1234-5678" } });
  store.addItem("ISSN0002", { id: 6, fields: { title: "Journal article two", ISSN: "1234-5678" } });
  store.addItem("ISSN0003", { id: 7, fields: { title: "Journal article one", ISSN: "9999-0000" } });
  const out = await okDupe(store, { duplicateDetection: {} });
  const groups = out.duplicateDetection.groups;
  assert.equal(groups.length, 3);
  const isbn = groups.find((g) => g.candidates.some((c) => c.itemKey === "BOOK0001"));
  assert.ok(isbn);
  assert.equal(isbn.matchStrength, "strong");
  assert.deepEqual(isbn.signals, ["normalized_isbn_exact"]);
  assert.equal(isbn.autoMergeEligible, true);
  assert.equal(isbn.candidates[0].identifiers.ISBN, "9780306406157");
  assert.equal(isbn.candidates[0].identifiers.ISSN, null);
  const pmid = groups.find((g) => g.candidates.some((c) => c.itemKey === "PMID0001"));
  assert.ok(pmid);
  assert.equal(pmid.matchStrength, "strong");
  assert.deepEqual(pmid.signals, ["normalized_pmid_exact"]);
  assert.equal(pmid.autoMergeEligible, true);
  assert.equal(pmid.candidates[0].identifiers.PMID, "12345678");
  const issn = groups.find((g) => g.candidates.some((c) => c.itemKey === "ISSN0001"));
  assert.ok(issn);
  assert.equal(issn.matchStrength, "weak");
  assert.equal(issn.autoMergeEligible, false);
  assert.equal(issn.signals.includes("normalized_issn_exact"), false);
  assert.deepEqual(issn.candidates.map((c) => c.itemKey), ["ISSN0001", "ISSN0003"]);
  assert.equal(issn.candidates[0].identifiers.ISSN, "1234-5678");
  assert.equal(groups.some((g) => g.candidates.some((c) => c.itemKey === "ISSN0002")), false);
  noMutations(store);
});

test("M10 duplicateDetection: weak normalized-title groups with year and first-author corroboration; different titles never group", async () => {
  const store = setup();
  store.addItem("WEAK0001", { id: 1, fields: { title: "Café  Study Part One.", date: "March 2019", extra: "" }, creators: [{ firstName: "Ada", lastName: "Lovelace", creatorType: "author" }] });
  store.addItem("WEAK0002", { id: 2, fields: { title: "cafe\u0301 study part one", date: "2019-05", extra: "" }, creators: [{ firstName: "ada", lastName: "lovelace!", creatorType: "author" }] });
  store.addItem("YEAR0001", { id: 3, fields: { title: "Same Title No Author", date: "2001" }, creators: [] });
  store.addItem("YEAR0002", { id: 4, fields: { title: "same title no author!", date: "2002" }, creators: [] });
  store.addItem("DIFF0001", { id: 5, fields: { title: "Distinct Work A", date: "2020" }, creators: [{ firstName: "Ada", lastName: "Lovelace", creatorType: "author" }] });
  store.addItem("DIFF0002", { id: 6, fields: { title: "Distinct Work B", date: "2020" }, creators: [{ firstName: "Ada", lastName: "Lovelace", creatorType: "author" }] });
  const out = await okDupe(store, { duplicateDetection: {} });
  const groups = out.duplicateDetection.groups;
  const weak = groups.find((g) => g.candidates.some((c) => c.itemKey === "WEAK0001"));
  assert.ok(weak);
  assert.equal(weak.matchStrength, "weak");
  assert.equal(weak.versionClass, "same_item_type");
  assert.equal(weak.autoMergeEligible, false);
  assert.deepEqual(weak.signals, ["first_author_match", "normalized_title_exact", "year_match"]);
  assert.deepEqual(weak.candidates.map((c) => c.itemKey), ["WEAK0001", "WEAK0002"]);
  assert.ok(weak.candidates[0].matchSignals.includes("normalized_title_exact"));
  assert.ok(weak.candidates[0].matchSignals.includes("year_match"));
  assert.ok(weak.candidates[0].matchSignals.includes("first_author_match"));
  const yearGroup = groups.find((g) => g.candidates.some((c) => c.itemKey === "YEAR0001"));
  assert.ok(yearGroup);
  assert.deepEqual(yearGroup.signals, ["normalized_title_exact"]);
  assert.equal(groups.some((g) => g.candidates.some((c) => c.itemKey === "DIFF0001" || c.itemKey === "DIFF0002")), false);
  const group = await okDupe(store, { duplicateDetection: { includeWeak: false } });
  assert.equal(group.duplicateDetection.groups.length, 0);
  assert.equal(group.duplicateDetection.pagination.totalGroups, 0);
  noMutations(store);
});

test("M10 duplicateDetection: conference/journal versions are flagged and never auto-merge eligible even with a strong identifier", async () => {
  const store = setup();
  store.addItem("CONF0001", { id: 1, itemType: "conferencePaper", fields: { title: "Shared Work", date: "2020", DOI: "10.5555/shared" } });
  store.addItem("JOUR0001", { id: 2, itemType: "journalArticle", fields: { title: "Shared Work", date: "2020", DOI: "10.5555/shared" } });
  store.addItem("MIX0001", { id: 3, itemType: "journalArticle", fields: { title: "Mixed Work", date: "2021", DOI: "10.5555/mixed" } });
  store.addItem("MIX0002", { id: 4, itemType: "report", fields: { title: "Mixed Work", date: "2021", DOI: "10.5555/mixed" } });
  store.addItem("SAME0001", { id: 5, itemType: "journalArticle", fields: { title: "Same Work", date: "2022", DOI: "10.5555/same" } });
  store.addItem("SAME0002", { id: 6, itemType: "journalArticle", fields: { title: "Same Work Extended", date: "2022", DOI: "10.5555/same" } });
  const out = await okDupe(store, { duplicateDetection: {} });
  const groups = out.duplicateDetection.groups;
  const variant = groups.find((g) => g.candidates.some((c) => c.itemKey === "CONF0001"));
  assert.ok(variant);
  assert.equal(variant.matchStrength, "strong");
  assert.equal(variant.versionClass, "conference_journal_variant");
  assert.equal(variant.conferenceJournalVariant, true);
  assert.equal(variant.autoMergeEligible, false);
  const mixed = groups.find((g) => g.candidates.some((c) => c.itemKey === "MIX0001"));
  assert.ok(mixed);
  assert.equal(mixed.matchStrength, "strong");
  assert.equal(mixed.versionClass, "mixed_item_type");
  assert.equal(mixed.conferenceJournalVariant, false);
  assert.equal(mixed.autoMergeEligible, false);
  const same = groups.find((g) => g.candidates.some((c) => c.itemKey === "SAME0001"));
  assert.ok(same);
  assert.equal(same.matchStrength, "strong");
  assert.equal(same.versionClass, "same_item_type");
  assert.equal(same.autoMergeEligible, true);
  // Titles also normalized-equal for CONF/JOUR: same result, no auto merge.
  const weakOnly = setup();
  weakOnly.addItem("CONF0002", { id: 1, itemType: "conferencePaper", fields: { title: "Only Title", date: "2020" } });
  weakOnly.addItem("JOUR0002", { id: 2, itemType: "journalArticle", fields: { title: "only title.", date: "2020" } });
  const g2 = await okDupe(weakOnly, { duplicateDetection: {} });
  const v2 = g2.duplicateDetection.groups[0];
  assert.equal(v2.matchStrength, "weak");
  assert.equal(v2.versionClass, "conference_journal_variant");
  assert.equal(v2.autoMergeEligible, false);
  assert.ok(v2.signals.includes("normalized_title_exact"));
  assert.ok(v2.signals.includes("year_match"));
});

test("M10 duplicateDetection: malformed DOI is counted and never a strong signal; invalid type fields count as missing", async () => {
  const store = setup();
  store.addItem("BADDOI01", { id: 1, fields: { title: "Malformed A", DOI: "not a valid doi" } });
  store.addItem("BADDOI02", { id: 2, fields: { title: "Malformed B", DOI: "not a valid doi" } });
  store.addItem("INVALID1", { id: 3, itemType: "manuscript", fields: { title: "Manuscript one", DOI: "10.9999/ignored", ISBN: "123", PMID: "55" } });
  store.addItem("INVALID2", { id: 4, itemType: "manuscript", fields: { title: "Manuscript two", DOI: "10.9999/ignored", ISBN: "123", PMID: "55" } });
  const out = await okDupe(store, { duplicateDetection: {} });
  const d = out.duplicateDetection;
  assert.equal(d.malformedDoiCount, 2);
  assert.equal(d.unreadableCount, 0);
  assert.equal(d.complete, true);
  assert.equal(d.truncated, false);
  assert.deepEqual(d.groups, []);
  assert.equal(d.scannedCount, 4);
  const manuReads = store.fieldReads.filter((r) => r.id === 3 || r.id === 4).map((r) => r.field);
  assert.equal(manuReads.includes("DOI"), false);
  assert.equal(manuReads.includes("ISBN"), false);
  assert.equal(manuReads.includes("PMID"), false);
  const one = await okDupe(setupWithItems([["A1", { id: 1, fields: { title: "One", DOI: "not a valid doi" } }]]), { duplicateDetection: {} });
  assert.equal(one.duplicateDetection.malformedDoiCount, 1);
  assert.equal(one.duplicateDetection.groups[0]?.candidates?.[0]?.identifiers?.DOI ?? null, null);
  noMutations(store);
});

function setupWithItems(items) {
  const store = setup();
  for (const [key, overrides] of items) store.addItem(key, overrides);
  return store;
}

test("M10 duplicateDetection: unreadable valid fields count and mark incomplete; native API failures fail closed", async () => {
  const store = setup();
  store.addItem("UNREAD01", { id: 1, fields: { title: "Unreadable A", date: "2020", DOI: "10.1234/u" }, fieldThrows: ["title"] });
  store.addItem("UNREAD02", { id: 2, fields: { title: "Unreadable B", date: "2020", DOI: "10.1234/u" } });
  const out = await okDupe(store, { duplicateDetection: {} });
  const d = out.duplicateDetection;
  assert.equal(d.unreadableCount, 1);
  assert.equal(d.complete, false);
  assert.ok(d.warnings.includes("candidate_unreadable"));
  assert.equal(d.groups.length, 1);
  assert.equal(d.groups[0].matchStrength, "strong");
  // loadAllData missing/throw fail closed with stable codes
  const s2 = setup();
  s2.addItem("LOADFAIL", { id: 1, omitLoadAllData: true, fields: { title: "A" } });
  await rpcCode(s2, { duplicateDetection: {} }, "native_api_unavailable");
  const s3 = setup();
  s3.addItem("LOADTHROW", { id: 1, loadFail: true, fields: { title: "A" } });
  const r3 = await rpcCode(s3, { duplicateDetection: {} }, "native_api_shape_unexpected");
  assert.equal(JSON.stringify(r3).includes("NATIVE_SECRET_LOAD_17"), false);
  const s4 = setup({ getAllFails: true });
  const r4 = await rpcCode(s4, { duplicateDetection: {} }, "native_api_shape_unexpected");
  assert.equal(JSON.stringify(r4).includes("NATIVE_SECRET_GETALL_88"), false);
  const s5 = setup({ getAllShape: "not-an-array" });
  await rpcCode(s5, { duplicateDetection: {} }, "native_api_shape_unexpected");
  noMutations(store);
});

test("M10 duplicateDetection: scanLimit truncates by ascending itemID without silence; deleted, non-regular and other-library items are excluded", async () => {
  const store = setup();
  // Insert out of id order to prove ascending itemID scan order.
  store.addItem("LATE0001", { id: 50, fields: { title: "Late", DOI: "10.1234/late" } });
  store.addItem("LATE0002", { id: 51, fields: { title: "Late", DOI: "10.1234/late" } });
  store.addItem("EARLY001", { id: 1, fields: { title: "Early", DOI: "10.1234/early" } });
  store.addItem("EARLY002", { id: 2, fields: { title: "Early", DOI: "10.1234/early" } });
  store.addItem("TRASH001", { id: 3, deleted: true, fields: { title: "Early", DOI: "10.1234/early" } });
  store.addNote("NOTE0001", 1, { id: 4 });
  store.addAttachment("ATT00001", 1, { id: 5 });
  store.addItem("OTHER001", { id: 6, libraryID: 3, fields: { title: "Early", DOI: "10.1234/early" } });
  const cut = await okDupe(store, { duplicateDetection: { scanLimit: 2 } });
  const d = cut.duplicateDetection;
  assert.equal(d.regularItemCount, 4);
  assert.equal(d.scannedCount, 2);
  assert.equal(d.truncated, true);
  assert.equal(d.complete, false);
  assert.ok(d.warnings.includes("scan_truncated"));
  assert.equal(d.groups.length, 1);
  assert.deepEqual(d.groups[0].candidates.map((c) => c.itemKey), ["EARLY001", "EARLY002"]);
  const full = await okDupe(store, { duplicateDetection: {} });
  assert.equal(full.duplicateDetection.regularItemCount, 4);
  assert.equal(full.duplicateDetection.scannedCount, 4);
  assert.equal(full.duplicateDetection.truncated, false);
  assert.equal(full.duplicateDetection.complete, true);
  assert.equal(full.duplicateDetection.groups.length, 2);
  assert.equal(full.duplicateDetection.groups.some((g) => g.candidates.some((c) => c.itemKey === "TRASH001" || c.itemKey === "NOTE0001" || c.itemKey === "ATT00001" || c.itemKey === "OTHER001")), false);
  // default scanLimit 5000 is not truncated at this size
  const def = await okDupe(store, { duplicateDetection: { scanLimit: 5000 } });
  assert.equal(def.duplicateDetection.truncated, false);
  noMutations(store);
});

test("M10 duplicateDetection: empty/no-duplicate libraries return stable empty pagination and complete=true", async () => {
  const empty = setup();
  const out = await okDupe(empty, { duplicateDetection: {} });
  const d = out.duplicateDetection;
  assert.equal(d.scannedCount, 0);
  assert.equal(d.regularItemCount, 0);
  assert.equal(d.truncated, false);
  assert.equal(d.complete, true);
  assert.equal(d.unreadableCount, 0);
  assert.equal(d.malformedDoiCount, 0);
  assert.deepEqual(d.groups, []);
  assert.deepEqual(d.pagination, { totalGroups: 0, offset: 0, limit: 20, hasMore: false, nextOffset: null });
  assert.deepEqual(d.warnings, []);
  const store = setup();
  store.addItem("UNIQ0001", { id: 1, fields: { title: "Unique A", DOI: "10.1/a" } });
  store.addItem("UNIQ0002", { id: 2, fields: { title: "Unique B", DOI: "10.1/b" } });
  const none = await okDupe(store, { duplicateDetection: { limit: 1, offset: 5 } });
  assert.equal(none.duplicateDetection.groups.length, 0);
  assert.equal(none.duplicateDetection.pagination.totalGroups, 0);
  assert.equal(none.duplicateDetection.pagination.hasMore, false);
  assert.equal(none.duplicateDetection.pagination.nextOffset, null);
  assert.equal(none.duplicateDetection.pagination.offset, 5);
  assert.equal(none.duplicateDetection.pagination.limit, 1);
  noMutations(store);
});

test("M10 duplicateDetection: candidate cap is 50 with candidatesTruncated and fieldComparison limited to returned candidates", async () => {
  const store = setup();
  const keys = [];
  for (let i = 0; i < 55; i++) {
    const key = "CAP" + String(i).padStart(5, "0");
    keys.push(key);
    store.addItem(key, { id: 100 + i, fields: { title: "Cap " + i, DOI: "10.1234/cap", abstractNote: "a" + i } });
  }
  const out = await okDupe(store, { duplicateDetection: {} });
  const g = out.duplicateDetection.groups[0];
  assert.equal(g.candidateCount, 55);
  assert.equal(g.candidates.length, 50);
  assert.equal(g.candidatesTruncated, true);
  assert.deepEqual(g.candidates.map((c) => c.itemKey), keys.slice(0, 50));
  const fc = g.fieldComparison.find((x) => x.field === "abstractNote");
  assert.equal(fc.values.length, 50);
  assert.equal(fc.values[0].itemKey, keys[0]);
  assert.equal(fc.values[49].itemKey, keys[49]);
  assert.equal(fc.differs, true);
  assert.equal(g.recommendedPrimaryKey, keys[0]);
  noMutations(store);
});

// ---------------------------------------------------------------------------
// recommendedPrimaryKey tie-break ladder
// ---------------------------------------------------------------------------
test("M10 duplicateDetection: recommendedPrimaryKey deterministically applies each tie-break criterion", async () => {
  // 1 strong_identifier_count (journalArticle DOI+PMID vs DOI only, shared DOI)
  const s1 = setup();
  s1.addItem("AAA00001", { id: 1, fields: { title: "T", DOI: "10.1234/t1" } });
  s1.addItem("BBB00001", { id: 2, fields: { title: "T", DOI: "10.1234/t1", PMID: "777" } });
  let g = (await okDupe(s1, { duplicateDetection: {} })).duplicateDetection.groups[0];
  assert.equal(g.recommendedPrimaryKey, "BBB00001");
  assert.equal(g.recommendedPrimaryReason, "strong_identifier_count");
  // 2 metadata_completeness (same identifier count)
  const s2 = setup();
  s2.addItem("AAA00002", { id: 1, fields: { title: "T", DOI: "10.1234/t2" } });
  s2.addItem("BBB00002", { id: 2, fields: { title: "T", date: "2020", abstractNote: "Abs", DOI: "10.1234/t2" } });
  g = (await okDupe(s2, { duplicateDetection: {} })).duplicateDetection.groups[0];
  assert.equal(g.recommendedPrimaryKey, "BBB00002");
  assert.equal(g.recommendedPrimaryReason, "metadata_completeness");
  // 3 child_items
  const s3 = setup();
  s3.addItem("AAA00003", { id: 1, fields: { title: "T", date: "2020", DOI: "10.1234/t3" } });
  s3.addItem("BBB00003", { id: 2, fields: { title: "T", date: "2020", DOI: "10.1234/t3" } });
  s3.addNote("N1", 2, { id: 3 });
  g = (await okDupe(s3, { duplicateDetection: {} })).duplicateDetection.groups[0];
  assert.equal(g.recommendedPrimaryKey, "BBB00003");
  assert.equal(g.recommendedPrimaryReason, "child_items");
  // 4 earliest_date_added
  const s4 = setup();
  s4.addItem("AAA00004", { id: 1, dateAdded: "2022-01-01T00:00:00Z", fields: { title: "T", date: "2020", DOI: "10.1234/t4" } });
  s4.addItem("BBB00004", { id: 2, dateAdded: "2020-01-01T00:00:00Z", fields: { title: "T", date: "2020", DOI: "10.1234/t4" } });
  g = (await okDupe(s4, { duplicateDetection: {} })).duplicateDetection.groups[0];
  assert.equal(g.recommendedPrimaryKey, "BBB00004");
  assert.equal(g.recommendedPrimaryReason, "earliest_date_added");
  // 5 item_key tie
  const s5 = setup();
  s5.addItem("ZZZ00005", { id: 1, dateAdded: "2020-01-01T00:00:00Z", fields: { title: "T", date: "2020", DOI: "10.1234/t5" } });
  s5.addItem("AAA00005", { id: 2, dateAdded: "2020-01-01T00:00:00Z", fields: { title: "T", date: "2020", DOI: "10.1234/t5" } });
  g = (await okDupe(s5, { duplicateDetection: {} })).duplicateDetection.groups[0];
  assert.equal(g.recommendedPrimaryKey, "AAA00005");
  assert.equal(g.recommendedPrimaryReason, "item_key");
});

// ---------------------------------------------------------------------------
// Pagination, groupId determinism
// ---------------------------------------------------------------------------
test("M10 duplicateDetection: groups sort strong first then groupId and paginate stably with totalGroups conserved", async () => {
  const store = setup();
  // Three weak groups and two strong groups.
  for (let i = 0; i < 3; i++) {
    store.addItem("WK" + i + "A", { id: 10 + i * 2, fields: { title: "Weak Unique " + i, date: "2001" } });
    store.addItem("WK" + i + "B", { id: 11 + i * 2, fields: { title: "weak unique " + i + ".", date: "2001" } });
  }
  store.addItem("ST0A", { id: 30, fields: { title: "Strong zero", DOI: "10.1234/s0" } });
  store.addItem("ST0B", { id: 31, fields: { title: "Other zero", DOI: "10.1234/s0" } });
  store.addItem("ST1A", { id: 32, fields: { title: "Strong one", DOI: "10.1234/s1" } });
  store.addItem("ST1B", { id: 33, fields: { title: "Other one", DOI: "10.1234/s1" } });
  const all = await okDupe(store, { duplicateDetection: { limit: 100 } });
  const d = all.duplicateDetection;
  assert.equal(d.groups.length, 5);
  assert.equal(d.pagination.totalGroups, 5);
  const strengths = d.groups.map((x) => x.matchStrength);
  assert.deepEqual(strengths, ["strong", "strong", "weak", "weak", "weak"]);
  for (let i = 1; i < 2; i++) assert.ok(d.groups[i - 1].groupId < d.groups[i].groupId);
  for (let i = 3; i < 5; i++) assert.ok(d.groups[i - 1].groupId < d.groups[i].groupId);
  const seen = [];
  for (let offset = 0; offset < 5; offset += 2) {
    const page = await okDupe(store, { duplicateDetection: { limit: 2, offset } });
    const p = page.duplicateDetection.pagination;
    assert.equal(p.totalGroups, 5);
    assert.equal(p.offset, offset);
    assert.equal(p.limit, 2);
    assert.equal(page.duplicateDetection.groups.length, Math.min(2, 5 - offset));
    assert.equal(p.hasMore, offset + 2 < 5);
    assert.equal(p.nextOffset, offset + 2 < 5 ? offset + 2 : null);
    seen.push(...page.duplicateDetection.groups.map((g) => g.groupId));
  }
  assert.deepEqual(seen, d.groups.map((g) => g.groupId));
  const beyond = await okDupe(store, { duplicateDetection: { limit: 2, offset: 10 } });
  assert.deepEqual(beyond.duplicateDetection.groups, []);
  assert.equal(beyond.duplicateDetection.pagination.totalGroups, 5);
  assert.equal(beyond.duplicateDetection.pagination.hasMore, false);
  assert.equal(beyond.duplicateDetection.pagination.nextOffset, null);
});

test("M10 duplicateDetection: groupId is deterministic and sensitive to candidate set and signal set", async () => {
  const { duplicateGroupId } = await loadDupeModule();
  assert.equal(typeof duplicateGroupId, "function");
  const a = duplicateGroupId(["AAAA0001", "BBBB0002"], ["normalized_title_exact"]);
  const b = duplicateGroupId(["AAAA0001", "BBBB0002"], ["normalized_title_exact"]);
  const c = duplicateGroupId(["AAAA0001", "CCCC0003"], ["normalized_title_exact"]);
  const d = duplicateGroupId(["AAAA0001", "BBBB0002"], ["normalized_title_exact", "year_match"]);
  assert.match(a, HEX32);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  // Same result via tool response is stable across two calls.
  const store = setup();
  store.addItem("AAAA0001", { id: 1, fields: { title: "Stable", DOI: "10.1234/stable" } });
  store.addItem("BBBB0002", { id: 2, fields: { title: "Stable", DOI: "10.1234/stable" } });
  const r1 = await okDupe(store, { duplicateDetection: {} });
  const r2 = await okDupe(store, { duplicateDetection: {} });
  assert.equal(r1.duplicateDetection.groups[0].groupId, r2.duplicateDetection.groups[0].groupId);
});

test("M10 duplicateDetection: old search_library behavior/error channel is unchanged when duplicateDetection is omitted", async () => {
  const store = setup();
  const r = await store.call("search_library", { targetMode: "bad" });
  assert.equal(r.channel, "rpc");
  assert.equal(r.code, -32603);
  assert.equal(r.message, 'Error executing search_library: Invalid targetMode: expected "source" or "target"');
  assert.equal(r.data, undefined);
  // New branch uses stable code envelope only when duplicateDetection is present.
  const mixed = await rpcCode(store, { duplicateDetection: {}, q: "x" }, "invalid_request");
  assert.notEqual(mixed.message, r.message);
  const source = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  const idx = source.indexOf("duplicateDetection");
  assert.ok(idx > 0);
  assert.ok(source.includes("hasOwnProperty.call(input, 'duplicateDetection')"));
});

test("M10 duplicateDetection: new module has zero forbidden static symbols", async () => {
  const path = join(MODULES, "duplicateDetection.ts");
  assert.equal(existsSync(path), true, "duplicateDetection.ts exists");
  const src = readFileSync(path, "utf8");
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
    ["Components", ".classes"].join(""),
    ["Services", ".io"].join(""),
    ["window", ".open"].join(""),
    "_readers",
    "_internalReader",
    "mergeItems",
    ["Zotero", ".Items.merge"].join(""),
  ];
  for (const token of forbidden) assert.equal(src.includes(token), false, "forbidden token " + token);
  assert.equal(/\beval\s*\(/.test(src), false, "eval call");
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(src), false, "uppercase SQL keyword");
  // Read-only module must not call any mutation APIs.
  for (const token of [".saveTx", ".eraseTx", ".setField", ".addTag", ".addRelation", "addToCollection", "deleted ="]) {
    assert.equal(src.includes(token), false, "read-only module mutation token " + token);
  }
});
