// Synthetic tests for search_library.statistics (M12). Runs entirely on
// in-memory mock Zotero objects; no live Zotero, profile, database, file
// system library data or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");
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
  "reader_open", "library_delete", "library_cite", "library_settings",
  "write_library_settings", "operation_log", "undo", "review_coverage", "record_paper_decisions",
  "audit_library", "batch_task", "batch_task_control",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export",
];
const SENTINEL = "M12_SECRET_SENTINEL_8841";
const NATIVE_ERROR = "M12_NATIVE_SECRET_ERROR_7719";
const HEX32 = /^[0-9a-f]{32}$/;

const bundleCache = new Map();
async function bundle(relPath) {
  if (!bundleCache.has(relPath)) {
    const { outputFiles } = await build({
      entryPoints: [join(MODULES, relPath)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
    });
    bundleCache.set(
      relPath,
      import(
        "data:text/javascript;base64," +
          Buffer.from(outputFiles[0].contents).toString("base64")
      ),
    );
  }
  return bundleCache.get(relPath);
}
async function optionalBundle(relPath) {
  try {
    return await bundle(relPath);
  } catch {
    return null;
  }
}

let state;
let logs;
function resetState(overrides = {}) {
  logs = [];
  state = {
    logs,
    items: [],
    collections: [],
    itemsGetAllCalls: 0,
    collectionsGetByLibraryCalls: 0,
    itemsGetAllThrows: false,
    itemsGetAllMissing: false,
    collectionsGetByLibraryThrows: false,
    collectionsGetByLibraryMissing: false,
    itemTypesMissing: false,
    itemTypesThrows: false,
    creatorTypesMissing: false,
    creatorTypesThrows: false,
    itemFieldsMissing: false,
    itemFieldsThrows: false,
    fieldValidity: null,
    libraries: new Map([
      [1, { libraryID: 1, editable: true, hasTrash: true, libraryType: "user" }],
      [2, { libraryID: 2, editable: false, hasTrash: true, libraryType: "group" }],
    ]),
    groups: new Map([[77, 2]]),
    groupLookupThrows: false,
    groupLookupMissing: false,
    librariesGetThrows: false,
    librariesGetMissing: false,
    userLibraryID: 1,
    setterCalls: 0,
    ...overrides,
  };
  const prefs = new Map([[PREF_KEY, false]]);
  const itemTypes = {
    1: "journalArticle", 2: "book", 3: "attachment", 4: "note",
    5: "annotation", 6: "thesis", 7: "report",
  };
  const creatorTypes = { 1: "author", 2: "editor", 3: "contributor" };
  const fieldIDs = { date: 14, publicationTitle: 15, title: 1, abstractNote: 2 };
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    logError: (...args) => logs.push(args.map(String).join(" ")),
    debug: () => {},
  };
  globalThis.Zotero = {
    debug() {},
    log() {},
    logError() {},
    Prefs: {
      get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback),
      set: () => { state.setterCalls += 1; },
      clear: () => { state.setterCalls += 1; },
    },
    Libraries: {
      get userLibraryID() {
        return state.userLibraryID;
      },
      get(libraryID) {
        if (state.librariesGetThrows) throw new Error(NATIVE_ERROR);
        return state.libraries.get(libraryID);
      },
    },
    Groups: {
      getLibraryIDFromGroupID(groupID) {
        if (state.groupLookupMissing) return undefined;
        if (state.groupLookupThrows) throw new Error(NATIVE_ERROR);
        return state.groups.has(groupID) ? state.groups.get(groupID) : undefined;
      },
    },
    Items: {
      async getAll(libraryID, onlyRegular, asIDs, includeDeleted) {
        state.itemsGetAllCalls += 1;
        state.itemsGetAllArgs = [libraryID, onlyRegular, asIDs, includeDeleted];
        if (state.itemsGetAllThrows) throw new Error(NATIVE_ERROR);
        return state.items;
      },
    },
    Collections: {
      getByLibrary(libraryID, recursive, asIDs) {
        state.collectionsGetByLibraryCalls += 1;
        state.collectionsGetByLibraryArgs = [libraryID, recursive, asIDs];
        if (state.collectionsGetByLibraryThrows) throw new Error(NATIVE_ERROR);
        return state.collections;
      },
    },
  };
  if (!state.itemsGetAllMissing) {
    // default present
  } else {
    delete globalThis.Zotero.Items.getAll;
  }
  if (state.collectionsGetByLibraryMissing) {
    delete globalThis.Zotero.Collections.getByLibrary;
  }
  if (!state.itemTypesMissing) {
    globalThis.Zotero.ItemTypes = {
      getName(id) {
        if (state.itemTypesThrows) throw new Error(NATIVE_ERROR);
        return itemTypes[id];
      },
    };
  }
  if (!state.creatorTypesMissing) {
    globalThis.Zotero.CreatorTypes = {
      getName(id) {
        if (state.creatorTypesThrows) throw new Error(NATIVE_ERROR);
        return creatorTypes[id];
      },
    };
  }
  if (!state.itemFieldsMissing) {
    globalThis.Zotero.ItemFields = {
      getID(name) {
        if (state.itemFieldsThrows) throw new Error(NATIVE_ERROR);
        return fieldIDs[name];
      },
      isValidForType(fieldID, itemTypeID) {
        if (state.itemFieldsThrows) throw new Error(NATIVE_ERROR);
        if (typeof state.fieldValidity === "function") {
          return state.fieldValidity(fieldID, itemTypeID);
        }
        return true;
      },
    };
  }
}

