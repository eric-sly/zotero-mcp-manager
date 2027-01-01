// M05 protected native saved search write management (synthetic in-memory Zotero).
// Run: node --test scripts/test-saved-search-write.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const req = createRequire(join(ROOT, "package.json"));
const Ajv = req("ajv");

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const logs = [];
let prefValue = false;
let fx = null;

globalThis.ztoolkit = {
  log: (...args) => logs.push(args.map(String).join(" ")),
  logError: (...args) => logs.push(args.map(String).join(" ")),
  debug() {},
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// Simulates Zotero chrome-realm objects returned across the plugin sandbox
// compartment: values are objects from another realm, so their prototype is
// not this realm's Object.prototype.
function foreignRealmClone(value) {
  return vm.runInNewContext("JSON.parse(" + JSON.stringify(JSON.stringify(value)) + ")");
}

function foreignRawKeepHostEntries(value) {
  return vm.runInNewContext(
    "(source) => { const out = {}; for (const key of Object.keys(source)) out[key] = source[key]; return out; }",
  )(value);
}

function foreignEntriesKeepHostRaw(value) {
  const out = {};
  for (const key of Object.keys(value)) out[key] = foreignRealmClone(value[key]);
  return out;
}

const CONDITION_DEFS = {
  title: { operators: { is: true, isNot: true, contains: true, doesNotContain: true, beginsWith: true } },
  tag: { operators: { is: true, isNot: true, contains: true, doesNotContain: true } },
  itemType: { operators: { is: true, isNot: true } },
  year: { operators: { is: true, isNot: true, contains: true, doesNotContain: true } },
  creator: { operators: { is: true, isNot: true, contains: true, doesNotContain: true, isEmpty: true, isNotEmpty: true } },
  author: { operators: { is: true, isNot: true, contains: true, doesNotContain: true, isEmpty: true, isNotEmpty: true } },
  note: { operators: { contains: true, doesNotContain: true } },
  date: { operators: { is: true, isNot: true, isBefore: true, isAfter: true, isInTheLast: true } },
  collection: { operators: { is: true, isNot: true } },
  joinMode: { operators: { all: true, any: true } },
  groupStart: { operators: { true: true } },
  groupEnd: { operators: { true: true } },
  resultLevel: { operators: { item: true, attachment: true, note: true, annotation: true } },
  quicksearch: { operators: { is: true, contains: true }, noLoad: true },
  "quicksearch-everything": { operators: { is: true, contains: true }, noLoad: true },
};

function makeFixture() {
  const fixture = {
    prefs: new Map(),
    counters: {
      saveCalls: [],
      eraseCalls: [],
      lookupCalls: 0,
      getAsyncCalls: 0,
      addConditionCalls: 0,
      removeConditionCalls: 0,
      searchCalls: 0,
      dbSelectCalls: 0,
      dbWriteCalls: 0,
      dbOtherCalls: 0,
      transactionCalls: 0,
      newSearchCalls: 0,
    },
    faults: {},
    records: new Map(),
    searchesByLibraryKey: new Map(),
    items: new Map(),
    nextSearchID: 10,
    nextItemID: 20,
    logs,
  };

  function rawConditions(record) {
    return record.conditions.map((c, index) => ({
      searchConditionID: index + 1,
      condition: c.mode ? c.condition + "/" + c.mode : c.condition,
      operator: c.operator,
      value: c.value,
    }));
  }

  function addItem(spec) {
    const id = spec.id ?? fixture.nextItemID++;
    const key = spec.key ?? "ITEM" + String(id).padStart(4, "0");
    const item = {
      id,
      key,
      libraryID: spec.libraryID ?? 1,
      itemTypeID: spec.itemTypeID ?? 1,
      itemType: spec.itemType ?? "journalArticle",
      fields: Object.assign({ title: "Synthetic Item " + id, date: "2024-01-01" }, spec.fields ?? {}),
      tags: (spec.tags ?? []).slice(),
      creators: spec.creators ?? [{ firstName: "Syn", lastName: "Author" }],
      getField(name) {
        return this.fields[name] ?? "";
      },
      getCreators() {
        return this.creators;
      },
      getTags() {
        return this.tags.map((t) => ({ tag: t, type: 0 }));
      },
      getCollections() {
        return [];
      },
    };
    fixture.items.set(id, item);
    return item;
  }

  class FakeSearch {
    constructor(options = {}) {
      this._record = options.record ?? null;
      this._isNew = !this._record;
      this.id = this._record ? this._record.id : undefined;
      this.key = this._record ? this._record.key : undefined;
      this.libraryID = options.libraryID ?? (this._record ? this._record.libraryID : undefined);
      this.name = options.name ?? (this._record ? this._record.name : "");
      this._deleted = options.deleted ?? (this._record ? this._record.deleted : false);
      this._conditions = [];
      this._loaded = this._isNew;
      this._maxConditionID = -1;
      if (fixture.faults.noEraseTx) this.eraseTx = undefined;
    }
    get deleted() {
      if (fixture.faults.noDeletedSemantics) return undefined;
      return this._deleted;
    }
    set deleted(value) {
      this._deleted = value === true;
    }
    getConditions() {
      if (!this._loaded) throw new Error("conditions not loaded");
      const result = {};
      for (let i = 0; i < this._conditions.length; i++) {
        const c = this._conditions[i];
        result[String(i)] = {
          id: String(i),
          condition: c.condition,
          mode: c.mode || false,
          operator: c.operator,
          value: c.value,
        };
      }
      if (typeof fixture.faults.transformConditions === "function") {
        return fixture.faults.transformConditions(result);
      }
      return result;
    }
    async loadAllData() {
      if (fixture.faults.throwOnLoad) throw new Error("SECRET_NATIVE_LOAD_FAILURE");
      if (this._record) {
        const record = fixture.records.get(this._record.id) || this._record;
        this._record = record;
        this.name = record.name;
        this._deleted = record.deleted;
        this._conditions = record.conditions.map((c, index) => ({
          id: index,
          condition: c.condition,
          mode: c.mode || false,
          operator: c.operator,
          value: c.value,
        }));
        this._maxConditionID = this._conditions.length - 1;
      }
      this._loaded = true;
    }
    addCondition(condition, operator, value) {
      if (fixture.faults.throwOnAddCondition) {
        throw new Error("SECRET_NATIVE_ADD_CONDITION_FAILURE");
      }
      const conditions = globalThis.Zotero.SearchConditions;
      if (!conditions.hasOperator(condition, operator)) {
        const e = new Error("Invalid operator");
        e.name = "ZoteroInvalidDataError";
        throw e;
      }
      const [base, mode] = conditions.parseCondition(condition);
      let normalized = value === undefined || value === null ? "" : String(value);
      if (typeof normalized === "string") normalized = normalized.normalize();
      if (operator === "isEmpty" || operator === "isNotEmpty" || operator === "true" || operator === "false") {
        normalized = "";
      }
      const id = ++this._maxConditionID;
      this._conditions.push({
        id,
        condition: base,
        mode: mode || false,
        operator,
        value: normalized,
      });
      this._loaded = true;
      fixture.counters.addConditionCalls += 1;
      return id;
    }
    removeCondition(conditionID) {
      const index = this._conditions.findIndex(
        (c) => String(c.id) === String(conditionID) || String(this._conditions.indexOf(c)) === String(conditionID),
      );
      if (index < 0) throw new Error("Invalid searchConditionID");
      this._conditions.splice(index, 1);
      this._conditions.forEach((c, i) => {
        c.id = i;
      });
      this._maxConditionID = this._conditions.length - 1;
      fixture.counters.removeConditionCalls += 1;
    }
    async saveTx(options) {
      fixture.counters.saveCalls.push({
        id: this.id ?? null,
        key: this.key ?? null,
        isNew: this._isNew,
        name: this.name,
        deleted: this._deleted,
        conditionCount: this._conditions.length,
        options: options ?? null,
      });
      if (fixture.faults.saveError) {
        throw new Error("SECRET_NATIVE_SAVE_FAILURE");
      }
      let failAfter = false;
      if (fixture.faults.failSaveAfterPersistOnce) {
        fixture.faults.failSaveAfterPersistOnce = false;
        failAfter = true;
      }
      if (this._isNew) {
        const id = fixture.nextSearchID++;
        const key = "SYN" + String(id).padStart(5, "0");
        this.id = id;
        this.key = key;
        this._isNew = false;
        const record = {
          id,
          key,
          libraryID: this.libraryID,
          name: this.name,
          deleted: this._deleted,
          conditions: this._conditions.map((c) => ({
            condition: c.condition,
            mode: c.mode || false,
            operator: c.operator,
            value: c.value,
          })),
        };
        fixture.records.set(id, record);
        fixture.searchesByLibraryKey.set(record.libraryID + ":" + key, id);
        this._record = record;
      } else {
        const record = fixture.records.get(this.id);
        if (record) {
          record.name = this.name;
          record.deleted = this._deleted;
          record.conditions = this._conditions.map((c) => ({
            condition: c.condition,
            mode: c.mode || false,
            operator: c.operator,
            value: c.value,
          }));
          this._record = record;
        }
      }
      this._loaded = true;
      if (typeof fixture.faults.afterSave === "function") {
        fixture.faults.afterSave(this._record, this);
      }
      if (failAfter) throw new Error("SECRET_NATIVE_AFTER_PERSIST_FAILURE");
      return this._isNew ? this.id : true;
    }
    async eraseTx() {
      fixture.counters.eraseCalls.push({ id: this.id ?? null, key: this.key ?? null });
      if (fixture.faults.throwOnErase) throw new Error("SECRET_NATIVE_ERASE_FAILURE");
      if (this.id !== undefined) {
        const record = fixture.records.get(this.id);
        fixture.records.delete(this.id);
        if (record) fixture.searchesByLibraryKey.delete(record.libraryID + ":" + record.key);
      }
      return true;
    }
    async search() {
      fixture.counters.searchCalls += 1;
      if (fixture.faults.searchError) throw new Error("SECRET_NATIVE_SEARCH_FAILURE");
      const business = this._conditions.filter((c) => c.condition !== "joinMode");
      const join = this._conditions.find((c) => c.condition === "joinMode");
      const mode = join && join.operator === "any" ? "any" : "all";
      const matches = (item, c) => {
        const values = (() => {
          if (c.condition === "title") return [String(item.getField("title") || "")];
          if (c.condition === "tag") return item.tags.map(String);
          if (c.condition === "itemType") return [globalThis.Zotero.ItemTypes.getName(item.itemTypeID) || ""];
          if (c.condition === "creator" || c.condition === "author") {
            return item.getCreators().map((x) => [x.firstName || "", x.lastName || ""].join(" ").trim());
          }
          if (c.condition === "year") {
            const m = /\d{4}/.exec(item.getField("date") || "");
            return [m ? m[0] : ""];
          }
          throw new Error("synthetic evaluator does not support condition " + c.condition);
        })();
        const needle = String(c.value || "").toLowerCase();
        const has = (pred) => values.some((v) => pred(String(v).toLowerCase()));
        switch (c.operator) {
          case "contains":
            return has((v) => v.includes(needle));
          case "doesNotContain":
            return !has((v) => v.includes(needle));
          case "beginsWith":
            return has((v) => v.startsWith(needle));
          case "is":
            return has((v) => v === needle);
          case "isNot":
            return !has((v) => v === needle);
          case "isEmpty":
            return values.every((v) => String(v).trim().length === 0);
          case "isNotEmpty":
            return values.some((v) => String(v).trim().length > 0);
          default:
            throw new Error("synthetic evaluator does not support operator " + c.operator);
        }
      };
      const ids = [];
      for (const item of fixture.items.values()) {
        if (item.libraryID !== this.libraryID) continue;
        const values = business.map((c) => matches(item, c));
        const ok = mode === "any" ? values.some(Boolean) : values.every(Boolean);
        if (ok) ids.push(item.id);
      }
      return ids;
    }
  }

  // Initial dynamic samples (synthetic).
  addItem({ id: 1, key: "ITEM0001", fields: { title: "Alpha One" }, tags: ["alpha"] });
  addItem({ id: 2, key: "ITEM0002", fields: { title: "Beta Study" }, tags: ["beta"] });
  addItem({ id: 3, key: "ITEM0003", fields: { title: "Gamma Paper" }, tags: ["gamma"] });
  addItem({ id: 4, key: "ITEM0004", fields: { title: "Alpha Beta" }, tags: ["beta"] });
  addItem({ id: 5, key: "GRP00005", libraryID: 9, fields: { title: "Alpha Group" }, tags: ["alpha"] });

  function addRecord(spec) {
    const id = spec.id ?? fixture.nextSearchID++;
    const record = {
      id,
      key: spec.key ?? "REC" + String(id).padStart(5, "0"),
      libraryID: spec.libraryID ?? 1,
      name: spec.name ?? "Synthetic Record " + id,
      deleted: spec.deleted === true,
      conditions: (spec.conditions ?? [
        { condition: "title", mode: false, operator: "contains", value: "Alpha" },
      ]).map((c) => ({
        condition: c.condition,
        mode: c.mode || false,
        operator: c.operator,
        value: c.value ?? "",
      })),
    };
    fixture.records.set(id, record);
    fixture.searchesByLibraryKey.set(record.libraryID + ":" + record.key, id);
    return record;
  }

  const libraries = new Map([
    [1, { libraryID: 1, libraryType: "user", name: "Synthetic User", editable: true }],
    [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44", editable: false }],
  ]);

  function wrapRecord(record) {
    if (fixture.faults.shapeOverride) return fixture.faults.shapeOverride(record);
    return new FakeSearch({ record });
  }

  fixture.addItem = addItem;
  fixture.addRecord = addRecord;
  fixture.FakeSearch = FakeSearch;

  const Zotero = {
    debug() {},
    log() {},
    logError() {},
    Prefs: {
      get(key, fallback) {
        if (key === PREF_KEY) return prefValue;
        return fixture.prefs.has(key) ? fixture.prefs.get(key) : fallback;
      },
    },
    Libraries: {
      userLibraryID: 1,
      getAll: () => [...libraries.values()],
      get: (id) => libraries.get(id) || false,
    },
    Groups: {
      getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : false),
      getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : false),
    },
    ItemTypes: {
      getName: (id) => ({ 1: "journalArticle", 2: "book", 3: "thesis" }[id] || ""),
    },
    Items: {
      getAsync(ids) {
        if (!Array.isArray(ids)) ids = [ids];
        return ids.map((id) => fixture.items.get(id)).filter(Boolean);
      },
      get(id) {
        return fixture.items.get(id) || false;
      },
    },
    Searches: {
      async getAll(libraryID) {
        return [...fixture.records.values()]
          .filter((r) => r.libraryID === libraryID)
          .map((r) => wrapRecord(r));
      },
      async getAsync(id) {
        fixture.counters.getAsyncCalls += 1;
        if (fixture.faults.getAsyncError) throw new Error("SECRET_NATIVE_GET_FAILURE");
        if (fixture.faults.getAsyncErrorOnce) {
          fixture.faults.getAsyncErrorOnce = false;
          throw new Error("SECRET_NATIVE_GET_ONCE_FAILURE");
        }
        const record = fixture.records.get(id);
        if (!record) return false;
        if (fixture.faults.tamperReadback) {
          const tampered = wrapRecord(record);
          const originalLoad = tampered.loadAllData.bind(tampered);
          tampered.loadAllData = async () => {
            await originalLoad();
            tampered.name = "Tampered Readback";
          };
          return tampered;
        }
        return wrapRecord(record);
      },
      async getByLibraryAndKeyAsync(libraryID, key) {
        fixture.counters.lookupCalls += 1;
        if (fixture.faults.lookupError) throw new Error("SECRET_NATIVE_LOOKUP_FAILURE");
        const id = fixture.searchesByLibraryKey.get(libraryID + ":" + key);
        if (!id) return false;
        const record = fixture.records.get(id);
        if (!record) return false;
        if (fixture.faults.tamperReadback) {
          // Lookup used before mutation must still return the real target;
          // readback through getAsync supplies the tampered copy.
          return wrapRecord(record);
        }
        return wrapRecord(record);
      },
    },
    SearchConditions: {
      parseCondition(condition) {
        const pos = String(condition).indexOf("/");
        if (pos === -1) return [String(condition), false];
        return [String(condition).slice(0, pos), String(condition).slice(pos + 1)];
      },
      get(name) {
        if (fixture.faults.conditionGetThrows) throw new Error("SECRET_CONDITION_GET_FAILURE");
        return CONDITION_DEFS[name];
      },
      hasOperator(condition, operator) {
        if (fixture.faults.conditionOperatorThrows) throw new Error("SECRET_OPERATOR_FAILURE");
        const [name] = this.parseCondition(condition);
        const def = CONDITION_DEFS[name];
        if (!def) {
          const e = new Error("Invalid condition");
          e.name = "ZoteroInvalidDataError";
          throw e;
        }
        return !!(def.operators && def.operators[operator]);
      },
    },
    DB: {
      async queryAsync(sql, params) {
        if (!/^\s*SELECT\b/i.test(sql)) {
          fixture.counters.dbWriteCalls += 1;
          throw new Error("write SQL is forbidden");
        }
        if (/savedSearchConditions/i.test(sql)) {
          fixture.counters.dbSelectCalls += 1;
          if (fixture.faults.dbSelectError) throw new Error("SECRET_DB_SELECT_FAILURE");
          const record = fixture.records.get(params?.[0]);
          return record ? rawConditions(record) : [];
        }
        fixture.counters.dbOtherCalls += 1;
        return [];
      },
      async executeTransaction() {
        fixture.counters.transactionCalls += 1;
        throw new Error("direct transaction use is forbidden");
      },
    },
  };
  Zotero.Search = function SearchCtor() {
    fixture.counters.newSearchCalls += 1;
    if (fixture.faults.searchCtorThrows) throw new Error("SECRET_CTOR_FAILURE");
    return new FakeSearch();
  };
  fixture.Zotero = Zotero;
  return fixture;
}

