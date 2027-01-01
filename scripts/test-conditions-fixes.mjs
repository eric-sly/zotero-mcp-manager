// Run with node --test scripts/test-conditions-fixes.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
]);
const collections = new Map([
  [101, { id: 101, key: "COLAAA01", libraryID: 1, name: "Collection A", deleted: false }],
  [102, { id: 102, key: "COLBBB02", libraryID: 1, name: "Collection B", deleted: false }],
]);
const typeDefs = [
  { id: 1, name: "journalArticle" },
  { id: 2, name: "book" },
  { id: 3, name: "thesis" },
  { id: 4, name: "attachment" },
  { id: 5, name: "note" },
  { id: 6, name: "annotation" },
  { id: 10001, name: "customReport" },
];
const typeById = new Map(typeDefs.map((t) => [t.id, t]));
const typeByKey = new Map();
for (const t of typeDefs) {
  typeByKey.set(String(t.id), t);
  typeByKey.set(t.name, t);
}
let searchCalls = 0;
let itemsGetCalls = 0;
let scopeCalls = [];
let candidateOverride = null;
let candidatesByLibrary = { 1: [1, 2, 3, 4], 9: [] };
let omitCandidateIds = new Set();
let itemsArrayBehavior = null;
let itemsScalarBehavior = null;
let scopeError = null;
const items = new Map();
const attachments = new Map();

function makeItem(cfg) {
  const {
    id, title, typeID, date = "", creators = [], tags = [], cols = [],
    libraryID = 1, deleted = false, dateAdded = "2024-01-01T00:00:00Z",
  } = cfg;
  const type = typeById.get(typeID);
  return {
    id,
    key: "C" + String(id).padStart(7, "0"),
    itemTypeID: typeID,
    itemType: type ? type.name : "",
    libraryID,
    deleted,
    dateAdded,
    getField(field) {
      if (field === "title") return title;
      if (field === "date") return date;
      if (field === "dateAdded" || field === "dateModified") return dateAdded;
      return "";
    },
    getCreators: () => creators.map(([firstName, lastName]) => ({ firstName, lastName })),
    getTags: () => tags.map((tag) => ({ tag, type: 0 })),
    getCollections: () => cols.slice(),
    getAttachments: () => [],
    isAttachment: () => false,
    isNote: () => false,
    isAnnotation: () => false,
  };
}

function setupBase() {
  items.clear();
  attachments.clear();
  searchCalls = 0;
  itemsGetCalls = 0;
  scopeCalls = [];
  candidateOverride = null;
  candidatesByLibrary = { 1: [1, 2, 3, 4], 9: [] };
  omitCandidateIds = new Set();
  itemsArrayBehavior = null;
  itemsScalarBehavior = null;
  scopeError = null;
  items.set(1, makeItem({ id: 1, title: "Alpha One", typeID: 1, date: "2020", creators: [["Alice", "Zhang"]], tags: ["beta"], cols: [101] }));
  items.set(2, makeItem({ id: 2, title: "Beta Two", typeID: 2, date: "2021", creators: [["Bob", "Smith"]], tags: ["gamma"], cols: [102] }));
  items.set(3, makeItem({ id: 3, title: "Gamma Three", typeID: 10001, date: "", creators: [], tags: [], cols: [] }));
  items.set(4, makeItem({ id: 4, title: "Delta Four", typeID: 3, date: "", creators: [], tags: ["alpha", "beta"], cols: [101, 102] }));
}

function addAttachment(id, overrides = {}) {
  const att = {
    id,
    key: "ATT" + String(id).padStart(5, "0"),
    libraryID: 1,
    parentItemID: 1,
    parentID: 1,
    parentKey: "C0000001",
    deleted: false,
    attachmentFilename: "synthetic-" + id + ".pdf",
    attachmentContentType: "application/pdf",
    attachmentLinkMode: 0,
    isAttachment() { return true; },
    ...overrides,
  };
  attachments.set(id, att);
  return att;
}