function makeItem(spec = {}) {
  const rec = {
    calls: { loadAllData: 0, classify: [], getField: [], getCreators: 0, getTags: 0, getCollections: 0 },
    ...spec,
  };
  const item = {
    get id() {
      if (rec.idThrows) throw new Error(NATIVE_ERROR);
      return rec.id;
    },
    get key() {
      if (rec.keyThrows) throw new Error(NATIVE_ERROR);
      return rec.key;
    },
    get libraryID() {
      if (rec.libraryIDThrows) throw new Error(NATIVE_ERROR);
      return rec.libraryID === undefined ? 1 : rec.libraryID;
    },
    get itemTypeID() {
      if (rec.itemTypeIDThrows) throw new Error(NATIVE_ERROR);
      return rec.itemTypeID;
    },
    get parentItemID() {
      if (rec.parentItemIDThrows) throw new Error(NATIVE_ERROR);
      return rec.parentItemID === undefined ? null : rec.parentItemID;
    },
    get dateAdded() {
      if (rec.dateAddedThrows) throw new Error(NATIVE_ERROR);
      return rec.dateAdded;
    },
    get annotationType() {
      if (rec.annotationGetterThrows) throw new Error(NATIVE_ERROR);
      return rec.annotationType;
    },
    get annotationColor() {
      if (rec.annotationGetterThrows) throw new Error(NATIVE_ERROR);
      return rec.annotationColor;
    },
    get annotationComment() {
      if (rec.annotationGetterThrows) throw new Error(NATIVE_ERROR);
      return rec.annotationComment;
    },
    get annotationText() {
      if (rec.annotationGetterThrows) throw new Error(NATIVE_ERROR);
      return rec.annotationText;
    },
    async loadAllData() {
      rec.calls.loadAllData += 1;
      if (rec.loadThrows) throw new Error(NATIVE_ERROR);
    },
    isRegularItem() {
      rec.calls.classify.push("regular");
      if (rec.classifyThrows) throw new Error(NATIVE_ERROR);
      if (rec.classifyOverride) return rec.classifyOverride.regular;
      return (rec.kind || "regular") === "regular";
    },
    isAttachment() {
      rec.calls.classify.push("attachment");
      if (rec.classifyThrows) throw new Error(NATIVE_ERROR);
      if (rec.classifyOverride) return rec.classifyOverride.attachment;
      return rec.kind === "attachment";
    },
    isNote() {
      rec.calls.classify.push("note");
      if (rec.classifyThrows) throw new Error(NATIVE_ERROR);
      if (rec.classifyOverride) return rec.classifyOverride.note;
      return rec.kind === "note";
    },
    isAnnotation() {
      rec.calls.classify.push("annotation");
      if (rec.classifyThrows) throw new Error(NATIVE_ERROR);
      if (rec.classifyOverride) return rec.classifyOverride.annotation;
      return rec.kind === "annotation";
    },
    getField(field) {
      rec.calls.getField.push(field);
      if (rec.fieldThrows && rec.fieldThrows.includes(field)) {
        throw new Error(NATIVE_ERROR);
      }
      if (rec.fields && Object.prototype.hasOwnProperty.call(rec.fields, field)) {
        return rec.fields[field];
      }
      return "";
    },
    getCreators() {
      rec.calls.getCreators += 1;
      if (rec.creatorsThrows) throw new Error(NATIVE_ERROR);
      if (rec.creatorsValue !== undefined) return rec.creatorsValue;
      return Array.isArray(rec.creators) ? rec.creators.map((c) => (c && typeof c === "object" ? { ...c } : c)) : [];
    },
    getTags() {
      rec.calls.getTags += 1;
      if (rec.tagsThrows) throw new Error(NATIVE_ERROR);
      if (rec.tagsValue !== undefined) return rec.tagsValue;
      return Array.isArray(rec.tags) ? rec.tags.map((t) => ({ ...t })) : [];
    },
    getCollections() {
      rec.calls.getCollections += 1;
      if (rec.collectionsThrows) throw new Error(NATIVE_ERROR);
      if (rec.collectionsValue !== undefined) return rec.collectionsValue;
      return Array.isArray(rec.collections) ? [...rec.collections] : [];
    },
  };
  if (rec.missingMethod) delete item[rec.missingMethod];
  item.calls = rec.calls;
  rec.item = item;
  return item;
}

function makeCollection(id, key, name, libraryID = 1, deleted = false, extra = {}) {
  const col = {
    id,
    get key() { return key; },
    get name() { return name; },
    libraryID,
    deleted,
  };
  return Object.assign(col, extra);
}

function addItem(spec) {
  const item = makeItem({ id: 1, key: "K" + String(spec.id || 1), libraryID: 1, kind: "regular", itemTypeID: 1, ...spec });
  state.items.push(item);
  return item;
}

async function expectStatsError(promise, expectedCode, label = "") {
  const module = await optionalBundle("libraryStatistics.ts");
  assert.ok(module && typeof module.handleLibraryStatistics === "function", "libraryStatistics module must exist");
  try {
    await promise;
    assert.fail("expected error " + expectedCode);
  } catch (error) {
    if (error && typeof error.code === "string") {
      assert.equal(module.isLibraryStatisticsError(error), true, label);
      assert.equal(error.code, expectedCode, label);
      assert.equal(String(error.message).includes(SENTINEL), false);
      return error;
    }
    throw error;
  }
}

const baseItem = (id, overrides = {}) => ({
  id,
  key: "ITEM" + String(id).padStart(4, "0"),
  libraryID: 1,
  kind: "regular",
  itemTypeID: 1,
  dateAdded: "2025-01-15 10:00:00",
  fields: { date: "2020", publicationTitle: "Journal A" },
  creators: [{ creatorTypeID: 1, lastName: "Smith", firstName: "Jane", fieldMode: 0 }],
  tags: [],
  collections: [],
  ...overrides,
});