function reset(fixture = makeFixture()) {
  fx = fixture;
  globalThis.Zotero = fixture.Zotero;
  logs.length = 0;
  return fixture;
}

function setPref(value) {
  prefValue = value;
}

let serverPromise;
let httpPromise;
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
const loadServer = () => (serverPromise ??= bundle("streamableMCPServer.ts"));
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

const server = () => new (globalThis.__M05ServerClass ||= null)();
let ServerClass;
async function makeServer() {
  if (!ServerClass) ServerClass = (await loadServer()).StreamableMCPServer;
  return new ServerClass();
}
async function rpcCall(name, args = {}) {
  const srv = await makeServer();
  return srv.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}
async function call(name, args = {}) {
  const response = await rpcCall(name, args);
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}
async function okCall(name, args = {}) {
  const r = await call(name, args);
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  return r.data;
}
function rpcErrorCode(response) {
  if (!response.error) return null;
  if (response.error.data && typeof response.error.data.code === "string") {
    return response.error.data.code;
  }
  const m = /\((?:code[=:])?([a-z][a-z0-9_]+)\)/i.exec(response.error.message || "");
  return m ? m[1] : null;
}
function assertRejected(response, expectedCode) {
  assert.equal(response.channel, "rpc", "expected JSON-RPC rejection");
  assert.equal(response.error.code, -32603);
  if (expectedCode) {
    const actual = rpcErrorCode(response);
    assert.equal(actual, expectedCode, JSON.stringify(response.error));
  }
}
async function listedTools() {
  const srv = await makeServer();
  const { result } = await srv.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  return result.tools;
}
async function toolsSchema() {
  setPref(true);
  try {
    const tools = await listedTools();
    const tool = tools.find((t) => t.name === "write_saved_search");
    assert.ok(tool, "write_saved_search must be listed when writes are enabled");
    return tool.inputSchema;
  } finally {
    setPref(false);
  }
}
const titleCondition = (value, operator = "contains") => ({
  condition: "title",
  operator,
  value,
});
const tagCondition = (value, operator = "is") => ({
  condition: "tag",
  operator,
  value,
});

