// Run with node --test scripts/test-conditions.mjs. Synthetic objects only.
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
  [103, { id: 103, key: "COLCCC03", libraryID: 1, name: "Collection C", deleted: false }],
  [201, { id: 201, key: "COLGRP01", libraryID: 9, name: "Group Collection", deleted: false }],
]);
let searchCalls = 0;
let itemsGetCalls = 0;
let collectionGetCalls = 0;
let collectionKeyGetCalls = 0;
let scopeCalls = [];
let candidateOverride = null;
const DEFAULT_DATE_ADDED = "2024-01-01T00:00:00Z";
const typeNames = {
  1: "journalArticle",
  2: "book",
  3: "thesis",
  4: "attachment",
  5: "note",
  6: "annotation",
};
const typeIDs = new Map(Object.entries(typeNames).map(([id, name]) => [name, Number(id)]));

function makeItem(spec) {
  const {
    id, title, typeID, date, creators, tags, collections: cols,
    libraryID = 1, deleted = false, dateAdded = DEFAULT_DATE_ADDED,
  } = spec;
  return {
    id,
    key: "C" + String(id).padStart(7, "0"),
    itemTypeID: typeID,
    itemType: typeNames[typeID],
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
    isAttachment: () => typeID === 4,
    isNote: () => typeID === 5,
    isAnnotation: () => typeID === 6,
    isRegularItem: () => ![4, 5, 6].includes(typeID),
  };
}
const items = new Map([
  [1, makeItem({ id: 1, title: "Alpha Study", typeID: 1, date: "2020-01-01", creators: [["Alice", "Zhang"]], tags: ["beta", "shared"], collections: [101] })],
  [2, makeItem({ id: 2, title: "Alpha Beta Book", typeID: 2, date: "2021", creators: [["Bob", "Smith"]], tags: ["gamma"], collections: [101, 102] })],
  [3, makeItem({ id: 3, title: "Gamma Thesis", typeID: 3, date: "2020", creators: [["Alice", "Zhang"]], tags: ["exclude", "shared"], collections: [102] })],
  [4, makeItem({ id: 4, title: "Delta Study", typeID: 1, date: "2019", creators: [["Carol", "Lee"]], tags: ["beta"], collections: [] })],
  [5, makeItem({ id: 5, title: "Epsilon Book", typeID: 2, date: "", creators: [["Alice", "Zhang"]], tags: [], collections: [103] })],
  [6, makeItem({ id: 6, title: "Alpha Excluded", typeID: 1, date: "2022", creators: [["Bob", "Smith"]], tags: ["exclude"], collections: [101] })],
  [7, makeItem({ id: 7, title: "Zeta", typeID: 3, date: "2020", creators: [["Dan", "Brown"]], tags: ["beta", "exclude"], collections: [102, 103] })],
  [8, makeItem({ id: 8, title: "Alpha Journal", typeID: 1, date: "2023", creators: [["Alice", "Zhang"]], tags: ["alpha"], collections: [101] })],
  [10, makeItem({ id: 10, title: "Alpha Trashed", typeID: 1, date: "2020", creators: [["Alice", "Zhang"]], tags: ["beta"], collections: [101], deleted: true })],
  [21, makeItem({ id: 21, key: "G0000021", title: "Alpha Group", typeID: 1, date: "2020", creators: [["Alice", "Zhang"]], tags: ["beta"], collections: [201], libraryID: 9 })],
]);
items.get(21).key = "G0000021";
const candidatesByLibrary = { 1: [1, 2, 3, 4, 5, 6, 7, 8], 9: [21] };
const keyOf = (id) => (id === 21 ? "G0000021" : "C" + String(id).padStart(7, "0"));
const keySet = (ids) => ids.map(keyOf).sort();
const actualKeys = (data) => data.results.map((r) => r.key);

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
    scopeCalls.push({
      libraryID: this.libraryID,
      conditions: this.conditions.map((entry) => [...entry]),
    });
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
    getID: (idOrName) => {
      const key = String(idOrName);
      if (typeNames[key] !== undefined) return Number(key);
      return typeIDs.has(key) ? typeIDs.get(key) : false;
    },
    getName: (idOrName) => {
      const key = String(idOrName);
      if (typeNames[key] !== undefined) return typeNames[key];
      return typeIDs.has(key) ? key : "";
    },
  },
  Items: {
    async getAsync(ids) {
      itemsGetCalls++;
      if (!Array.isArray(ids)) return items.get(ids) || false;
      return ids.map((id) => items.get(id)).filter(Boolean);
    },
    get: (id) => items.get(id) || null,
  },
  Collections: {
    async getByLibraryAndKeyAsync(libraryID, key) {
      collectionKeyGetCalls++;
      return [...collections.values()].find((c) => c.libraryID === libraryID && c.key === key) || false;
    },
    async getAsync(id) {
      collectionGetCalls++;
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
async function cond(conditions, extra = {}) {
  return await call("search_library", { conditions, ...extra });
}
function leaf(field, operator, value, extra = {}) {
  return { field, operator, value, ...extra };
}
function resetCounters() {
  searchCalls = 0;
  itemsGetCalls = 0;
  collectionGetCalls = 0;
  collectionKeyGetCalls = 0;
  scopeCalls = [];
  candidateOverride = null;
}
async function withUnrefTimer(fn) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (Number(delay) >= 10000) return { unref() {}, ref() {} };
    return original(callback, delay, ...args);
  };
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = original;
  }
}