test("M12 statistics: registry/lists/access keep 21 reads and 17 hidden writes (38 enabled), no library_update, strict schema and read-only source", async () => {
  resetState();
  const access = await bundle("toolAccess.ts");
  assert.deepEqual(Object.keys(access.TOOL_ACCESS), ALL_TOOLS);
  assert.deepEqual(access.getVisibleToolNames(), READ_TOOLS);
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(WRITE_TOOLS.length, 21);
  assert.equal(READ_TOOLS[22], "review_coverage");
  assert.equal(WRITE_TOOLS[18], "record_paper_decisions");
  assert.equal(READ_TOOLS[19], "library_cite");
  assert.equal(READ_TOOLS[20], "library_settings");
  assert.equal(READ_TOOLS[21], "operation_log");
  assert.equal(WRITE_TOOLS[16], "write_library_settings");
  assert.equal(WRITE_TOOLS[17], "undo");
  assert.equal(WRITE_TOOLS[20], "papervault_export");
  assert.equal(ALL_TOOLS.length, 51);
  assert.equal("library_update" in access.TOOL_ACCESS, false);
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const defs = server.getToolDefinitions();
  assert.equal(defs.length, 51);
  const statsTool = defs.find((t) => t.name === "search_library");
  assert.ok(statsTool.inputSchema.properties.statistics);
  const statsSchema = statsTool.inputSchema.properties.statistics;
  assert.equal(statsSchema.type, "object");
  assert.equal(statsSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(statsSchema.properties).sort(), ["limit", "scanLimit"]);
  assert.equal(statsSchema.properties.limit.minimum, 1);
  assert.equal(statsSchema.properties.limit.maximum, 100);
  assert.equal(statsSchema.properties.limit.default, 20);
  assert.equal(statsSchema.properties.scanLimit.minimum, 1);
  assert.equal(statsSchema.properties.scanLimit.maximum, 20000);
  assert.equal(statsSchema.properties.scanLimit.default, 20000);
  assert.equal(statsTool.inputSchema.properties.q.type, "string");
  assert.equal("statistics" in (statsTool.inputSchema.required || []), false);
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(statsTool.inputSchema);
  assert.equal(validate({ statistics: { limit: 5, scanLimit: 100 } }), true);
  assert.equal(validate({ statistics: {}, libraryID: 1 }), true);
  assert.equal(validate({ statistics: null }), false);
  assert.equal(validate({ statistics: [] }), false);
  assert.equal(validate({ statistics: { unknown: 1 } }), false);
  assert.equal(validate({ statistics: { limit: 0 } }), false);
  assert.equal(validate({ statistics: { limit: 101 } }), false);
  assert.equal(validate({ statistics: { limit: 1.5 } }), false);
  assert.equal(validate({ statistics: { limit: "5" } }), false);
  assert.equal(validate({ statistics: { scanLimit: 20001 } }), false);
  const statsModule = await optionalBundle("libraryStatistics.ts");
  assert.ok(statsModule);
  assert.equal(typeof statsModule.handleLibraryStatistics, "function");
  assert.equal(typeof statsModule.parseLibraryStatisticsRequest, "function");
  assert.equal(typeof statsModule.LibraryStatisticsError, "function");
  const source = readFileSync(join(MODULES, "libraryStatistics.ts"), "utf8");
  const forbidden = [
    ["Zotero", ".DB"].join(""),
    ["execute", "Transaction"].join(""),
    ["new", "Function"].join(" "),
    ["fetch", "("].join(""),
    ["XML", "HttpRequest"].join(""),
    ["Zotero", ".HTTP"].join(""),
    ["import", "FromURL"].join(""),
    ["download", "File"].join(""),
    ["add", "AvailablePDF"].join(""),
    ["add", "AvailableFile"].join(""),
    ["resolve", "_identifier"].join(""),
    ["eval", "("].join(""),
    ["Components", ".classes"].join(""),
    ["Services", ".io"].join(""),
    ["window", ".open"].join(""),
    "_readers",
    "_internalReader",
    "mergeItems",
    ["Zotero", ".Items.merge"].join(""),
    "setLocation",
    ["Zotero", ".File.putContents"].join(""),
    "OS.File",
    "saveTx",
    "eraseTx",
    "setField",
    "addTag",
    "addRelation",
    "addToCollection",
    "deleted =",
    ".deleted=",
    "library_update",
  ];
  for (const token of forbidden) assert.equal(source.includes(token), false, "forbidden token " + token);
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(source), false);
  const serverSource = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  assert.equal(serverSource.includes("name: 'library_update'"), false);
  assert.equal(JSON.stringify(access.TOOL_ACCESS).includes("library_update"), false);
  const accessSource = readFileSync(join(MODULES, "toolAccess.ts"), "utf8");
  assert.equal(/"M12"/.test(accessSource), false);
});

test("M12 statistics: strict runtime validation rejects every mixed search parameter and malformed statistics without echo or native calls", async () => {
  resetState();
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const call = async (args) => {
    const res = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_library", arguments: args } });
    return res;
  };
  const invalidCases = [
    ["q", { statistics: {}, q: SENTINEL }],
    ["title", { statistics: {}, title: SENTINEL }],
    ["creator", { statistics: {}, creator: SENTINEL }],
    ["year", { statistics: {}, year: 2020 }],
    ["itemType", { statistics: {}, itemType: "book" }],
    ["tag", { statistics: {}, tag: SENTINEL }],
    ["tags", { statistics: {}, tags: [SENTINEL] }],
    ["collection", { statistics: {}, collection: "AAAA" }],
    ["collectionID", { statistics: {}, collectionID: 1 }],
    ["key", { statistics: {}, key: "AAAA" }],
    ["itemID", { statistics: {}, itemID: 1 }],
    ["fulltext", { statistics: {}, fulltext: SENTINEL }],
    ["includeAttachments", { statistics: {}, includeAttachments: true }],
    ["includeNotes", { statistics: {}, includeNotes: true }],
    ["relevanceScoring", { statistics: {}, relevanceScoring: true }],
    ["sort", { statistics: {}, sort: "date" }],
    ["direction", { statistics: {}, direction: "asc" }],
    ["mode", { statistics: {}, mode: "minimal" }],
    ["trashScope", { statistics: {}, trashScope: "active" }],
    ["conditions", { statistics: {}, conditions: { all: [] } }],
    ["contentSearch", { statistics: {}, contentSearch: { groups: [] } }],
    ["targetMode", { statistics: {}, targetMode: "source" }],
    ["savedSearchKey", { statistics: {}, savedSearchKey: "AAAA" }],
    ["limit", { statistics: {}, limit: 5 }],
    ["offset", { statistics: {}, offset: 0 }],
    ["duplicateDetection", { statistics: {}, duplicateDetection: {} }],
    ["null_stats", { statistics: null }],
    ["array_stats", { statistics: [] }],
    ["bool_stats", { statistics: true }],
    ["string_stats", { statistics: "x" }],
    ["number_stats", { statistics: 1 }],
    ["unknown_nested", { statistics: { unknown: 1 } }],
    ["limit_zero", { statistics: { limit: 0 } }],
    ["limit_101", { statistics: { limit: 101 } }],
    ["limit_float", { statistics: { limit: 1.5 } }],
    ["limit_nan", { statistics: { limit: NaN } }],
    ["limit_inf", { statistics: { limit: Infinity } }],
    ["limit_str", { statistics: { limit: "5" } }],
    ["limit_bool", { statistics: { limit: true } }],
    ["scan_zero", { statistics: { scanLimit: 0 } }],
    ["scan_20001", { statistics: { scanLimit: 20001 } }],
    ["scan_float", { statistics: { scanLimit: 10.2 } }],
    ["scan_str", { statistics: { scanLimit: "10" } }],
    ["libraryID_str", { statistics: {}, libraryID: String(1) }],
    ["libraryID_zero", { statistics: {}, libraryID: 0 }],
    ["libraryID_float", { statistics: {}, libraryID: 1.5 }],
    ["libraryRef_bad", { statistics: {}, libraryRef: "group/0" }],
    ["conflict_user", { statistics: {}, libraryRef: "user", libraryID: 2 }],
    ["conflict_group_unknown", { statistics: {}, libraryRef: "group/9999", libraryID: 1 }],
    ["unknown_library", { statistics: {}, libraryID: 9999 }],
  ];
  for (const [label, args] of invalidCases) {
    const res = await call(args);
    const expected = label.startsWith("conflict_") ? "conflicting_library" : label.startsWith("unknown_library") ? "unknown_library" : "invalid_request";
    assert.equal(res.error?.code, -32603, label);
    assert.equal(res.error?.data?.code, expected, label);
    assert.match(res.error?.message || "", new RegExp("^Error executing search_library: " + expected + ": "), label);
    assert.equal(JSON.stringify({ m: res.error?.message, d: res.error?.data }).includes(SENTINEL), false, label);
  }
  assert.equal(state.itemsGetAllCalls, 0);
  assert.equal(state.collectionsGetByLibraryCalls, 0);
  assert.equal(state.setterCalls, 0);
  const direct = await optionalBundle("libraryStatistics.ts");
  assert.ok(direct);
  for (const bad of [null, [], true, "x", 1, { statistics: {}, extra: 1 }]) {
    assert.throws(() => direct.parseLibraryStatisticsRequest(bad), (e) => e.code === "invalid_request");
  }
});