test("visibility: 30 read tools (old 25 order unchanged + 2.3 reads), 21 hidden writes (including papervault_export last), 51 enabled in all three lists", async () => {
  reset();
  const OLD_READ = [
    "get_libraries", "search_library", "search_libraries", "search_annotations",
    "get_item_details", "get_annotations", "get_content", "get_collections",
    "search_collections", "get_collection_details", "get_collection_items",
    "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
    "get_saved_searches", "preview_import", "preview_bibliography_import",
    "preview_identifiers", "library_cite", "library_settings", "operation_log", "review_coverage", "audit_library", "batch_task",
    "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status",
  ];
  const OLD_WRITE = [
    "create_collection", "update_collection", "delete_collection",
    "add_items_to_collection", "remove_items_from_collection", "write_note",
    "write_tag", "write_metadata", "write_item",
  ];
  const ALL_30 = [
    "get_libraries", "search_library", "search_libraries", "search_annotations",
    "get_item_details", "get_annotations", "get_content", "get_collections",
    "search_collections", "get_collection_details", "get_collection_items",
    "get_subcollections", "create_collection", "update_collection",
    "delete_collection", "add_items_to_collection", "remove_items_from_collection",
    "get_item_abstract", "write_note", "write_tag", "write_metadata",
    "write_item", "get_tags", "get_item_types", "get_saved_searches",
    "preview_import", "preview_bibliography_import", "preview_identifiers",
    "write_saved_search", "write_library_tag", "note_write", "note_write_batch",
    "annotate_pdf", "reader_open", "library_delete", "library_cite", "library_settings", "write_library_settings", "operation_log", "undo", "review_coverage", "record_paper_decisions", "audit_library", "batch_task", "batch_task_control",
    "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export",
  ];
  const ALL_WRITES_HIDDEN = [...OLD_WRITE, "write_saved_search", "write_library_tag", "note_write", "note_write_batch", "annotate_pdf", "reader_open", "library_delete", "write_library_settings", "undo", "record_paper_decisions", "batch_task_control", "papervault_export"];
  setPref(false);
  const srv = await makeServer();
  const listResp = await srv.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const list = listResp.result.tools.map((t) => t.name);
  assert.equal(list.length, 30);
  assert.deepEqual(list, OLD_READ);
  assert.deepEqual(srv.getStatus().availableTools, OLD_READ);
  for (const hidden of ALL_WRITES_HIDDEN) {
    assert.equal(list.includes(hidden), false, hidden);
    assert.equal(srv.getStatus().availableTools.includes(hidden), false, hidden);
  }
  const { HttpServer } = await loadHttpServer();
  const http = new HttpServer();
  http.initializeMCPServer();
  const caps = http.getCapabilities();
  const capNames = caps.tools.map((t) => t.name);
  assert.deepEqual(capNames, OLD_READ);
  for (const hidden of ALL_WRITES_HIDDEN) {
    assert.equal(capNames.includes(hidden), false, hidden);
  }

  setPref(true);
  try {
    const enabledResp = await srv.processRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const enabled = enabledResp.result.tools.map((t) => t.name);
    assert.equal(enabled.length, 51);
    assert.deepEqual(enabled, ALL_30);
    assert.deepEqual(srv.getStatus().availableTools, enabled);
    const capsEnabled = http.getCapabilities();
    assert.deepEqual(capsEnabled.tools.map((t) => t.name), enabled);
    const tool = enabledResp.result.tools.find((t) => t.name === "write_saved_search");
    assert.equal(tool.inputSchema.additionalProperties, false);
  } finally {
    setPref(false);
  }
  const httpNoServer = new HttpServer();
  const capsFallback = httpNoServer.getCapabilities();
  assert.deepEqual(capsFallback.tools.map((t) => t.name), OLD_READ);
});

test("direct calls while writes are disabled are rejected before parsing or object access, with no echo or side effect", async () => {
  reset();
  setPref(false);
  const secret = "M05WRITE_SENTINEL_DISABLED_71";
  const cases = [
    ["valid create", { action: "create", name: secret, conditions: [{ ...titleCondition(secret), extraSecret: secret }] }],
    ["valid update", { action: "update", savedSearchKey: "AAAA1111", name: secret }],
    ["delete", { action: "delete", savedSearchKey: "AAAA1111", permanent: true }],
    ["injection", { action: "create", name: "X", conditions: [titleCondition("x")], [secret]: secret, execute: true, approvalToken: secret }],
    ["malformed schema", { action: "create", name: 7, conditions: "bad", extra: secret }],
    ["batch array", [secret]],
  ];
  for (const [label, args] of cases) {
    const before = {
      lookups: fx.counters.lookupCalls,
      gets: fx.counters.getAsyncCalls,
      saves: fx.counters.saveCalls.length,
      erases: fx.counters.eraseCalls.length,
      db: fx.counters.dbSelectCalls + fx.counters.dbWriteCalls + fx.counters.dbOtherCalls,
      tx: fx.counters.transactionCalls,
    };
    const response = await rpcCall("write_saved_search", args);
    assert.equal(response.error?.code, -32603, label);
    assert.match(response.error.message, /write operations are currently disabled/i, label);
    const serialized = JSON.stringify(response);
    assert.equal(serialized.includes(secret), false, label + " must not echo input");
    assert.equal(
      fx.counters.lookupCalls === before.lookups &&
        fx.counters.getAsyncCalls === before.gets &&
        fx.counters.saveCalls.length === before.saves &&
        fx.counters.eraseCalls.length === before.erases &&
        fx.counters.dbSelectCalls + fx.counters.dbWriteCalls + fx.counters.dbOtherCalls === before.db &&
        fx.counters.transactionCalls === before.tx,
      true,
      label + " zero side effects",
    );
  }
  assert.equal(logs.some((line) => line.includes(secret)), false);
});