test("text, itemType and tag leaf conditions support the documented operators", async () => {
  resetCounters();
  const cases = [
    [leaf("title", "contains", "alpha"), [1, 2, 6, 8]],
    [leaf("title", "is", "alpha study"), [1]],
    [leaf("title", "isNot", "alpha study"), [2, 3, 4, 5, 6, 7, 8]],
    [leaf("title", "startsWith", "alpha"), [1, 2, 6, 8]],
    [leaf("title", "endsWith", "book"), [2, 5]],
    [leaf("title", "doesNotContain", "a"), [5]],
    [leaf("itemType", "is", "book"), [2, 5]],
    [leaf("itemType", "isNot", "book"), [1, 3, 4, 6, 7, 8]],
    [leaf("tag", "is", "beta"), [1, 4, 7]],
    [leaf("tag", "isNot", "beta"), [2, 3, 5, 6, 8]],
    [leaf("tag", "contains", "a"), [1, 2, 3, 4, 7, 8]],
    [leaf("tag", "doesNotContain", "a"), [5, 6]],
    [leaf("tag", "startsWith", "exc"), [3, 6, 7]],
    [leaf("tag", "endsWith", "ha"), [8]],
  ];
  for (const [condition, expected] of cases) {
    const data = await cond(condition, { limit: 100 });
    assert.deepEqual(actualKeys(data).sort(), keySet(expected), JSON.stringify(condition));
    assert.equal(data.pagination.total, expected.length, JSON.stringify(condition));
  }
});

test("author, year and collection leaf conditions support their operators and value types", async () => {
  resetCounters();
  const cases = [
    [leaf("author", "is", "ALICE ZHANG"), [1, 3, 5, 8]],
    [leaf("author", "contains", "smith"), [2, 6]],
    [leaf("author", "isNot", "alice zhang"), [2, 4, 6, 7]],
    [leaf("author", "doesNotContain", "a"), [2, 6]],
    [leaf("creator", "contains", "zhang"), [1, 3, 5, 8]],
    [leaf("creator", "startsWith", "alice"), [1, 3, 5, 8]],
    [leaf("year", "is", 2020), [1, 3, 7]],
    [leaf("year", "isNot", 2020), [2, 4, 5, 6, 8]],
    [leaf("year", "lt", 2020), [4]],
    [leaf("year", "lte", 2020), [1, 3, 4, 7]],
    [leaf("year", "gt", 2020), [2, 6, 8]],
    [leaf("year", "gte", 2020), [1, 2, 3, 6, 7, 8]],
    [leaf("collection", "is", "COLAAA01"), [1, 2, 6, 8]],
    [leaf("collection", "isNot", "COLAAA01"), [3, 4, 5, 7]],
    [leaf("collection", "is", 101), [1, 2, 6, 8]],
    [leaf("collection", "is", "COLAAA01", { collectionID: 101 }), [1, 2, 6, 8]],
    [leaf("collection", "is", 101, { collectionID: 101 }), [1, 2, 6, 8]],
  ];
  for (const [condition, expected] of cases) {
    const data = await cond(condition, { limit: 100 });
    assert.deepEqual(actualKeys(data).sort(), keySet(expected), JSON.stringify(condition));
    assert.equal(data.pagination.total, expected.length, JSON.stringify(condition));
  }
});