test("M12 statistics: counts, types, tags, collections, annotations and growth are exact with deterministic sorting and no annotation text leakage", async () => {
  resetState();
  state.collections = [
    makeCollection(10, "COLB", "Beta"),
    makeCollection(11, "COLA", "Alpha"),
    makeCollection(12, "COLEMPTY", "Empty"),
  ];
  state.fieldValidity = (fieldID, typeID) => !(typeID === 6 && fieldID === 15);
  // Regular 1: journalArticle, collections 10+11, tags manual+auto+duplicate, annotation?
  const r1 = makeItem(baseItem(101, {
    itemTypeID: 1,
    fields: { date: "2021-03", publicationTitle: "  Journal   A " },
    collections: [10, 11, 10],
    tags: [
      { tag: "alpha", type: 0 },
      { tag: "autoTag", type: 1 },
      { tag: "dup", type: 1 },
      { tag: "dup", type: 0 },
      { tag: "", type: 0 },
    ],
    dateAdded: "2024-01-10 00:00:00",
  }));
  // Regular 2: book, collection 10, tags auto+manual missing type
  const r2 = makeItem(baseItem(102, {
    itemTypeID: 2,
    fields: { date: "2019", publicationTitle: "Journal A".normalize("NFKC") },
    collections: [10],
    tags: [
      { tag: "autoTag", type: 1 },
      { tag: "legacyManual" },
      { tag: "alpha", type: 0 },
    ],
    dateAdded: "2024-02-29 23:30:00",
  }));
  // Regular 3: thesis, unfiled, no journal valid, tags none, old date
  const r3 = makeItem(baseItem(103, {
    itemTypeID: 6,
    fields: { date: "not-a-year", publicationTitle: SENTINEL },
    collections: [],
    tags: [],
    dateAdded: "2022-06-01 12:00:00",
  }));
  // Attachment child and standalone
  const a1 = makeItem({ id: 201, key: "ATT00001", kind: "attachment", parentItemID: 101, dateAdded: "2023-05-01 00:00:00" });
  const a2 = makeItem({ id: 202, key: "ATT00002", kind: "attachment", parentItemID: null, dateAdded: "2024-03-01 00:00:00" });
  // Notes child and standalone
  const n1 = makeItem({ id: 301, key: "NOTE0001", kind: "note", parentItemID: 101, dateAdded: "2024-03-02 00:00:00" });
  const n2 = makeItem({ id: 302, key: "NOTE0002", kind: "note", parentItemID: null, dateAdded: "2024-03-03 00:00:00" });
  // Annotations: types/colors/comment/text
  const ann1 = makeItem({ id: 401, key: "ANN00001", kind: "annotation", dateAdded: "2024-03-04 00:00:00", annotationType: "highlight", annotationColor: "#FFD400", annotationComment: SENTINEL + "_COMMENT", annotationText: SENTINEL + "_TEXT" });
  const ann2 = makeItem({ id: 402, key: "ANN00002", kind: "annotation", dateAdded: "2024-03-05 00:00:00", annotationType: "highlight", annotationColor: "#ffd400", annotationComment: "", annotationText: "x" });
  const ann3 = makeItem({ id: 403, key: "ANN00003", kind: "annotation", dateAdded: "2024-03-06 00:00:00", annotationType: "underline", annotationColor: null, annotationComment: "   ", annotationText: "" });
  const ann4 = makeItem({ id: 404, key: "ANN00004", kind: "annotation", dateAdded: "bad-date", annotationType: "", annotationColor: "", annotationComment: null, annotationText: null });
  const other = makeItem({ id: 501, key: "OTH00001", kind: "other", dateAdded: undefined });
  for (const item of [r1, r2, r3, a1, a2, n1, n2, ann1, ann2, ann3, ann4, other]) state.items.push(item);

  const module = await optionalBundle("libraryStatistics.ts");
  assert.ok(module && typeof module.handleLibraryStatistics === "function");
  const result = await module.handleLibraryStatistics({ statistics: { limit: 2 } });
  assert.equal(result.success, true);
  assert.equal(result.readOnly, true);
  assert.equal(result.executed, false);
  assert.equal(result.mode, "statistics");
  assert.equal(result.version, 1);
  const s = result.statistics;
  assert.equal(s.version, 1);
  assert.equal(s.libraryID, 1);
  assert.equal(s.scanLimit, 20000);
  assert.equal(s.complete, true);
  assert.equal(s.truncated, false);
  assert.equal(s.truncatedItems, 0);
  assert.deepEqual(s.counts, {
    activeItems: 12,
    scannedItems: 12,
    regularItems: 3,
    attachments: 2,
    childAttachments: 1,
    standaloneAttachments: 1,
    notes: 2,
    childNotes: 1,
    standaloneNotes: 1,
    annotations: 4,
    otherItems: 1,
    collections: 3,
    regularTagLinks: 7,
    distinctRegularTags: 4,
  });
  assert.deepEqual(s.types, {
    totalDistinct: 3,
    items: [
      { itemType: "journalArticle", count: 1 },
      { itemType: "book", count: 1 },
      { itemType: "thesis", count: 1 },
    ].sort((a, b) => b.count - a.count || (a.itemType < b.itemType ? -1 : 1)),
  });
  // Collections sorted by count desc then key asc, limit applies to items.
  assert.deepEqual(s.collections, {
    limit: 2,
    totalDistinct: 2,
    returned: 2,
    hasMore: false,
    emptyCollections: 1,
    unfiledCount: 1,
    items: [
      { collectionKey: "COLB", name: "Beta", count: 2 },
      { collectionKey: "COLA", name: "Alpha", count: 1 },
    ],
  });
  assert.deepEqual(s.tags, {
    limit: 2,
    totalDistinct: 4,
    returned: 2,
    hasMore: true,
    regularTagLinks: 7,
    items: [
      { tag: "alpha", count: 2, manualCount: 2, automaticCount: 0 },
      { tag: "autoTag", count: 2, manualCount: 0, automaticCount: 2 },
    ],
  });
  assert.equal(s.tags.items.some((t) => t.tag === "dup" || t.tag === "legacyManual"), false);
  // Annotation facets
  assert.equal(s.annotations.total, 4);
  assert.equal(s.annotations.withComment, 1);
  assert.equal(s.annotations.withText, 2);
  assert.deepEqual(s.annotations.byType, [
    { type: "highlight", count: 2 },
    { type: "underline", count: 1 },
    { type: "unknown", count: 1 },
  ]);
  assert.deepEqual(s.annotations.byColor, [
    { color: "#ffd400", count: 2 },
    { color: "none", count: 2 },
  ]);
  // Growth: UTC buckets and 24-month window from latest regular month 2024-02.
  assert.deepEqual(s.growth.regularItemsByYear, [
    { year: "2022", count: 1 },
    { year: "2024", count: 2 },
  ]);
  assert.deepEqual(s.growth.regularItemsByMonth, [
    { month: "2022-06", count: 1 },
    { month: "2024-01", count: 1 },
    { month: "2024-02", count: 1 },
  ]);
  assert.deepEqual(s.growth.attachmentsByYear, [
    { year: "2023", count: 1 },
    { year: "2024", count: 1 },
  ]);
  assert.equal(s.growth.earliestDateAdded, new Date(Date.parse("2022-06-01 12:00:00")).toISOString());
  assert.equal(s.growth.latestDateAdded, new Date(Date.parse("2024-02-29 23:30:00")).toISOString());
  assert.equal(s.growth.invalidDateAddedCount, 2);
  // Response never includes raw annotation comments/text or journal title/abstract.
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(SENTINEL), false);
  assert.equal(r1.calls.getField.every((f) => f === "date" || f === "publicationTitle"), true);
  assert.equal(r2.calls.getField.every((f) => f === "date" || f === "publicationTitle"), true);
  assert.equal(r3.calls.getField.every((f) => f === "date" || f === "publicationTitle"), true);
  assert.equal(state.itemsGetAllCalls, 1);
  assert.deepEqual(state.itemsGetAllArgs, [1, false, false, false]);
  assert.equal(state.collectionsGetByLibraryCalls, 1);
  assert.deepEqual(state.collectionsGetByLibraryArgs, [1, true, false]);
  for (const item of [r1, r2, r3, a1, a2, n1, n2, ann1, ann2, ann3, ann4, other]) {
    assert.equal(item.calls.loadAllData, 1);
  }
  assert.equal(state.setterCalls, 0);
});

