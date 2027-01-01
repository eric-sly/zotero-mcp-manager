// Run with node --test scripts/test-conditions-collection-time.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
]);
let collections = new Map();
let searchCalls = 0;
let itemsGetCalls = 0;
let scopeCalls = [];
let collectionCalls = [];
let candidateOverride = null;
let candidatesByLibrary = { 1: [], 9: [] };
const items = new Map();
const attachments = new Map();
const typeDefs = [
  { id: 1, name: "journalArticle" },
  { id: 2, name: "book" },
  { id: 4, name: "attachment" },
  { id: 5, name: "note" },
  { id: 6, name: "annotation" },
];
const typeById = new Map(typeDefs.map((t) => [t.id, t]));
const typeByKey = new Map();
for (const t of typeDefs) {
  typeByKey.set(String(t.id), t);
  typeByKey.set(t.name, t);
}

function makeItem(cfg) {
  const {
    id, title, typeID = 1, date = "2020", creators = [["Alice", "Zhang"]],
    tags = [], cols = [], libraryID = 1, deleted = false,
    dateAdded = "2024-01-01 00:00:00", dateModified = "2024-01-01 00:00:00",
    key,
  } = cfg;
  const type = typeById.get(typeID);
  const tagEntries = tags.map((tag) => ({ tag, type: 0 }));
  return {
    id,
    key: key || (libraryID === 9 ? "G" + String(id).padStart(7, "0") : "C" + String(id).padStart(7, "0")),
    itemTypeID: typeID,
    itemType: type ? type.name : "",
    libraryID,
    deleted,
    title,
    date,
    cols,
    dateAdded,
    dateModified,
    getField(field) {
      if (field === "title") return this.title;
      if (field === "date") return this.date;
      if (field === "dateAdded") return this.dateAdded;
      if (field === "dateModified") return this.dateModified;
      return "";
    },
    getCreators: () => creators.map(([firstName, lastName]) => ({ firstName, lastName })),
    getTags: () => JSON.parse(JSON.stringify(tagEntries)),
    getCollections(includeTrashed) {
      collectionCalls.push({ id, includeTrashed });
      const result = [];
      for (const cid of this.cols) {
        const col = collections.get(cid);
        if (!col) throw new Error("Collection " + cid + " not found");
        if (includeTrashed) {
          result.push(cid);
        } else {
          const deletedState = col.deleted;
          if (deletedState === true) continue;
          result.push(cid);
        }
      }
      return result;
    },
    getAttachments: () => [],
    isAttachment: () => typeID === 4,
    isNote: () => typeID === 5,
    isAnnotation: () => typeID === 6,
    isRegularItem: () => ![4, 5, 6].includes(typeID),
  };
}

function addItem(cfg) {
  const item = makeItem(cfg);
  items.set(cfg.id, item);
  return item;
}