test("AND, OR, NOT and nested mixed trees produce exact result sets", async () => {
  resetCounters();
  const andResult = await cond({
    all: [leaf("title", "contains", "alpha"), leaf("itemType", "is", "book")],
  });
  assert.deepEqual(actualKeys(andResult).sort(), keySet([2]));
  const orResult = await cond({
    any: [leaf("itemType", "is", "book"), leaf("itemType", "is", "thesis")],
  });
  assert.deepEqual(actualKeys(orResult).sort(), keySet([2, 3, 5, 7]));
  const notResult = await cond({ not: leaf("tag", "is", "exclude") });
  assert.deepEqual(actualKeys(notResult).sort(), keySet([1, 2, 4, 5, 8]));
  const nested = await cond({
    all: [
      leaf("title", "contains", "alpha"),
      {
        any: [
          leaf("itemType", "is", "book"),
          leaf("tag", "is", "beta"),
        ],
      },
      { not: leaf("tag", "is", "beta") },
    ],
  });
  assert.deepEqual(actualKeys(nested).sort(), keySet([2]));
  assert.equal(nested.pagination.total, 1);
  const deep = await cond({
    all: [
      {
        any: [
          leaf("year", "is", 2020),
          leaf("year", "is", 2021),
        ],
      },
      { not: { all: [leaf("tag", "is", "exclude")] } },
      { not: leaf("itemType", "is", "journalArticle") },
    ],
  });
  assert.deepEqual(actualKeys(deep).sort(), keySet([2]));
  const repeated = await cond({
    all: [leaf("tag", "is", "beta"), leaf("tag", "is", "beta")],
  });
  assert.deepEqual(actualKeys(repeated).sort(), keySet([1, 4, 7]));
  const exclusive = await cond({
    all: [leaf("itemType", "is", "book"), leaf("itemType", "is", "thesis")],
  });
  assert.deepEqual(actualKeys(exclusive), []);
  assert.equal(exclusive.pagination.total, 0);
  const zero = await cond(leaf("title", "is", "ZM-M01d-no-such-title"));
  assert.deepEqual(actualKeys(zero), []);
  assert.equal(zero.pagination.total, 0);
  const allExcluded = await cond({
    not: {
      any: [
        leaf("itemType", "is", "journalArticle"),
        leaf("itemType", "isNot", "journalArticle"),
      ],
    },
  });
  assert.deepEqual(actualKeys(allExcluded), []);
  assert.equal(allExcluded.pagination.total, 0);
});

test("conditions use native scope search with selected library and reject trashed or cross-library results", async () => {
  resetCounters();
  const data = await cond(leaf("tag", "is", "beta"));
  assert.equal(scopeCalls.length, 1);
  assert.equal(scopeCalls[0].libraryID, 1);
  const baseConditions = scopeCalls[0].conditions;
  assert.ok(baseConditions.some((c) => c[0] === "itemType" && c[1] === "isNot" && c[2] === "attachment"));
  assert.ok(baseConditions.some((c) => c[0] === "itemType" && c[1] === "isNot" && c[2] === "note"));
  assert.ok(baseConditions.some((c) => c[0] === "itemType" && c[1] === "isNot" && c[2] === "annotation"));
  assert.deepEqual(actualKeys(data).sort(), keySet([1, 4, 7]));

  resetCounters();
  candidateOverride = [1, 10];
  const withTrashedCandidate = await cond({ not: leaf("tag", "is", "exclude") });
  assert.deepEqual(actualKeys(withTrashedCandidate).sort(), keySet([1]));
  assert.equal(withTrashedCandidate.pagination.total, 1);

  resetCounters();
  candidateOverride = [2, 2, 1, 1, 2];
  const deduped = await cond(leaf("itemType", "is", "book"));
  assert.deepEqual(actualKeys(deduped), [keyOf(2)]);
  assert.equal(deduped.pagination.total, 1);
  assert.equal(scopeCalls.length, 1);

  resetCounters();
  candidateOverride = [1, 21];
  const cross = await rawCall("search_library", { conditions: leaf("itemType", "is", "journalArticle") });
  assert.equal(cross.channel, "rpc");
  assert.equal(cross.error.code, -32603);
  assert.match(cross.error.message, /outside the selected library/);
  assert.equal(searchCalls, 1);
  assert.equal(itemsGetCalls >= 1, true);

  resetCounters();
  const group = await cond(leaf("collection", "is", "COLGRP01"), { libraryRef: "group/44" });
  assert.equal(group.query.libraryID, 9);
  assert.deepEqual(actualKeys(group), ["G0000021"]);
  assert.equal(scopeCalls[0].libraryID, 9);
});