test("M12 statistics: authors normalize names/case and deduplicate per item with fieldMode and limit/hasMore", async () => {
  resetState();
  state.collections = [];
  state.items.push(makeItem(baseItem(101, {
    creators: [
      { creatorTypeID: 1, lastName: "Smith", firstName: "Jane", fieldMode: 0 },
      { creatorTypeID: 2, lastName: "Editor", firstName: "E", fieldMode: 0 },
      { creatorTypeID: 1, lastName: "Smith", firstName: "Jane", fieldMode: 0 },
      { creatorType: "author", name: "Org Author" },
      { creatorTypeID: 1, lastName: "Single", firstName: "", fieldMode: 1 },
      { creatorTypeID: 1, lastName: "", firstName: "", name: "Fallback One", fieldMode: 1 },
      { creatorTypeID: 1, lastName: "", firstName: "", name: "Fallback Two", fieldMode: 0 },
      { creatorTypeID: 1, lastName: "", firstName: "", name: "   ", fieldMode: 0 },
      { creatorTypeID: 1, lastName: "\uff26\uff55\uff4c\uff4c", firstName: "\uff2e\uff41\uff4d\uff45", fieldMode: 0 },
    ],
  })));
  state.items.push(makeItem(baseItem(102, {
    creators: [
      { creatorTypeID: 1, lastName: "\uff33\uff4d\uff49\uff54\uff48", firstName: "\uff2a\uff41\uff4e\uff45", fieldMode: 0 },
      { creatorTypeID: 1, lastName: "smith", firstName: "jane", fieldMode: 0 },
    ],
  })));
  state.items.push(makeItem(baseItem(103, {
    creators: [
      { creatorTypeID: 1, lastName: "Smith", firstName: "Jane", fieldMode: 0 },
      { creatorTypeID: 1, lastName: "\u674e", firstName: "\u660e", fieldMode: 0 },
    ],
  })));
  const module = await optionalBundle("libraryStatistics.ts");
  assert.ok(module && typeof module.handleLibraryStatistics === "function");
  const result = await module.handleLibraryStatistics({ statistics: { limit: 100 } });
  const authors = result.statistics.authors;
  const sorted = [
    { name: "Smith Jane", count: 3 },
    { name: "Full Name", count: 1 },
    { name: "Org Author", count: 1 },
    { name: "Single", count: 1 },
    { name: "Fallback One", count: 1 },
    { name: "Fallback Two", count: 1 },
    { name: "smith jane", count: 1 },
    { name: "\u674e \u660e", count: 1 },
  ].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  assert.equal(authors.limit, 100);
  assert.equal(authors.totalDistinct, 8);
  assert.equal(authors.returned, 8);
  assert.equal(authors.hasMore, false);
  assert.deepEqual(authors.items, sorted);
  const limited = await module.handleLibraryStatistics({ statistics: { limit: 2 } });
  assert.equal(limited.statistics.authors.limit, 2);
  assert.equal(limited.statistics.authors.returned, 2);
  assert.equal(limited.statistics.authors.hasMore, true);
  assert.equal(limited.statistics.authors.totalDistinct, 8);
  assert.deepEqual(limited.statistics.authors.items, sorted.slice(0, 2));
});