function setupBase() {
  items.clear();
  attachments.clear();
  collections = new Map([
    [101, { id: 101, key: "COLLIVE1", libraryID: 1, name: "Live Collection", deleted: false }],
    [102, { id: 102, key: "COLTRASH", libraryID: 1, name: "Trashed Collection", deleted: true }],
    [201, { id: 201, key: "COLGRP01", libraryID: 9, name: "Group Collection", deleted: false }],
    [202, { id: 202, key: "COLGRP02", libraryID: 9, name: "Group Collection 2", deleted: false }],
  ]);
  searchCalls = 0;
  itemsGetCalls = 0;
  scopeCalls = [];
  collectionCalls = [];
  candidateOverride = null;
  candidatesByLibrary = { 1: [31, 32, 34, 36], 9: [35] };
  addItem({
    id: 31, title: "Time Item 31", key: "C0000031",
    dateAdded: "2024-03-01T02:00:00+08:00", dateModified: "2024-03-01T02:00:00+08:00",
  });
  addItem({
    id: 32, title: "Time Item 32",
    dateAdded: "2024-02-29T23:00:00Z", dateModified: "2024-02-29T23:00:00Z",
  });
  addItem({
    id: 34, title: "Foreign Collection Item", cols: [201], tags: [],
    dateAdded: "2024-01-01 00:00:00", dateModified: "2024-01-01 00:00:00",
  });
  addItem({
    id: 35, title: "Group Collection Item", key: "G0000035", libraryID: 9, cols: [201], tags: [],
    dateAdded: "2024-01-01 00:00:00", dateModified: "2024-01-01 00:00:00",
  });
  addItem({
    id: 36, title: "Plain Empty Item", cols: [], tags: [],
    dateAdded: "2024-01-01 00:00:00", dateModified: "2024-01-01 00:00:00",
  });
}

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
    if (candidateOverride) return candidateOverride.slice();
    let ids = (candidatesByLibrary[this.libraryID] || []).slice();
    for (const [condition, operator, value] of this.conditions) {
      if (condition === "itemType" && operator === "isNot" && value) {
        ids = ids.filter((id) => {
          const item = items.get(id);
          if (!item) return true;
          const type = typeById.get(item.itemTypeID);
          return !type || type.name !== value;
        });
      }
    }
    const hasDeleted = this.conditions.some((c) => c[0] === "deleted" && c[1] === "true");
    const hasInclude = this.conditions.some((c) => c[0] === "includeDeleted" && c[1] === "true");
    if (!hasInclude) {
      ids = ids.filter((id) => {
        const item = items.get(id);
        const deleted = item ? item.deleted : false;
        return hasDeleted ? deleted === true : deleted !== true;
      });
    }
    return ids;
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
        if (attachments.has(ids)) return attachments.get(ids);
        return items.get(ids) || false;
      }
      return ids.map((id) => items.get(id)).filter(Boolean);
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
const keysOf = (data) => data.results.map((row) => row.key);
async function cond(conditions, extra = {}) {
  return await call("search_library", { conditions, ...extra });
}
async function expectCollectionsError(conditions, extra = {}) {
  const r = await rawCall("search_library", { conditions, sort: "title", direction: "asc", limit: 100, ...extra });
  assert.equal(r.channel, "rpc", JSON.stringify(conditions));
  assert.equal(r.error.code, -32603, JSON.stringify(conditions));
  assert.match(r.error.message, /Unable to read collections for a candidate item/, JSON.stringify(conditions));
  assert.equal(searchCalls, 1, JSON.stringify(conditions));
  return r;
}

test("collection membership validates ownership, identity and live state for unfiled and NOT", async () => {
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError(leaf("unfiled", "is", false));
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError(leaf("unfiled", "is", true));
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError({ not: leaf("unfiled", "is", true) });

  setupBase();
  collections.get(201).libraryID = 1;
  collections.get(201).id = 999;
  candidateOverride = [34];
  await expectCollectionsError(leaf("unfiled", "is", false));
  setupBase();
  collections.get(201).libraryID = 1;
  collections.get(201).id = 999;
  candidateOverride = [34];
  await expectCollectionsError({ not: leaf("unfiled", "is", true) });
});