test("collection locator rejects conflicts, missing collections and cross-library ids", async () => {
  const badCases = [
    [leaf("collection", "is", "COLAAA01", { collectionID: 102 }), /Conflicting collection/],
    [leaf("collection", "is", "COLAAA01", { collectionID: 999 }), /Collection not found in selected library/],
    [leaf("collection", "is", "COLZZZ99"), /Collection not found in selected library/],
    [leaf("collection", "is", 999), /Collection not found in selected library/],
    [leaf("collection", "is", "COLGRP01"), /Collection not found in selected library/],
    [leaf("collection", "is", 201), /Collection not found in selected library/],
  ];
  for (const [condition, pattern] of badCases) {
    resetCounters();
    const r = await rawCall("search_library", { conditions: condition });
    assert.equal(r.channel, "rpc", JSON.stringify(condition));
    assert.equal(r.error.code, -32603, JSON.stringify(condition));
    assert.match(r.error.message, pattern, JSON.stringify(condition));
    assert.equal(searchCalls, 0, JSON.stringify(condition));
    assert.equal(itemsGetCalls, 0, JSON.stringify(condition));
  }
  const groupBoth = await cond(
    leaf("collection", "is", "COLGRP01", { collectionID: 201 }),
    { libraryRef: "group/44" },
  );
  assert.deepEqual(actualKeys(groupBoth), ["G0000021"]);
});

test("invalid conditions structures, fields, operators, values and limits are rejected without search calls", async () => {
  const valid = leaf("title", "contains", "alpha");
  let deep = valid;
  for (let i = 0; i < 8; i++) deep = { not: deep };
  const tooManyNodes = {
    all: Array.from({ length: 100 }, () => leaf("title", "contains", "alpha")),
  };
  const badConditions = [
    ["null", null],
    ["false", false],
    ["zero", 0],
    ["empty string", ""],
    ["number", 7],
    ["string", "all"],
    ["array root", [valid]],
    ["empty object", {}],
    ["empty all", { all: [] }],
    ["empty any", { any: [] }],
    ["all not array", { all: valid }],
    ["any string", { any: "x" }],
    ["not empty object", { not: {} }],
    ["not array", { not: [valid] }],
    ["not null", { not: null }],
    ["mixed all and any", { all: [valid], any: [valid] }],
    ["mixed group and leaf", { all: [valid], field: "title", operator: "contains", value: "alpha" }],
    ["unknown node key", { foo: "bar" }],
    ["unknown property beside all", { all: [valid], extra: 1 }],
    ["leaf missing field", { operator: "contains", value: "alpha" }],
    ["leaf missing operator", { field: "title", value: "alpha" }],
    ["leaf missing value", { field: "title", operator: "contains" }],
    ["leaf empty field", leaf("", "is", "alpha")],
    ["leaf nonstring field", leaf(5, "is", "alpha")],
    ["unknown field", leaf("abstract", "contains", "alpha")],
    ["title regex operator", leaf("title", "regex", "alpha")],
    ["title equals operator", leaf("title", "eq", "alpha")],
    ["itemType contains operator", leaf("itemType", "contains", "book")],
    ["tag lt operator", leaf("tag", "lt", "beta")],
    ["year contains operator", leaf("year", "contains", 2020)],
    ["collection contains operator", leaf("collection", "contains", "COLAAA01")],
    ["title number value", leaf("title", "contains", 123)],
    ["title null value", leaf("title", "contains", null)],
    ["title empty value", leaf("title", "contains", "")],
    ["title whitespace value", leaf("title", "contains", "   ")],
    ["tag number value", leaf("tag", "is", 12)],
    ["tag empty value", leaf("tag", "is", "")],
    ["itemType nonstring value", leaf("itemType", "is", 1)],
    ["itemType unknown value", leaf("itemType", "is", "notARealType")],
    ["year string value", leaf("year", "is", "2020")],
    ["year boolean value", leaf("year", "is", false)],
    ["year null value", leaf("year", "is", null)],
    ["year float value", leaf("year", "is", 2020.5)],
    ["year zero value", leaf("year", "is", 0)],
    ["year large value", leaf("year", "is", 10000)],
    ["year array value", leaf("year", "is", [2020])],
    ["leaf extra property", leaf("title", "contains", "alpha", { extra: 1 })],
    ["collectionID on title", leaf("title", "contains", "alpha", { collectionID: 101 })],
    ["collection missing value and id", { field: "collection", operator: "is" }],
    ["collection value wrong type", leaf("collection", "is", null)],
    ["collection value array", leaf("collection", "is", ["COLAAA01"])],
    ["collection id string", { field: "collection", operator: "is", collectionID: "101" }],
    ["collection id zero", { field: "collection", operator: "is", collectionID: 0 }],
    ["collection id boolean", { field: "collection", operator: "is", collectionID: false }],
    ["depth over limit", deep],
    ["node count over limit", tooManyNodes],
  ];
  for (const [label, conditions] of badConditions) {
    resetCounters();
    const r = await rawCall("search_library", { conditions });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.equal(searchCalls, 0, label + " searchCalls");
    assert.equal(itemsGetCalls, 0, label + " itemsGetCalls");
  }
  resetCounters();
  const depthAllowed = leaf("title", "contains", "alpha");
  let allowed = depthAllowed;
  for (let i = 0; i < 7; i++) allowed = { not: allowed };
  const allowedResult = await cond(allowed);
  assert.deepEqual(actualKeys(allowedResult).sort(), keySet([3, 4, 5, 7]));
  const ninetyNineLeaves = {
    all: Array.from({ length: 99 }, () => leaf("title", "contains", "alpha")),
  };
  resetCounters();
  const allowedNodes = await cond(ninetyNineLeaves);
  assert.deepEqual(actualKeys(allowedNodes).sort(), keySet([1, 2, 6, 8]));
});