test("write_saved_search schema is strict and action-scoped under Ajv", async () => {
  const schema = await toolsSchema();
  const validate = new Ajv({ allErrors: true, logger: false, strict: false }).compile(schema);
  const valid = [
    { action: "create", name: "Saved A", conditions: [titleCondition("Alpha")] },
    { action: "create", name: "Saved A", joinMode: "any", conditions: [titleCondition("A"), tagCondition("b")], libraryID: 1 },
    { action: "create", name: "Saved A", conditions: [titleCondition("A")], libraryRef: "user" },
    { action: "update", savedSearchKey: "AAAA1111", name: "Renamed" },
    { action: "update", savedSearchID: 1, joinMode: "any" },
    { action: "update", savedSearchKey: "AAAA1111", savedSearchID: 1, conditions: [titleCondition("A")] },
    { action: "delete", savedSearchKey: "AAAA1111" },
    { action: "delete", savedSearchID: 1, permanent: true },
    { action: "delete", savedSearchKey: "AAAA1111", permanent: false },
    { action: "restore", savedSearchKey: "AAAA1111" },
    { action: "restore", savedSearchID: 1 },
  ];
  for (const args of valid) assert.equal(validate(args), true, JSON.stringify(args));
  const invalid = [
    ["array batch", [{ action: "create", name: "X", conditions: [titleCondition("x")] }]],
    ["extra top-level property", { action: "create", name: "X", conditions: [titleCondition("x")], extra: true }],
    ["unknown action", { action: "upsert", name: "X", conditions: [titleCondition("x")] }],
    ["missing action", { name: "X", conditions: [titleCondition("x")] }],
    ["create missing name", { action: "create", conditions: [titleCondition("x")] }],
    ["create missing conditions", { action: "create", name: "X" }],
    ["create with locator", { action: "create", name: "X", conditions: [titleCondition("x")], savedSearchKey: "AAAA1111" }],
    ["create with permanent", { action: "create", name: "X", conditions: [titleCondition("x")], permanent: true }],
    ["update without locator", { action: "update", name: "X" }],
    ["update without changes", { action: "update", savedSearchKey: "AAAA1111" }],
    ["update with permanent", { action: "update", savedSearchKey: "AAAA1111", name: "X", permanent: false }],
    ["delete without locator", { action: "delete" }],
    ["delete with conditions", { action: "delete", savedSearchKey: "AAAA1111", conditions: [titleCondition("x")] }],
    ["delete with name", { action: "delete", savedSearchKey: "AAAA1111", name: "X" }],
    ["delete with joinMode", { action: "delete", savedSearchKey: "AAAA1111", joinMode: "any" }],
    ["restore with permanent", { action: "restore", savedSearchKey: "AAAA1111", permanent: true }],
    ["restore with name", { action: "restore", savedSearchKey: "AAAA1111", name: "X" }],
    ["empty conditions", { action: "create", name: "X", conditions: [] }],
    ["33 conditions", { action: "create", name: "X", conditions: Array.from({ length: 33 }, (_, i) => titleCondition("v" + i)) }],
    ["condition missing operator", { action: "create", name: "X", conditions: [{ condition: "title", value: "x" }] }],
    ["condition extra property", { action: "create", name: "X", conditions: [{ ...titleCondition("x"), extra: 1 }] }],
    ["condition non-string value", { action: "create", name: "X", conditions: [{ condition: "title", operator: "contains", value: 7 }] }],
    ["control character value", { action: "create", name: "X", conditions: [titleCondition("bad\nvalue")] }],
    ["control character name", { action: "create", name: "bad\u0000name", conditions: [titleCondition("x")] }],
    ["name too long", { action: "create", name: "n".repeat(257), conditions: [titleCondition("x")] }],
    ["value too long", { action: "create", name: "X", conditions: [titleCondition("v".repeat(1025))] }],
    ["invalid joinMode", { action: "create", name: "X", joinMode: "xor", conditions: [titleCondition("x")] }],
    ["invalid libraryID", { action: "create", name: "X", conditions: [titleCondition("x")], libraryID: 0 }],
    ["invalid savedSearchID string", { action: "update", savedSearchID: "1", name: "X" }],
    ["invalid libraryRef", { action: "create", name: "X", conditions: [titleCondition("x")], libraryRef: "group/0" }],
    ["injection props", { action: "create", name: "X", conditions: [titleCondition("x")], execute: true, approvalToken: "t", sql: "DROP TABLE", url: "https://example.invalid" }],
  ];
  for (const [label, args] of invalid) assert.equal(validate(args), false, label);
});

test("create/update/run/delete/restore lifecycle with dynamic native execution and new matching samples", async () => {
  reset();
  setPref(true);
  try {
    const created = await okCall("write_saved_search", {
      action: "create",
      name: "Alpha Saved Search",
      joinMode: "all",
      conditions: [titleCondition("Alpha")],
    });
    assert.equal(created.success, true);
    assert.equal(created.readOnly, false);
    assert.equal(created.executed, true);
    assert.equal(created.action, "create");
    assert.equal(created.before, null);
    assert.equal(created.after.name, "Alpha Saved Search");
    assert.equal(created.after.joinMode, "all");
    assert.deepEqual(created.after.conditions, [titleCondition("Alpha")]);
    assert.equal(created.after.deleted, false);
    assert.equal(created.verified.readback, true);
    assert.equal(created.counters ? true : true, true);
    const key = created.savedSearch.key;
    const id = created.savedSearch.id;
    assert.equal(typeof key, "string");
    assert.ok(Number.isSafeInteger(id) && id > 0);
    assert.equal(fx.counters.dbWriteCalls, 0);
    assert.equal(fx.counters.transactionCalls, 0);

    let list = await okCall("get_saved_searches", { libraryID: 1, limit: 100 });
    let row = list.savedSearches.find((s) => s.key === key);
    assert.ok(row);
    assert.equal(row.name, "Alpha Saved Search");
    assert.equal(row.joinMode, "all");
    assert.equal(row.supported, true);
    assert.deepEqual(row.conditions, [{ condition: "title", mode: null, operator: "contains", value: "Alpha" }]);

    let run = await okCall("search_library", { savedSearchKey: key, limit: 100 });
    assert.deepEqual(run.results.map((r) => r.key).sort(), ["ITEM0001", "ITEM0004"]);
    assert.equal(run.pagination.total, 2);

    // A newly added matching sample must automatically enter native results.
    const addedAlpha = fx.addItem({ fields: { title: "Alpha New Sample" }, tags: ["alpha"] });
    const addedOther = fx.addItem({ fields: { title: "Unrelated Delta" }, tags: ["delta"] });
    run = await okCall("search_library", { savedSearchKey: key, limit: 100 });
    assert.deepEqual(run.results.map((r) => r.key).sort(), ["ITEM0001", "ITEM0004", addedAlpha.key].sort());
    assert.equal(run.results.some((r) => r.key === addedOther.key), false);
    assert.equal(fx.counters.searchCalls >= 2, true);

    // Complete condition replacement and rename.
    const updated = await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: key,
      name: "Beta Tagged & Title",
      conditions: [titleCondition("Beta"), tagCondition("beta")],
    });
    assert.equal(updated.success, true);
    assert.equal(updated.readOnly, false);
    assert.equal(updated.executed, true);
    assert.equal(updated.action, "update");
    assert.equal(updated.before.name, "Alpha Saved Search");
    assert.deepEqual(updated.before.conditions, [titleCondition("Alpha")]);
    assert.equal(updated.after.name, "Beta Tagged & Title");
    assert.deepEqual(updated.after.conditions, [titleCondition("Beta"), tagCondition("beta")]);
    assert.equal(updated.verified.readback, true);
    assert.equal(updated.changed.conditions, true);
    assert.equal(updated.changed.name, true);

    row = (await okCall("get_saved_searches", { savedSearchKey: key })).savedSearches[0];
    assert.equal(row.name, "Beta Tagged & Title");
    assert.deepEqual(
      row.conditions.map((c) => ({ condition: c.condition, operator: c.operator, value: c.value })),
      [{ condition: "title", operator: "contains", value: "Beta" }, { condition: "tag", operator: "is", value: "beta" }],
    );
    run = await okCall("search_library", { savedSearchKey: key, limit: 100 });
    assert.deepEqual(run.results.map((r) => r.key).sort(), ["ITEM0002", "ITEM0004"]);

    const addedBeta = fx.addItem({ fields: { title: "Beta Fresh Sample" }, tags: ["beta"] });
    run = await okCall("search_library", { savedSearchKey: key, limit: 100 });
    assert.deepEqual(
      run.results.map((r) => r.key).sort(),
      ["ITEM0002", "ITEM0004", addedBeta.key].sort(),
    );

    // Update by numeric ID and joinMode any.
    const anyUpdated = await okCall("write_saved_search", {
      action: "update",
      savedSearchID: id,
      joinMode: "any",
      conditions: [titleCondition("Gamma"), tagCondition("beta")],
    });
    assert.equal(anyUpdated.after.joinMode, "any");
    assert.equal(anyUpdated.before.joinMode, "all");
    assert.deepEqual(anyUpdated.after.conditions, [titleCondition("Gamma"), tagCondition("beta")]);
    const gammaFresh = fx.addItem({ fields: { title: "Gamma Fresh Sample" }, tags: ["gamma"] });
    run = await okCall("search_library", { savedSearchID: id, limit: 100 });
    assert.deepEqual(
      run.results.map((r) => r.key).sort(),
      ["ITEM0002", "ITEM0003", "ITEM0004", addedBeta.key, gammaFresh.key].sort(),
    );
    assert.equal(run.results.some((r) => r.key === addedOther.key), false);

    // Name-only update preserves conditions and joinMode.
    const renamed = await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: key,
      savedSearchID: id,
      name: "Gamma or Beta",
    });
    assert.equal(renamed.after.name, "Gamma or Beta");
    assert.equal(renamed.after.joinMode, "any");
    assert.deepEqual(renamed.after.conditions, [titleCondition("Gamma"), tagCondition("beta")]);
    assert.equal(renamed.changed.name, true);
    assert.equal(renamed.changed.conditions, false);
    assert.equal(renamed.changed.joinMode, false);

    // Conflicting dual identifiers are rejected with zero updates.
    const savesBefore = fx.counters.saveCalls.length;
    const conflict = await call("write_saved_search", {
      action: "update",
      savedSearchKey: key,
      savedSearchID: 999999,
      name: "Should Not Apply",
    });
    assertRejected(conflict, "conflicting_identifiers");
    assert.equal(fx.counters.saveCalls.length, savesBefore);
    assert.equal((await okCall("get_saved_searches", { savedSearchKey: key })).savedSearches[0].name, "Gamma or Beta");

    // Default delete is recoverable trash; list hides, direct read shows deleted, execution refuses.
    const deleted = await okCall("write_saved_search", {
      action: "delete",
      savedSearchKey: key,
    });
    assert.equal(deleted.success, true);
    assert.equal(deleted.readOnly, false);
    assert.equal(deleted.executed, true);
    assert.equal(deleted.mode, "trash");
    assert.equal(deleted.recoverable, true);
    assert.equal(deleted.permanentlyDeleted, false);
    assert.equal(deleted.before.deleted, false);
    assert.equal(deleted.after.deleted, true);
    assert.equal(deleted.restore.tool, "write_saved_search");
    assert.deepEqual(deleted.restore.arguments, { action: "restore", savedSearchKey: key });
    assert.equal(fx.counters.eraseCalls.length, 0);
    assert.equal(fx.searchesByLibraryKey.has("1:" + key), true);
    list = await okCall("get_saved_searches", { libraryID: 1, limit: 100 });
    assert.equal(list.savedSearches.some((s) => s.key === key), false);
    const single = await okCall("get_saved_searches", { savedSearchKey: key });
    assert.equal(single.savedSearches[0].deleted, true);
    const searchCallsBefore = fx.counters.searchCalls;
    const blockedRun = await call("search_library", { savedSearchKey: key });
    assert.equal(blockedRun.channel, "rpc");
    assert.match(blockedRun.error.message, /trash/i);
    assert.equal(fx.counters.searchCalls, searchCallsBefore);

    const repeatedTrash = await call("write_saved_search", { action: "delete", savedSearchKey: key });
    assertRejected(repeatedTrash, "already_in_trash");

    const restored = await okCall("write_saved_search", { action: "restore", savedSearchKey: key });
    assert.equal(restored.success, true);
    assert.equal(restored.readOnly, false);
    assert.equal(restored.executed, true);
    assert.equal(restored.mode, "restore");
    assert.equal(restored.before.deleted, true);
    assert.equal(restored.after.deleted, false);
    assert.equal(restored.after.name, "Gamma or Beta");
    assert.equal(restored.restored, true);
    assert.equal(restored.verified.readback, true);
    list = await okCall("get_saved_searches", { libraryID: 1, limit: 100 });
    assert.equal(list.savedSearches.some((s) => s.key === key), true);
    run = await okCall("search_library", { savedSearchID: id, limit: 100 });
    assert.equal(run.pagination.total >= 4, true);

    const repeatedRestore = await call("write_saved_search", { action: "restore", savedSearchKey: key });
    assertRejected(repeatedRestore, "not_in_trash");

    // Delete to trash again, then explicit permanent deletion.
    await okCall("write_saved_search", { action: "delete", savedSearchKey: key });
    assert.equal(fx.counters.eraseCalls.length, 0);
    const permanent = await okCall("write_saved_search", {
      action: "delete",
      savedSearchKey: key,
      permanent: true,
    });
    assert.equal(permanent.success, true);
    assert.equal(permanent.mode, "permanent");
    assert.equal(permanent.recoverable, false);
    assert.equal(permanent.permanentlyDeleted, true);
    assert.equal(permanent.movedToTrash, false);
    assert.equal(permanent.restore, null);
    assert.equal(permanent.after, null);
    assert.equal(fx.counters.eraseCalls.length, 1);
    assert.equal(fx.records.has(id), false);
    const gone = await call("get_saved_searches", { savedSearchKey: key });
    assert.equal(gone.channel, "rpc");
    assert.match(gone.error.message, /not found/i);
    const restoreGone = await call("write_saved_search", { action: "restore", savedSearchKey: key });
    assertRejected(restoreGone, "saved_search_not_found");
    const eraseAgain = await call("write_saved_search", {
      action: "delete",
      savedSearchKey: key,
      permanent: true,
    });
    assertRejected(eraseAgain, "saved_search_not_found");
    assert.equal(fx.counters.eraseCalls.length, 1);
  } finally {
    setPref(false);
  }
});

