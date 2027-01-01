// Run with node --test scripts/test-saved-search-fixes.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
  [10, { libraryID: 10, libraryType: "group", name: "Synthetic Group 45" }],
  [11, { libraryID: 11, libraryType: "group", name: "Synthetic Group 46" }],
]);
let normalSearchCalls = 0;
let savedSearchCalls = [];
let getAllCalls = 0;
const dbCalls = [];
const writes = [];

function makeItem(id, key, libraryID) {
  return {
    id,
    key,
    libraryID,
    itemTypeID: 1,
    getField(field) {
      if (field === "title") return "Synthetic Item " + id;
      if (field === "date") return "2024-01-01";
      return "";
    },
    getCreators: () => [{ firstName: "Syn", lastName: "Author" }],
  };
}
const items = new Map([
  [1, makeItem(1, "ITEM0001", 1)],
  [2, makeItem(2, "ITEM0002", 1)],
  [3, makeItem(3, "ITEM0003", 1)],
  [21, makeItem(21, "GRP00021", 9)],
  [22, makeItem(22, "GRP00022", 9)],
  [99, makeItem(99, "OTHER0099", 9)],
]);

const dbFailureIds = new Set([8]);
function makeSearch(spec) {
  let loaded = false;
  return {
    ...spec,
    deleted: !!spec.deleted,
    async loadAllData() {
      loaded = true;
    },
    getConditions() {
      if (!loaded) throw new Error("synthetic conditions not loaded");
      if (spec.getConditionsError) throw new Error(spec.getConditionsError);
      return spec.loadedConditions || {};
    },
    async search() {
      savedSearchCalls.push(spec.key);
      if (spec.throwOnSearch) throw new Error("synthetic native search failure");
      return typeof spec.hits === "function" ? spec.hits() : spec.hits;
    },
  };
}
const loadedTitle = {
  0: { id: 0, condition: "title", mode: false, operator: "contains", value: "synthetic" },
};
const searches = [
  makeSearch({
    id: 1, key: "AAAA1111", libraryID: 1, name: "Alpha Valid",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [2, 1],
  }),
  makeSearch({
    id: 2, key: "BBBB2222", libraryID: 1, name: "Beta ChildNote Valid",
    loadedConditions: {
      0: { id: 0, condition: "note", mode: false, operator: "contains", value: "synthetic" },
      1: { id: 1, condition: "resultLevel", mode: false, operator: "item", value: "" },
    },
    raw: [{ searchConditionID: 1, condition: "childNote", operator: "contains", value: "synthetic" }],
    hits: [1],
  }),
  makeSearch({
    id: 3, key: "CCCC3333", libraryID: 1, name: "Charlie ChildNote Bad Operator",
    loadedConditions: {
      0: { id: 0, condition: "note", mode: false, operator: "is", value: "synthetic" },
    },
    raw: [{ searchConditionID: 1, condition: "childNote", operator: "is", value: "synthetic" }],
    hits: [1],
  }),
  makeSearch({
    id: 4, key: "DDDD4444", libraryID: 1, name: "Delta Bad Operator",
    loadedConditions: {
      0: { id: 0, condition: "title", mode: false, operator: "bogus", value: "synthetic" },
    },
    raw: [{ searchConditionID: 1, condition: "title", operator: "bogus", value: "synthetic" }],
    hits: [1],
  }),
  makeSearch({
    id: 5, key: "EEEE5555", libraryID: 1, name: "Echo Unknown Condition",
    loadedConditions: {},
    raw: [{ searchConditionID: 1, condition: "mysteryCondition", operator: "is", value: "synthetic" }],
    hits: [1],
  }),
  makeSearch({
    id: 6, key: "FFFF6666", libraryID: 1, name: "Foxtrot Not Loadable",
    loadedConditions: {},
    raw: [{ searchConditionID: 1, condition: "quicksearch-everything", operator: "contains", value: "synthetic" }],
    hits: [1],
  }),
  makeSearch({
    id: 7, key: "GGGG7777", libraryID: 10, name: "Golf Conditions Throw",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    getConditionsError: "synthetic getConditions failure",
    hits: [1],
  }),
  makeSearch({
    id: 8, key: "HHHH8888", libraryID: 11, name: "Hotel DB Read Throw",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [1],
  }),
  makeSearch({
    id: 9, key: "IIII9999", libraryID: 1, name: "India Null Result",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: null,
  }),
  makeSearch({
    id: 10, key: "JJJJ0000", libraryID: 1, name: "Juliet Object Result",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: { not: "an array" },
  }),
  makeSearch({
    id: 11, key: "KKKK1111", libraryID: 1, name: "Kilo Mixed Bad Entry",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [1, "bad"],
  }),
  makeSearch({
    id: 12, key: "LLLL2222", libraryID: 1, name: "Lima Zero ID Entry",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [1, 0],
  }),
  makeSearch({
    id: 13, key: "MMMM3333", libraryID: 1, name: "Mike Zero Hits",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [],
  }),
  makeSearch({
    id: 14, key: "NNNN4444", libraryID: 1, name: "November Cross Library Hit",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [1, 99],
  }),
  makeSearch({
    id: 15, key: "OOOO5555", libraryID: 1, name: "Oscar Missing Item Hit",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [1, 999],
  }),
  makeSearch({
    id: 16, key: "QQQQ7777", libraryID: 9, name: "Quebec Group Valid",
    loadedConditions: loadedTitle,
    raw: [{ searchConditionID: 1, condition: "title", operator: "contains", value: "synthetic" }],
    hits: [22, 21],
  }),
];
const rawBySearch = new Map(searches.map((s) => [s.id, s.raw]));
const conditionDefs = {
  title: { name: "title", operators: { is: true, isNot: true, contains: true } },
  note: { name: "note", operators: { contains: true, doesNotContain: true } },
  joinMode: { name: "joinMode", operators: { all: true, any: true } },
  resultLevel: { name: "resultLevel", operators: { item: true } },
  "quicksearch-everything": {
    name: "quicksearch-everything",
    operators: { contains: true },
    noLoad: true,
  },
};

globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
class FakeNormalSearch {
  constructor() {
    this.libraryID = null;
    this.conditions = [];
  }
  addCondition(...args) {
    this.conditions.push(args);
  }
  async search() {
    normalSearchCalls++;
    return [];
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
    getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : id === 10 ? 45 : id === 11 ? 46 : false),
    getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : id === 45 ? 10 : id === 46 ? 11 : false),
  },
  ItemTypes: { getName: (id) => (id === 1 ? "journalArticle" : "") },
  Items: {
    async getAsync(ids) {
      if (!Array.isArray(ids)) ids = [ids];
      return ids.map((id) => items.get(id)).filter(Boolean);
    },
  },
  Searches: {
    async getAll(libraryID) {
      getAllCalls++;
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
      const id = params?.[0];
      if (dbFailureIds.has(id)) throw new Error("synthetic stored condition read failure");
      if (/savedSearchConditions/i.test(sql)) {
        return (rawBySearch.get(id) || []).map((row) => ({ ...row }));
      }
      return [];
    },
  },
  Search: FakeNormalSearch,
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
async function withUnrefTimer(fn) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (Number(delay) >= 10000) {
      return { unref() {}, ref() {} };
    }
    return original(callback, delay, ...args);
  };
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = original;
  }
}

const INVALID_KEYS = [
  ["empty string", ""],
  ["whitespace string", "   "],
  ["tab newline string", "\t\n"],
  ["null", null],
  ["false", false],
  ["true", true],
  ["zero", 0],
  ["number", 123],
  ["negative number", -1],
  ["array", []],
  ["array with key", ["AAAA1111"]],
  ["object", {}],
  ["object with key", { key: "AAAA1111" }],
];

test("search_library rejects every explicit invalid savedSearchKey without calling any search", async () => {
  for (const [label, value] of INVALID_KEYS) {
    const beforeNormal = normalSearchCalls;
    const beforeSaved = savedSearchCalls.length;
    const r = await rawCall("search_library", { savedSearchKey: value });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, /savedSearchKey must be a non-empty string/, label);
    assert.equal(normalSearchCalls, beforeNormal, label + " normal search");
    assert.equal(savedSearchCalls.length, beforeSaved, label + " saved search");
  }
  for (const [label, value] of INVALID_KEYS) {
    const beforeNormal = normalSearchCalls;
    const beforeSaved = savedSearchCalls.length;
    const r = await rawCall("search_library", { savedSearchKey: value, q: "synthetic filter" });
    assert.equal(r.channel, "rpc", label + " with q");
    assert.equal(r.error.code, -32603, label + " with q");
    assert.match(r.error.message, /savedSearchKey must be a non-empty string/, label + " with q");
    assert.equal(normalSearchCalls, beforeNormal, label + " with q normal search");
    assert.equal(savedSearchCalls.length, beforeSaved, label + " with q saved search");
  }
});

test("get_saved_searches validates savedSearchKey values consistently before listing", async () => {
  for (const [label, value] of INVALID_KEYS) {
    const beforeAll = getAllCalls;
    const r = await rawCall("get_saved_searches", { savedSearchKey: value });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, /savedSearchKey must be a non-empty string/, label);
    assert.equal(getAllCalls, beforeAll, label + " getAll");
  }
});