let currentSetup = setupBase;
globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
class FakeSearch {
  constructor() {
    this.libraryID = null;
    this.conditions = [];
  }
  addCondition(...args) {
    this.conditions.push(args);
  }
  async search() {
    searchCalls++;
    scopeCalls.push({ libraryID: this.libraryID, conditions: this.conditions.map((c) => [...c]) });
    if (scopeError) throw scopeError;
    if (candidateOverride) return candidateOverride.slice();
    return (candidatesByLibrary[this.libraryID] || []).slice();
  }
}
globalThis.Zotero = {
  debug() {},
  log() {},
  logError() {},
  Prefs: { get: (_key, fallback) => fallback },
  Libraries: {
    userLibraryID: 1,
    getAll: () => [...libs.values()],
    get: (id) => libs.get(id) || false,
  },
  Groups: {
    getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : false),
    getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : false),
  },
  ItemTypes: {
    getID(idOrName) {
      const found = typeByKey.get(String(idOrName));
      return found ? found.id : false;
    },
    getName(idOrName) {
      const found = typeByKey.get(String(idOrName));
      return found ? found.name : "";
    },
  },
  Items: {
    async getAsync(ids) {
      itemsGetCalls++;
      if (!Array.isArray(ids)) {
        if (itemsScalarBehavior) return await itemsScalarBehavior(ids);
        if (attachments.has(ids)) return attachments.get(ids);
        return items.get(ids) || false;
      }
      if (itemsArrayBehavior) return await itemsArrayBehavior(ids);
      return ids.filter((id) => !omitCandidateIds.has(id)).map((id) => items.get(id)).filter(Boolean);
    },
    get: (id) => attachments.get(id) || items.get(id) || null,
  },
  Collections: {
    async getByLibraryAndKeyAsync(libraryID, key) {
      return [...collections.values()].find((c) => c.libraryID === libraryID && c.key === key) || false;
    },
    async getAsync(id) {
      return collections.get(id) || false;
    },
    get(id) {
      return collections.get(id) || false;
    },
  },
  Search: FakeSearch,
  Searches: {
    async getAsync() { return false; },
    async getByLibraryAndKeyAsync() { return false; },
    async getAll() { return []; },
  },
};

