// Run with node --test scripts/test-saved-searches.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const prefs = new Map();
const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
  [10, { libraryID: 10, libraryType: "group", name: "Synthetic Group 45" }],
]);
const itemNames = { 1: "journalArticle", 2: "book", 3: "thesis" };
const items = new Map(
  [
    [1, "Synthetic Item One", 1],
    [3, "Synthetic Item Three", 1],
    [5, "Synthetic Item Five", 2],
    [9, "Synthetic Item Nine", 3],
    [11, "Synthetic Item Eleven", 1],
    [21, "Synthetic Group Item 21", 1, 9],
    [22, "Synthetic Group Item 22", 1, 9],
  ].map(([id, title, typeID, libraryID]) => [
    id,
    {
      id,
      key: "ITEM" + String(id).padStart(4, "0"),
      itemTypeID: typeID,
      libraryID: libraryID ?? 1,
      getField(field) {
        if (field === "title") return title;
        if (field === "date") return "2024-01-01";
        return "";
      },
      getCreators: () => [{ firstName: "Syn", lastName: "Author" }],
    },
  ]),
);

const searchCalls = [];
const dbCalls = [];
const writes = [];
function makeSearch(spec) {
  let loaded = false;
  return {
    ...spec,
    get deleted() {
      return !!spec.deleted;
    },
    async loadAllData() {
      loaded = true;
    },
    getConditions() {
      if (!loaded) throw new Error("conditions not loaded");
      return spec.loadedConditions || {};
    },
    async search() {
      searchCalls.push(spec.id);
      if (spec.throwOnSearch) throw new Error("synthetic native failure");
      return spec.hits || [];
    },
  };
}
const searches = [
  makeSearch({
    id: 1,
    key: "AAAA1111",
    libraryID: 1,
    name: "Alpha Search",
    loadedConditions: {
      0: { id: 0, condition: "title", mode: false, operator: "contains", value: "synthetic" },
      1: { id: 1, condition: "joinMode", mode: false, operator: "all", value: "" },
    },
    raw: [
      { searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" },
      { searchConditionID: 2, condition: "joinMode", operator: "all", value: "" },
    ],
    hits: [9, 3, 5],
  }),
  makeSearch({
    id: 2,
    key: "BBBB2222",
    libraryID: 1,
    name: "Beta Unsupported",
    loadedConditions: {
      0: { id: 0, condition: "tag", mode: false, operator: "is", value: "synthetic-tag" },
    },
    raw: [
      { searchConditionID: 1, condition: "tag", operator: "is", value: "synthetic-tag" },
      { searchConditionID: 2, condition: "mysteryCondition", operator: "is", value: "hidden-value" },
    ],
    hits: [1],
  }),
  makeSearch({
    id: 3,
    key: "CCCC3333",
    libraryID: 1,
    name: "Charlie Trashed",
    deleted: true,
    loadedConditions: {
      0: { id: 0, condition: "title", mode: false, operator: "is", value: "trashed" },
    },
    raw: [{ searchConditionID: 1, condition: "title", operator: "is", value: "trashed" }],
    hits: [1],
  }),
  makeSearch({
    id: 4,
    key: "DDDD4444",
    libraryID: 9,
    name: "Delta Group",
    loadedConditions: {
      0: { id: 0, condition: "tag", mode: false, operator: "contains", value: "group" },
    },
    raw: [{ searchConditionID: 1, condition: "tag", operator: "contains", value: "group" }],
    hits: [22, 21],
  }),
  makeSearch({
    id: 5,
    key: "EEEE5555",
    libraryID: 1,
    name: "Echo Empty",
    loadedConditions: {
      0: { id: 0, condition: "title", mode: false, operator: "is", value: "no-hit-synthetic" },
    },
    raw: [{ searchConditionID: 1, condition: "title", operator: "is", value: "no-hit-synthetic" }],
    hits: [],
  }),
  makeSearch({
    id: 6,
    key: "FFFF6666",
    libraryID: 1,
    name: "Foxtrot Legacy",
    loadedConditions: {},
    raw: [
      {
        searchConditionID: 1,
        condition: "quicksearch-everything",
        operator: "contains",
        value: "legacy",
      },
    ],
    hits: [1],
  }),
  makeSearch({
    id: 7,
    key: "GGGG7777",
    libraryID: 1,
    name: "Golf Fails",
    loadedConditions: {
      0: { id: 0, condition: "title", mode: false, operator: "is", value: "throw" },
    },
    raw: [{ searchConditionID: 1, condition: "title", operator: "is", value: "throw" }],
    throwOnSearch: true,
  }),
];
const rawBySearch = new Map(searches.map((s) => [s.id, s.raw]));
const conditionDefs = {
  title: { name: "title", operators: { is: true, isNot: true, contains: true } },
  tag: { name: "tag", operators: { is: true, isNot: true, contains: true } },
  joinMode: { name: "joinMode", operators: { all: true, any: true } },
  "quicksearch-everything": {
    name: "quicksearch-everything",
    operators: { contains: true },
    noLoad: true,
  },
};

globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
globalThis.Zotero = {
  Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
  Libraries: {
    userLibraryID: 1,
    getAll: () => [...libs.values()],
    get: (id) => libs.get(id) || false,
  },
  Groups: {
    getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : id === 10 ? 45 : false),
    getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : id === 45 ? 10 : false),
  },
  ItemTypes: {
    getName: (id) => itemNames[id] || "",
  },
  Items: {
    async getAsync(ids) {
      if (!Array.isArray(ids)) ids = [ids];
      return ids.map((id) => items.get(id)).filter(Boolean);
    },
  },
  Searches: {
    async getAll(libraryID) {
      return searches.filter((s) => s.libraryID === libraryID);
    },
    async getAsync(id) {
      return searches.find((s) => s.id === id) || false;
    },
    async getByLibraryAndKeyAsync(libraryID, key) {
      return searches.find((s) => s.libraryID === libraryID && s.key === key) || false;
    },
  },
  SearchConditions: {
    parseCondition(condition) {
      const pos = String(condition).indexOf("/");
      if (pos === -1) return [String(condition), false];
      return [String(condition).slice(0, pos), String(condition).slice(pos + 1)];
    },
    get(name) {
      return conditionDefs[name];
    },
    hasOperator(condition, operator) {
      const [name] = this.parseCondition(condition);
      const def = conditionDefs[name];
      return !!(def?.operators && def.operators[operator]);
    },
  },
  DB: {
    async queryAsync(sql, params) {
      dbCalls.push(sql);
      if (!/^\s*SELECT\b/i.test(sql)) {
        writes.push(sql);
        throw new Error("write SQL is forbidden");
      }
      if (/savedSearchConditions/i.test(sql)) {
        return (rawBySearch.get(params?.[0]) || []).map((row) => ({ ...row }));
      }
      return [];
    },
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

test("list saved searches per library with stable pagination and trashed exclusion", async () => {
  const all = await call("get_saved_searches");
  assert.equal(all.libraryID, 1);
  assert.deepEqual(all.savedSearches.map((s) => s.key), [
    "AAAA1111",
    "BBBB2222",
    "EEEE5555",
    "FFFF6666",
    "GGGG7777",
  ]);
  assert.deepEqual(all.pagination, { limit: 100, offset: 0, total: 5, hasMore: false });
  const first = await call("get_saved_searches", { limit: 2, offset: 0 });
  const second = await call("get_saved_searches", { limit: 2, offset: 2 });
  const third = await call("get_saved_searches", { limit: 2, offset: 4 });
  assert.equal(first.pagination.hasMore, true);
  assert.equal(second.pagination.hasMore, true);
  assert.equal(third.pagination.hasMore, false);
  assert.deepEqual(
    [...first.savedSearches, ...second.savedSearches, ...third.savedSearches],
    all.savedSearches,
  );
  const beyond = await call("get_saved_searches", { limit: 2, offset: 20 });
  assert.deepEqual(beyond.savedSearches, []);
  assert.equal(beyond.pagination.total, 5);
  assert.equal(beyond.pagination.hasMore, false);
  const empty = await call("get_saved_searches", { libraryRef: "group/45" });
  assert.deepEqual(empty.savedSearches, []);
  assert.deepEqual(empty.pagination, { limit: 100, offset: 0, total: 0, hasMore: false });
});

test("saved search details expose native conditions and unsupported stored conditions", async () => {
  const all = await call("get_saved_searches");
  const byKey = new Map(all.savedSearches.map((s) => [s.key, s]));
  const alpha = byKey.get("AAAA1111");
  assert.equal(alpha.id, 1);
  assert.equal(alpha.libraryID, 1);
  assert.equal(alpha.deleted, false);
  assert.equal(alpha.supported, true);
  assert.equal(alpha.joinMode, "all");
  assert.equal(alpha.conditionCount, 2);
  assert.equal(alpha.unsupportedConditionCount, 0);
  assert.deepEqual(alpha.conditions, [
    { condition: "title", mode: null, operator: "contains", value: "synthetic" },
    { condition: "joinMode", mode: null, operator: "all", value: "" },
  ]);
  assert.deepEqual(alpha.unsupportedConditions, []);

  const beta = byKey.get("BBBB2222");
  assert.equal(beta.supported, false);
  assert.equal(beta.conditionCount, 1);
  assert.equal(beta.unsupportedConditionCount, 1);
  assert.deepEqual(beta.unsupportedConditions, [
    {
      condition: "mysteryCondition",
      mode: null,
      operator: "is",
      value: "hidden-value",
      reason: "unknown_condition",
    },
  ]);
  assert.deepEqual(beta.conditions, [
    { condition: "tag", mode: null, operator: "is", value: "synthetic-tag" },
  ]);

  const legacy = byKey.get("FFFF6666");
  assert.equal(legacy.supported, false);
  assert.equal(legacy.unsupportedConditions[0].reason, "not_loadable");
  assert.equal(legacy.conditionCount, 0);

  const detail = await call("get_saved_searches", { savedSearchKey: "AAAA1111" });
  assert.deepEqual(detail.savedSearches, [alpha]);
  assert.equal(detail.pagination.total, 1);
  const byId = await call("get_saved_searches", { savedSearchID: 1 });
  assert.deepEqual(byId, detail);
  const both = await call("get_saved_searches", { savedSearchKey: "AAAA1111", savedSearchID: 1 });
  assert.deepEqual(both, detail);
});

test("saved search lookup rejects conflicts, missing objects and wrong libraries", async () => {
  const conflict = await rawCall("get_saved_searches", {
    savedSearchKey: "AAAA1111",
    savedSearchID: 2,
  });
  assert.equal(conflict.channel, "rpc");
  assert.equal(conflict.error.code, -32603);
  assert.match(conflict.error.message, /Conflicting savedSearchKey and savedSearchID/);

  const missingKey = await rawCall("get_saved_searches", { savedSearchKey: "ZZZZ9999" });
  assert.equal(missingKey.channel, "rpc");
  assert.match(missingKey.error.message, /Saved search not found in selected library/);

  const missingId = await rawCall("get_saved_searches", { savedSearchID: 999 });
  assert.equal(missingId.channel, "rpc");
  assert.match(missingId.error.message, /savedSearchID not found in selected library/);

  const wrongLibrary = await rawCall("get_saved_searches", { savedSearchID: 4 });
  assert.equal(wrongLibrary.channel, "rpc");
  assert.match(wrongLibrary.error.message, /savedSearchID not found in selected library/);

  const group = await call("get_saved_searches", { libraryRef: "group/44" });
  assert.equal(group.savedSearches.length, 1);
  assert.equal(group.savedSearches[0].key, "DDDD4444");
  assert.equal(group.savedSearches[0].libraryID, 9);
  const groupById = await call("get_saved_searches", {
    libraryRef: "group/44",
    savedSearchID: 4,
  });
  assert.deepEqual(groupById.savedSearches, group.savedSearches);

  const trashed = await call("get_saved_searches", { savedSearchKey: "CCCC3333" });
  assert.equal(trashed.savedSearches[0].deleted, true);

  const unknownLibrary = await rawCall("get_saved_searches", { libraryID: 999 });
  assert.equal(unknownLibrary.channel, "rpc");
  assert.match(unknownLibrary.error.message, /Unknown library/i);
  const conflictLib = await rawCall("get_saved_searches", {
    libraryRef: "group/44",
    libraryID: 1,
  });
  assert.equal(conflictLib.channel, "rpc");
  assert.match(conflictLib.error.message, /Conflicting libraryRef and libraryID/);
});

test("executing an existing saved search paginates formatted hits deterministically", async () => {
  const full = await call("search_library", { savedSearchKey: "AAAA1111", limit: 10 });
  assert.equal(full.savedSearch.id, 1);
  assert.equal(full.savedSearch.key, "AAAA1111");
  assert.equal(full.savedSearch.name, "Alpha Search");
  assert.equal(full.savedSearch.libraryID, 1);
  assert.deepEqual(full.query, {
    savedSearchKey: "AAAA1111",
    libraryID: 1,
    limit: 10,
    offset: 0,
  });
  assert.deepEqual(
    full.results.map((r) => r.key),
    ["ITEM0003", "ITEM0005", "ITEM0009"],
  );
  assert.deepEqual(full.pagination, { limit: 10, offset: 0, total: 3, hasMore: false });
  assert.equal(typeof full.searchTime, "string");
  assert.ok(full.metadata && full.metadata.appliedModeConfig);
  for (const row of full.results) {
    assert.equal(typeof row.key, "string");
    assert.equal(typeof row.itemType, "string");
    assert.equal(typeof row.title, "string");
    assert.equal(typeof row.creators, "string");
    assert.equal(typeof row.date, "string");
  }
  const page1 = await call("search_library", { savedSearchKey: "AAAA1111", limit: 2, offset: 0 });
  const page2 = await call("search_library", { savedSearchKey: "AAAA1111", limit: 2, offset: 2 });
  assert.deepEqual(page1.pagination, { limit: 2, offset: 0, total: 3, hasMore: true });
  assert.deepEqual(page2.pagination, { limit: 2, offset: 2, total: 3, hasMore: false });
  assert.deepEqual([...page1.results, ...page2.results], full.results);
  const numeric = await call("search_library", { savedSearchID: 1, limit: 10 });
  assert.deepEqual(numeric.results, full.results);
  assert.deepEqual(numeric.savedSearch, full.savedSearch);
  const group = await call("search_library", {
    libraryRef: "group/44",
    savedSearchID: 4,
    limit: 5,
  });
  assert.equal(group.savedSearch.libraryID, 9);
  assert.deepEqual(
    group.results.map((r) => r.key),
    ["ITEM0021", "ITEM0022"],
  );
});

test("zero hits, missing search, unsupported conditions and deleted searches are distinct", async () => {
  searchCalls.length = 0;
  const empty = await call("search_library", { savedSearchKey: "EEEE5555" });
  assert.deepEqual(empty.results, []);
  assert.deepEqual(empty.pagination, {
    limit: empty.pagination.limit,
    offset: 0,
    total: 0,
    hasMore: false,
  });
  assert.ok(empty.pagination.limit > 0 && empty.pagination.limit <= 500);
  assert.equal(empty.savedSearch.key, "EEEE5555");
  assert.deepEqual(searchCalls, [5]);

  const missing = await rawCall("search_library", { savedSearchKey: "ZZZZ9999" });
  assert.equal(missing.channel, "rpc");
  assert.match(missing.error.message, /Saved search not found in selected library/);

  const missingId = await rawCall("search_library", { savedSearchID: 999 });
  assert.equal(missingId.channel, "rpc");
  assert.match(missingId.error.message, /savedSearchID not found in selected library/);

  const conflict = await rawCall("search_library", {
    savedSearchKey: "AAAA1111",
    savedSearchID: 2,
  });
  assert.equal(conflict.channel, "rpc");
  assert.match(conflict.error.message, /Conflicting savedSearchKey and savedSearchID/);

  searchCalls.length = 0;
  const unsupported = await rawCall("search_library", { savedSearchKey: "BBBB2222" });
  assert.equal(unsupported.channel, "rpc");
  assert.match(unsupported.error.message, /Unsupported saved search condition/);
  assert.deepEqual(searchCalls, [], "unsupported condition must not execute native search");

  const legacy = await rawCall("search_library", { savedSearchKey: "FFFF6666" });
  assert.equal(legacy.channel, "rpc");
  assert.match(legacy.error.message, /Unsupported saved search condition/);

  const trashed = await rawCall("search_library", { savedSearchKey: "CCCC3333" });
  assert.equal(trashed.channel, "rpc");
  assert.match(trashed.error.message, /trash/i);

  const failed = await rawCall("search_library", { savedSearchKey: "GGGG7777" });
  assert.equal(failed.channel, "rpc");
  assert.match(failed.error.message, /Saved search execution failed/);

  const mixed = await rawCall("search_library", {
    savedSearchKey: "AAAA1111",
    q: "synthetic",
  });
  assert.equal(mixed.channel, "rpc");
  assert.match(mixed.error.message, /Cannot combine saved search execution/);
  for (const mixedArgs of [
    { savedSearchKey: "AAAA1111", conditions: { field: "title", operator: "contains", value: "synthetic" } },
    { savedSearchID: 1, conditions: { field: "title", operator: "contains", value: "synthetic" } },
  ]) {
    const before = searchCalls.length;
    const result = await rawCall("search_library", mixedArgs);
    assert.equal(result.channel, "rpc", JSON.stringify(mixedArgs));
    assert.match(result.error.message, /Cannot combine saved search execution/);
    assert.equal(searchCalls.length, before);
  }
});

test("invalid pagination and read-only invariants hold", async () => {
  const before = JSON.stringify(searches.map((s) => [s.id, s.key, s.deleted, s.raw]));
  for (const args of [
    { limit: 0 },
    { limit: -1 },
    { limit: 1.2 },
    { limit: "1" },
    { offset: -1 },
    { offset: "0" },
  ]) {
    const r = await rawCall("get_saved_searches", args);
    assert.equal(r.channel, "rpc", JSON.stringify(args));
  }
  for (const args of [
    { savedSearchKey: "AAAA1111", limit: -2 },
    { savedSearchKey: "AAAA1111", offset: -1 },
    { savedSearchKey: "AAAA1111", limit: 1.5 },
  ]) {
    const r = await rawCall("search_library", args);
    assert.equal(r.channel, "rpc", JSON.stringify(args));
  }
  const capped = await call("get_saved_searches", { limit: 9999 });
  assert.equal(capped.pagination.limit, 500);
  const after = JSON.stringify(searches.map((s) => [s.id, s.key, s.deleted, s.raw]));
  assert.equal(after, before);
  assert.deepEqual(writes, []);
  assert.ok(dbCalls.every((sql) => /^\s*SELECT\b/i.test(sql)));
  assert.equal(Object.hasOwn(Zotero.Searches, "save"), false);
  assert.equal(Object.hasOwn(Zotero.Searches, "erase"), false);
});