test("valid saved search key, numeric id, legal dual ids and ordinary search keep working", async () => {
  let beforeSaved = savedSearchCalls.length;
  let beforeNormal = normalSearchCalls;
  const full = await call("search_library", { savedSearchKey: "AAAA1111", limit: 10 });
  assert.deepEqual(full.results.map((r) => r.key), ["ITEM0001", "ITEM0002"]);
  assert.equal(savedSearchCalls.length, beforeSaved + 1);
  assert.equal(normalSearchCalls, beforeNormal);

  beforeSaved = savedSearchCalls.length;
  const byId = await call("search_library", { savedSearchID: 1, limit: 10 });
  assert.deepEqual(byId.results, full.results);
  assert.equal(savedSearchCalls.length, beforeSaved + 1);

  beforeSaved = savedSearchCalls.length;
  const both = await call("search_library", { savedSearchKey: "AAAA1111", savedSearchID: 1 });
  assert.deepEqual(both.results, full.results);
  assert.equal(savedSearchCalls.length, beforeSaved + 1);

  beforeSaved = savedSearchCalls.length;
  const conflict = await rawCall("search_library", { savedSearchKey: "AAAA1111", savedSearchID: 2 });
  assert.equal(conflict.channel, "rpc");
  assert.match(conflict.error.message, /Conflicting savedSearchKey and savedSearchID/);
  assert.equal(savedSearchCalls.length, beforeSaved);

  beforeSaved = savedSearchCalls.length;
  beforeNormal = normalSearchCalls;
  const ordinary = await withUnrefTimer(() =>
    call("search_library", { q: "synthetic ordinary query", limit: 2 }),
  );
  assert.deepEqual(ordinary.results, []);
  assert.equal(ordinary.pagination.total, 0);
  assert.equal(normalSearchCalls, beforeNormal + 1);
  assert.equal(savedSearchCalls.length, beforeSaved);
});

test("childNote migrates to note: valid old operator passes and executes", async () => {
  const detail = await call("get_saved_searches", { savedSearchKey: "BBBB2222" });
  const row = detail.savedSearches[0];
  assert.equal(row.supported, true);
  assert.deepEqual(row.unsupportedConditions, []);
  assert.ok(row.conditions.some((c) => c.condition === "note"));
  assert.ok(row.conditions.some((c) => c.condition === "resultLevel" && c.operator === "item"));
  const beforeSaved = savedSearchCalls.length;
  const exec = await call("search_library", { savedSearchKey: "BBBB2222", limit: 10 });
  assert.deepEqual(exec.results.map((r) => r.key), ["ITEM0001"]);
  assert.equal(savedSearchCalls.length, beforeSaved + 1);
});

test("illegal childNote operator is reported unsupported and never executed", async () => {
  const detail = await call("get_saved_searches", { savedSearchKey: "CCCC3333" });
  const row = detail.savedSearches[0];
  assert.equal(row.supported, false);
  assert.equal(row.unsupportedConditionCount, 1);
  assert.deepEqual(row.unsupportedConditions, [
    {
      condition: "note",
      mode: null,
      operator: "is",
      value: "synthetic",
      reason: "unsupported_operator",
    },
  ]);
  const beforeSaved = savedSearchCalls.length;
  const exec = await rawCall("search_library", { savedSearchKey: "CCCC3333" });
  assert.equal(exec.channel, "rpc");
  assert.equal(exec.error.code, -32603);
  assert.match(exec.error.message, /Unsupported saved search condition/);
  assert.equal(savedSearchCalls.length, beforeSaved);
});

test("ordinary invalid operator, unknown condition and not_loadable keep distinct classifications", async () => {
  const cases = [
    ["DDDD4444", { condition: "title", mode: null, operator: "bogus", value: "synthetic", reason: "unsupported_operator" }],
    ["EEEE5555", { condition: "mysteryCondition", mode: null, operator: "is", value: "synthetic", reason: "unknown_condition" }],
    ["FFFF6666", { condition: "quicksearch-everything", mode: null, operator: "contains", value: "synthetic", reason: "not_loadable" }],
  ];
  for (const [key, expected] of cases) {
    const detail = await call("get_saved_searches", { savedSearchKey: key });
    assert.equal(detail.savedSearches[0].supported, false, key);
    assert.deepEqual(detail.savedSearches[0].unsupportedConditions, [expected], key);
    const beforeSaved = savedSearchCalls.length;
    const exec = await rawCall("search_library", { savedSearchKey: key });
    assert.equal(exec.channel, "rpc", key);
    assert.equal(exec.error.code, -32603, key);
    assert.match(exec.error.message, /Unsupported saved search condition/, key);
    assert.equal(savedSearchCalls.length, beforeSaved, key + " search call");
  }
});