test("M12 statistics: years and journals follow field validity, normalization, missing counts and sorted output", async () => {
  resetState();
  state.collections = [];
  state.fieldValidity = (fieldID, typeID) => !(typeID === 6 && fieldID === 15);
  const thesisItem = makeItem(baseItem(105, { itemTypeID: 6, fields: { date: 2022, publicationTitle: "Should Not Be Read" } }));
  state.items.push(makeItem(baseItem(101, { itemTypeID: 1, fields: { date: "Published 2021-05-01", publicationTitle: "  \uff21\uff22\uff23   Journal " } })));
  state.items.push(makeItem(baseItem(102, { itemTypeID: 1, fields: { date: "1999", publicationTitle: "ABC Journal" } })));
  state.items.push(makeItem(baseItem(103, { itemTypeID: 1, fields: { date: "2021", publicationTitle: "   " } })));
  state.items.push(makeItem(baseItem(104, { itemTypeID: 7, fields: { date: "2024", publicationTitle: "ABC Journal" } })));
  state.items.push(thesisItem);
  state.items.push(makeItem(baseItem(106, { itemTypeID: 1, fields: { date: "no year here", publicationTitle: null } })));
  state.items.push(makeItem(baseItem(107, { itemTypeID: 7, fields: { date: "2000-01", publicationTitle: "Other Journal" } })));
  const module = await optionalBundle("libraryStatistics.ts");
  assert.ok(module && typeof module.handleLibraryStatistics === "function");
  const result = await module.handleLibraryStatistics({ statistics: { limit: 1 } });
  const years = result.statistics.years;
  assert.equal(years.totalDated, 5);
  assert.equal(years.unknownCount, 2);
  assert.deepEqual(years.items, [
    { year: 1999, count: 1 },
    { year: 2000, count: 1 },
    { year: 2021, count: 2 },
    { year: 2024, count: 1 },
  ]);
  const journals = result.statistics.journals;
  assert.equal(journals.limit, 1);
  assert.equal(journals.totalDistinct, 2);
  assert.equal(journals.returned, 1);
  assert.equal(journals.hasMore, true);
  assert.equal(journals.missingCount, 3);
  assert.deepEqual(journals.items, [{ journal: "ABC Journal", count: 3 }]);
  assert.equal(thesisItem.calls.getField.includes("publicationTitle"), false);
  const all = await module.handleLibraryStatistics({ statistics: { limit: 100 } });
  assert.deepEqual(all.statistics.journals.items, [
    { journal: "ABC Journal", count: 3 },
    { journal: "Other Journal", count: 1 },
  ]);
  assert.equal(all.statistics.journals.totalDistinct, 2);
  assert.equal(all.statistics.journals.returned, 2);
  assert.equal(all.statistics.journals.hasMore, false);
});

test("M12 statistics: facet sorting ties, limits 1/100, scanLimit truncation, empty library and read-only group library resolution", async () => {
  let module = await optionalBundle("libraryStatistics.ts");
  assert.ok(module && typeof module.handleLibraryStatistics === "function");

  // Empty library
  resetState();
  const empty = await module.handleLibraryStatistics({ statistics: {} });
  assert.equal(empty.statistics.complete, true);
  assert.equal(empty.statistics.truncated, false);
  assert.equal(empty.statistics.truncatedItems, 0);
  assert.deepEqual(empty.statistics.counts, {
    activeItems: 0, scannedItems: 0, regularItems: 0, attachments: 0,
    childAttachments: 0, standaloneAttachments: 0, notes: 0, childNotes: 0,
    standaloneNotes: 0, annotations: 0, otherItems: 0, collections: 0,
    regularTagLinks: 0, distinctRegularTags: 0,
  });
  assert.deepEqual(empty.statistics.types, { totalDistinct: 0, items: [] });
  assert.deepEqual(empty.statistics.authors, { limit: 20, totalDistinct: 0, returned: 0, hasMore: false, items: [] });
  assert.deepEqual(empty.statistics.years, { totalDated: 0, unknownCount: 0, items: [] });
  assert.deepEqual(empty.statistics.journals, { limit: 20, totalDistinct: 0, returned: 0, hasMore: false, missingCount: 0, items: [] });
  assert.deepEqual(empty.statistics.collections, { limit: 20, totalDistinct: 0, returned: 0, hasMore: false, emptyCollections: 0, unfiledCount: 0, items: [] });
  assert.deepEqual(empty.statistics.tags, { limit: 20, totalDistinct: 0, returned: 0, hasMore: false, regularTagLinks: 0, items: [] });
  assert.deepEqual(empty.statistics.annotations, { total: 0, withComment: 0, withText: 0, byType: [], byColor: [] });
  assert.deepEqual(empty.statistics.growth, { regularItemsByYear: [], regularItemsByMonth: [], attachmentsByYear: [], earliestDateAdded: null, latestDateAdded: null, invalidDateAddedCount: 0 });

  // Truncation: items out of order, scanLimit applies to id ascending.
  resetState();
  state.collections = [];
  state.items.push(makeItem(baseItem(30, { itemTypeID: 3, kind: "attachment", parentItemID: null, dateAdded: "2025-03-01 00:00:00" })));
  state.items.push(makeItem(baseItem(10, { itemTypeID: 2, dateAdded: "2025-01-01 00:00:00", tags: [{ tag: "t" }], collections: [] })));
  state.items.push(makeItem(baseItem(20, { itemTypeID: 1, dateAdded: "2025-02-01 00:00:00", tags: [{ tag: "t" }, { tag: "u" }] })));
  state.items.push(makeItem(baseItem(40, { itemTypeID: 2, dateAdded: "2025-04-01 00:00:00" })));
  const trunc = await module.handleLibraryStatistics({ statistics: { limit: 1, scanLimit: 3 } });
  const ts = trunc.statistics;
  assert.equal(ts.scanLimit, 3);
  assert.equal(ts.complete, false);
  assert.equal(ts.truncated, true);
  assert.equal(ts.truncatedItems, 1);
  assert.equal(ts.counts.activeItems, 4);
  assert.equal(ts.counts.scannedItems, 3);
  assert.equal(ts.counts.regularItems, 2);
  assert.equal(ts.counts.attachments, 1);
  assert.equal(ts.counts.regularTagLinks, 3);
  assert.equal(ts.counts.distinctRegularTags, 2);
  assert.deepEqual(ts.types, {
    totalDistinct: 2,
    items: [{ itemType: "book", count: 1 }, { itemType: "journalArticle", count: 1 }],
  });
  assert.equal(ts.tags.limit, 1);
  assert.equal(ts.tags.returned, 1);
  assert.equal(ts.tags.hasMore, true);
  assert.equal(ts.tags.totalDistinct, 2);
  assert.deepEqual(ts.tags.items, [{ tag: "t", count: 2, manualCount: 2, automaticCount: 0 }]);
  assert.equal(state.itemsGetAllCalls, 1);

  // Group read-only library allowed, libraryID/libraryRef agree.
  resetState();
  state.collections = [makeCollection(10, "GRPCOL", "Group Col", 2)];
  state.items.push(makeItem(baseItem(101, { libraryID: 2, fields: { date: "2023", publicationTitle: "Group J" }, collections: [10] })));
  const grp = await module.handleLibraryStatistics({ statistics: {}, libraryRef: "group/77" });
  assert.equal(grp.statistics.libraryID, 2);
  assert.equal(grp.statistics.counts.regularItems, 1);
  assert.equal(grp.statistics.collections.items[0].collectionKey, "GRPCOL");
  assert.equal(state.itemsGetAllArgs[0], 2);
  const grp2 = await module.handleLibraryStatistics({ statistics: {}, libraryRef: "group/77", libraryID: 2 });
  assert.equal(grp2.statistics.libraryID, 2);
  await expectStatsError(module.handleLibraryStatistics({ statistics: {}, libraryRef: "user", libraryID: 2 }), "conflicting_library");
  await expectStatsError(module.handleLibraryStatistics({ statistics: {}, libraryRef: "group/88" }), "unknown_library");
  await expectStatsError(module.handleLibraryStatistics({ statistics: {}, libraryID: 999 }), "unknown_library");
});