test("conditions sort, paginate and deduplicate filtered results before slicing", async () => {
  resetCounters();
  const query = leaf("title", "contains", "alpha");
  const asc = await cond(query, { sort: "title", direction: "asc", limit: 100 });
  assert.deepEqual(actualKeys(asc), [keyOf(2), keyOf(6), keyOf(8), keyOf(1)]);
  assert.equal(asc.pagination.total, 4);
  const pages = [];
  const expectedPages = [
    [2, 6],
    [8, 1],
    [],
  ];
  for (let i = 0; i < expectedPages.length; i++) {
    const offset = i * 2;
    const page = await cond(query, { sort: "title", direction: "asc", limit: 2, offset });
    assert.deepEqual(actualKeys(page), expectedPages[i].map(keyOf));
    assert.equal(page.pagination.total, 4);
    assert.equal(page.pagination.limit, 2);
    assert.equal(page.pagination.offset, offset);
    assert.equal(page.pagination.hasMore, offset + 2 < 4);
    pages.push(...actualKeys(page));
  }
  assert.deepEqual(pages, [keyOf(2), keyOf(6), keyOf(8), keyOf(1)]);
  assert.equal(new Set(pages).size, 4);
  const desc = await cond(query, { sort: "title", direction: "desc", limit: 100 });
  assert.deepEqual(actualKeys(desc), [keyOf(1), keyOf(8), keyOf(6), keyOf(2)]);
  const yearQuery = leaf("year", "gte", 2019);
  const yearAsc = await cond(yearQuery, { sort: "year", direction: "asc", limit: 100 });
  assert.deepEqual(actualKeys(yearAsc), [4, 1, 3, 7, 2, 6, 8].map(keyOf));
  const yearDesc = await cond(yearQuery, { sort: "year", direction: "desc", limit: 100 });
  assert.deepEqual(actualKeys(yearDesc), [8, 6, 2, 1, 3, 7, 4].map(keyOf));
  const allItems = await cond({
    any: [
      leaf("itemType", "is", "journalArticle"),
      leaf("itemType", "isNot", "journalArticle"),
    ],
  });
  assert.deepEqual(actualKeys(allItems), [1, 2, 3, 4, 5, 6, 7, 8].map(keyOf));
  assert.equal(allItems.pagination.total, 8);
});