test("getConditions failure is an error, not empty success, and never executes", async () => {
  const list = await rawCall("get_saved_searches", { libraryRef: "group/45" });
  assert.equal(list.channel, "rpc");
  assert.equal(list.error.code, -32603);
  assert.match(list.error.message, /Unable to read saved search conditions/);
  const detail = await rawCall("get_saved_searches", { libraryRef: "group/45", savedSearchID: 7 });
  assert.equal(detail.channel, "rpc");
  assert.equal(detail.error.code, -32603);
  assert.match(detail.error.message, /Unable to read saved search conditions/);
  const beforeSaved = savedSearchCalls.length;
  const exec = await rawCall("search_library", { libraryRef: "group/45", savedSearchID: 7 });
  assert.equal(exec.channel, "rpc");
  assert.equal(exec.error.code, -32603);
  assert.match(exec.error.message, /Unable to read saved search conditions/);
  assert.equal(savedSearchCalls.length, beforeSaved);
});

test("stored condition read failure is an error and never executes search", async () => {
  const detail = await rawCall("get_saved_searches", { libraryRef: "group/46", savedSearchID: 8 });
  assert.equal(detail.channel, "rpc");
  assert.equal(detail.error.code, -32603);
  assert.match(detail.error.message, /Unable to inspect saved search conditions/);
  const beforeSaved = savedSearchCalls.length;
  const exec = await rawCall("search_library", { libraryRef: "group/46", savedSearchID: 8 });
  assert.equal(exec.channel, "rpc");
  assert.equal(exec.error.code, -32603);
  assert.match(exec.error.message, /Unable to inspect saved search conditions/);
  assert.equal(savedSearchCalls.length, beforeSaved);
});

test("invalid native search() result shapes are rejected instead of becoming zero hits", async () => {
  for (const key of ["IIII9999", "JJJJ0000", "KKKK1111", "LLLL2222", "OOOO5555"]) {
    const beforeSaved = savedSearchCalls.length;
    const r = await rawCall("search_library", { savedSearchKey: key });
    assert.equal(r.channel, "rpc", key);
    assert.equal(r.error.code, -32603, key);
    assert.match(r.error.message, /Saved search returned an invalid result/, key);
    assert.equal(savedSearchCalls.length, beforeSaved + 1, key + " search call");
  }
  const beforeSaved = savedSearchCalls.length;
  const zero = await call("search_library", { savedSearchKey: "MMMM3333" });
  assert.deepEqual(zero.results, []);
  assert.equal(zero.pagination.total, 0);
  assert.equal(zero.pagination.hasMore, false);
  assert.equal(savedSearchCalls.length, beforeSaved + 1);
});

test("execution rejects results from another library and accepts group library scoped items", async () => {
  const beforeSaved = savedSearchCalls.length;
  const cross = await rawCall("search_library", { savedSearchKey: "NNNN4444" });
  assert.equal(cross.channel, "rpc");
  assert.equal(cross.error.code, -32603);
  assert.match(cross.error.message, /Saved search returned items outside the selected library/);
  assert.equal(savedSearchCalls.length, beforeSaved + 1);
  const group = await call("search_library", { savedSearchKey: "QQQQ7777", libraryRef: "group/44" });
  assert.equal(group.savedSearch.libraryID, 9);
  assert.deepEqual(group.results.map((r) => r.key), ["GRP00021", "GRP00022"]);
});

test("mixing saved search execution with other search parameters is always rejected", async () => {
  const cases = [
    { savedSearchKey: "AAAA1111", q: "synthetic" },
    { savedSearchKey: "AAAA1111", title: "synthetic" },
    { savedSearchKey: "AAAA1111", itemType: "book" },
    { savedSearchKey: "AAAA1111", sort: "title" },
    { savedSearchKey: "AAAA1111", q: "" },
    { savedSearchKey: "AAAA1111", tags: null },
    { savedSearchID: 1, q: "synthetic" },
    { savedSearchID: 1, fulltext: "synthetic" },
  ];
  for (const args of cases) {
    const beforeSaved = savedSearchCalls.length;
    const beforeNormal = normalSearchCalls;
    const r = await rawCall("search_library", args);
    assert.equal(r.channel, "rpc", JSON.stringify(args));
    assert.equal(r.error.code, -32603, JSON.stringify(args));
    assert.match(r.error.message, /Cannot combine saved search execution/, JSON.stringify(args));
    assert.equal(savedSearchCalls.length, beforeSaved, JSON.stringify(args) + " saved");
    assert.equal(normalSearchCalls, beforeNormal, JSON.stringify(args) + " normal");
  }
  assert.deepEqual(writes, []);
  assert.ok(dbCalls.every((sql) => /^\s*SELECT\b/i.test(sql)));
  assert.equal(Object.hasOwn(Zotero.Searches, "save"), false);
  assert.equal(Object.hasOwn(Zotero.Searches, "erase"), false);
});