test("M12 statistics: native API absence, throws and shape anomalies fail closed with stable codes and no sentinels", async () => {
  const module = await optionalBundle("libraryStatistics.ts");
  assert.ok(module && typeof module.handleLibraryStatistics === "function");
  const scenarios = [
    ["getAll_missing", () => { state.itemsGetAllMissing = true; delete globalThis.Zotero.Items.getAll; }, "native_api_unavailable"],
    ["getAll_throws", () => { state.itemsGetAllThrows = true; }, "native_api_shape_unexpected"],
    ["collections_missing", () => { state.collectionsGetByLibraryMissing = true; delete globalThis.Zotero.Collections.getByLibrary; }, "native_api_unavailable"],
    ["collections_throws", () => { state.collectionsGetByLibraryThrows = true; }, "native_api_shape_unexpected"],
    ["item_not_object", () => { state.items.push(null); }, "native_api_shape_unexpected"],
    ["item_bad_id", () => { state.items.push(makeItem({ id: 0, key: "K", libraryID: 1 })); }, "native_api_shape_unexpected"],
    ["item_bad_key", () => { state.items.push(makeItem({ id: 3, key: "", libraryID: 1 })); }, "native_api_shape_unexpected"],
    ["item_wrong_library", () => { state.items.push(makeItem({ id: 3, key: "K3", libraryID: 9 })); }, "native_api_shape_unexpected"],
    ["load_missing", () => { const it = makeItem(baseItem(4)); delete it.loadAllData; state.items.push(it); }, "native_api_unavailable"],
    ["load_throws", () => { state.items.push(makeItem(baseItem(5, { loadThrows: true }))); }, "native_api_shape_unexpected"],
    ["classify_missing", () => { const it = makeItem(baseItem(6)); delete it.isNote; state.items.push(it); }, "native_api_unavailable"],
    ["classify_throws", () => { state.items.push(makeItem(baseItem(7, { classifyThrows: true }))); }, "native_api_shape_unexpected"],
    ["classify_non_bool", () => { state.items.push(makeItem(baseItem(8, { classifyOverride: { regular: "yes", attachment: false, note: false, annotation: false } }))); }, "native_api_shape_unexpected"],
    ["classify_multiple", () => { state.items.push(makeItem(baseItem(9, { classifyOverride: { regular: true, attachment: true, note: false, annotation: false } }))); }, "native_api_shape_unexpected"],
    ["itemtype_missing", () => { state.itemTypesMissing = true; delete globalThis.Zotero.ItemTypes; state.items.push(makeItem(baseItem(10))); }, "native_api_unavailable"],
    ["itemtype_throws", () => { state.itemTypesThrows = true; state.items.push(makeItem(baseItem(11))); }, "native_api_shape_unexpected"],
    ["creators_missing", () => { const it = makeItem(baseItem(12)); delete it.getCreators; state.items.push(it); }, "native_api_unavailable"],
    ["creators_throws", () => { state.items.push(makeItem(baseItem(13, { creatorsThrows: true }))); }, "native_api_shape_unexpected"],
    ["creators_non_array", () => { state.items.push(makeItem(baseItem(14, { creatorsValue: {} }))); }, "native_api_shape_unexpected"],
    ["creator_bad_entry", () => { state.items.push(makeItem(baseItem(15, { creators: [null] }))); }, "native_api_shape_unexpected"],
    ["creator_type_api_missing", () => { state.creatorTypesMissing = true; delete globalThis.Zotero.CreatorTypes; state.items.push(makeItem(baseItem(16, { creators: [{ creatorTypeID: 1, lastName: "A", firstName: "B", fieldMode: 0 }] }))); }, "native_api_unavailable"],
    ["creator_type_throws", () => { state.creatorTypesThrows = true; state.items.push(makeItem(baseItem(17, { creators: [{ creatorTypeID: 1, lastName: "A", firstName: "B", fieldMode: 0 }] }))); }, "native_api_shape_unexpected"],
    ["fields_missing", () => { state.itemFieldsMissing = true; delete globalThis.Zotero.ItemFields; state.items.push(makeItem(baseItem(18))); }, "native_api_unavailable"],
    ["fields_throws", () => { state.itemFieldsThrows = true; state.items.push(makeItem(baseItem(19))); }, "native_api_shape_unexpected"],
    ["getField_missing", () => { const it = makeItem(baseItem(20)); delete it.getField; state.items.push(it); }, "native_api_unavailable"],
    ["getField_throws", () => { state.items.push(makeItem(baseItem(21, { fieldThrows: ["date"] }))); }, "native_api_shape_unexpected"],
    ["tags_missing", () => { const it = makeItem(baseItem(22)); delete it.getTags; state.items.push(it); }, "native_api_unavailable"],
    ["tags_throws", () => { state.items.push(makeItem(baseItem(23, { tagsThrows: true }))); }, "native_api_shape_unexpected"],
    ["tags_non_array", () => { state.items.push(makeItem(baseItem(24, { tagsValue: {} }))); }, "native_api_shape_unexpected"],
    ["tag_bad_type", () => { state.items.push(makeItem(baseItem(25, { tags: [{ tag: "x", type: 2 }] }))); }, "native_api_shape_unexpected"],
    ["tag_non_string", () => { state.items.push(makeItem(baseItem(26, { tags: [{ tag: 5 }] }))); }, "native_api_shape_unexpected"],
    ["collections_item_missing", () => { const it = makeItem(baseItem(27)); delete it.getCollections; state.items.push(it); }, "native_api_unavailable"],
    ["collections_item_throws", () => { state.items.push(makeItem(baseItem(28, { collectionsThrows: true }))); }, "native_api_shape_unexpected"],
    ["collections_item_non_array", () => { state.items.push(makeItem(baseItem(29, { collectionsValue: "x" }))); }, "native_api_shape_unexpected"],
    ["collections_unknown_id", () => { state.items.push(makeItem(baseItem(30, { collections: [999] }))); }, "native_api_shape_unexpected"],
    ["collections_deleted_shape", () => { state.collections = [makeCollection(10, "C", "C", 1, true)]; }, "native_api_shape_unexpected"],
    ["collections_bad_library", () => { state.collections = [makeCollection(10, "C", "C", 9)]; }, "native_api_shape_unexpected"],
    ["collections_bad_key", () => { state.collections = [{ id: 10, key: "", name: "C", libraryID: 1, deleted: false }]; }, "native_api_shape_unexpected"],
    ["annotation_throws", () => { const it = makeItem({ id: 40, key: "ANN40", kind: "annotation", dateAdded: "2024-01-01 00:00:00", annotationGetterThrows: true }); state.items.push(it); }, "native_api_shape_unexpected"],
    ["parent_invalid", () => { state.items.push(makeItem({ id: 41, key: "ATT41", kind: "attachment", parentItemID: "bad", dateAdded: "2024-01-01 00:00:00" })); }, "native_api_shape_unexpected"],
    ["items_bad_itemTypeID", () => { state.items.push(makeItem(baseItem(42, { itemTypeID: 0 }))); }, "native_api_shape_unexpected"],
    ["item_id_throws", () => { state.items.push(makeItem(baseItem(43, { idThrows: true }))); }, "native_api_shape_unexpected"],
    ["item_key_throws", () => { state.items.push(makeItem(baseItem(44, { keyThrows: true }))); }, "native_api_shape_unexpected"],
    ["item_library_throws", () => { state.items.push(makeItem(baseItem(45, { libraryIDThrows: true }))); }, "native_api_shape_unexpected"],
  ];
  for (const [label, setup, expected] of scenarios) {
    resetState();
    state.collections = [];
    setup();
    const error = await expectStatsError(module.handleLibraryStatistics({ statistics: {} }), expected, label);
    assert.equal(String(error.message).includes(NATIVE_ERROR), false, label);
    assert.equal(String(error.message).includes(SENTINEL), false, label);
  }
  // Empty collections array with throwing entry getter
  resetState();
  const badCol = { id: 10, get key() { throw new Error(NATIVE_ERROR); }, name: "C", libraryID: 1, deleted: false };
  state.collections = [badCol];
  await expectStatsError(module.handleLibraryStatistics({ statistics: {} }), "native_api_shape_unexpected");
});