test("conditions reject mixing with legacy filters, precise locators and saved searches", async () => {
  const conditions = leaf("tag", "is", "beta");
  const mixedArgs = [
    { q: "alpha" },
    { title: "Alpha" },
    { titleOperator: "contains" },
    { creator: "Alice" },
    { year: "2020" },
    { itemType: "book" },
    { tag: "beta" },
    { tags: ["beta"] },
    { collection: "COLAAA01" },
    { key: "C0000001" },
    { fulltext: "alpha" },
    { includeAttachments: "true" },
    { includeNotes: "true" },
    { relevanceScoring: "true" },
    { yearRange: "2020-2024" },
    { doi: "10.1/x" },
    { isbn: "123" },
    { hasAttachment: "true" },
    { hasNote: "true" },
    { unknownLegacyParam: "x" },
  ];
  for (const extra of mixedArgs) {
    resetCounters();
    const r = await rawCall("search_library", { conditions, ...extra });
    assert.equal(r.channel, "rpc", JSON.stringify(extra));
    assert.equal(r.error.code, -32603, JSON.stringify(extra));
    assert.match(r.error.message, /Cannot combine conditions with search parameter/, JSON.stringify(extra));
    assert.equal(searchCalls, 0, JSON.stringify(extra));
    assert.equal(itemsGetCalls, 0, JSON.stringify(extra));
  }
  resetCounters();
  const itemIdMix = await rawCall("search_library", { conditions, itemID: 1 });
  assert.equal(itemIdMix.channel, "rpc");
  assert.equal(itemIdMix.error.code, -32603);
  assert.match(itemIdMix.error.message, /Cannot combine conditions with search parameter/);
  assert.equal(searchCalls, 0);
  const collectionIdMix = await rawCall("search_library", { conditions, collectionID: 101 });
  assert.equal(collectionIdMix.channel, "rpc");
  assert.match(collectionIdMix.error.message, /Cannot combine conditions with search parameter/);
  assert.equal(searchCalls, 0);
  for (const extra of [
    { sort: "relevance", direction: "asc" },
    { sort: "title", direction: "sideways" },
    { sort: 5 },
    { direction: 1 },
  ]) {
    resetCounters();
    const r = await rawCall("search_library", { conditions, ...extra });
    assert.equal(r.channel, "rpc", JSON.stringify(extra));
    assert.equal(searchCalls, 0, JSON.stringify(extra));
    assert.equal(itemsGetCalls, 0, JSON.stringify(extra));
  }
  resetCounters();
  const savedMixed = await rawCall("search_library", { conditions, savedSearchKey: "AAAA1111" });
  assert.equal(savedMixed.channel, "rpc");
  assert.match(savedMixed.error.message, /Cannot combine saved search execution/);
  assert.equal(searchCalls, 0);
  const invalidSaved = await rawCall("search_library", { conditions, savedSearchKey: "" });
  assert.equal(invalidSaved.channel, "rpc");
  assert.match(invalidSaved.error.message, /savedSearchKey must be a non-empty string/);
  assert.equal(searchCalls, 0);
  for (const badLimit of [
    { limit: -1 },
    { limit: "x" },
    { limit: 1.5 },
    { offset: -1 },
    { offset: "x" },
  ]) {
    resetCounters();
    const r = await rawCall("search_library", { conditions, ...badLimit });
    assert.equal(r.channel, "rpc", JSON.stringify(badLimit));
    assert.equal(searchCalls, 0, JSON.stringify(badLimit));
    assert.equal(itemsGetCalls, 0, JSON.stringify(badLimit));
  }
});

test("search_library without conditions keeps the legacy path and response shape", async () => {
  resetCounters();
  const r = await withUnrefTimer(() =>
    call("search_library", { q: "synthetic", limit: 2, sort: "title", direction: "asc" }),
  );
  assert.equal(searchCalls, 1);
  assert.ok(r.query && Object.hasOwn(r.query, "q"));
  assert.equal(Object.hasOwn(r.query, "conditions"), false);
  assert.ok(r.pagination && r.pagination.total === 8 && r.pagination.limit === 2);
  assert.equal(Array.isArray(r.results), true);
  assert.equal(r.results.length, 2);
  assert.equal(typeof r.metadata, "object");
});