test("collection validation rejects missing, unverifiable, bad-state and getter failures without partial results", async () => {
  const cases = [
    ["missing collection", () => { items.get(34).getCollections = () => [999]; }, /Unable to read collections/],
    ["deleted getter throws", () => {
      const col = collections.get(201);
      col.libraryID = 1;
      Object.defineProperty(col, "deleted", { configurable: true, get() { throw new Error("synthetic state failure"); } });
      items.get(34).getCollections = () => [201];
    }, /Unable to read collections/],
    ["deleted undefined", () => {
      const col = collections.get(201);
      col.libraryID = 1;
      col.deleted = undefined;
      items.get(34).getCollections = () => [201];
    }, /Unable to read collections/],
    ["deleted non-boolean", () => {
      const col = collections.get(201);
      col.libraryID = 1;
      col.deleted = "no";
      items.get(34).getCollections = () => [201];
    }, /Unable to read collections/],
    ["deleted true returned", () => {
      items.get(34).getCollections = () => [102];
    }, /Unable to read collections/],
    ["collection id getter throws", () => {
      const col = collections.get(201);
      col.libraryID = 1;
      Object.defineProperty(col, "id", { configurable: true, get() { throw new Error("synthetic id failure"); } });
    }, /Unable to read collections/],
    ["collection id non-number", () => {
      const col = collections.get(201);
      col.libraryID = 1;
      col.id = "201";
    }, /Unable to read collections/],
    ["collection library getter throws", () => {
      const col = collections.get(201);
      Object.defineProperty(col, "libraryID", { configurable: true, get() { throw new Error("synthetic library failure"); } });
    }, /Unable to read collections/],
    ["collection library non-number", () => {
      collections.get(201).libraryID = "9";
    }, /Unable to read collections/],
    ["collection library mismatch", () => {
      collections.get(201).libraryID = 9;
    }, /Unable to read collections/],
    ["non-array getCollections", () => {
      items.get(34).getCollections = () => "bad";
    }, /Unable to read collections/],
    ["zero collection id", () => {
      items.get(34).getCollections = () => [0];
    }, /Unable to read collections/],
  ];
  for (const [label, mutate, pattern] of cases) {
    setupBase();
    candidateOverride = [34];
    mutate();
    const r = await rawCall("search_library", { conditions: leaf("unfiled", "is", false), sort: "title", direction: "asc" });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, pattern, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
    assert.equal(searchCalls, 1, label);
  }

  setupBase();
  const originalGet = Zotero.Collections.get;
  delete Zotero.Collections.get;
  try {
    candidateOverride = [34];
    items.get(34).cols = [101];
    items.get(34).getCollections = () => [101];
    const r = await rawCall("search_library", { conditions: leaf("unfiled", "is", false), sort: "title", direction: "asc" });
    assert.equal(r.channel, "rpc", "unverifiable without native lookup");
    assert.equal(r.error.code, -32603);
  } finally {
    Zotero.Collections.get = originalGet;
  }
});

test("collection conditions cover is/isNot, NOT, mixed trees, empty sets, trashed filters and group libraries", async () => {
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError(leaf("collection", "is", "COLLIVE1"));
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError(leaf("collection", "isNot", "COLLIVE1"));
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError({ not: leaf("collection", "is", "COLLIVE1") });
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError({
    all: [leaf("title", "contains", "foreign"), leaf("collection", "isNot", "COLLIVE1")],
  });
  setupBase();
  candidateOverride = [34];
  await expectCollectionsError({
    any: [leaf("title", "contains", "nothing"), leaf("unfiled", "is", true)],
  });

  setupBase();
  candidateOverride = [34, 36];
  items.get(34).cols = [];
  assert.deepEqual(keysOf(await cond(leaf("unfiled", "is", true))).sort(), ["C0000034", "C0000036"]);
  assert.deepEqual(keysOf(await cond(leaf("unfiled", "is", false))), []);
  assert.deepEqual(keysOf(await cond({ not: leaf("unfiled", "is", true) })), []);
  assert.deepEqual(keysOf(await cond(leaf("collection", "is", "COLLIVE1"))), []);
  assert.deepEqual(keysOf(await cond(leaf("collection", "isNot", "COLLIVE1"))).sort(), ["C0000034", "C0000036"]);
  assert.deepEqual(keysOf(await cond({ any: [leaf("unfiled", "is", true), leaf("collection", "is", "COLLIVE1")] })).sort(), ["C0000034", "C0000036"]);

  setupBase();
  candidateOverride = [34];
  items.get(34).cols = [102];
  items.get(34).getCollections = (includeTrashed) => (includeTrashed ? [102] : []);
  assert.deepEqual(keysOf(await cond(leaf("unfiled", "is", true))), ["C0000034"]);
  assert.deepEqual(keysOf(await cond(leaf("collection", "isNot", "COLLIVE1"))), ["C0000034"]);

  setupBase();
  candidateOverride = [35];
  const groupArgs = { libraryRef: "group/44" };
  assert.deepEqual(keysOf(await cond(leaf("unfiled", "is", false), groupArgs)), ["G0000035"]);
  assert.deepEqual(keysOf(await cond(leaf("unfiled", "is", true), groupArgs)), []);
  assert.deepEqual(keysOf(await cond(leaf("collection", "is", "COLGRP01"), groupArgs)), ["G0000035"]);
  assert.deepEqual(keysOf(await cond(leaf("collection", "isNot", "COLGRP01"), groupArgs)), []);
  assert.deepEqual(keysOf(await cond({ not: leaf("unfiled", "is", true) }, groupArgs)), ["G0000035"]);

  setupBase();
  candidateOverride = [35];
  items.get(35).cols = [101];
  items.get(35).getCollections = () => [101];
  const foreignInGroup = await rawCall("search_library", {
    conditions: leaf("unfiled", "is", false), libraryRef: "group/44", sort: "title", direction: "asc",
  });
  assert.equal(foreignInGroup.channel, "rpc");
  assert.equal(foreignInGroup.error.code, -32603);
  assert.match(foreignInGroup.error.message, /Unable to read collections for a candidate item/);

  setupBase();
  candidateOverride = [34, 36];
  items.get(34).getCollections = () => { throw new Error("synthetic unrelated collections failure"); };
  assert.deepEqual(keysOf(await cond(leaf("title", "is", "foreign collection item"))), ["C0000034"]);
  assert.deepEqual(keysOf(await cond(leaf("hasTags", "is", false))).sort(), ["C0000034", "C0000036"]);
});