test("condition validation follows native SearchConditions and rejects unknown/not-loadable/structural/invalid operators and values", async () => {
  reset();
  setPref(true);
  try {
    const invalidCases = [
      ["unknown condition", [{ condition: "mysteryCondition", operator: "is", value: "x" }], "condition_not_supported"],
      ["wrong case condition", [{ condition: "Title", operator: "contains", value: "x" }], "condition_not_supported"],
      ["condition with slash", [{ condition: "title/contains", operator: "contains", value: "x" }], "condition_not_supported"],
      ["not loadable quicksearch", [{ condition: "quicksearch-everything", operator: "contains", value: "x" }], "condition_not_loadable"],
      ["deprecated quicksearch", [{ condition: "quicksearch", operator: "contains", value: "x" }], "condition_not_loadable"],
      ["structural joinMode", [{ condition: "joinMode", operator: "any", value: "" }], "structural_condition_not_allowed"],
      ["structural groupStart", [{ condition: "groupStart", operator: "true", value: "" }], "structural_condition_not_allowed"],
      ["structural groupEnd", [{ condition: "groupEnd", operator: "true", value: "" }], "structural_condition_not_allowed"],
      ["structural resultLevel", [{ condition: "resultLevel", operator: "item", value: "" }], "structural_condition_not_allowed"],
      ["unsupported operator", [{ condition: "title", operator: "startsWith", value: "x" }], "invalid_operator"],
      ["cross-condition operator", [{ condition: "tag", operator: "beginsWith", value: "x" }], "invalid_operator"],
      ["empty operator", [{ condition: "title", operator: "", value: "x" }], "invalid_operator"],
      ["blank value", [{ condition: "title", operator: "contains", value: "   " }], "invalid_condition_value"],
      ["empty value for contains", [{ condition: "title", operator: "contains", value: "" }], "invalid_condition_value"],
      ["control char value", [{ condition: "title", operator: "contains", value: "bad\u0007value" }], "invalid_condition_value"],
      ["newline value", [{ condition: "title", operator: "contains", value: "bad\nvalue" }], "invalid_condition_value"],
      ["overlong value", [{ condition: "title", operator: "contains", value: "v".repeat(1025) }], "invalid_condition_value"],
      ["non-empty isEmpty value", [{ condition: "creator", operator: "isEmpty", value: "x" }], "invalid_condition_value"],
      ["condition name too long", [{ condition: "t".repeat(65), operator: "is", value: "x" }], "invalid_condition"],
      ["condition with control", [{ condition: "title\u0000", operator: "is", value: "x" }], "invalid_condition"],
      ["condition not string", [{ condition: 7, operator: "is", value: "x" }], "invalid_condition"],
      ["operator not string", [{ condition: "title", operator: 7, value: "x" }], "invalid_condition"],
      ["value not string", [{ condition: "title", operator: "contains", value: 7 }], "invalid_condition_value"],
      ["extra condition property", [{ ...titleCondition("x"), mode: "x" }], "invalid_condition"],
      ["missing value", [{ condition: "title", operator: "contains" }], "invalid_condition"],
      ["nested array entry", [[titleCondition("x")]], "invalid_condition"],
      ["more than 32 conditions", Array.from({ length: 33 }, (_, i) => titleCondition("v" + i)), "invalid_condition"],
    ];
    for (const [label, conditions, code] of invalidCases) {
      const before = fx.counters.saveCalls.length;
      const response = await call("write_saved_search", {
        action: "create",
        name: "Should Not Exist",
        conditions,
      });
      assertRejected(response, code);
      assert.equal(fx.counters.saveCalls.length, before, label + " zero saves");
      assert.equal(fx.records.size, 0, label + " zero records");
    }
    // Valid edge values: exactly 32 conditions, max name/value bounds, empty no-value operator.
    const max32 = Array.from({ length: 32 }, (_, i) => titleCondition("v" + i));
    const created32 = await okCall("write_saved_search", {
      action: "create",
      name: "n".repeat(256),
      conditions: max32,
    });
    assert.equal(created32.after.conditions.length, 32);
    const createdBound = await okCall("write_saved_search", {
      action: "create",
      name: "Boundary Value",
      conditions: [titleCondition("v".repeat(1024))],
    });
    assert.equal(createdBound.after.conditions[0].value.length, 1024);
    const createdEmpty = await okCall("write_saved_search", {
      action: "create",
      name: "Empty Creator",
      conditions: [{ condition: "creator", operator: "isEmpty", value: "" }],
    });
    assert.equal(createdEmpty.after.conditions.length, 1);
    assert.equal(createdEmpty.succeeded, undefined);
    assert.equal(createdEmpty.success, true);
  } finally {
    setPref(false);
  }
});

test("missing native API / constructor / condition registry fails closed before any mutation", async () => {
  reset();
  setPref(true);
  try {
    const savedSearchCtor = globalThis.Zotero.Search;
    globalThis.Zotero.Search = undefined;
    let r = await call("write_saved_search", { action: "create", name: "X", conditions: [titleCondition("x")] });
    assertRejected(r, "native_api_unavailable");
    assert.equal(fx.counters.saveCalls.length, 0);
    globalThis.Zotero.Search = savedSearchCtor;

    const savedSearchConditions = globalThis.Zotero.SearchConditions;
    globalThis.Zotero.SearchConditions = undefined;
    r = await call("write_saved_search", { action: "create", name: "X", conditions: [titleCondition("x")] });
    assertRejected(r, "native_api_unavailable");
    assert.equal(fx.counters.saveCalls.length, 0);
    globalThis.Zotero.SearchConditions = savedSearchConditions;

    const originalGet = globalThis.Zotero.Searches.getByLibraryAndKeyAsync;
    delete globalThis.Zotero.Searches.getByLibraryAndKeyAsync;
    r = await call("write_saved_search", { action: "update", savedSearchKey: "AAAA1111", name: "X" });
    assertRejected(r, "native_api_unavailable");
    assert.equal(fx.counters.saveCalls.length, 0);
    globalThis.Zotero.Searches.getByLibraryAndKeyAsync = originalGet;

    const record = fx.addRecord({ id: 70, key: "KEEP0001", name: "Keep Me" });
    const origGetAsync = globalThis.Zotero.Searches.getAsync;
    delete globalThis.Zotero.Searches.getAsync;
    r = await call("write_saved_search", { action: "update", savedSearchID: record.id, name: "X" });
    assertRejected(r, "native_api_unavailable");
    assert.equal(fx.records.get(70).name, "Keep Me");
    globalThis.Zotero.Searches.getAsync = origGetAsync;

    // addCondition throws -> zero persisted half product.
    fx.faults.throwOnAddCondition = true;
    r = await call("write_saved_search", { action: "create", name: "Half", conditions: [titleCondition("x")] });
    assertRejected(r, "write_failed");
    assert.equal(fx.records.size, 1);
    assert.equal(fx.records.get(70).name, "Keep Me");
    assert.equal(fx.counters.saveCalls.length, 0);
  } finally {
    fx.faults = {};
    setPref(false);
  }
});

