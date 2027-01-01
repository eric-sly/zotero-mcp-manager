// Run with node --test scripts/test-type-change-preview.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const prefs = new Map();
globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };

// IDs and field/creator roles mirror the installed Zotero 10.0.10 schema.
const TYPE_NAMES = {
  1: "annotation",
  3: "attachment",
  4: "audioRecording",
  7: "book",
  8: "bookSection",
  21: "journalArticle",
  27: "note",
  35: "thesis",
  90: "creatorless",
};
const TYPE_IDS = Object.fromEntries(
  Object.entries(TYPE_NAMES).map(([id, name]) => [name, Number(id)]),
);
const FIELD_NAMES = {
  1: "title",
  2: "abstractNote",
  4: "medium",
  6: "date",
  7: "language",
  8: "shortTitle",
  9: "archive",
  10: "archiveLocation",
  11: "libraryCatalog",
  12: "callNumber",
  13: "url",
  14: "accessDate",
  15: "rights",
  16: "extra",
  17: "audioRecordingFormat",
  18: "seriesTitle",
  19: "volume",
  20: "numberOfVolumes",
  21: "place",
  22: "label",
  23: "publisher",
  25: "ISBN",
  27: "number",
  30: "section",
  32: "pages",
  33: "legislativeBody",
  37: "publicationTitle",
  39: "type",
  40: "series",
  41: "seriesNumber",
  42: "edition",
  43: "numPages",
  44: "bookTitle",
  58: "DOI",
  70: "issue",
  71: "seriesText",
  72: "journalAbbreviation",
  73: "ISSN",
  92: "citationKey",
  104: "thesisType",
  105: "university",
  111: "format",
  115: "originalDate",
  116: "originalPublisher",
  117: "originalPlace",
  118: "partNumber",
  119: "partTitle",
  120: "PMID",
  121: "PMCID",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_FIELDS = {
  1: [],
  3: [],
  4: [1, 2, 17, 6, 22, 13, 14, 8, 7, 16],
  7: [1, 2, 40, 41, 19, 20, 42, 6, 23, 21, 115, 116, 117, 111, 43, 25, 58, 92, 13, 14, 73, 9, 10, 8, 7, 11, 12, 15, 16],
  8: [1, 2, 44, 40, 41, 19, 20, 42, 6, 23, 21, 115, 116, 117, 111, 32, 25, 58, 92, 13, 14, 73, 9, 10, 8, 7, 11, 12, 15, 16],
  21: [1, 2, 37, 23, 21, 6, 19, 70, 30, 118, 119, 32, 40, 18, 71, 72, 58, 92, 13, 14, 120, 121, 73, 9, 10, 8, 7, 11, 12, 15, 16],
  27: [],
  35: [1, 2, 104, 105, 21, 6, 40, 41, 43, 58, 25, 92, 13, 14, 73, 9, 10, 8, 7, 11, 12, 15, 16],
  90: [],
};
const BASE_FIELDS = new Set([1, 4, 6, 19, 21, 23, 27, 32, 37, 39, 108, 112, 115]);
const BASE_MAPPING = {
  4: { 4: 17, 23: 22 },
  7: { 4: 111 },
  8: { 4: 111, 37: 44 },
  21: {},
  35: { 23: 105, 39: 104 },
  1: {},
  3: {},
  27: {},
  90: {},
};
const DATE_FIELDS = new Set([6, 115]);
const CREATOR_NAMES = {
  2: "contributor",
  3: "performer",
  8: "author",
  10: "editor",
  11: "translator",
  12: "seriesEditor",
  13: "bookAuthor",
  16: "reviewedAuthor",
};
const CREATOR_IDS = Object.fromEntries(
  Object.entries(CREATOR_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_CREATORS = {
  1: [],
  3: [],
  4: [3, 2],
  7: [8, 2, 10, 11, 12],
  8: [8, 2, 10, 11, 12, 13],
  21: [8, 2, 10, 11, 16],
  27: [],
  35: [8, 2],
  90: [],
};
const PRIMARY_CREATOR = { 4: 3, 7: 8, 8: 8, 21: 8, 35: 8 };
const LIBRARIES = {
  1: { libraryID: 1, name: "My Library", libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, name: "Read Only", libraryType: "group", editable: false, filesEditable: false },
  3: { libraryID: 3, name: "Unknown", libraryType: "group", editable: undefined, filesEditable: undefined },
};

const items = new Map();
const lookups = [];
const dbCalls = [];
let nextId = 1;

function register(item) {
  item.id = nextId++;
  items.set(item.libraryID + ":" + item.key, item);
  return item;
}

function makeItem(options = {}) {
  const {
    key = "TYPE0001",
    libraryID = 1,
    typeID = 21,
    fields = {},
    creators = [],
    version = 7,
    dateModified = "2026-01-02T03:04:05Z",
    deleted = false,
    regular = true,
  } = options;
  const reads = [];
  const writes = [];
  const fieldValues = { ...fields };
  const item = {
    key,
    libraryID,
    itemTypeID: typeID,
    version,
    dateModified,
    deleted,
    reads,
    writes,
    fields: fieldValues,
    isRegularItem: () => regular,
    getField(name) {
      reads.push(name);
      if (name === "key") return this.key;
      return Object.prototype.hasOwnProperty.call(fieldValues, name) ? fieldValues[name] : "";
    },
    getUsedFields(asNames = true) {
      const names = Object.keys(fieldValues).filter((name) => fieldValues[name] !== "" && fieldValues[name] !== null && fieldValues[name] !== undefined);
      return asNames ? names : names.map((name) => FIELD_IDS[name]).filter(Boolean);
    },
    getCreators: () => creators.map((creator) => ({ ...creator })),
    getTags: () => [],
    getNotes: () => [],
    getAttachments: () => [],
    getCollections: () => [],
    getFilePath: () => "",
  };
  for (const method of ["setField", "setCreators", "setType", "save", "saveTx", "erase"]) {
    item[method] = (...args) => {
      writes.push([method, ...args]);
      throw new Error("write method reached: " + method);
    };
  }
  return item;
}

function person(roleID, firstName, lastName) {
  return { creatorTypeID: roleID, fieldMode: 0, firstName, lastName };
}
function org(roleID, name) {
  return { creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: name };
}

globalThis.Zotero = {
  logError() {},
  Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
  Libraries: {
    userLibraryID: 1,
    get: (id) => LIBRARIES[id] || false,
  },
  Groups: {
    getLibraryIDFromGroupID: (id) => (id === 7 ? 1 : false),
  },
  Items: {
    getByLibraryAndKeyAsync: async (libraryID, key) => {
      lookups.push(["getByLibraryAndKey", libraryID, key]);
      return items.get(libraryID + ":" + key) || false;
    },
    getAsync: async (id) => {
      lookups.push(["getAsync", id]);
      for (const item of items.values()) if (item.id === id) return item;
      return false;
    },
    get: () => [],
  },
  ItemTypes: {
    getTypes: () =>
      Object.entries(TYPE_NAMES).map(([id, name]) => ({ id: Number(id), name, custom: false })),
    getID: (name) => TYPE_IDS[name] || false,
    getName: (id) => TYPE_NAMES[id] || "",
  },
  ItemFields: {
    getID: (name) => FIELD_IDS[name] || false,
    getName: (id) => FIELD_NAMES[id] || false,
    getItemTypeFields: (id) => [...(TYPE_FIELDS[id] || [])],
    isValidForType: (fieldID, typeID) => (TYPE_FIELDS[typeID] || []).includes(fieldID),
    getFieldIDFromTypeAndBase: (typeID, baseFieldID) => {
      const fields = TYPE_FIELDS[typeID] || [];
      if (!BASE_FIELDS.has(baseFieldID)) return fields.includes(baseFieldID) ? baseFieldID : false;
      const mapped = (BASE_MAPPING[typeID] || {})[baseFieldID];
      if (mapped) return mapped;
      return fields.includes(baseFieldID) ? baseFieldID : false;
    },
    getBaseIDFromTypeAndField: (typeID, fieldID) => {
      const fields = TYPE_FIELDS[typeID] || [];
      const mapping = BASE_MAPPING[typeID] || {};
      if (mapping[fieldID] || (BASE_FIELDS.has(fieldID) && fields.includes(fieldID))) return fieldID;
      for (const [baseID, mappedID] of Object.entries(mapping)) {
        if (mappedID === fieldID) return Number(baseID);
      }
      return false;
    },
    isDate: (fieldID) => DATE_FIELDS.has(fieldID),
  },
  CreatorTypes: {
    getID: (name) => CREATOR_IDS[name] || false,
    getName: (id) => CREATOR_NAMES[id] || "",
    getTypesForItemType: (id) =>
      (TYPE_CREATORS[id] || []).map((creatorID) => ({ id: creatorID, name: CREATOR_NAMES[creatorID] })),
    isValidForItemType: (creatorTypeID, typeID) => (TYPE_CREATORS[typeID] || []).includes(creatorTypeID),
    getPrimaryIDForType: (typeID) => PRIMARY_CREATOR[typeID] || false,
    itemTypeHasCreators: (typeID) => (TYPE_CREATORS[typeID] || []).length > 0,
  },
  DB: {
    queryAsync: async (...args) => {
      dbCalls.push(["queryAsync", ...args]);
      return [];
    },
    executeTransaction: async (...args) => {
      dbCalls.push(["executeTransaction", ...args]);
      return true;
    },
  },
};

const { outputFiles } = await build({
  stdin: {
    contents:
      "export { StreamableMCPServer } from \"./streamableMCPServer\";\n" +
      "export * from \"./metadataPreview\";\n" +
      "export * from \"./typeChangePreview\";\n" +
      "export { handleGetItem } from \"./apiHandlers\";\n",
    resolveDir: fileURLToPath(new URL("../src/modules/", import.meta.url)),
  },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const mod = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const { StreamableMCPServer } = mod;
const server = new StreamableMCPServer();
const { buildTypeChangePreviewPlan, parseTypeChangePreviewRequest, nativeTypeChangeSchema, handleGetItem } = mod;

function setWriteEnabled(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}
setWriteEnabled(false);

async function call(name, args) {
  const response = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}

async function preview(itemKey, typeChangePreview, extra = {}) {
  const result = await call("get_item_details", {
    itemKey,
    mode: "minimal",
    typeChangePreview,
    ...extra,
  });
  assert.equal(result.channel, "ok", JSON.stringify(result.error));
  return result.data;
}

async function planOf(itemKey, typeChangePreview, extra = {}) {
  const data = await preview(itemKey, typeChangePreview, extra);
  assert.ok(data.typeChangePreview, "missing typeChangePreview");
  return data.typeChangePreview;
}

async function failure(itemKey, typeChangePreview, extra = {}) {
  const result = await call("get_item_details", {
    itemKey,
    mode: "minimal",
    typeChangePreview,
    ...extra,
  });
  assert.equal(result.channel, "rpc", "expected a tool error");
  assert.equal(result.error.code, -32603);
  return result.error.message;
}

function fieldOf(plan, name) {
  const entries = plan.fields.filter((entry) => entry.sourceField === name);
  assert.equal(entries.length, 1, "expected one entry for " + name);
  return entries[0];
}

function checkFieldCounts(plan) {
  const c = plan.fieldCounts;
  assert.equal(c.preserved + c.mapped + c.lost + c.conflict + c.unknown, c.tracked);
  assert.equal(plan.fields.length, c.tracked);
  for (const key of ["preserved", "mapped", "lost", "conflict", "unknown"]) {
    assert.equal(plan.fields.filter((entry) => entry.outcome === key).length, c[key], key);
  }
  assert.equal(new Set(plan.fields.map((entry) => entry.sourceField)).size, plan.fields.length);
}

function checkCreatorCounts(plan) {
  const c = plan.creatorCounts;
  assert.equal(c.preserved + c.reassigned + c.lost + c.pending, c.tracked);
  assert.equal(c.person + c.organization, c.tracked);
  assert.equal(plan.creators.entries.length, c.tracked);
  for (const key of ["preserved", "reassigned", "lost", "pending"]) {
    assert.equal(plan.creators.entries.filter((entry) => entry.outcome === key).length, c[key], key);
  }
}

test("structural typeChangePreview errors are rejected before any item lookup", async () => {
  const item = register(makeItem({ key: "TYPE0001" }));
  const before = lookups.length;
  const cases = [
    [null, /typeChangePreview must be an object/],
    [[], /typeChangePreview must be an object/],
    ["book", /typeChangePreview must be an object/],
    [{}, /typeChangePreview requires targetItemType or targetItemTypeID/],
    [{ targetItemType: 7 }, /Invalid targetItemType/],
    [{ targetItemType: "" }, /Invalid targetItemType/],
    [{ targetItemType: "7" }, /Unknown targetItemType: 7/],
    [{ targetItemType: "Book" }, /Unknown targetItemType: Book/],
    [{ targetItemType: "noSuchType" }, /Unknown targetItemType: noSuchType/],
    [{ targetItemTypeID: "7" }, /Invalid targetItemTypeID/],
    [{ targetItemTypeID: 0 }, /Invalid targetItemTypeID/],
    [{ targetItemTypeID: -1 }, /Invalid targetItemTypeID/],
    [{ targetItemTypeID: 1.5 }, /Invalid targetItemTypeID/],
    [{ targetItemTypeID: 999 }, /Unknown targetItemTypeID: 999/],
    [{ targetItemType: "book", targetItemTypeID: 21 }, /Conflicting targetItemType and targetItemTypeID/],
    [{ targetItemType: "book", extra: true }, /typeChangePreview has unsupported properties: extra/],
    [{ targetItemType: "book", targetItemTypeID: 7, fields: { title: "x" } }, /unsupported properties: fields/],
  ];
  for (const [raw, pattern] of cases) {
    const result = await call("get_item_details", {
      itemKey: item.key,
      mode: "minimal",
      typeChangePreview: raw,
    });
    assert.equal(result.channel, "rpc", JSON.stringify(raw));
    assert.equal(result.error.code, -32603);
    assert.match(result.error.message, pattern);
  }
  assert.equal(lookups.length, before, "structural errors must not resolve an item");
});

test("metadataPreview and typeChangePreview cannot be combined", async () => {
  const item = register(makeItem({ key: "TYPE0002", fields: { title: "Synthetic" } }));
  const before = lookups.length;
  const result = await call("get_item_details", {
    itemKey: item.key,
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
    typeChangePreview: { targetItemType: "book" },
  });
  assert.equal(result.channel, "rpc");
  assert.equal(result.error.code, -32603);
  assert.match(result.error.message, /metadataPreview and typeChangePreview cannot be used together/);
  assert.equal(lookups.length, before);
  assert.deepEqual(item.writes, []);
});

test("omitting typeChangePreview leaves the legacy response byte for byte", async () => {
  const item = register(makeItem({ key: "TYPE0003", fields: { title: "Legacy" } }));
  const first = await call("get_item_details", { itemKey: item.key, mode: "minimal" });
  const second = await call("get_item_details", { itemKey: item.key, mode: "minimal" });
  assert.equal(first.channel, "ok");
  assert.deepEqual(Object.keys(first.data), [
    "key",
    "itemType",
    "zoteroUrl",
    "title",
    "creators",
    "date",
    "metadata",
  ]);
  assert.equal("typeChangePreview" in first.data, false);
  assert.equal(JSON.stringify(first.data), JSON.stringify(second.data));
});

test("tool schema exposes typeChangePreview with current tool counts (20/36) and unchanged write gating", async () => {
  const listed = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  const tools = listed.result.tools;
  assert.equal(tools.length, 30);
  assert.equal(tools[20].name, "library_settings");
  assert.equal(tools[21].name, "operation_log");
  assert.equal(tools[22].name, "review_coverage");
  assert.equal(tools[23].name, "audit_library");
  assert.equal(tools[24].name, "batch_task");
  assert.deepEqual(
    tools.slice(-5).map((tool) => tool.name),
    ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"],
  );
  assert.equal(tools[19].name, "library_cite");
  assert.equal(tools.some((tool) => tool.name === "preview_import"), true, "preview_import");
  assert.equal(tools.some((tool) => tool.name === "preview_identifiers"), true, "preview_identifiers");
  const detailsTool = tools.find((tool) => tool.name === "get_item_details");
  assert.ok(detailsTool.inputSchema.properties.typeChangePreview);
  assert.equal("typeChangePreview" in detailsTool.inputSchema.properties, true);
  assert.equal("metadataPreview" in detailsTool.inputSchema.properties, true);
  assert.equal(
    tools.some((tool) => tool.name === "write_metadata" || tool.name === "write_item"),
    false,
  );
  setWriteEnabled(true);
  const enabled = await server.processRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.equal(enabled.result.tools.length, 51);
  assert.equal(enabled.result.tools[29].name, "write_library_tag");
  assert.equal(enabled.result.tools[30].name, "note_write");
  assert.equal(enabled.result.tools[31].name, "note_write_batch");
  assert.equal(enabled.result.tools[32].name, "annotate_pdf");
  assert.equal(enabled.result.tools[33].name, "reader_open");
  assert.equal(enabled.result.tools[34].name, "library_delete");
  assert.equal(enabled.result.tools[35].name, "library_cite");
  setWriteEnabled(false);
});

test("same target item type is explicitly reported as no changes without fake losses", async () => {
  const item = register(
    makeItem({
      key: "TYPE0004",
      typeID: 21,
      fields: { title: "Synthetic", volume: "0", date: "2020-01-01" },
      creators: [person(8, "Synthetic", "Author"), org(2, "Synthetic Org")],
    }),
  );
  const first = await planOf(item.key, { targetItemType: "journalArticle" });
  const second = await planOf(item.key, { targetItemTypeID: 21 });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.version, mod.TYPE_CHANGE_PREVIEW_VERSION || 1);
  assert.equal(first.mode, "type_change_preview");
  assert.equal(first.readOnly, true);
  assert.equal(first.executed, false);
  assert.equal(first.executionAvailable, false);
  assert.equal(first.computed, true);
  assert.equal(first.sameItemType, true);
  assert.equal(first.status, "no_changes");
  assert.equal(first.requiresConfirmation, false);
  assert.equal(first.target.itemKey, item.key);
  assert.equal(first.target.itemType, "journalArticle");
  assert.equal(first.target.itemTypeID, 21);
  assert.equal(first.target.targetItemType, "journalArticle");
  assert.equal(first.target.targetItemTypeID, 21);
  assert.equal(first.target.version, 7);
  assert.equal(first.target.dateModified, "2026-01-02T03:04:05Z");
  assert.equal(first.losses.length, 0);
  assert.equal(first.conflicts.length, 0);
  assert.equal(first.unknown.length, 0);
  checkFieldCounts(first);
  checkCreatorCounts(first);
  assert.equal(first.fieldCounts.tracked, 3);
  assert.equal(first.fieldCounts.preserved, 3);
  for (const entry of first.fields) {
    assert.equal(entry.outcome, "preserved");
    assert.equal(entry.reason, "same_item_type");
    assert.equal(entry.targetField, entry.sourceField);
  }
  assert.equal(first.fields.find((entry) => entry.sourceField === "date").isDate, true);
  assert.equal(first.fieldCounts.distinctTargetFields, 3);
  assert.deepEqual(item.writes, []);
});

test("bookSection to book moves bookTitle into an empty title and clears shortTitle", async () => {
  const item = register(
    makeItem({
      key: "TYPE0005",
      typeID: 8,
      fields: {
        title: "",
        bookTitle: "Synthetic Container",
        shortTitle: "Synthetic Short",
        pages: "1-10",
        publisher: "Synthetic Press",
        date: "2021",
        volume: "2",
      },
      creators: [person(8, "Synthetic", "Author"), person(10, "Synthetic", "Editor")],
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  assert.equal(plan.status, "review_required");
  assert.equal(plan.requiresConfirmation, true);
  checkFieldCounts(plan);
  checkCreatorCounts(plan);
  const bookTitle = fieldOf(plan, "bookTitle");
  assert.equal(bookTitle.outcome, "mapped");
  assert.equal(bookTitle.targetField, "title");
  assert.equal(bookTitle.targetFieldID, FIELD_IDS.title);
  assert.equal(bookTitle.baseField, "publicationTitle");
  assert.equal(bookTitle.baseFieldID, FIELD_IDS.publicationTitle);
  assert.equal(bookTitle.reason, "book_section_book_title_to_title");
  const shortTitle = fieldOf(plan, "shortTitle");
  assert.equal(shortTitle.outcome, "lost");
  assert.equal(shortTitle.targetField, null);
  assert.equal(shortTitle.reason, "book_section_to_book_clears_short_title");
  assert.ok(shortTitle.warnings.includes("potential_data_loss"));
  const pages = fieldOf(plan, "pages");
  assert.equal(pages.outcome, "lost");
  assert.equal(pages.reason, "no_target_field_mapping");
  assert.equal(fieldOf(plan, "publisher").outcome, "preserved");
  assert.equal(fieldOf(plan, "volume").outcome, "preserved");
  assert.equal(plan.fieldCounts.mapped, 1);
  assert.equal(plan.fieldCounts.lost, 2);
  assert.deepEqual(plan.losses.map((entry) => entry.field).sort(), ["pages", "shortTitle"]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(
    plan.creators.entries.map((entry) => [entry.creatorType, entry.targetCreatorType, entry.outcome]),
    [
      ["author", "author", "preserved"],
      ["editor", "editor", "preserved"],
    ],
  );
  assert.equal(plan.creators.orderPreserved, true);
  assert.deepEqual(item.writes, []);
});

test("bookSection to book keeps title and shortTitle but loses bookTitle and pages when title exists", async () => {
  const item = register(
    makeItem({
      key: "TYPE0006",
      typeID: 8,
      fields: {
        title: "Synthetic Chapter",
        bookTitle: "Synthetic Container",
        shortTitle: "Synthetic Short",
        pages: "11-20",
      },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  assert.equal(fieldOf(plan, "title").outcome, "preserved");
  const bookTitle = fieldOf(plan, "bookTitle");
  assert.equal(bookTitle.outcome, "lost");
  assert.equal(bookTitle.reason, "book_section_to_book_book_title_dropped");
  assert.equal(fieldOf(plan, "shortTitle").outcome, "preserved");
  assert.equal(fieldOf(plan, "pages").outcome, "lost");
  assert.equal(plan.fieldCounts.mapped, 0);
  assert.equal(plan.fieldCounts.lost, 2);
  assert.deepEqual(plan.losses.map((entry) => entry.field).sort(), ["bookTitle", "pages"]);
});

test("bookSection to book preserves shortTitle when title and bookTitle are empty", async () => {
  const item = register(
    makeItem({
      key: "TYPE0007",
      typeID: 8,
      fields: { shortTitle: "Synthetic Short", pages: "1-2", publisher: "Synthetic Press" },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  assert.equal(fieldOf(plan, "shortTitle").outcome, "preserved");
  assert.equal(fieldOf(plan, "pages").outcome, "lost");
  assert.equal(plan.fieldCounts.mapped, 0);
  assert.equal(plan.fieldCounts.lost, 1);
  assert.equal(plan.fields.some((entry) => entry.sourceField === "bookTitle"), false);
});

test("book to bookSection moves title to bookTitle and clears shortTitle", async () => {
  const item = register(
    makeItem({
      key: "TYPE0008",
      typeID: 7,
      fields: {
        title: "Synthetic Book",
        shortTitle: "Synthetic Short",
        publisher: "Synthetic Press",
        numPages: "200",
        date: "2022",
      },
      creators: [person(8, "Synthetic", "Author"), person(10, "Synthetic", "Editor")],
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "bookSection" });
  const title = fieldOf(plan, "title");
  assert.equal(title.outcome, "mapped");
  assert.equal(title.targetField, "bookTitle");
  assert.equal(title.targetFieldID, FIELD_IDS.bookTitle);
  assert.equal(title.reason, "book_to_book_section_title_to_book_title");
  assert.equal(title.baseField, "title");
  const shortTitle = fieldOf(plan, "shortTitle");
  assert.equal(shortTitle.outcome, "lost");
  assert.equal(shortTitle.targetField, null);
  assert.equal(shortTitle.reason, "book_to_book_section_clears_short_title");
  assert.equal(fieldOf(plan, "publisher").outcome, "preserved");
  assert.equal(fieldOf(plan, "numPages").outcome, "lost");
  assert.equal(fieldOf(plan, "numPages").reason, "no_target_field_mapping");
  assert.equal(fieldOf(plan, "date").outcome, "preserved");
  assert.equal(plan.fields.some((entry) => entry.sourceField === "pages"), false);
  assert.equal(plan.fields.some((entry) => entry.sourceField === "bookTitle"), false);
  assert.equal(plan.fieldCounts.tracked, 5);
  assert.equal(plan.fieldCounts.mapped, 1);
  assert.equal(plan.fieldCounts.lost, 2);
  assert.equal(plan.fieldCounts.preserved, 2);
  assert.deepEqual(plan.losses.map((entry) => entry.field).sort(), ["numPages", "shortTitle"]);
  checkCreatorCounts(plan);
  assert.deepEqual(item.writes, []);
});

test("book to bookSection with an empty title still clears shortTitle", async () => {
  const item = register(
    makeItem({
      key: "TYPE0009",
      typeID: 7,
      fields: { shortTitle: "Synthetic Short", publisher: "Synthetic Press" },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "bookSection" });
  assert.equal(fieldOf(plan, "shortTitle").outcome, "lost");
  assert.equal(plan.fieldCounts.mapped, 0);
  assert.equal(plan.fieldCounts.lost, 1);
  assert.equal(plan.fieldCounts.preserved, 1);
});

test("thesis to book maps university to publisher through the native base field", async () => {
  const item = register(
    makeItem({
      key: "TYPE0010",
      typeID: 35,
      fields: {
        title: "Synthetic Thesis",
        university: "Synthetic University",
        thesisType: "Synthetic Thesis Type",
        place: "Synthetic Place",
        date: "2023",
        DOI: "10.0000/synthetic",
        numPages: "150",
      },
      creators: [person(8, "Synthetic", "Author"), person(2, "Synthetic Org", "")],
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  const university = fieldOf(plan, "university");
  assert.equal(university.outcome, "mapped");
  assert.equal(university.targetField, "publisher");
  assert.equal(university.targetFieldID, FIELD_IDS.publisher);
  assert.equal(university.baseField, "publisher");
  assert.equal(university.baseFieldID, FIELD_IDS.publisher);
  assert.equal(university.reason, "base_field_mapping");
  const thesisType = fieldOf(plan, "thesisType");
  assert.equal(thesisType.outcome, "lost");
  assert.equal(thesisType.reason, "no_target_field_mapping");
  assert.equal(fieldOf(plan, "place").outcome, "preserved");
  assert.equal(fieldOf(plan, "date").outcome, "preserved");
  assert.equal(fieldOf(plan, "DOI").outcome, "preserved");
  assert.equal(plan.fieldCounts.mapped, 1);
  assert.equal(plan.fieldCounts.lost, 1);
  assert.equal(plan.fieldCounts.tracked, 7);
  assert.equal(plan.fields.some((entry) => entry.sourceField === "publisher"), false);
  assert.equal(plan.fields.some((entry) => entry.sourceField === "publicationTitle"), false);
  assert.equal(plan.fieldCounts.distinctTargetFields, 6);
  assert.deepEqual(plan.losses.map((entry) => entry.field), ["thesisType"]);
  checkFieldCounts(plan);
});

test("journalArticle to thesis maps base publisher and reassigns restricted creator roles to contributor", async () => {
  const item = register(
    makeItem({
      key: "TYPE0011",
      typeID: 21,
      fields: {
        title: "Synthetic Article",
        publicationTitle: "Synthetic Journal",
        publisher: "Synthetic Publisher",
        volume: "5",
        issue: "1",
        pages: "1-9",
        date: "2024",
        DOI: "10.0000/synthetic",
        ISSN: "0000-0000",
      },
      creators: [
        person(8, "Synthetic", "Author"),
        person(10, "Synthetic", "Editor"),
        org(8, "Synthetic Consortium"),
        person(16, "Synthetic", "Reviewer"),
        person(2, "Synthetic", "Contributor"),
        person(11, "Synthetic", "Translator"),
      ],
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "thesis" });
  assert.equal(fieldOf(plan, "publisher").outcome, "mapped");
  assert.equal(fieldOf(plan, "publisher").targetField, "university");
  assert.equal(fieldOf(plan, "publicationTitle").outcome, "lost");
  assert.equal(fieldOf(plan, "volume").outcome, "lost");
  assert.equal(fieldOf(plan, "issue").outcome, "lost");
  assert.equal(fieldOf(plan, "pages").outcome, "lost");
  assert.equal(fieldOf(plan, "title").outcome, "preserved");
  assert.equal(fieldOf(plan, "DOI").outcome, "preserved");
  assert.equal(fieldOf(plan, "ISSN").outcome, "preserved");
  checkFieldCounts(plan);
  assert.equal(plan.fieldCounts.mapped, 1);
  assert.equal(plan.fieldCounts.lost, 4);
  assert.equal(plan.fieldCounts.preserved, 4);
  checkCreatorCounts(plan);
  assert.deepEqual(
    plan.creators.entries.map((entry) => [
      entry.position,
      entry.orderIndex,
      entry.kind,
      entry.creatorType,
      entry.targetCreatorType,
      entry.outcome,
      entry.reason,
    ]),
    [
      [1, 0, "person", "author", "author", "preserved", "creator_type_valid_for_target"],
      [2, 1, "person", "editor", "contributor", "reassigned", "non_primary_creator_mapped_to_contributor"],
      [3, 2, "organization", "author", "author", "preserved", "creator_type_valid_for_target"],
      [4, 3, "person", "reviewedAuthor", "contributor", "reassigned", "non_primary_creator_mapped_to_contributor"],
      [5, 4, "person", "contributor", "contributor", "preserved", "creator_type_valid_for_target"],
      [6, 5, "person", "translator", "contributor", "reassigned", "non_primary_creator_mapped_to_contributor"],
    ],
  );
  assert.equal(plan.creators.entries[0].sourcePrimary, true);
  assert.equal(plan.creators.entries[0].targetPrimary, true);
  assert.equal(plan.creators.entries[1].sourcePrimary, false);
  assert.equal(plan.creators.entries[1].targetPrimary, false);
  assert.equal(plan.creators.entries[1].roleChanged, true);
  assert.equal(plan.creators.entries[2].kind, "organization");
  assert.equal(plan.creators.entries[2].name, "Synthetic Consortium");
  assert.equal(plan.creatorCounts.preserved, 3);
  assert.equal(plan.creatorCounts.reassigned, 3);
  assert.equal(plan.creatorCounts.person, 5);
  assert.equal(plan.creatorCounts.organization, 1);
  assert.equal(plan.creators.primaryCreatorTypeSource, "author");
  assert.equal(plan.creators.primaryCreatorTypeTarget, "author");
  assert.equal(plan.creators.orderPreserved, true);
  assert.deepEqual(plan.merges, []);
  assert.deepEqual(item.writes, []);
});

test("primary creator role maps to the target primary role, not blindly to author or contributor", async () => {
  const item = register(
    makeItem({
      key: "TYPE0012",
      typeID: 4,
      fields: { title: "Synthetic Recording", label: "Synthetic Label" },
      creators: [person(3, "Synthetic", "Performer"), person(2, "Synthetic", "Helper")],
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  const primary = plan.creators.entries[0];
  assert.equal(primary.creatorType, "performer");
  assert.equal(primary.targetCreatorType, "author");
  assert.equal(primary.outcome, "reassigned");
  assert.equal(primary.reason, "primary_creator_mapped_to_target_primary");
  assert.equal(primary.sourcePrimary, true);
  assert.equal(primary.targetPrimary, true);
  assert.equal(primary.roleChanged, true);
  const other = plan.creators.entries[1];
  assert.equal(other.creatorType, "contributor");
  assert.equal(other.targetCreatorType, "contributor");
  assert.equal(other.outcome, "preserved");
});

test("duplicate names and organizations are preserved in order with duplicate counts", async () => {
  const item = register(
    makeItem({
      key: "TYPE0013",
      typeID: 21,
      fields: { title: "Synthetic Duplicates" },
      creators: [
        person(8, "Same", "Name"),
        person(10, "Same", "Name"),
        org(8, "Same Org"),
        org(10, "Same Org"),
        person(8, "Same", "Name"),
      ],
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "thesis" });
  checkCreatorCounts(plan);
  assert.equal(plan.creators.entries.length, 5);
  assert.deepEqual(plan.creators.entries.map((entry) => entry.position), [1, 2, 3, 4, 5]);
  assert.deepEqual(
    plan.creators.entries.map((entry) => [entry.kind, entry.firstName, entry.lastName, entry.name, entry.creatorType, entry.targetCreatorType]),
    [
      ["person", "Same", "Name", "", "author", "author"],
      ["person", "Same", "Name", "", "editor", "contributor"],
      ["organization", "", "", "Same Org", "author", "author"],
      ["organization", "", "", "Same Org", "editor", "contributor"],
      ["person", "Same", "Name", "", "author", "author"],
    ],
  );
  assert.deepEqual(plan.creators.duplicateNames, [
    { name: "Same Name", count: 3 },
    { name: "Same Org", count: 2 },
  ]);
  assert.equal(plan.creatorCounts.tracked, 5);
  assert.equal(plan.creatorCounts.preserved, 3);
  assert.equal(plan.creatorCounts.reassigned, 2);
});

test("empty strings are ignored, whitespace-only values are reported lost, and literal zero survives", async () => {
  const item = register(
    makeItem({
      key: "TYPE0014",
      typeID: 21,
      fields: {
        title: "0",
        volume: "0",
        issue: "",
        pages: "   ",
        extra: "\t",
        date: "2020-01-01",
        DOI: "10.0000/zero",
      },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  checkFieldCounts(plan);
  assert.equal(plan.fields.some((entry) => entry.sourceField === "issue"), false);
  assert.equal(plan.fields.some((entry) => entry.sourceField === "title"), true);
  assert.equal(fieldOf(plan, "title").outcome === "preserved" || fieldOf(plan, "title").outcome === "mapped", true);
  assert.equal(fieldOf(plan, "volume").outcome === "preserved" || fieldOf(plan, "volume").outcome === "mapped" || fieldOf(plan, "volume").outcome === "lost", true);
  const pageEntry = fieldOf(plan, "pages");
  assert.equal(pageEntry.outcome, "lost");
  assert.equal(pageEntry.reason, "whitespace_only_value");
  assert.equal(pageEntry.sourceValueKind, "whitespace_only");
  const extraEntry = fieldOf(plan, "extra");
  assert.equal(extraEntry.outcome, "lost");
  assert.equal(extraEntry.reason, "whitespace_only_value");
  assert.ok(plan.losses.some((entry) => entry.field === "pages" && entry.whitespaceOnly === true));
  assert.ok(plan.losses.some((entry) => entry.field === "extra" && entry.whitespaceOnly === true));
  const dateEntry = fieldOf(plan, "date");
  assert.equal(dateEntry.isDate, true);
  assert.notEqual(dateEntry.outcome, "lost");
  const doi = fieldOf(plan, "DOI");
  assert.equal(doi.outcome === "preserved" || doi.outcome === "mapped", true);
  assert.equal(plan.requiresConfirmation, true);
});

test("literal zero fields are treated as real values in bookSection to book", async () => {
  const item = register(
    makeItem({
      key: "TYPE0015",
      typeID: 8,
      fields: { title: "0", bookTitle: "0", shortTitle: "0", volume: "0", pages: "0" },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  assert.equal(fieldOf(plan, "title").outcome, "preserved");
  assert.equal(fieldOf(plan, "bookTitle").outcome, "lost");
  assert.equal(fieldOf(plan, "bookTitle").reason, "book_section_to_book_book_title_dropped");
  assert.equal(fieldOf(plan, "shortTitle").outcome, "preserved");
  assert.equal(fieldOf(plan, "volume").outcome, "preserved");
  assert.equal(fieldOf(plan, "pages").outcome, "lost");
});

test("an existing target field value equal to a mapped source is merged once, not double counted", async () => {
  const item = register(
    makeItem({
      key: "TYPE0016",
      typeID: 35,
      fields: {
        title: "Synthetic",
        university: "Same Publisher",
        publisher: "Same Publisher",
      },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  checkFieldCounts(plan);
  const publisher = fieldOf(plan, "publisher");
  const university = fieldOf(plan, "university");
  assert.equal(publisher.outcome, "preserved");
  assert.equal(publisher.reason, "existing_target_field_value");
  assert.equal(publisher.mergedSameValue, true);
  assert.equal(university.outcome, "mapped");
  assert.equal(university.targetField, "publisher");
  assert.equal(university.mergedSameValue, true);
  assert.equal(plan.fieldCounts.conflict, 0);
  assert.equal(plan.fieldCounts.distinctTargetFields, 2);
  assert.deepEqual(plan.merges, [
    {
      targetField: "publisher",
      targetFieldID: FIELD_IDS.publisher,
      reason: "multiple_sources_same_value",
      sources: [
        { sourceField: "publisher", sourceFieldID: FIELD_IDS.publisher },
        { sourceField: "university", sourceFieldID: FIELD_IDS.university },
      ],
    },
  ]);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.requiresConfirmation, true);
});

test("different values for one target are reported as conflict and never silently overwritten", async () => {
  const item = register(
    makeItem({
      key: "TYPE0017",
      typeID: 35,
      fields: {
        title: "Synthetic",
        university: "Mapped Publisher",
        publisher: "Existing Publisher",
      },
    }),
  );
  const plan = await planOf(item.key, { targetItemType: "book" });
  checkFieldCounts(plan);
  const publisher = fieldOf(plan, "publisher");
  const university = fieldOf(plan, "university");
  assert.equal(publisher.outcome, "conflict");
  assert.equal(publisher.reason, "conflicting_values_for_target_field");
  assert.equal(publisher.targetField, "publisher");
  assert.equal(university.outcome, "conflict");
  assert.equal(university.reason, "conflicting_values_for_target_field");
  assert.equal(university.targetField, "publisher");
  assert.equal(plan.fieldCounts.conflict, 2);
  assert.equal(plan.fieldCounts.preserved, 1);
  assert.equal(plan.fieldCounts.mapped, 0);
  assert.equal(plan.fields.some((entry) => entry.outcome === "conflict" && "result" in entry), false);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.conflicts[0], {
    targetField: "publisher",
    targetFieldID: FIELD_IDS.publisher,
    reason: "conflicting_values_for_target_field",
    sources: [
      { sourceField: "publisher", sourceFieldID: FIELD_IDS.publisher, baseField: "publisher", baseFieldID: FIELD_IDS.publisher },
      { sourceField: "university", sourceFieldID: FIELD_IDS.university, baseField: "publisher", baseFieldID: FIELD_IDS.publisher },
    ],
  });
  assert.equal(plan.requiresConfirmation, true);
  assert.equal(plan.status, "review_required");
  assert.ok(plan.summary.conflicts.includes("publisher"));
  assert.equal(plan.fieldCounts.distinctTargetFields, 2);
});

test("preview does not echo raw field values, notes or attachment content", async () => {
  const item = register(
    makeItem({
      key: "TYPE0018",
      typeID: 21,
      fields: {
        title: "PRIVATE_TITLE_VALUE_9f31",
        abstractNote: "PRIVATE_ABSTRACT_VALUE_8a22",
        extra: "PRIVATE_EXTRA_VALUE_7b13",
      },
      creators: [person(8, "Synthetic", "Author")],
    }),
  );
  const data = await preview(item.key, { targetItemType: "book" });
  assert.ok(data.typeChangePreview);
  const serialized = JSON.stringify(data.typeChangePreview);
  assert.equal(serialized.includes("PRIVATE_TITLE_VALUE_9f31"), false);
  assert.equal(serialized.includes("PRIVATE_ABSTRACT_VALUE_8a22"), false);
  assert.equal(serialized.includes("PRIVATE_EXTRA_VALUE_7b13"), false);
  assert.equal(data.typeChangePreview.fields.some((entry) => "value" in entry || "result" in entry), false);
});

test("type change preview validates target identity, deletion state and regularity", async () => {
  const item = register(makeItem({ key: "TYPE0019", typeID: 21, fields: { title: "Synthetic" } }));
  assert.match(
    await failure("NOSUCH01", { targetItemType: "book" }),
    /Type change preview target not found in the selected library/,
  );
  const trashed = register(makeItem({ key: "TYPE0020", deleted: true }));
  assert.match(await failure(trashed.key, { targetItemType: "book" }), /Type change preview target is in the trash/);
  const unknownDeleted = register(makeItem({ key: "TYPE0021" }));
  unknownDeleted.deleted = undefined;
  assert.match(
    await failure(unknownDeleted.key, { targetItemType: "book" }),
    /deletion state could not be confirmed/,
  );
  const throwingDeleted = register(makeItem({ key: "TYPE0022" }));
  Object.defineProperty(throwingDeleted, "deleted", {
    configurable: true,
    get() {
      throw new Error("native deletion read failed");
    },
  });
  assert.match(
    await failure(throwingDeleted.key, { targetItemType: "book" }),
    /deletion state could not be read/,
  );
  const nonRegular = register(makeItem({ key: "TYPE0023", typeID: 3, regular: false }));
  assert.match(await failure(nonRegular.key, { targetItemType: "book" }), /requires a regular item/);
  for (const target of ["attachment", "note", "annotation"]) {
    assert.match(
      await failure(item.key, { targetItemType: target }),
      /not convertible|no creator types/,
    );
  }
  const idLookup = await call("get_item_details", {
    itemID: item.id,
    mode: "minimal",
    typeChangePreview: { targetItemType: "book" },
  });
  assert.equal(idLookup.channel, "ok", JSON.stringify(idLookup.error));
  assert.equal(idLookup.data.typeChangePreview.target.itemKey, item.key);
  const wrongID = await call("get_item_details", {
    itemID: 999999,
    mode: "minimal",
    typeChangePreview: { targetItemType: "book" },
  });
  assert.equal(wrongID.channel, "rpc");
  assert.match(wrongID.error.message, /itemID not found in selected library/);
  const conflict = await call("get_item_details", {
    itemKey: item.key,
    itemID: item.id + 100000,
    mode: "minimal",
    typeChangePreview: { targetItemType: "book" },
  });
  assert.equal(conflict.channel, "rpc");
  const mismatched = register(makeItem({ key: "WRONGKEY" }));
  items.set("1:TYPE0024", mismatched);
  assert.match(
    await failure("TYPE0024", { targetItemType: "book" }),
    /identity could not be confirmed/,
  );
  items.delete("1:TYPE0024");
  const otherLibrary = register(makeItem({ key: "TYPE0025", libraryID: 2 }));
  const wrongLib = await call("get_item_details", {
    itemKey: otherLibrary.key,
    libraryRef: "user",
    mode: "minimal",
    typeChangePreview: { targetItemType: "book" },
  });
  assert.equal(wrongLib.channel, "rpc");
  assert.match(wrongLib.error.message, /not found in the selected library/);
});

test("unreadable or malformed fields and creators reject instead of assuming empty values", async () => {
  const readFail = register(makeItem({ key: "TYPE0026", typeID: 21, fields: { title: "Synthetic" } }));
  readFail.getField = (name) => {
    readFail.reads.push(name);
    if (name === "volume") throw new Error("native field read failed");
    return name === "title" ? "Synthetic" : "";
  };
  assert.match(
    await failure(readFail.key, { targetItemType: "thesis" }),
    /Unable to read metadata field volume/,
  );
  const creatorThrow = register(makeItem({ key: "TYPE0027", typeID: 21, fields: { title: "Synthetic" } }));
  creatorThrow.getCreators = () => {
    throw new Error("native creator read failed");
  };
  assert.match(
    await failure(creatorThrow.key, { targetItemType: "thesis" }),
    /Unable to read existing creators/,
  );
  const creatorArray = register(makeItem({ key: "TYPE0028", typeID: 21, fields: { title: "Synthetic" } }));
  creatorArray.getCreators = () => ({});
  assert.match(
    await failure(creatorArray.key, { targetItemType: "thesis" }),
    /Unable to read existing creators/,
  );
  const badRole = register(
    makeItem({
      key: "TYPE0029",
      typeID: 21,
      fields: { title: "Synthetic" },
      creators: [{ creatorTypeID: 999, fieldMode: 0, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  assert.match(
    await failure(badRole.key, { targetItemType: "thesis" }),
    /Unable to interpret existing creator/,
  );
  const badMode = register(
    makeItem({
      key: "TYPE0030",
      typeID: 21,
      fields: { title: "Synthetic" },
      creators: [{ creatorTypeID: 8, fieldMode: 2, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  assert.match(
    await failure(badMode.key, { targetItemType: "thesis" }),
    /Unable to interpret existing creator/,
  );
  for (const bad of [readFail, creatorThrow, creatorArray, badRole, badMode]) {
    assert.deepEqual(bad.writes, []);
  }
});

test("details reuse the same stable snapshot reads as the type change preview", async () => {
  const item = register(makeItem({ key: "TYPE0031", typeID: 21, fields: { title: "First" } }));
  let titleCalls = 0;
  const originalGetField = item.getField.bind(item);
  item.getField = (name) => {
    item.reads.push(name);
    if (name === "title") {
      titleCalls += 1;
      return titleCalls === 1 ? "First" : "Second";
    }
    return originalGetField(name);
  };
  const data = await preview(item.key, { targetItemType: "book" }, { mode: "standard" });
  assert.equal(data.title, "First");
  assert.equal(item.reads.filter((name) => name === "title").length, 1);
  assert.equal(JSON.stringify(data).includes("Second"), false);
  assert.equal(data.typeChangePreview.readOnly, true);
  assert.equal(data.typeChangePreview.executed, false);
  assert.deepEqual(item.writes, []);
});

test("two consecutive type change previews are identical and write nothing", async () => {
  const item = register(
    makeItem({
      key: "TYPE0032",
      typeID: 8,
      fields: {
        title: "Synthetic Chapter",
        bookTitle: "Synthetic Container",
        shortTitle: "Synthetic Short",
        pages: "1-9",
      },
      creators: [person(8, "Synthetic", "Author"), person(13, "Synthetic", "Book Author")],
    }),
  );
  const dbBefore = dbCalls.length;
  const first = await planOf(item.key, { targetItemType: "book" });
  const second = await planOf(item.key, { targetItemType: "book" });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(item.writes, []);
  assert.equal(dbCalls.length, dbBefore);
  assert.equal(first.executed, false);
  assert.equal(first.readOnly, true);
  assert.equal(first.executionAvailable, false);
});

test("protected metadataPreview semantics remain active when typeChangePreview is omitted", async () => {
  const item = register(
    makeItem({
      key: "TYPE0033",
      typeID: 21,
      fields: { title: "Synthetic", volume: "1" },
      creators: [person(8, "Synthetic", "Author")],
    }),
  );
  const protectedResult = await call("get_item_details", {
    itemKey: item.key,
    mode: "minimal",
    metadataPreview: {
      fields: { publicationTitle: "Synthetic Journal" },
      protectedFields: ["publicationTitle"],
      creators: [person(8, "Synthetic", "Author2")].map((creator) => ({
        creatorType: "author",
        firstName: creator.firstName,
        lastName: creator.lastName,
      })),
      protectedCreators: true,
    },
  });
  assert.equal(protectedResult.channel, "ok", JSON.stringify(protectedResult.error));
  assert.equal(protectedResult.data.metadataPreview.fields[0].action, "protected");
  assert.equal(protectedResult.data.metadataPreview.creators.action, "protected");
  assert.deepEqual(item.writes, []);
});

test("tool schema validation rejects rule lookups that fail instead of returning a lossless plan", async () => {
  const item = register(makeItem({ key: "TYPE0034", typeID: 35, fields: { title: "Synthetic", university: "Synthetic University" } }));
  const originalMapping = Zotero.ItemFields.getFieldIDFromTypeAndBase;
  Zotero.ItemFields.getFieldIDFromTypeAndBase = () => {
    throw new Error("registry failure");
  };
  try {
    const message = await failure(item.key, { targetItemType: "book" });
    assert.match(message, /Type change rules could not be verified/);
  } finally {
    Zotero.ItemFields.getFieldIDFromTypeAndBase = originalMapping;
  }
  const originalPrimary = Zotero.CreatorTypes.getPrimaryIDForType;
  Zotero.CreatorTypes.getPrimaryIDForType = () => false;
  try {
    const message = await failure(item.key, { targetItemType: "book" });
    assert.match(message, /Type change rules could not be verified/);
  } finally {
    Zotero.CreatorTypes.getPrimaryIDForType = originalPrimary;
  }
  const creatorless = register(makeItem({ key: "TYPE0035", typeID: 90, fields: { title: "Synthetic" }, regular: true }));
  const creatorlessFailure = await failure(creatorless.key, { targetItemType: "book" });
  assert.match(creatorlessFailure, /Type change rules could not be verified|primary creator/);
  assert.deepEqual(item.writes, []);
});

test("pure planner is deterministic and accepts parsed requests without touching Zotero writes", () => {
  const schema = nativeTypeChangeSchema();
  assert.equal(typeof buildTypeChangePreviewPlan, "function", "buildTypeChangePreviewPlan missing");
  assert.equal(typeof parseTypeChangePreviewRequest, "function", "parseTypeChangePreviewRequest missing");
  assert.deepEqual(parseTypeChangePreviewRequest({ targetItemType: "book" }), {
    targetItemType: "book",
    targetItemTypeID: null,
  });
  assert.deepEqual(parseTypeChangePreviewRequest({ targetItemTypeID: 7 }), {
    targetItemType: null,
    targetItemTypeID: 7,
  });
  const snapshot = {
    itemKey: "TYPE0036",
    libraryID: 1,
    itemType: "journalArticle",
    itemTypeID: 21,
    version: null,
    dateModified: null,
    fields: [
      { fieldID: FIELD_IDS.title, name: "title", value: "Synthetic" },
      { fieldID: FIELD_IDS.publicationTitle, name: "publicationTitle", value: "Synthetic Journal" },
      { fieldID: FIELD_IDS.date, name: "date", value: "2024-01-01" },
      { fieldID: FIELD_IDS.issue, name: "issue", value: "" },
    ],
    creators: [
      { creatorType: "author", creatorTypeID: 8, kind: "person", firstName: "Synthetic", lastName: "Author", name: "" },
    ],
  };
  const permissions = {
    editable: true,
    filesEditable: true,
    managerWriteEnabled: false,
    canEditItems: false,
    canEditFiles: false,
  };
  const first = buildTypeChangePreviewPlan(snapshot, { targetItemType: "thesis" }, schema, permissions);
  const second = buildTypeChangePreviewPlan(snapshot, { targetItemType: "thesis" }, schema, permissions);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.target.version, null);
  assert.equal(first.target.dateModified, null);
  assert.equal(first.readOnly, true);
  assert.equal(first.executed, false);
  assert.equal(fieldOf(first, "publicationTitle").outcome, "lost");
  assert.equal(fieldOf(first, "title").outcome, "preserved");
  assert.equal(first.fields.some((entry) => entry.sourceField === "issue"), false);
  assert.equal(first.requiresConfirmation, true);
  assert.deepEqual(dbCalls, []);
});

test("planner rejects malformed snapshots and conflicting duplicate targets deterministically", () => {
  const schema = nativeTypeChangeSchema();
  const permissions = {
    editable: true,
    filesEditable: true,
    managerWriteEnabled: false,
    canEditItems: false,
    canEditFiles: false,
  };
  const base = {
    itemKey: "TYPE0037",
    libraryID: 1,
    itemType: "journalArticle",
    itemTypeID: 21,
    version: 3,
    dateModified: "2026-01-01T00:00:00Z",
    fields: [
      { fieldID: FIELD_IDS.title, name: "title", value: "Synthetic" },
      { fieldID: FIELD_IDS.title, name: "title", value: "Duplicate" },
    ],
    creators: [],
  };
  assert.throws(
    () => buildTypeChangePreviewPlan(base, { targetItemType: "book" }, schema, permissions),
    /Type change preview snapshot is inconsistent/,
  );
  const wrongName = { ...base, fields: [{ fieldID: FIELD_IDS.title, name: "notTitle", value: "Synthetic" }] };
  assert.throws(
    () => buildTypeChangePreviewPlan(wrongName, { targetItemType: "book" }, schema, permissions),
    /Type change preview snapshot is inconsistent/,
  );
  const badCreator = {
    ...base,
    fields: [{ fieldID: FIELD_IDS.title, name: "title", value: "Synthetic" }],
    creators: [{ creatorType: "unknown", creatorTypeID: 999, kind: "person", firstName: "A", lastName: "B", name: "" }],
  };
  assert.throws(
    () => buildTypeChangePreviewPlan(badCreator, { targetItemType: "book" }, schema, permissions),
    /creators could not be confirmed/,
  );
});

test("same-type preview short-circuits without fake losses or creator reassignment", async () => {
  for (const [key, fields] of [
    ["TYPE0040", { title: "0" }],
    ["TYPE0041", { shortTitle: "   " }],
    ["TYPE0042", { accessDate: "not-a-date" }],
  ]) {
    const item = register(makeItem({ key, typeID: 7, fields }));
    const plan = await planOf(item.key, { targetItemType: "book" });
    assert.equal(plan.status, "no_changes");
    assert.equal(plan.sameItemType, true);
    assert.equal(plan.requiresConfirmation, false);
    assert.equal(plan.losses.length, 0);
    assert.equal(plan.fieldCounts.tracked, 1);
    assert.equal(plan.fieldCounts.preserved, 1);
    assert.equal(plan.fieldCounts.lost, 0);
    for (const entry of plan.fields) {
      assert.equal(entry.outcome, "preserved");
      assert.equal(entry.reason, "same_item_type");
      assert.equal(entry.targetField, entry.sourceField);
      assert.deepEqual(entry.warnings, []);
    }
    assert.deepEqual(item.writes, []);
  }
  const legacy = register(
    makeItem({
      key: "TYPE0043",
      typeID: 7,
      fields: { title: "Synthetic" },
      creators: [person(3, "Synthetic", "Performer")],
    }),
  );
  const legacyPlan = await planOf(legacy.key, { targetItemType: "book" });
  assert.equal(legacyPlan.status, "no_changes");
  assert.equal(legacyPlan.requiresConfirmation, false);
  assert.equal(legacyPlan.creatorCounts.reassigned, 0);
  assert.equal(legacyPlan.creatorCounts.preserved, 1);
  assert.equal(legacyPlan.creators.entries[0].outcome, "preserved");
  assert.equal(legacyPlan.creators.entries[0].targetCreatorTypeID, 3);
  assert.equal(legacyPlan.creators.entries[0].roleChanged, false);
  assert.deepEqual(legacy.writes, []);
  const cross = register(
    makeItem({ key: "TYPE0044", typeID: 7, fields: { language: "   ", accessDate: "not-a-date" } }),
  );
  const crossPlan = await planOf(cross.key, { targetItemType: "thesis" });
  assert.equal(crossPlan.status, "review_required");
  assert.equal(crossPlan.requiresConfirmation, true);
  assert.equal(fieldOf(crossPlan, "language").outcome, "lost");
  assert.equal(fieldOf(crossPlan, "language").reason, "whitespace_only_value");
  assert.equal(fieldOf(crossPlan, "accessDate").outcome, "lost");
  assert.equal(fieldOf(crossPlan, "accessDate").reason, "invalid_access_date");
});

test("accessDate follows native setField validation only on cross-type copies", async () => {
  const valid = [
    ["sqlDate", "2024-05-03"],
    ["sqlDateTime", "2024-05-03 12:00:00"],
    ["isoDate", "2024-05-03T12:00:00Z"],
    ["special", "CURRENT_TIMESTAMP"],
  ];
  for (let i = 0; i < valid.length; i += 1) {
    const [label, value] = valid[i];
    const item = register(
      makeItem({ key: "TYPE0045" + i, typeID: 21, fields: { accessDate: value } }),
    );
    const plan = await planOf(item.key, { targetItemType: "thesis" });
    assert.equal(plan.requiresConfirmation, false, label);
    assert.equal(plan.fieldCounts.tracked, 1, label);
    assert.equal(plan.fieldCounts.preserved, 1, label);
    const entry = fieldOf(plan, "accessDate");
    assert.equal(entry.outcome, "preserved", label);
    assert.equal(entry.isDate, false, label);
  }
  const invalid = register(
    makeItem({ key: "TYPE0049", typeID: 21, fields: { accessDate: "not-a-date" } }),
  );
  const invalidPlan = await planOf(invalid.key, { targetItemType: "thesis" });
  assert.equal(invalidPlan.status, "review_required");
  assert.equal(invalidPlan.requiresConfirmation, true);
  assert.equal(invalidPlan.fieldCounts.lost, 1);
  const invalidEntry = fieldOf(invalidPlan, "accessDate");
  assert.equal(invalidEntry.outcome, "lost");
  assert.equal(invalidEntry.reason, "invalid_access_date");
  assert.equal(invalidEntry.isDate, false);
  assert.ok(
    invalidPlan.losses.some(
      (entry) => entry.field === "accessDate" && entry.reason === "invalid_access_date",
    ),
  );
  const sameType = register(
    makeItem({ key: "TYPE0050", typeID: 7, fields: { accessDate: "not-a-date" } }),
  );
  const sameTypePlan = await planOf(sameType.key, { targetItemType: "book" });
  assert.equal(sameTypePlan.status, "no_changes");
  assert.equal(sameTypePlan.requiresConfirmation, false);
  assert.equal(fieldOf(sameTypePlan, "accessDate").outcome, "preserved");
});

test("non-string native field values reject instead of becoming strings or empty slots", async () => {
  const values = [
    ["object", {}],
    ["array", []],
    ["undefined", undefined],
    ["null", null],
    ["false", false],
    ["number", 42],
  ];
  for (let i = 0; i < values.length; i += 1) {
    const [label, value] = values[i];
    const item = register(
      makeItem({ key: "TYPE006" + i, typeID: 21, fields: { title: "Synthetic" } }),
    );
    item.getField = (name) => {
      item.reads.push(name);
      if (name === "title") return value;
      return "";
    };
    const message = await failure(item.key, { targetItemType: "book" });
    assert.equal(
      message,
      "Error executing get_item_details: Unable to read metadata field title for the type change preview",
      label,
    );
    assert.deepEqual(item.writes, []);
  }
});

test("used fields cross-check covers missing registry entries and bad field lists", async () => {
  const originalFields = Zotero.ItemFields.getItemTypeFields;
  const missing = register(
    makeItem({
      key: "TYPE0070",
      typeID: 21,
      fields: { title: "Synthetic", journalAbbreviation: "Synthetic J" },
    }),
  );
  Zotero.ItemFields.getItemTypeFields = (id) =>
    id === 21 ? originalFields(id).filter((value) => value !== 72) : originalFields(id);
  try {
    const plan = await planOf(missing.key, { targetItemType: "book" });
    assert.equal(plan.requiresConfirmation, true);
    const entry = fieldOf(plan, "journalAbbreviation");
    assert.equal(entry.outcome, "unknown");
    assert.equal(entry.reason, "field_missing_from_type_registries");
    assert.ok(plan.unknown.some((item) => item.field === "journalAbbreviation"));
  } finally {
    Zotero.ItemFields.getItemTypeFields = originalFields;
  }
  const emptyRegistry = register(
    makeItem({
      key: "TYPE0071",
      typeID: 21,
      fields: { title: "Synthetic", journalAbbreviation: "Synthetic J" },
    }),
  );
  Zotero.ItemFields.getItemTypeFields = (id) => (id === 21 ? [] : originalFields(id));
  try {
    const plan = await planOf(emptyRegistry.key, { targetItemType: "book" });
    assert.equal(plan.requiresConfirmation, true);
    assert.equal(fieldOf(plan, "journalAbbreviation").outcome, "unknown");
  } finally {
    Zotero.ItemFields.getItemTypeFields = originalFields;
  }
  const throwing = register(
    makeItem({ key: "TYPE0072", typeID: 21, fields: { title: "Synthetic" } }),
  );
  throwing.getUsedFields = () => {
    throw new Error("synthetic used field read failure");
  };
  assert.equal(
    await failure(throwing.key, { targetItemType: "book" }),
    "Error executing get_item_details: Unable to read used metadata fields for the type change preview",
  );
  assert.deepEqual(throwing.writes, []);
  const mismatched = register(
    makeItem({ key: "TYPE0073", typeID: 21, fields: { title: "Synthetic", volume: "1" } }),
  );
  mismatched.getUsedFields = (asNames = true) => (asNames ? ["title", "volume"] : [1]);
  assert.equal(
    await failure(mismatched.key, { targetItemType: "book" }),
    "Error executing get_item_details: Type change preview used metadata fields are inconsistent",
  );
  const unknownName = register(
    makeItem({ key: "TYPE0074", typeID: 21, fields: { title: "Synthetic" } }),
  );
  unknownName.getUsedFields = (asNames = true) =>
    asNames ? ["title", "notAField"] : [1, 999];
  assert.equal(
    await failure(unknownName.key, { targetItemType: "book" }),
    "Error executing get_item_details: Type change preview used metadata fields are inconsistent",
  );
  assert.deepEqual(unknownName.writes, []);
});

test("native exception text never reaches the response or logs", async () => {
  const marker = "SYNTHETIC_NATIVE_CANARY_7781";
  const logs = [];
  const originalLog = globalThis.ztoolkit.log;
  globalThis.ztoolkit.log = (...args) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };
  const originalIsDate = Zotero.ItemFields.isDate;
  const originalValid = Zotero.ItemFields.isValidForType;
  try {
    const fieldItem = register(
      makeItem({ key: "TYPE0080", typeID: 21, fields: { title: "Synthetic", volume: "1" } }),
    );
    const originalGet = fieldItem.getField.bind(fieldItem);
    fieldItem.getField = (name) => {
      if (name === "volume") throw new Error(marker);
      return originalGet(name);
    };
    const fieldResult = await call("get_item_details", {
      itemKey: fieldItem.key,
      mode: "minimal",
      typeChangePreview: { targetItemType: "book" },
    });
    assert.equal(fieldResult.channel, "rpc");
    assert.equal(fieldResult.error.code, -32603);
    assert.equal(JSON.stringify(fieldResult.error).includes(marker), false);
    assert.equal(
      fieldResult.error.message,
      "Error executing get_item_details: Unable to read metadata field volume for the type change preview",
    );
    Zotero.ItemFields.isDate = () => {
      throw new Error(marker);
    };
    let ruleResult;
    try {
      const ruleItem = register(
        makeItem({ key: "TYPE0081", typeID: 21, fields: { volume: "1" } }),
      );
      ruleResult = await call("get_item_details", {
        itemKey: ruleItem.key,
        mode: "minimal",
        typeChangePreview: { targetItemType: "book" },
      });
    } finally {
      Zotero.ItemFields.isDate = originalIsDate;
    }
    assert.equal(ruleResult.channel, "rpc");
    assert.equal(ruleResult.error.code, -32603);
    assert.equal(JSON.stringify(ruleResult.error).includes(marker), false);
    assert.match(ruleResult.error.message, /Type change rules could not be verified/);
    Zotero.ItemFields.isValidForType = () => {
      throw new Error("Type change rules could not be verified: " + marker);
    };
    let spoofResult;
    try {
      const spoofItem = register(
        makeItem({ key: "TYPE0082", typeID: 21, fields: { title: "Synthetic" } }),
      );
      spoofResult = await call("get_item_details", {
        itemKey: spoofItem.key,
        mode: "minimal",
        typeChangePreview: { targetItemType: "book" },
      });
    } finally {
      Zotero.ItemFields.isValidForType = originalValid;
    }
    assert.equal(spoofResult.channel, "rpc");
    assert.equal(spoofResult.error.code, -32603);
    assert.equal(JSON.stringify(spoofResult.error).includes(marker), false);
    assert.equal(logs.length > 0, true);
    assert.equal(logs.join("\n").includes(marker), false);
  } finally {
    globalThis.ztoolkit.log = originalLog;
    Zotero.ItemFields.isDate = originalIsDate;
    Zotero.ItemFields.isValidForType = originalValid;
  }
});

function captureLogChannels() {
  const logs = [];
  const originalLog = globalThis.ztoolkit.log;
  const originalLogError = globalThis.Zotero.logError;
  const capture = (...args) => {
    for (const value of args) {
      let text;
      if (typeof value === "string") text = value;
      else if (value instanceof Error) text = String(value.message) + " " + String(value.stack);
      else {
        try {
          text = JSON.stringify(value);
        } catch {
          text = "";
        }
        if (typeof text !== "string") {
          try {
            text = String(value);
          } catch {
            text = "";
          }
        }
      }
      logs.push(String(text));
    }
  };
  globalThis.ztoolkit.log = capture;
  globalThis.Zotero.logError = capture;
  return {
    logs,
    restore() {
      globalThis.ztoolkit.log = originalLog;
      globalThis.Zotero.logError = originalLogError;
    },
  };
}

test("typeChangePreview locator and library resolution failures are sanitized", async () => {
  const marker = "SYNTHETIC_LOCATOR_CANARY_8841";
  const capture = captureLogChannels();
  const originalGetAsync = Zotero.Items.getAsync;
  const originalGroup = Zotero.Groups.getLibraryIDFromGroupID;
  const originalLibDescriptor = Object.getOwnPropertyDescriptor(Zotero.Libraries, "userLibraryID");
  let item;
  try {
    item = register(
      makeItem({
        key: "TYPE0101",
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
        creators: [person(8, "Synthetic", "Author")],
      }),
    );
    const preview = { mode: "minimal", typeChangePreview: { targetItemType: "thesis" } };
    const scenarios = [
      {
        name: "byID",
        args: { itemID: item.id, ...preview },
        inject() {
          Zotero.Items.getAsync = async () => {
            throw new Error(marker);
          };
        },
        restore() {
          Zotero.Items.getAsync = originalGetAsync;
        },
      },
      {
        name: "byID non-Error",
        args: { itemID: item.id, ...preview },
        inject() {
          Zotero.Items.getAsync = async () => {
            throw { toString: () => marker };
          };
        },
        restore() {
          Zotero.Items.getAsync = originalGetAsync;
        },
      },
      {
        name: "byID spoofed rule prefix",
        args: { itemID: item.id, ...preview },
        inject() {
          Zotero.Items.getAsync = async () => {
            throw new Error("Type change rules could not be verified: " + marker);
          };
        },
        restore() {
          Zotero.Items.getAsync = originalGetAsync;
        },
      },
      {
        name: "byID locator properties",
        args: { itemID: item.id, ...preview },
        inject() {
          Zotero.Items.getAsync = async () => ({
            get libraryID() {
              throw new Error(marker);
            },
            get key() {
              throw new Error(marker);
            },
          });
        },
        restore() {
          Zotero.Items.getAsync = originalGetAsync;
        },
      },
      {
        name: "byGroup",
        args: { itemKey: item.key, libraryRef: "group/7", ...preview },
        inject() {
          Zotero.Groups.getLibraryIDFromGroupID = () => {
            throw new Error(marker);
          };
        },
        restore() {
          Zotero.Groups.getLibraryIDFromGroupID = originalGroup;
        },
      },
      {
        name: "libraryDefault",
        args: { itemKey: item.key, ...preview },
        inject() {
          Object.defineProperty(Zotero.Libraries, "userLibraryID", {
            configurable: true,
            get() {
              throw new Error(marker);
            },
          });
        },
        restore() {
          Object.defineProperty(Zotero.Libraries, "userLibraryID", originalLibDescriptor);
        },
      },
    ];
    for (const scenario of scenarios) {
      capture.logs.length = 0;
      scenario.inject();
      let result;
      try {
        result = await call("get_item_details", scenario.args);
      } finally {
        scenario.restore();
      }
      assert.equal(result.channel, "rpc", scenario.name);
      assert.equal(result.error.code, -32603, scenario.name);
      assert.equal(JSON.stringify(result).includes(marker), false, scenario.name);
      assert.equal(capture.logs.join("\n").includes(marker), false, scenario.name);
      assert.equal(capture.logs.length > 0, true, scenario.name);
      assert.equal(
        result.error.message.includes("Type change rules could not be verified"),
        false,
        scenario.name,
      );
    }
    const normalCases = [
      { itemKey: item.key, ...preview },
      { itemID: item.id, ...preview },
      { itemKey: item.key, libraryRef: "group/7", ...preview },
    ];
    for (const args of normalCases) {
      const result = await call("get_item_details", args);
      assert.equal(result.channel, "ok", JSON.stringify(result.error));
      const plan = result.data.typeChangePreview;
      assert.equal(plan.executed, false);
      assert.equal(plan.readOnly, true);
      assert.equal(plan.executionAvailable, false);
      assert.equal(plan.target.itemKey, item.key);
      assert.equal(plan.fieldCounts.preserved, 2);
    }
    assert.deepEqual(item.writes, []);
  } finally {
    Zotero.Items.getAsync = originalGetAsync;
    Zotero.Groups.getLibraryIDFromGroupID = originalGroup;
    Object.defineProperty(Zotero.Libraries, "userLibraryID", originalLibDescriptor);
    capture.restore();
  }
});

test("typeChangePreview snapshot property and creator getter failures are sanitized", async () => {
  const marker = "SYNTHETIC_SNAPSHOT_CANARY_6637";
  const capture = captureLogChannels();
  const preview = { mode: "minimal", typeChangePreview: { targetItemType: "thesis" } };
  try {
    const critical = ["libraryID", "key", "itemTypeID"];
    for (const property of critical) {
      let calls = 0;
      const item = makeItem({
        key: "TYPE0102" + property.length,
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
        creators: [person(8, "Synthetic", "Author")],
      });
      register(item);
      const itemKey = item.key;
      Object.defineProperty(item, property, {
        configurable: true,
        get() {
          calls += 1;
          throw new Error(marker);
        },
      });
      capture.logs.length = 0;
      const result = await call("get_item_details", { itemKey, ...preview });
      assert.equal(result.channel, "rpc", property);
      assert.equal(result.error.code, -32603, property);
      assert.equal(JSON.stringify(result).includes(marker), false, property);
      assert.equal(capture.logs.join("\n").includes(marker), false, property);
      assert.equal(calls > 0, true, property);
      assert.equal(capture.logs.length > 0, true, property);
      assert.deepEqual(item.writes, []);
    }
    for (const [property, keyPart] of [
      ["version", "v"],
      ["dateModified", "d"],
    ]) {
      let calls = 0;
      const item = register(
        makeItem({
          key: "TYPE0103" + keyPart,
          typeID: 21,
          fields: { title: "Synthetic", accessDate: "2024-04-03" },
          creators: [person(8, "Synthetic", "Author")],
        }),
      );
      Object.defineProperty(item, property, {
        configurable: true,
        get() {
          calls += 1;
          throw new Error(marker);
        },
      });
      capture.logs.length = 0;
      const result = await call("get_item_details", { itemKey: item.key, ...preview });
      assert.equal(JSON.stringify(result).includes(marker), false, property);
      assert.equal(capture.logs.join("\n").includes(marker), false, property);
      assert.equal(calls > 0, true, property);
      if (result.channel === "rpc") {
        assert.equal(result.error.code, -32603, property);
        assert.equal(capture.logs.length > 0, true, property);
      } else {
        assert.equal(result.channel, "ok", property);
        const plan = result.data.typeChangePreview;
        assert.equal(plan.target[property], null, property);
        assert.equal(plan.executed, false, property);
        assert.equal(plan.readOnly, true, property);
        assert.equal(plan.fieldCounts.preserved, 2, property);
      }
      assert.deepEqual(item.writes, []);
    }
    for (const throwValue of [new Error(marker), marker]) {
      let calls = 0;
      const item = register(
        makeItem({
          key: "TYPE0104" + String(throwValue === marker ? "s" : "e"),
          typeID: 21,
          fields: { title: "Synthetic", accessDate: "2024-04-03" },
          creators: [person(8, "Synthetic", "Author")],
        }),
      );
      const creator = { creatorTypeID: 8, fieldMode: 0, firstName: "Synthetic" };
      Object.defineProperty(creator, "lastName", {
        configurable: true,
        get() {
          calls += 1;
          throw throwValue;
        },
      });
      item.getCreators = () => [creator];
      capture.logs.length = 0;
      const result = await call("get_item_details", { itemKey: item.key, ...preview });
      assert.equal(result.channel, "rpc");
      assert.equal(result.error.code, -32603);
      assert.equal(JSON.stringify(result).includes(marker), false);
      assert.equal(capture.logs.join("\n").includes(marker), false);
      assert.equal(calls > 0, true);
      assert.equal(capture.logs.length > 0, true);
      assert.deepEqual(item.writes, []);
    }
    const normal = register(
      makeItem({
        key: "TYPE0105",
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
        creators: [person(8, "Synthetic", "Author")],
      }),
    );
    const okResult = await call("get_item_details", { itemKey: normal.key, ...preview });
    assert.equal(okResult.channel, "ok", JSON.stringify(okResult.error));
    assert.equal(okResult.data.typeChangePreview.fieldCounts.preserved, 2);
    assert.deepEqual(normal.writes, []);
  } finally {
    capture.restore();
  }
});

test("typeChangePreview detail logging redacts failures across modes and nested reads", async () => {
  const marker = "SYNTHETIC_DETAIL_CANARY_5529";
  const capture = captureLogChannels();
  const originalItemsGet = Zotero.Items.get;
  const cases = [
    {
      key: "TYPE0111",
      mode: "complete",
      field: "tags",
      inject(item) {
        let calls = 0;
        item.getTags = () => {
          calls += 1;
          throw new Error(marker);
        };
        return () => calls;
      },
    },
    {
      key: "TYPE0112",
      mode: "complete",
      field: "notes",
      inject(item) {
        let calls = 0;
        item.getNotes = () => {
          calls += 1;
          throw marker;
        };
        return () => calls;
      },
    },
    {
      key: "TYPE0113",
      mode: "complete",
      field: "attachments",
      inject(item) {
        let calls = 0;
        item.getAttachments = () => {
          calls += 1;
          throw new Error("Type change rules could not be verified: " + marker);
        };
        return () => calls;
      },
    },
    {
      key: "TYPE0114",
      mode: "preview",
      field: "collections",
      inject(item) {
        let calls = 0;
        item.getCollections = () => {
          calls += 1;
          throw { toString: () => marker };
        };
        return () => calls;
      },
    },
    {
      key: "TYPE0115",
      mode: "standard",
      field: "tags",
      inject(item) {
        let calls = 0;
        item.getTags = () => {
          calls += 1;
          throw { message: marker, toString: () => marker };
        };
        return () => calls;
      },
    },
  ];
  try {
    for (const testCase of cases) {
      const item = register(
        makeItem({
          key: testCase.key,
          typeID: 21,
          fields: { title: "Synthetic", accessDate: "2024-04-03" },
          creators: [person(8, "Synthetic", "Author")],
        }),
      );
      const calls = testCase.inject(item);
      capture.logs.length = 0;
      const result = await call("get_item_details", {
        itemKey: item.key,
        mode: testCase.mode,
        typeChangePreview: { targetItemType: "thesis" },
      });
      assert.equal(result.channel, "ok", testCase.key + ": " + JSON.stringify(result.error));
      assert.equal(JSON.stringify(result).includes(marker), false, testCase.key);
      assert.equal(capture.logs.join("\n").includes(marker), false, testCase.key);
      assert.equal(calls() > 0, true, testCase.key);
      assert.equal(capture.logs.length > 0, true, testCase.key);
      assert.deepEqual(result.data[testCase.field], [], testCase.key);
      assert.equal(result.data.title, "Synthetic", testCase.key);
      assert.equal(result.data.typeChangePreview.executed, false, testCase.key);
      assert.equal(result.data.typeChangePreview.fieldCounts.preserved, 2, testCase.key);
      assert.deepEqual(item.writes, [], testCase.key);
    }
    const noteId = 9101;
    const noteItem = register(
      makeItem({
        key: "TYPE0116",
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
        creators: [person(8, "Synthetic", "Author")],
      }),
    );
    let noteCalls = 0;
    noteItem.getNotes = () => [noteId];
    Zotero.Items.get = (ids) => {
      const resolve = (id) =>
        id === noteId
          ? {
              getNote() {
                noteCalls += 1;
                throw new Error(marker);
              },
            }
          : null;
      return Array.isArray(ids) ? ids.map(resolve).filter(Boolean) : resolve(ids);
    };
    capture.logs.length = 0;
    const noteResult = await call("get_item_details", {
      itemKey: noteItem.key,
      mode: "complete",
      typeChangePreview: { targetItemType: "thesis" },
    });
    assert.equal(noteResult.channel, "ok");
    assert.equal(JSON.stringify(noteResult).includes(marker), false);
    assert.equal(capture.logs.join("\n").includes(marker), false);
    assert.equal(noteCalls > 0, true);
    assert.equal(capture.logs.length > 0, true);
    assert.deepEqual(noteResult.data.notes, []);
    assert.equal(noteResult.data.title, "Synthetic");

    const attachmentId = 9102;
    const badAttachmentId = 9103;
    const attachmentItem = register(
      makeItem({
        key: "TYPE0117",
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
        creators: [person(8, "Synthetic", "Author")],
      }),
    );
    let attachmentCalls = 0;
    attachmentItem.getAttachments = () => [attachmentId, badAttachmentId];
    Zotero.Items.get = (ids) => {
      const resolve = (id) => {
        if (id === attachmentId) {
          return {
            isAttachment: () => true,
            key: "ATTACH01",
            attachmentLinkMode: 2,
            getField() {
              attachmentCalls += 1;
              throw new Error(marker);
            },
            getFilePath() {
              attachmentCalls += 1;
              throw marker;
            },
            get attachmentContentType() {
              attachmentCalls += 1;
              throw new Error("Type change rules could not be verified: " + marker);
            },
            get attachmentFilename() {
              attachmentCalls += 1;
              throw { toString: () => marker };
            },
          };
        }
        if (id === badAttachmentId) {
          return {
            isAttachment: () => true,
            get key() {
              attachmentCalls += 1;
              throw new Error(marker);
            },
          };
        }
        return null;
      };
      return Array.isArray(ids) ? ids.map(resolve).filter(Boolean) : resolve(ids);
    };
    capture.logs.length = 0;
    const attachmentResult = await call("get_item_details", {
      itemKey: attachmentItem.key,
      mode: "complete",
      typeChangePreview: { targetItemType: "thesis" },
    });
    assert.equal(attachmentResult.channel, "ok");
    assert.equal(JSON.stringify(attachmentResult).includes(marker), false);
    assert.equal(capture.logs.join("\n").includes(marker), false);
    assert.equal(attachmentCalls > 0, true);
    assert.equal(capture.logs.length > 0, true);
    assert.equal(attachmentResult.data.attachments.length, 1);
    assert.equal(attachmentResult.data.attachments[0].key, "ATTACH01");
    assert.equal(attachmentResult.data.attachments[0].title, "");
    assert.equal(attachmentResult.data.title, "Synthetic");
    assert.equal(attachmentResult.data.typeChangePreview.executed, false);
    assert.deepEqual(attachmentItem.writes, []);
  } finally {
    Zotero.Items.get = originalItemsGet;
    capture.restore();
  }
});

test("typeChangePreview normal complete and preview details keep expected sections", async () => {
  const originalItemsGet = Zotero.Items.get;
  const noteId = 9201;
  const attachmentId = 9202;
  try {
    const item = register(
      makeItem({
        key: "TYPE0121",
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
        creators: [person(8, "Synthetic", "Author")],
      }),
    );
    item.getTags = () => [{ tag: "SyntheticTag" }];
    item.getNotes = () => [noteId];
    item.getAttachments = () => [attachmentId];
    item.getCollections = () => [77];
    Zotero.Items.get = (ids) => {
      const resolve = (id) => {
        if (id === noteId) return { getNote: () => "<p>Synthetic note</p>" };
        if (id === attachmentId) {
          return {
            isAttachment: () => true,
            key: "ATTN0001",
            attachmentLinkMode: 2,
            getField: (name) =>
              name === "title"
                ? "Synthetic Attachment"
                : name === "url"
                  ? "https://example.invalid/attachment"
                  : "",
            getFilePath: () => "/synthetic/none.pdf",
            attachmentContentType: "application/pdf",
            attachmentFilename: "none.pdf",
          };
        }
        return null;
      };
      return Array.isArray(ids) ? ids.map(resolve).filter(Boolean) : resolve(ids);
    };
    const complete = await call("get_item_details", {
      itemKey: item.key,
      mode: "complete",
      typeChangePreview: { targetItemType: "thesis" },
    });
    assert.equal(complete.channel, "ok", JSON.stringify(complete.error));
    assert.equal(complete.data.title, "Synthetic");
    assert.deepEqual(complete.data.tags, ["SyntheticTag"]);
    assert.deepEqual(complete.data.notes, ["<p>Synthetic note</p>"]);
    assert.equal(complete.data.attachments.length, 1);
    assert.equal(complete.data.attachments[0].key, "ATTN0001");
    assert.equal(complete.data.attachments[0].title, "Synthetic Attachment");
    assert.equal(complete.data.attachments[0].filename, "none.pdf");
    assert.equal(complete.data.attachments[0].linkMode, 2);
    assert.equal(complete.data.typeChangePreview.readOnly, true);
    assert.equal(complete.data.typeChangePreview.executed, false);
    assert.equal(complete.data.typeChangePreview.fieldCounts.preserved, 2);
    const previewMode = await call("get_item_details", {
      itemKey: item.key,
      mode: "preview",
      typeChangePreview: { targetItemType: "thesis" },
    });
    assert.equal(previewMode.channel, "ok", JSON.stringify(previewMode.error));
    assert.equal(previewMode.data.title, "Synthetic");
    assert.deepEqual(previewMode.data.tags, ["SyntheticTag"]);
    assert.deepEqual(previewMode.data.collections, [77]);
    assert.equal(previewMode.data.typeChangePreview.executed, false);
    assert.deepEqual(item.writes, []);
  } finally {
    Zotero.Items.get = originalItemsGet;
  }
});

test("typeChangePreview detail handler redacts response and Zotero.logError", async () => {
  const marker = "SYNTHETIC_HANDLER_CANARY_3374";
  const capture = captureLogChannels();
  try {
    const throwing = {
      get key() {
        throw new Error(marker);
      },
    };
    const response = await handleGetItem(
      { 1: "TYPE0131" },
      new URLSearchParams(),
      throwing,
      { redactNativeErrors: true },
    );
    assert.equal(response.status, 500);
    assert.equal(JSON.stringify(response).includes(marker), false);
    assert.equal(capture.logs.join("\n").includes(marker), false);
    assert.equal(capture.logs.length > 0, true);
    assert.equal(capture.logs.some((line) => line.includes("Unable to read item details")), true);
    assert.equal(
      JSON.parse(response.body).error,
      "Unable to read item details for the type change preview",
    );
  } finally {
    capture.restore();
  }
});
test("typeChangePreview unknown target types use bounded identifiers in response and logs", async () => {
  const marker = "SYNTHETIC_UT_" + Date.now() + "_" + Math.random().toString(36).slice(2);
  const capture = captureLogChannels();
  try {
    const item = register(makeItem({ key: "TYPE0141", typeID: 21, fields: { title: "Synthetic" } }));
    const payloads = [
      ["multiline", "Unknown\n" + marker + " private"],
      ["control", "X\u0000\u0007" + marker + "\u001b[31m"],
      ["overlong", "A".repeat(300) + marker],
    ];
    for (const [label, payload] of payloads) {
      const before = lookups.length;
      capture.logs.length = 0;
      const response = await server.processRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_item_details",
          arguments: {
            itemKey: item.key,
            mode: "minimal",
            typeChangePreview: { targetItemType: payload },
          },
        },
      });
      const serialized = JSON.stringify(response);
      assert.equal(response.error?.code, -32603, label);
      assert.equal(serialized.includes(marker), false, label);
      assert.equal(serialized.length < 600, true, label);
      assert.equal(capture.logs.join("\n").includes(marker), false, label);
      assert.equal(capture.logs.length > 0, true, label);
      assert.equal(
        capture.logs.some((line) => line.includes("preview_unknown_target_type")),
        true,
        label,
      );
      assert.equal(lookups.length, before, label);
    }
    for (const identifier of ["7", "Book", "noSuchType"]) {
      const message = await failure(item.key, { targetItemType: identifier });
      assert.equal(message, "Error executing get_item_details: Unknown targetItemType: " + identifier);
    }
    assert.deepEqual(item.writes, []);
  } finally {
    capture.restore();
  }
});

test("typeChangePreview extra property names are sanitized and capped in response and logs", async () => {
  const marker = "SYNTHETIC_UP_" + Date.now() + "_" + Math.random().toString(36).slice(2);
  const capture = captureLogChannels();
  try {
    const item = register(makeItem({ key: "TYPE0142", typeID: 21, fields: { title: "Synthetic" } }));
    const payloads = [
      ["multiline", { ["bad\n" + marker]: true }],
      ["control", { ["bad\u0000\u0007" + marker]: true }],
      ["overlong", { ["B".repeat(300) + marker]: true }],
      ["mixed", { extra: true, fields: true, ["bad\n" + marker]: true }],
      [
        "many",
        Object.fromEntries(Array.from({ length: 24 }, (_, index) => ["k" + String(index).padStart(2, "0") + (index === 23 ? marker : ""), true])),
      ],
    ];
    for (const [label, extra] of payloads) {
      const before = lookups.length;
      capture.logs.length = 0;
      const response = await server.processRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_item_details",
          arguments: {
            itemKey: item.key,
            mode: "minimal",
            typeChangePreview: { targetItemType: "book", ...extra },
          },
        },
      });
      const serialized = JSON.stringify(response);
      assert.equal(response.error?.code, -32603, label);
      assert.equal(serialized.includes(marker), false, label);
      assert.equal(serialized.length < 600, true, label);
      assert.equal(capture.logs.join("\n").includes(marker), false, label);
      assert.equal(capture.logs.length > 0, true, label);
      assert.equal(
        capture.logs.some((line) => line.includes("preview_unsupported_properties")),
        true,
        label,
      );
      assert.equal(lookups.length, before, label);
    }
    assert.equal(
      await failure(item.key, { targetItemType: "book", extra: true }),
      "Error executing get_item_details: typeChangePreview has unsupported properties: extra",
    );
    assert.equal(
      await failure(item.key, { targetItemType: "book", targetItemTypeID: 7, fields: { title: "x" } }),
      "Error executing get_item_details: typeChangePreview has unsupported properties: fields",
    );
    const manyResult = await server.processRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_item_details",
        arguments: {
          itemKey: item.key,
          mode: "minimal",
          typeChangePreview: {
            targetItemType: "book",
            ...Object.fromEntries(Array.from({ length: 24 }, (_, index) => ["k" + String(index).padStart(2, "0"), true])),
          },
        },
      },
    });
    assert.equal(manyResult.error?.code, -32603);
    assert.equal(manyResult.error.message.includes("k23"), false);
    assert.equal(manyResult.error.message.length < 300, true);
    assert.equal(manyResult.error.message.includes("\n"), false);
    assert.deepEqual(item.writes, []);
  } finally {
    capture.restore();
  }
});

test("typeChangePreview invalid values reject without echo while valid previews stay compatible", async () => {
  const marker = "SYNTHETIC_IV_" + Date.now() + "_" + Math.random().toString(36).slice(2);
  const capture = captureLogChannels();
  try {
    const item = register(
      makeItem({
        key: "TYPE0143",
        typeID: 21,
        fields: { title: "Synthetic", accessDate: "2024-04-03" },
      }),
    );
    const variants = [
      [{ targetItemTypeID: "bad\n" + marker }],
      [{ targetItemTypeID: "C".repeat(300) + marker }],
      [[marker]],
      [{ [("bad\n" + marker)]: true }],
    ];
    for (const [index, [raw]] of variants.entries()) {
      const before = lookups.length;
      capture.logs.length = 0;
      const result = await call("get_item_details", {
        itemKey: item.key,
        mode: "minimal",
        typeChangePreview: raw,
      });
      assert.equal(result.channel, "rpc", "variant " + index);
      assert.equal(result.error.code, -32603, "variant " + index);
      assert.equal(JSON.stringify(result).includes(marker), false, "variant " + index);
      assert.equal(capture.logs.join("\n").includes(marker), false, "variant " + index);
      assert.equal(capture.logs.length > 0, true, "variant " + index);
      assert.equal(lookups.length, before, "variant " + index);
    }
    const plan = await planOf(item.key, { targetItemType: "thesis" });
    assert.equal(plan.executed, false);
    assert.equal(plan.readOnly, true);
    assert.equal(plan.executionAvailable, false);
    assert.equal(plan.fieldCounts.preserved, 2);
    assert.deepEqual(item.writes, []);
  } finally {
    capture.restore();
  }
});