test("time sorting uses UTC millisecond order for dateAdded and dateModified in both directions", async () => {
  for (const field of ["dateAdded", "dateModified"]) {
    setupBase();
    candidateOverride = [31, 32];
    const conditions = leaf(field, "gte", "2024-02-29T18:00:00Z");
    const asc = await cond(conditions, { sort: field, direction: "asc", limit: 10 });
    assert.deepEqual(keysOf(asc), ["C0000031", "C0000032"], field + " asc");
    assert.equal(asc.pagination.total, 2);
    const desc = await cond(conditions, { sort: field, direction: "desc", limit: 10 });
    assert.deepEqual(keysOf(desc), ["C0000032", "C0000031"], field + " desc");
    const ascFirst = await cond(conditions, { sort: field, direction: "asc", limit: 1 });
    assert.deepEqual(keysOf(ascFirst), ["C0000031"], field + " asc limit 1");
    assert.equal(ascFirst.pagination.hasMore, true);
    const descFirst = await cond(conditions, { sort: field, direction: "desc", limit: 1 });
    assert.deepEqual(keysOf(descFirst), ["C0000032"], field + " desc limit 1");
  }
});

test("equal UTC instants across offsets tie by item key ascending in both directions", async () => {
  for (const field of ["dateAdded", "dateModified"]) {
    setupBase();
    candidateOverride = [31, 32];
    items.get(32)[field] = "2024-02-29T18:00:00Z";
    const conditions = leaf(field, "gte", "2024-02-29T18:00:00Z");
    const asc = await cond(conditions, { sort: field, direction: "asc", limit: 10 });
    assert.deepEqual(keysOf(asc), ["C0000031", "C0000032"], field + " equal asc");
    const desc = await cond(conditions, { sort: field, direction: "desc", limit: 10 });
    assert.deepEqual(keysOf(desc), ["C0000031", "C0000032"], field + " equal desc");
    const ascFirst = await cond(conditions, { sort: field, direction: "asc", limit: 1 });
    assert.deepEqual(keysOf(ascFirst), ["C0000031"], field + " equal asc limit 1");
    const descFirst = await cond(conditions, { sort: field, direction: "desc", limit: 1 });
    assert.deepEqual(keysOf(descFirst), ["C0000031"], field + " equal desc limit 1");
  }
});