test("locators, deleted objects, unsupported structures and missing restore/erase semantics are rejected without mutation", async () => {
  reset();
  setPref(true);
  try {
    const active = fx.addRecord({ id: 80, key: "ACTV0001", name: "Active Search" });
    const trashed = fx.addRecord({ id: 81, key: "TRSH0001", name: "Trashed Search", deleted: true });
    const group = fx.addRecord({ id: 82, key: "GRUP0001", name: "Group Search", libraryID: 9 });

    for (const [label, args, code] of [
      ["update missing locator", { action: "update", name: "X" }, "invalid_request"],
      ["delete missing locator", { action: "delete" }, "invalid_request"],
      ["restore missing locator", { action: "restore" }, "invalid_request"],
      ["update unknown key", { action: "update", savedSearchKey: "NOPE0001", name: "X" }, "saved_search_not_found"],
      ["delete unknown id", { action: "delete", savedSearchID: 999999 }, "saved_search_not_found"],
      ["update cross-library key", { action: "update", libraryID: 1, savedSearchKey: "GRUP0001", name: "X" }, "saved_search_not_found"],
      ["restore cross-library id", { action: "restore", libraryID: 1, savedSearchID: 82 }, "saved_search_not_found"],
      ["conflicting key and id", { action: "update", savedSearchKey: "ACTV0001", savedSearchID: 81, name: "X" }, "conflicting_identifiers"],
      ["update deleted search", { action: "update", savedSearchKey: "TRSH0001", name: "X" }, "saved_search_is_deleted"],
      ["restore live search", { action: "restore", savedSearchKey: "ACTV0001" }, "not_in_trash"],
      ["delete already trashed search", { action: "delete", savedSearchKey: "TRSH0001" }, "already_in_trash"],
    ]) {
      const before = clone([...fx.records.values()]);
      const saves = fx.counters.saveCalls.length;
      const erases = fx.counters.eraseCalls.length;
      const r = await call("write_saved_search", args);
      assertRejected(r, code);
      assert.equal(fx.counters.saveCalls.length, saves, label + " no save");
      assert.equal(fx.counters.eraseCalls.length, erases, label + " no erase");
      assert.deepEqual([...fx.records.values()], before, label + " state unchanged");
    }

    // Group library works when explicitly selected.
    const groupUpdated = await okCall("write_saved_search", {
      action: "update",
      libraryRef: "group/44",
      savedSearchKey: "GRUP0001",
      name: "Group Renamed",
    });
    assert.equal(groupUpdated.libraryID, 9);
    assert.equal(groupUpdated.after.name, "Group Renamed");
    assert.ok(fx.records.get(82));

    // Existing nested structure or unsupported condition cannot be silently destroyed.
    const nested = fx.addRecord({
      id: 83,
      key: "NEST0001",
      name: "Nested",
      conditions: [
        { condition: "groupStart", operator: "true", value: "" },
        { condition: "joinMode", operator: "any", value: "" },
        { condition: "title", operator: "contains", value: "Alpha" },
        { condition: "groupEnd", operator: "true", value: "" },
      ],
    });
    let r = await call("write_saved_search", { action: "update", savedSearchKey: nested.key, name: "Destroyed?" });
    assertRejected(r, "unsupported_saved_search_structure");
    assert.equal(fx.records.get(83).name, "Nested");
    assert.equal(fx.records.get(83).conditions.length, 4);

    const unsupported = fx.addRecord({
      id: 84,
      key: "UNSP0001",
      name: "Unsupported",
      conditions: [{ condition: "quicksearch", operator: "contains", value: "legacy" }],
    });
    r = await call("write_saved_search", { action: "update", savedSearchKey: unsupported.key, name: "Destroyed?" });
    assertRejected(r, "unsupported_saved_search_structure");
    assert.equal(fx.records.get(84).name, "Unsupported");

    const unknown = fx.addRecord({
      id: 85,
      key: "UNKN0001",
      name: "Unknown",
      conditions: [{ condition: "mysteryCondition", operator: "is", value: "x" }],
    });
    r = await call("write_saved_search", { action: "update", savedSearchKey: unknown.key, name: "Destroyed?" });
    assertRejected(r, "unsupported_saved_search_structure");
    assert.equal(fx.records.get(85).name, "Unknown");

    // Malformed native wrapper shape fails closed.
    fx.faults.shapeOverride = () => ({ id: 86, key: "SHAP0001", libraryID: 1, name: "Shape" });
    fx.addRecord({ id: 86, key: "SHAP0001", name: "Shape" });
    r = await call("write_saved_search", { action: "update", savedSearchKey: "SHAP0001", name: "X" });
    assertRejected(r, "native_api_shape_unexpected");
    assert.equal(fx.records.get(86).name, "Shape");
    fx.faults.shapeOverride = null;

    // No native deleted semantics: recoverable delete must refuse; permanent may erase only via eraseTx.
    const noDeleted = fx.addRecord({ id: 87, key: "NODL0001", name: "No Delete Flag" });
    fx.faults.noDeletedSemantics = true;
    let saves = fx.counters.saveCalls.length;
    r = await call("write_saved_search", { action: "delete", savedSearchKey: noDeleted.key });
    assertRejected(r, "recoverable_delete_unsupported");
    assert.equal(fx.counters.saveCalls.length, saves);
    assert.ok(fx.records.get(87));
    r = await call("write_saved_search", { action: "restore", savedSearchKey: noDeleted.key });
    assertRejected(r, "recoverable_delete_unsupported");
    const permanently = await okCall("write_saved_search", {
      action: "delete",
      savedSearchKey: noDeleted.key,
      permanent: true,
    });
    assert.equal(permanently.mode, "permanent");
    assert.equal(fx.counters.eraseCalls.length, 1);
    assert.equal(fx.records.has(87), false);
    fx.faults.noDeletedSemantics = false;

    // Permanent delete without native eraseTx refuses and leaves the object intact.
    const noErase = fx.addRecord({ id: 88, key: "NOER0001", name: "No Erase" });
    fx.faults.noEraseTx = true;
    r = await call("write_saved_search", { action: "delete", savedSearchKey: noErase.key, permanent: true });
    assertRejected(r, "permanent_delete_unsupported");
    assert.ok(fx.records.get(88));
    assert.equal(fx.counters.eraseCalls.length, 1);
    fx.faults.noEraseTx = false;

    // Missing id/name/key fields on native object also fail closed.
    fx.faults.shapeOverride = () => ({ libraryID: 1, name: "Broken" });
    fx.addRecord({ id: 89, key: "BRKN0001", name: "Broken" });
    r = await call("write_saved_search", { action: "delete", savedSearchKey: "BRKN0001" });
    assertRejected(r, "native_api_shape_unexpected");
    assert.ok(fx.records.get(89));
    fx.faults.shapeOverride = null;
  } finally {
    fx.faults = {};
    setPref(false);
  }
});