test("M12 statistics: server branch precedes duplicateDetection, logs safe counts and emits exact -32603 envelope", async () => {
  resetState();
  state.collections = [makeCollection(10, "COL1", "Col One")];
  state.items.push(makeItem(baseItem(101, { fields: { date: "2020", publicationTitle: "J" }, collections: [10], tags: [{ tag: "T", type: 0 }], dateAdded: "2024-01-01 00:00:00" })));
  state.items.push(makeItem({ id: 201, key: "ATT201", kind: "attachment", parentItemID: 101, dateAdded: "2024-01-02 00:00:00" }));
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const call = async (args) => server.processRequest({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search_library", arguments: args } });

  const ok = await call({ statistics: { limit: 5 } });
  assert.equal(ok.error, undefined);
  const data = JSON.parse(ok.result.content[0].text);
  assert.equal(data.success, true);
  assert.equal(data.statistics.counts.regularItems, 1);
  assert.equal(data.statistics.authors.limit, 5);
  assert.ok(logs.some((line) => line === "[StreamableMCP] search_library statistics verified scanned=2 regular=1 complete=true limit=5"));

  logs.length = 0;
  const conflict = await call({ statistics: {}, q: SENTINEL });
  assert.equal(conflict.error.code, -32603);
  assert.equal(conflict.error.data.code, "invalid_request");
  assert.equal(conflict.error.message, "Error executing search_library: invalid_request: statistics cannot be combined with other search parameters");
  assert.ok(logs.some((line) => line === "[StreamableMCP] search_library statistics rejected: invalid_request"));
  assert.equal(JSON.stringify(conflict).includes(SENTINEL), false);
  assert.equal(JSON.stringify(conflict).includes("Search"), false);

  // Statistics takes priority over duplicateDetection (never reaches duplicate handler).
  const both = await call({ statistics: {}, duplicateDetection: { limit: 1 } });
  assert.equal(both.error.code, -32603);
  assert.equal(both.error.data.code, "invalid_request");
  assert.equal(state.setterCalls, 0);

  // Invalid library path logs rejected code and returns exact envelope.
  logs.length = 0;
  const unknown = await call({ statistics: {}, libraryID: 9999 });
  assert.equal(unknown.error.code, -32603);
  assert.equal(unknown.error.data.code, "unknown_library");
  assert.match(unknown.error.message, /^Error executing search_library: unknown_library: /);
  assert.ok(logs.some((line) => line === "[StreamableMCP] search_library statistics rejected: unknown_library"));
  assert.equal(state.setterCalls, 0);
});

test("M12 statistics: statistics is optional and omitted calls keep old schema properties and tool access untouched", async () => {
  resetState();
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const statsTool = server.getToolDefinitions().find((t) => t.name === "search_library");
  for (const name of ["q", "title", "titleOperator", "yearRange", "fulltext", "fulltextMode", "fulltextOperator", "itemType", "includeAttachments", "mode", "relevanceScoring", "sort", "limit", "offset", "savedSearchKey", "targetMode", "trashScope", "conditions", "contentSearch", "duplicateDetection", "libraryID", "libraryRef", "itemID", "collectionID", "savedSearchID"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(statsTool.inputSchema.properties, name), true, "old property " + name);
  }
  assert.equal(statsTool.inputSchema.properties.statistics.type, "object");
  assert.equal(statsTool.inputSchema.additionalProperties, undefined);
  const defs = server.getToolDefinitions();
  assert.equal(defs.at(-1).name, "papervault_export");
  assert.deepEqual(defs.slice(-6, -1).map((t) => t.name), ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"]);
  assert.equal(defs.at(-7).name, "batch_task_control");
  assert.equal(defs.at(-8).name, "batch_task");
  assert.equal(defs.at(-9).name, "audit_library");
  assert.equal(defs.at(-10).name, "record_paper_decisions");
  assert.equal(defs.at(-11).name, "review_coverage");
  assert.equal(defs.at(-12).name, "undo");
  assert.equal(defs.at(-13).name, "operation_log");
  assert.equal(defs.at(-14).name, "write_library_settings");
  assert.equal(defs.at(-15).name, "library_settings");
  assert.equal(defs.at(-16).name, "library_cite");
  assert.equal(defs.at(-17).name, "library_delete");
  assert.equal(defs.filter((t) => t.name === "library_settings").length, 1);
  assert.equal(defs.filter((t) => t.name === "write_library_settings").length, 1);
  assert.equal(defs.some((t) => t.name === "library_update"), false);
});