test("SQL and ISO timestamps, offsets, milliseconds, cross-day instants and pagination share one basis", async () => {
  for (const field of ["dateAdded", "dateModified"]) {
    setupBase();
    candidateOverride = [31, 32, 33, 34];
    addItem({
      id: 33, title: "Time Item 33",
      dateAdded: "2024-02-29T23:00:00Z", dateModified: "2024-02-29T23:00:00Z",
    });
    items.get(31)[field] = "2024-02-29 18:00:00";
    items.get(32)[field] = "2024-03-01T02:00:00+08:00";
    items.get(33)[field] = "2024-02-29T23:00:00Z";
    items.get(34)[field] = "2024-02-29T13:00:00.500-05:00";
    const conditions = leaf(field, "gte", "2024-02-29T18:00:00Z");
    const asc = await cond(conditions, { sort: field, direction: "asc", limit: 10 });
    assert.deepEqual(keysOf(asc), ["C0000031", "C0000032", "C0000034", "C0000033"], field + " mixed asc");
    const desc = await cond(conditions, { sort: field, direction: "desc", limit: 10 });
    assert.deepEqual(keysOf(desc), ["C0000033", "C0000034", "C0000031", "C0000032"], field + " mixed desc");
    const ascPages = [];
    for (const offset of [0, 1, 2, 3]) {
      const page = await cond(conditions, { sort: field, direction: "asc", limit: 1, offset });
      assert.equal(page.pagination.total, 4, field + " total");
      assert.equal(page.pagination.hasMore, offset + 1 < 4, field + " hasMore");
      ascPages.push(...keysOf(page));
    }
    assert.deepEqual(ascPages, ["C0000031", "C0000032", "C0000034", "C0000033"], field + " asc pages");
    const descPages = [];
    for (const offset of [0, 1, 2, 3]) {
      const page = await cond(conditions, { sort: field, direction: "desc", limit: 1, offset });
      descPages.push(...keysOf(page));
    }
    assert.deepEqual(descPages, ["C0000033", "C0000034", "C0000031", "C0000032"], field + " desc pages");
    const equalRange = await cond(
      { all: [leaf(field, "gte", "2024-03-01T02:00:00+08:00"), leaf(field, "lte", "2024-02-29T18:00:00Z")] },
      { sort: field, direction: "asc", limit: 10 },
    );
    assert.deepEqual(keysOf(equalRange), ["C0000031", "C0000032"], field + " equal offset range");
  }

  setupBase();
  candidateOverride = [31, 32];
  items.get(31).date = "2020";
  items.get(32).date = "2019";
  const yearAsc = await cond(leaf("hasTags", "is", false), { sort: "year", direction: "asc", limit: 10 });
  assert.deepEqual(keysOf(yearAsc), ["C0000032", "C0000031"], "year sort contract unchanged");
  items.get(31).title = "beta";
  items.get(32).title = "Alpha";
  const titleAsc = await cond(leaf("hasTags", "is", false), { sort: "title", direction: "asc", limit: 10 });
  assert.deepEqual(keysOf(titleAsc), ["C0000032", "C0000031"], "title sort contract unchanged");
});

test("invalid timestamps fail on sort-only queries through the stable sort error channel", async () => {
  const cases = [
    ["dateModified bad string", "dateModified", (item) => { item.dateModified = "bad-time"; }, /Unable to read sort field "dateModified" for a candidate item/],
    ["dateAdded bad string", "dateAdded", (item) => { item.dateAdded = "bad-time"; }, /Unable to read sort field "dateAdded" for a candidate item/],
    ["dateAdded empty", "dateAdded", (item) => { item.dateAdded = ""; }, /Unable to read sort field "dateAdded" for a candidate item/],
    ["dateModified empty object", "dateModified", (item) => { item.dateModified = ""; item.getField = (field) => { if (field === "title") return "Time Item 31"; if (field === "dateModified") return ""; return ""; }; delete item.dateModified; }, /Unable to read sort field "dateModified" for a candidate item/],
    ["dateAdded getter throws", "dateAdded", (item) => { const original = item.getField; item.getField = (field) => { if (field === "dateAdded") throw new Error("synthetic sort dateAdded failure"); return original.call(item, field); }; }, /Unable to read sort field "dateAdded" for a candidate item/],
    ["dateModified non-string", "dateModified", (item) => { item.getField = (field) => { if (field === "title") return "Time Item 31"; if (field === "dateModified") return 123; return ""; }; item.dateModified = undefined; }, /Unable to read sort field "dateModified" for a candidate item/],
  ];
  for (const [label, sort, mutate, pattern] of cases) {
    setupBase();
    candidateOverride = [31, 32];
    mutate(items.get(31));
    const r = await rawCall("search_library", {
      conditions: leaf("title", "contains", "time item"),
      sort,
      direction: "asc",
      limit: 10,
    });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, pattern, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
    assert.equal(searchCalls, 1, label);
  }
});