const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url)),
  ],
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const { StreamableMCPServer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const server = new StreamableMCPServer();
async function rawCall(name, args = {}) {
  const response = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}
async function call(name, args = {}) {
  const r = await rawCall(name, args);
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  return r.data;
}
const leaf = (field, operator, value) => ({ field, operator, value });
const keysOf = (data) => data.results.map((r) => r.key);
const keyOf = (id) => "C" + String(id).padStart(7, "0");
async function expectRpcError(conditions, pattern, extra = {}) {
  const r = await rawCall("search_library", { conditions, ...extra });
  assert.equal(r.channel, "rpc", JSON.stringify(conditions));
  assert.equal(r.error.code, -32603, JSON.stringify(conditions));
  if (pattern) assert.match(r.error.message, pattern, JSON.stringify(conditions));
  return r;
}

test("P1 itemType accepts only canonical program names and rejects numeric strings and variants before search", async () => {
  const invalidValues = ["2", "3", " 2 ", " book ", "Book", "BOOK", "unknownType", "2.0"];
  for (const value of invalidValues) {
    for (const conditions of [
      leaf("itemType", "is", value),
      leaf("itemType", "isNot", value),
      { not: leaf("itemType", "is", value) },
      { all: [leaf("itemType", "is", value)] },
      { any: [leaf("itemType", "isNot", value)] },
    ]) {
      currentSetup();
      const r = await expectRpcError(conditions, /Unknown item type|Invalid value for field "itemType"/);
      assert.equal(typeof r.error.message, "string");
      assert.equal(searchCalls, 0, JSON.stringify(conditions));
      assert.equal(itemsGetCalls, 0, JSON.stringify(conditions));
    }
  }
  for (const value of [2, 3, true, false, null, [], {}, ["book"]]) {
    currentSetup();
    await expectRpcError(leaf("itemType", "is", value), /Invalid value for field "itemType"/);
    assert.equal(searchCalls, 0);
    assert.equal(itemsGetCalls, 0);
  }
});

test("P1 legitimate built-in and custom itemType names continue to work", async () => {
  currentSetup();
  const builtin = await call("search_library", {
    conditions: leaf("itemType", "is", "journalArticle"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(builtin), [keyOf(1)]);
  currentSetup();
  const notBook = await call("search_library", {
    conditions: leaf("itemType", "isNot", "book"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(notBook), [keyOf(1), keyOf(4), keyOf(3)]);
  currentSetup();
  const notNested = await call("search_library", {
    conditions: { not: leaf("itemType", "is", "book") },
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(notNested), [keyOf(1), keyOf(4), keyOf(3)]);
  currentSetup();
  const custom = await call("search_library", {
    conditions: {
      all: [
        leaf("itemType", "is", "customReport"),
        { any: [leaf("title", "contains", "three"), leaf("tag", "is", "beta")] },
      ],
    },
    limit: 10,
  });
  assert.deepEqual(keysOf(custom).sort(), [keyOf(3)]);
  currentSetup();
  const customNot = await call("search_library", {
    conditions: leaf("itemType", "isNot", "customReport"),
    limit: 10,
  });
  assert.deepEqual(keysOf(customNot).sort(), [keyOf(1), keyOf(2), keyOf(4)].sort());
});

test("P2 tag read failures error for NOT, isNot, doesNotContain and AND/OR nesting", async () => {
  const cases = [
    { not: leaf("tag", "is", "beta") },
    { all: [leaf("title", "contains", "two"), leaf("tag", "isNot", "beta")] },
    { any: [leaf("tag", "doesNotContain", "x"), leaf("title", "contains", "none")] },
    { not: { any: [leaf("tag", "is", "beta"), leaf("tag", "is", "other")] } },
    { all: [{ any: [leaf("tag", "contains", "b")] }, { not: leaf("tag", "is", "z") }] },
  ];
  for (const conditions of cases) {
    currentSetup();
    items.get(2).getTags = () => { throw new Error("synthetic tags failure"); };
    await expectRpcError(conditions, /Unable to read tags for a candidate item/);
    assert.equal(searchCalls, 1);
  }
  currentSetup();
  items.get(2).getTags = () => { throw new Error("synthetic tags failure"); };
  await expectRpcError(leaf("tag", "contains", "b"), /Unable to read tags for a candidate item/);
});

test("P2 collections, creators, title, date and itemType read failures are errors not empty values", async () => {
  const cases = [
    ["collections", (item) => { item.getCollections = () => { throw new Error("synthetic collections failure"); }; }, leaf("collection", "isNot", "COLAAA01"), /Unable to read collections for a candidate item/],
    ["collections is", (item) => { item.getCollections = () => { throw new Error("synthetic collections failure"); }; }, leaf("collection", "is", "COLAAA01"), /Unable to read collections for a candidate item/],
    ["creators", (item) => { item.getCreators = () => { throw new Error("synthetic creators failure"); }; }, leaf("author", "doesNotContain", "zzz"), /Unable to read creators for a candidate item/],
    ["creators isNot", (item) => { item.getCreators = () => { throw new Error("synthetic creators failure"); }; }, leaf("author", "isNot", "Nobody"), /Unable to read creators for a candidate item/],
    ["title", (item) => { item.getField = (field) => { if (field === "title") throw new Error("synthetic title failure"); return ""; }; }, leaf("title", "doesNotContain", "zzz"), /Unable to read title for a candidate item/],
    ["date", (item) => { item.getField = (field) => { if (field === "date") throw new Error("synthetic date failure"); return ""; }; }, leaf("year", "isNot", 2020), /Unable to read date for a candidate item/],
    ["itemType getter", (item) => { Object.defineProperty(item, "itemTypeID", { configurable: true, get() { throw new Error("synthetic type failure"); } }); }, leaf("itemType", "is", "book"), /Unable to read item type for a candidate item/],
    ["itemType registry", (item) => { item.itemTypeID = 999; }, leaf("title", "contains", "alpha"), /Unable to read item type for a candidate item/],
  ];
  for (const [label, mutate, conditions, pattern] of cases) {
    currentSetup();
    mutate(items.get(2));
    await expectRpcError(conditions, pattern);
    assert.equal(searchCalls, 1, label);
  }
  currentSetup();
  const originalGetName = Zotero.ItemTypes.getName;
  Zotero.ItemTypes.getName = (id) => { if (id === 2) throw new Error("synthetic name failure"); return originalGetName(id); };
  try {
    await expectRpcError(leaf("title", "contains", "a"), /Unable to read item type for a candidate item/);
    assert.equal(searchCalls, 1);
  } finally {
    Zotero.ItemTypes.getName = originalGetName;
  }
});

test("P2 deleted, library and identity failures are errors and never treated as alive or local", async () => {
  const cases = [
    ["deleted throw", (item) => { Object.defineProperty(item, "deleted", { configurable: true, get() { throw new Error("synthetic deleted failure"); } }); }, /Unable to verify candidate item deletion state/],
    ["deleted non-boolean", (item) => { item.deleted = "no"; }, /Unable to verify candidate item deletion state/],
    ["deleted undefined", (item) => { delete item.deleted; }, /Unable to verify candidate item deletion state/],
    ["library throw", (item) => { Object.defineProperty(item, "libraryID", { configurable: true, get() { throw new Error("synthetic library failure"); } }); }, /Unable to verify candidate item library/],
    ["library non-number", (item) => { item.libraryID = "1"; }, /Unable to verify candidate item library/],
    ["library mismatch", (item) => { item.libraryID = 9; }, /outside the selected library/],
    ["key throw", (item) => { Object.defineProperty(item, "key", { configurable: true, get() { throw new Error("synthetic key failure"); } }); }, /Unable to determine candidate item identity/],
    ["key missing", (item) => { item.key = ""; }, /Unable to determine candidate item identity/],
  ];
  for (const [label, mutate, pattern] of cases) {
    currentSetup();
    mutate(items.get(2));
    await expectRpcError({ not: leaf("tag", "is", "beta") }, pattern);
    assert.equal(searchCalls, 1, label);
  }
});

test("P2 candidate loading omissions, errors and invalid returns fail instead of partial success", async () => {
  currentSetup();
  omitCandidateIds = new Set([2]);
  await expectRpcError(leaf("title", "contains", "a"), /could not load all candidate items/);
  assert.equal(searchCalls, 1);

  currentSetup();
  itemsArrayBehavior = async () => null;
  await expectRpcError(leaf("title", "contains", "a"), /Condition search returned an invalid result/);
  assert.equal(searchCalls, 1);

  currentSetup();
  itemsArrayBehavior = async () => { throw new Error("synthetic load failure"); };
  await expectRpcError(leaf("title", "contains", "a"), /could not load candidate items/);
  assert.equal(searchCalls, 1);

  currentSetup();
  itemsArrayBehavior = async (ids) => ids.map((id) => (id === 2 ? { ...items.get(2), id: 99 } : items.get(id)));
  await expectRpcError(leaf("title", "contains", "a"), /Condition search returned an invalid result|could not load all candidate items/);
  assert.equal(searchCalls, 1);

  currentSetup();
  itemsArrayBehavior = async () => [null, items.get(1)];
  await expectRpcError(leaf("title", "contains", "a"), /Condition search returned an invalid result/);
  assert.equal(searchCalls, 1);
});

test("P2 legal empty values retain semantics and unrelated field failures do not cause errors", async () => {
  currentSetup();
  const emptyValues = await call("search_library", {
    conditions: {
      all: [
        leaf("tag", "isNot", "beta"),
        leaf("collection", "isNot", "COLAAA01"),
        leaf("author", "doesNotContain", "a"),
        leaf("year", "isNot", 2020),
      ],
    },
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(emptyValues), [keyOf(2), keyOf(3)]);
  assert.equal(emptyValues.pagination.total, 2);

  currentSetup();
  items.get(2).getTags = () => { throw new Error("synthetic unrelated tags failure"); };
  items.get(2).getCollections = () => { throw new Error("synthetic unrelated collections failure"); };
  const unrelated = await call("search_library", {
    conditions: leaf("title", "contains", "two"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(unrelated), [keyOf(2)]);
  assert.equal(unrelated.results[0].attachments.length, 0);

  currentSetup();
  items.get(2).getTags = () => { throw new Error("synthetic unrelated tags failure"); };
  const excluded = await call("search_library", {
    conditions: leaf("title", "contains", "four"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(excluded), [keyOf(4)]);
});

test("P2 sorting read failures return errors instead of producing unstable pages", async () => {
  const cases = [
    ["title", (item) => { item.getField = (field) => { if (field === "title") throw new Error("synthetic title sort failure"); if (field === "date") return "2021"; return ""; }; }, "title"],
    ["creator", (item) => { item.getCreators = () => { throw new Error("synthetic creator sort failure"); }; }, "creator"],
    ["year", (item) => { item.getField = (field) => { if (field === "date") throw new Error("synthetic year sort failure"); return ""; }; }, "year"],
    ["dateAdded", (item) => { item.getField = (field) => { if (field === "dateAdded") throw new Error("synthetic dateAdded sort failure"); return ""; }; Object.defineProperty(item, "dateAdded", { configurable: true, get() { throw new Error("synthetic dateAdded property failure"); } }); }, "dateAdded"],
    ["dateModified", (item) => { item.getField = (field) => { if (field === "dateModified") throw new Error("synthetic dateModified sort failure"); return ""; }; Object.defineProperty(item, "dateModified", { configurable: true, get() { throw new Error("synthetic dateModified property failure"); } }); }, "dateModified"],
  ];
  for (const [label, mutate, sort] of cases) {
    currentSetup();
    mutate(items.get(2));
    await expectRpcError(
      leaf("tag", "is", "gamma"),
      new RegExp('Unable to read sort field "' + sort + '" for a candidate item'),
      { sort, direction: "asc" },
    );
    assert.equal(searchCalls, 1, label);
  }
});

test("P3 normal attachment summaries validate all attachments and keep three-item truncation contract", async () => {
  currentSetup();
  for (const id of [501, 502, 503, 504]) addAttachment(id);
  items.get(1).getAttachments = () => [501, 502, 503, 504];
  const four = await call("search_library", {
    conditions: leaf("title", "contains", "alpha one"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(keysOf(four), [keyOf(1)]);
  assert.deepEqual(four.results[0].attachments.map((a) => a.key), ["ATT00501", "ATT00502", "ATT00503"]);
  assert.equal(four.results[0].attachmentsTruncated, true);
  assert.equal(four.results[0].totalAttachments, 4);

  currentSetup();
  addAttachment(511, { parentItemID: 2, parentID: 2, parentKey: "C0000002" });
  addAttachment(512, { parentItemID: 2, parentID: 2, parentKey: "C0000002" });
  items.get(2).getAttachments = () => [511, 512];
  const two = await call("search_library", {
    conditions: leaf("title", "contains", "beta two"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(two.results[0].attachments.map((a) => a.key), ["ATT00511", "ATT00512"]);
  assert.equal(Object.hasOwn(two.results[0], "attachmentsTruncated"), false);
  assert.equal(Object.hasOwn(two.results[0], "totalAttachments"), false);

  currentSetup();
  const none = await call("search_library", {
    conditions: leaf("title", "contains", "delta four"),
    sort: "title", direction: "asc", limit: 10,
  });
  assert.deepEqual(none.results[0].attachments, []);
});

test("P3 invalid attachment library, parent, type, state and identity return tool errors without leaking statistics", async () => {
  const invalidCases = [
    ["cross-library", (id) => { addAttachment(id, { libraryID: 9 }); }],
    ["parent id mismatch", (id) => { addAttachment(id, { parentItemID: 2, parentID: 2, parentKey: "C0000001" }); }],
    ["parent key mismatch", (id) => { addAttachment(id, { parentItemID: 1, parentID: 1, parentKey: "C0000002" }); }],
    ["parent missing", (id) => { addAttachment(id, { parentItemID: false, parentID: false, parentKey: false }); }],
    ["not attachment type", (id) => { addAttachment(id, { isAttachment() { return false; } }); }],
    ["missing isAttachment method", (id) => { const a = addAttachment(id); delete a.isAttachment; }],
    ["isAttachment throws", (id) => { addAttachment(id, { isAttachment() { throw new Error("synthetic type check failure"); } }); }],
    ["deleted attachment", (id) => { addAttachment(id, { deleted: true }); }],
    ["deleted non-boolean", (id) => { addAttachment(id, { deleted: "no" }); }],
    ["deleted getter throws", (id) => { const a = addAttachment(id); Object.defineProperty(a, "deleted", { configurable: true, get() { throw new Error("synthetic attachment deleted failure"); } }); }],
    ["attachment library getter throws", (id) => { const a = addAttachment(id); Object.defineProperty(a, "libraryID", { configurable: true, get() { throw new Error("synthetic attachment library failure"); } }); }],
    ["attachment key missing", (id) => { addAttachment(id, { key: "" }); }],
    ["attachment id mismatch", (id) => { const a = addAttachment(id); a.id = id + 1; }],
    ["attachment missing from store", (id) => { addAttachment(id, {}); attachments.delete(id); }],
  ];
  for (const [label, buildAttachment] of invalidCases) {
    currentSetup();
    buildAttachment(601);
    items.get(1).getAttachments = () => [601];
    const r = await expectRpcError(
      leaf("title", "contains", "alpha one"),
      /Condition search returned an invalid attachment relation|Unable to read attachments for a candidate item/,
    );
    assert.equal(searchCalls, 1, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
  }

  currentSetup();
  addAttachment(601, { libraryID: 9 });
  items.get(1).getAttachments = () => [501, 502, 503, 601];
  for (const id of [501, 502, 503]) addAttachment(id);
  await expectRpcError(
    leaf("title", "contains", "alpha one"),
    /Condition search returned an invalid attachment relation/,
  );
  assert.equal(searchCalls, 1);

  currentSetup();
  items.get(1).getAttachments = () => [0];
  await expectRpcError(
    leaf("title", "contains", "alpha one"),
    /Condition search returned an invalid attachment relation|Unable to read attachments for a candidate item/,
  );
  assert.equal(searchCalls, 1);

  currentSetup();
  items.get(1).getAttachments = () => "not-an-array";
  await expectRpcError(
    leaf("title", "contains", "alpha one"),
    /Unable to read attachments for a candidate item/,
  );
  assert.equal(searchCalls, 1);

  currentSetup();
  items.get(1).getAttachments = () => { throw new Error("synthetic getAttachments failure"); };
  await expectRpcError(
    leaf("title", "contains", "alpha one"),
    /Unable to read attachments for a candidate item/,
  );
  assert.equal(searchCalls, 1);
});