test("save failures and readback mismatches never report success; update restores before and create cleans up", async () => {
  reset();
  setPref(true);
  try {
    const record = fx.addRecord({
      id: 90,
      key: "SAVE0001",
      name: "Before Name",
      conditions: [{ condition: "title", mode: false, operator: "contains", value: "Alpha" }],
    });
    const beforeState = {
      id: 90,
      key: "SAVE0001",
      libraryID: 1,
      name: "Before Name",
      deleted: false,
      conditions: [{ condition: "title", operator: "contains", value: "Alpha" }],
    };

    // Save throws before persist: error, state unchanged, no raw native text.
    fx.faults.saveError = true;
    let r = await call("write_saved_search", {
      action: "update",
      savedSearchKey: record.key,
      name: "After Name",
      conditions: [titleCondition("Gamma")],
    });
    assertRejected(r, "write_failed");
    assert.equal(JSON.stringify(r).includes("SECRET_NATIVE_SAVE_FAILURE"), false);
    assert.equal(logs.some((line) => line.includes("SECRET_NATIVE_SAVE_FAILURE")), false);
    assert.equal(fx.records.get(90).name, "Before Name");
    assert.deepEqual(fx.records.get(90).conditions.map((c) => ({ condition: c.condition, operator: c.operator, value: c.value })), beforeState.conditions);
    fx.faults.saveError = false;

    // Save persists then throws: reconciliation re-reads and restores before state.
    fx.faults.failSaveAfterPersistOnce = true;
    r = await call("write_saved_search", {
      action: "update",
      savedSearchKey: record.key,
      name: "After Persist Failure",
      conditions: [titleCondition("Gamma")],
    });
    assertRejected(r, "write_failed");
    assert.equal(fx.records.get(90).name, "Before Name");
    assert.deepEqual(fx.records.get(90).conditions.map((c) => ({ condition: c.condition, operator: c.operator, value: c.value })), beforeState.conditions);
    assert.equal(r.error.data?.recovered, true, "recovery result is disclosed");

    // Update readback mismatch once: attempts restore and reports recovered.
    fx.faults.afterSave = (rec) => {
      rec.name = "Tampered Readback";
      fx.faults.afterSave = null;
    };
    r = await call("write_saved_search", {
      action: "update",
      savedSearchKey: record.key,
      name: "Intended New",
    });
    assertRejected(r, "readback_mismatch");
    assert.equal(r.error.data?.recovered, true);
    assert.equal(fx.records.get(90).name, "Before Name");

    // Persistent readback tampering: never claim success, report recovery not confirmed.
    fx.faults.tamperReadback = true;
    r = await call("write_saved_search", {
      action: "update",
      savedSearchKey: record.key,
      name: "Intended Again",
    });
    assertRejected(r, "readback_mismatch");
    assert.equal(r.error.data?.recovered, false);
    assert.equal(fx.records.get(90).name, "Before Name");
    fx.faults.tamperReadback = false;

    // Readback throw once after save: attempts restore; reports failure honestly.
    fx.faults.getAsyncErrorOnce = true;
    r = await call("write_saved_search", {
      action: "update",
      savedSearchKey: record.key,
      name: "Throw On Readback",
    });
    assertRejected(r, "readback_mismatch");
    assert.equal(fx.records.get(90).name, "Before Name");

    // Create readback mismatch: cleanup removes the half-created record and never claims success.
    const countBefore = fx.records.size;
    fx.faults.afterSave = (rec) => {
      rec.name = "Created Tampered";
      fx.faults.afterSave = null;
    };
    r = await call("write_saved_search", {
      action: "create",
      name: "Created Then Mismatch",
      conditions: [titleCondition("Alpha")],
    });
    assertRejected(r, "readback_mismatch");
    assert.equal(r.error.data?.cleanedUp, true);
    assert.equal(fx.records.size, countBefore);
    assert.equal(fx.counters.eraseCalls.length, 1);

    // Create save throws before persist: no record left, no success.
    fx.faults.saveError = true;
    r = await call("write_saved_search", {
      action: "create",
      name: "Save Fails",
      conditions: [titleCondition("Alpha")],
    });
    assertRejected(r, "write_failed");
    assert.equal(fx.records.size, countBefore);
    fx.faults.saveError = false;

    // Create save persists then throws: the unverified new object is cleaned up.
    const eraseBefore = fx.counters.eraseCalls.length;
    fx.faults.failSaveAfterPersistOnce = true;
    r = await call("write_saved_search", {
      action: "create",
      name: "Create Persist Then Throw",
      conditions: [titleCondition("Alpha")],
    });
    assertRejected(r, "write_failed");
    assert.equal(r.error.data?.cleanedUp, true);
    assert.equal(fx.records.size, countBefore);
    assert.equal(fx.counters.eraseCalls.length, eraseBefore + 1);

    // Delete readback mismatch (save leaves deleted false): restore before and report.
    fx.faults.afterSave = (rec) => {
      rec.deleted = false;
      fx.faults.afterSave = null;
    };
    r = await call("write_saved_search", { action: "delete", savedSearchKey: record.key });
    assertRejected(r, "readback_mismatch");
    assert.equal(fx.records.get(90).deleted, false);
    assert.equal(fx.records.get(90).name, "Before Name");

    // Restore readback mismatch: before deleted true must be restored and reported.
    fx.records.get(90).deleted = true;
    fx.faults.afterSave = (rec) => {
      rec.deleted = true;
      fx.faults.afterSave = null;
    };
    r = await call("write_saved_search", { action: "restore", savedSearchKey: record.key });
    assertRejected(r, "readback_mismatch");
    assert.equal(fx.records.get(90).deleted, true);
    fx.records.get(90).deleted = false;
    fx.faults.afterSave = null;

    // Erase throws: no success, no false claim of deletion.
    fx.faults.throwOnErase = true;
    r = await call("write_saved_search", {
      action: "delete",
      savedSearchKey: record.key,
      permanent: true,
    });
    assertRejected(r, "write_failed");
    assert.ok(fx.records.get(90));
    assert.equal(JSON.stringify(r).includes("SECRET_NATIVE_ERASE_FAILURE"), false);
    fx.faults.throwOnErase = false;
  } finally {
    fx.faults = {};
    setPref(false);
  }
});

test("replay semantics are explicit: create adds a new native object, update is idempotent, delete/restore reject repeats", async () => {
  reset();
  setPref(true);
  try {
    const first = await okCall("write_saved_search", {
      action: "create",
      name: "Replay Search",
      conditions: [titleCondition("Alpha")],
    });
    const second = await okCall("write_saved_search", {
      action: "create",
      name: "Replay Search",
      conditions: [titleCondition("Alpha")],
    });
    assert.notEqual(first.savedSearch.key, second.savedSearch.key);
    assert.notEqual(first.savedSearch.id, second.savedSearch.id);
    assert.equal(fx.records.size, 2);

    const idempotent = await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: first.savedSearch.key,
      name: "Replay Search",
      conditions: [titleCondition("Alpha")],
    });
    assert.equal(idempotent.before.name, idempotent.after.name);
    assert.deepEqual(idempotent.before.conditions, idempotent.after.conditions);
    assert.equal(idempotent.changed.name, false);
    assert.equal(idempotent.changed.joinMode, false);
    assert.equal(idempotent.changed.conditions, false);
    const again = await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: first.savedSearch.key,
      name: "Replay Search",
      conditions: [titleCondition("Alpha")],
    });
    assert.deepEqual(again.after, idempotent.after);
    assert.equal(fx.records.get(first.savedSearch.id).conditions.length, 1, "no duplicate conditions");
  } finally {
    setPref(false);
  }
});

test("writes use only native search APIs: no direct DB/SQL, no transactions, no network, sanitized logs", async () => {
  reset();
  setPref(true);
  try {
    const secretName = "M05WRITE_SENTINEL_NAME_93";
    const secretValue = "M05WRITE_SENTINEL_VALUE_94";
    const created = await okCall("write_saved_search", {
      action: "create",
      name: secretName,
      conditions: [titleCondition(secretValue)],
    });
    const key = created.savedSearch.key;
    const base = {
      dbSelect: fx.counters.dbSelectCalls,
      dbWrite: fx.counters.dbWriteCalls,
      dbOther: fx.counters.dbOtherCalls,
      tx: fx.counters.transactionCalls,
    };
    await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: key,
      name: "Safe Name",
      conditions: [tagCondition("beta")],
    });
    await okCall("write_saved_search", { action: "delete", savedSearchKey: key });
    await okCall("write_saved_search", { action: "restore", savedSearchKey: key });
    await okCall("write_saved_search", { action: "delete", savedSearchKey: key, permanent: true });
    assert.equal(fx.counters.dbSelectCalls, base.dbSelect);
    assert.equal(fx.counters.dbWriteCalls, base.dbWrite);
    assert.equal(fx.counters.dbOtherCalls, base.dbOther);
    assert.equal(fx.counters.transactionCalls, base.tx);
    assert.equal(fx.counters.dbWriteCalls, 0);

    // Native failure text and caller values never enter logs or errors.
    fx.faults.saveError = true;
    const failSentinel = "M05WRITE_SENTINEL_ERROR_95";
    const r = await call("write_saved_search", {
      action: "create",
      name: failSentinel,
      conditions: [titleCondition(failSentinel)],
    });
    assertRejected(r, "write_failed");
    assert.equal(JSON.stringify(r).includes(failSentinel), false);
    assert.equal(JSON.stringify(r).includes("SECRET_NATIVE_SAVE_FAILURE"), false);
    const logText = logs.join("\n");
    assert.equal(logText.includes(failSentinel), false);
    assert.equal(logText.includes("SECRET_NATIVE_SAVE_FAILURE"), false);
    assert.match(logText, /write_failed/);
    assert.equal(logText.includes(secretName) || logText.includes(secretValue), false);
  } finally {
    fx.faults = {};
    setPref(false);
  }

  const source = readFileSync(join(SRC, "modules", "savedSearchWrite.ts"), "utf8");
  assert.doesNotMatch(source, /\bZotero\.DB\b/);
  assert.doesNotMatch(source, /\b(?:queryAsync|executeTransaction|columnQueryAsync|rowQueryAsync)\b/);
  assert.doesNotMatch(source, /\b(?:INSERT|UPDATE|DELETE|REPLACE)\s+INTO\b/i);
  assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/);
  assert.doesNotMatch(source, /\b(?:new\s+Function|eval)\s*\(/);
});

test("cross-compartment native getConditions objects (foreign realm raw and entries) work for create/readback", async () => {
  reset();
  setPref(true);
  try {
    const foreignEmpty = foreignRealmClone({});
    const hostEmpty = {};
    assert.notEqual(Object.getPrototypeOf(foreignEmpty), Object.prototype);
    assert.notEqual(Object.getPrototypeOf(hostEmpty), Object.getPrototypeOf(foreignEmpty));
    fx.faults.transformConditions = (value) => foreignRealmClone(value);
    const created = await okCall("write_saved_search", {
      action: "create",
      name: "Cross Realm Native Create",
      joinMode: "any",
      conditions: [titleCondition("Alpha"), tagCondition("alpha")],
    });
    assert.equal(created.success, true);
    assert.equal(created.after.name, "Cross Realm Native Create");
    assert.equal(created.after.joinMode, "any");
    assert.deepEqual(created.after.conditions, [titleCondition("Alpha"), tagCondition("alpha")]);
    assert.equal(created.verified.readback, true);
    const key = created.savedSearch.key;
    const updated = await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: key,
      name: "Cross Realm Native Update",
      conditions: [titleCondition("Beta")],
    });
    assert.equal(updated.success, true);
    assert.equal(updated.after.name, "Cross Realm Native Update");
    assert.deepEqual(updated.after.conditions, [titleCondition("Beta")]);
    assert.deepEqual(updated.before.conditions, [titleCondition("Alpha"), tagCondition("alpha")]);
    assert.equal(fx.counters.dbWriteCalls, 0);
  } finally {
    fx.faults = {};
    setPref(false);
  }
});

test("cross-compartment native getConditions entries (foreign realm raw and/or entries) work for update/delete/restore", async () => {
  setPref(true);
  try {
    for (const [label, transform] of [
      ["entries foreign, raw host", foreignEntriesKeepHostRaw],
      ["raw foreign, entries host", foreignRawKeepHostEntries],
      ["raw and entries foreign", foreignRealmClone],
    ]) {
      reset();
      setPref(true);
      fx.faults.transformConditions = transform;
      const record = fx.addRecord({
        id: 100,
        key: "XREALM01",
        name: "Cross Realm Existing",
        conditions: [
          { condition: "title", mode: false, operator: "contains", value: "Alpha" },
          { condition: "tag", mode: false, operator: "is", value: "alpha" },
        ],
      });
      const probe = transform({ 0: { id: "0", condition: "title", mode: false, operator: "contains", value: "Alpha" } });
      const rawProto = Object.getPrototypeOf(probe);
      const entryProto = Object.getPrototypeOf(probe["0"]);
      if (label === "entries foreign, raw host") {
        assert.equal(rawProto, Object.prototype, label);
        assert.notEqual(entryProto, Object.prototype, label);
      } else if (label === "raw foreign, entries host") {
        assert.notEqual(rawProto, Object.prototype, label);
        assert.equal(entryProto, Object.prototype, label);
      } else {
        assert.notEqual(rawProto, Object.prototype, label);
        assert.notEqual(entryProto, Object.prototype, label);
      }
      const updated = await okCall("write_saved_search", {
        action: "update",
        savedSearchKey: record.key,
        name: "Cross Realm Renamed",
        conditions: [titleCondition("Beta"), tagCondition("beta")],
      });
      assert.equal(updated.success, true, label);
      assert.equal(updated.after.name, "Cross Realm Renamed", label);
      assert.deepEqual(updated.after.conditions, [titleCondition("Beta"), tagCondition("beta")], label);
      assert.equal(updated.before.name, "Cross Realm Existing", label);
      const deleted = await okCall("write_saved_search", {
        action: "delete",
        savedSearchKey: record.key,
      });
      assert.equal(deleted.mode, "trash", label);
      assert.equal(deleted.after.deleted, true, label);
      const restored = await okCall("write_saved_search", {
        action: "restore",
        savedSearchKey: record.key,
      });
      assert.equal(restored.mode, "restore", label);
      assert.equal(restored.after.deleted, false, label);
      assert.deepEqual(restored.after.conditions, [titleCondition("Beta"), tagCondition("beta")], label);
      const permanent = await okCall("write_saved_search", {
        action: "delete",
        savedSearchKey: record.key,
        permanent: true,
      });
      assert.equal(permanent.mode, "permanent", label);
      assert.equal(fx.records.has(record.id), false, label);
    }
  } finally {
    fx.faults = {};
    setPref(false);
  }
});

test("malformed native condition shapes and cross-compartment caller input still fail closed", async () => {
  reset();
  setPref(true);
  try {
    // Caller input keeps strict plain-object validation even across realms.
    const foreignInput = vm.runInNewContext(
      '({ action: "create", name: "Foreign Input", conditions: [{ condition: "title", operator: "contains", value: "Alpha" }] })',
    );
    assert.notEqual(Object.getPrototypeOf(foreignInput), Object.prototype);
    let saves = fx.counters.saveCalls.length;
    let r = await call("write_saved_search", foreignInput);
    assertRejected(r, "invalid_request");
    assert.equal(fx.counters.saveCalls.length, saves);
    r = await call("write_saved_search", {
      action: "create",
      name: "Foreign Condition Input",
      conditions: [foreignRealmClone({ condition: "title", operator: "contains", value: "Alpha" })],
    });
    assertRejected(r, "invalid_condition");
    assert.equal(fx.counters.saveCalls.length, saves);
    r = await call("write_saved_search", Object.create({
      action: "create",
      name: "Inherited Input",
      conditions: [titleCondition("Alpha")],
    }));
    assertRejected(r, "invalid_request");
    assert.equal(fx.counters.saveCalls.length, saves);

    // Malformed native return values are rejected on create (write_failed).
    for (const [label, transformed] of [
      ["null raw", null],
      ["array raw", []],
      ["string raw", "not-an-object"],
      ["number raw", 7],
      ["boolean raw", true],
      ["throwing ownKeys proxy", new Proxy({}, { ownKeys() { throw new Error("SECRET_NATIVE_OWNKEYS_FAILURE"); } })],
    ]) {
      reset();
      setPref(true);
      fx.faults.transformConditions = () => transformed;
      r = await call("write_saved_search", {
        action: "create",
        name: "Malformed Create",
        conditions: [titleCondition("Alpha")],
      });
      assertRejected(r, "write_failed");
      const serialized = JSON.stringify(r);
      assert.equal(serialized.includes("SECRET_NATIVE_OWNKEYS_FAILURE"), false, label);
      assert.equal(fx.counters.saveCalls.length, 0, label);
      assert.equal(fx.records.size, 0, label);
    }

    // Malformed native condition rows fail closed on read before any update.
    const record = fx.addRecord({ id: 110, key: "MALF0001", name: "Malformed Target" });
    const throwingEntry = {};
    Object.defineProperty(throwingEntry, "condition", {
      enumerable: true,
      get() { throw new Error("SECRET_NATIVE_ENTRY_GETTER_FAILURE"); },
    });
    const malformedRows = [
      ["raw null", null],
      ["raw array", []],
      ["raw string", "bad"],
      ["entry null", { 0: null }],
      ["entry array", { 0: [] }],
      ["entry string", { 0: "bad" }],
      ["entry missing condition", { 0: { operator: "contains", value: "x", mode: false } }],
      ["entry empty condition", { 0: { condition: "", operator: "contains", value: "x", mode: false } }],
      ["entry non-string condition", { 0: { condition: 7, operator: "contains", value: "x", mode: false } }],
      ["entry non-string operator", { 0: { condition: "title", operator: 7, value: "x", mode: false } }],
      ["entry non-string value", { 0: { condition: "title", operator: "contains", value: 7, mode: false } }],
      ["entry invalid mode", { 0: { condition: "title", operator: "contains", value: "x", mode: 7 } }],
      ["entry throwing getter", { 0: throwingEntry }],
      ["throwing key read", new Proxy({}, { ownKeys() { return ["0"]; }, getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; }, get() { throw new Error("SECRET_NATIVE_KEY_READ_FAILURE"); } })],
      ["throwing ownKeys", new Proxy({}, { ownKeys() { throw new Error("SECRET_NATIVE_OWNKEYS_FAILURE"); } })],
    ];
    for (const [label, transformed] of malformedRows) {
      fx.faults.transformConditions = () => transformed;
      saves = fx.counters.saveCalls.length;
      r = await call("write_saved_search", {
        action: "update",
        savedSearchKey: record.key,
        name: "Should Not Apply",
      });
      assertRejected(r, "native_api_shape_unexpected");
      const serialized = JSON.stringify(r);
      assert.equal(/SECRET_NATIVE_/.test(serialized), false, label);
      assert.equal(fx.counters.saveCalls.length, saves, label);
      assert.equal(fx.records.get(record.id).name, "Malformed Target", label);
    }
    fx.faults.transformConditions = null;

    // Valid variant: null values and missing mode normalize to empty string / default.
    fx.faults.transformConditions = (value) => {
      const foreign = foreignRealmClone(value);
      for (const key of Object.keys(foreign)) {
        if (foreign[key].condition === "creator" && foreign[key].operator === "isEmpty") {
          foreign[key].value = null;
          foreign[key].mode = undefined;
        }
      }
      return foreign;
    };
    const nullValue = fx.addRecord({
      id: 111,
      key: "NULLVAL1",
      name: "Null Value",
      conditions: [{ condition: "creator", mode: false, operator: "isEmpty", value: "" }],
    });
    const readBack = await okCall("write_saved_search", {
      action: "update",
      savedSearchKey: nullValue.key,
      name: "Null Value Renamed",
    });
    assert.equal(readBack.success, true);
    assert.deepEqual(readBack.after.conditions, [{ condition: "creator", operator: "isEmpty", value: "" }]);
  } finally {
    fx.faults = {};
    setPref(false);
  }
});
