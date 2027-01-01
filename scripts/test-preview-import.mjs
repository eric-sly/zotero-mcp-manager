// Synthetic tests for the read-only preview_import tool.
// All Zotero objects are in-memory fakes; no real library, database, network
// or file is touched. Run with node --test scripts/test-preview-import.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const prefs = new Map();
const logs = [];
globalThis.ztoolkit = {
  log: (...args) => logs.push(args.map(String).join(" ")),
  logError: (...args) => logs.push(args.map(String).join(" ")),
  debug: () => {},
};

const TYPE_NAMES = {
  1: "journalArticle",
  2: "book",
  3: "bookSection",
  4: "conferencePaper",
  5: "thesis",
  6: "report",
  7: "attachment",
  8: "note",
  9: "annotation",
};
const TYPE_IDS = Object.fromEntries(
  Object.entries(TYPE_NAMES).map(([id, name]) => [name, Number(id)]),
);
const FIELD_NAMES = {
  1: "title",
  2: "publicationTitle",
  3: "bookTitle",
  4: "proceedingsTitle",
  5: "abstractNote",
  6: "DOI",
  7: "ISBN",
  8: "ISSN",
  9: "PMID",
  10: "url",
  11: "date",
  12: "language",
  13: "volume",
  14: "issue",
  15: "pages",
  16: "publisher",
  17: "university",
  18: "edition",
  19: "place",
  20: "journalAbbreviation",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_FIELDS = {
  1: [1, 2, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 20],
  2: [1, 5, 7, 10, 11, 12, 16, 18, 19],
  3: [1, 3, 4, 5, 7, 10, 11, 12, 15, 16, 18, 19],
  4: [1, 4, 5, 6, 10, 11, 12, 15, 16],
  5: [1, 5, 10, 11, 12, 17],
  6: [1, 5, 10, 11, 12, 16],
  7: [1],
  8: [],
  9: [],
};
const BASE_OF_TYPE_FIELD = { 3: 2, 4: 2 };
const CREATOR_NAMES = {
  1: "author",
  2: "editor",
  3: "translator",
  4: "bookAuthor",
  5: "contributor",
  6: "seriesEditor",
};
const CREATOR_IDS = Object.fromEntries(
  Object.entries(CREATOR_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_CREATORS = {
  1: [1, 2],
  2: [1, 2, 3],
  3: [1, 2, 4],
  4: [1, 2],
  5: [1],
  6: [1, 2],
  7: [],
  8: [],
  9: [],
};

// Additional native item types with type-specific base-mapped title/date
// fields, mirroring Zotero's baseFieldMappings registry shape.
const SPECIAL_TYPE_SPECS = [
  { id: 41, name: "case", titleField: "caseName", dateField: "dateDecided" },
  { id: 42, name: "statute", titleField: "nameOfAct", dateField: "dateEnacted" },
  { id: 43, name: "email", titleField: "subject", dateField: null },
  { id: 44, name: "patent", titleField: "title", dateField: "issueDate" },
];
let nextSyntheticFieldID = 21;
for (const spec of SPECIAL_TYPE_SPECS) {
  TYPE_NAMES[spec.id] = spec.name;
  TYPE_IDS[spec.name] = spec.id;
  TYPE_FIELDS[spec.id] = [];
  TYPE_CREATORS[spec.id] = [1, 2];
  for (const [field, baseID] of [[spec.titleField, 1], [spec.dateField, 11]]) {
    if (!field) continue;
    if (!FIELD_IDS[field]) {
      const id = nextSyntheticFieldID++;
      FIELD_IDS[field] = id;
      FIELD_NAMES[id] = field;
      BASE_OF_TYPE_FIELD[id] = baseID;
    }
    TYPE_FIELDS[spec.id].push(FIELD_IDS[field]);
  }
}

const state = {
  items: new Map(),
  collections: new Map(),
  hooks: {},
  counters: {
    writeCalls: 0,
    networkCalls: 0,
    dbCalls: 0,
    searchCalls: 0,
    itemLoadCalls: 0,
    collectionLookups: 0,
    libraryLookups: 0,
    itemConstructCalls: 0,
    fileCalls: 0,
  },
  nextId: 1,
};
const authoredFields = [];

function resetState() {
  state.items.clear();
  state.collections.clear();
  state.hooks = {};
  for (const key of Object.keys(state.counters)) state.counters[key] = 0;
  state.nextId = 1;
  logs.length = 0;
  authoredFields.length = 0;
  setPref(false);
}
function setPref(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}

function trap(name) {
  return (...args) => {
    state.counters.writeCalls++;
    throw new Error("write trap reached: " + name);
  };
}

function registerItem(options = {}) {
  const item = {
    id: state.nextId++,
    key: options.key,
    libraryID: options.libraryID ?? 1,
    itemTypeID: options.itemTypeID ?? TYPE_IDS.journalArticle,
    deleted: options.deleted ?? false,
    fields: { ...(options.fields || {}) },
    creators: (options.creators || []).map((c) => ({ ...c })),
    reads: [],
  };
  item.getField = (name, unformatted, includeBaseMapped) => {
    let requested = name;
    if (includeBaseMapped) {
      const baseId = FIELD_IDS[name];
      if (baseId) {
        const typeFields = TYPE_FIELDS[item.itemTypeID] || [];
        let mappedId = null;
        for (const fieldId of typeFields) {
          if (BASE_OF_TYPE_FIELD[fieldId] === baseId) {
            mappedId = fieldId;
            break;
          }
        }
        if (mappedId === null && typeFields.includes(baseId)) mappedId = baseId;
        if (mappedId !== null) requested = FIELD_NAMES[mappedId];
      }
    }
    item.reads.push(requested);
    authoredFields.push([item.key, requested]);
    if (state.hooks.fieldError && state.hooks.fieldError(item, requested)) {
      throw new Error("SECRET_FIELD_READ_TOKEN_9f3a");
    }
    if (typeof item.fields[requested] === "string") return item.fields[requested];
    if (item.fields[requested] === undefined || item.fields[requested] === null) return "";
    if (state.hooks.fieldTypeError && state.hooks.fieldTypeError(item, requested)) {
      return item.fields[requested];
    }
    return item.fields[requested];
  };
  item.getCreators = () => {
    item.reads.push("__creators");
    if (state.hooks.creatorsError && state.hooks.creatorsError(item)) {
      throw new Error("SECRET_CREATOR_READ_TOKEN_2b7c");
    }
    return item.creators.map((c) => ({ ...c }));
  };
  item.isRegularItem = () => ![7, 8, 9].includes(item.itemTypeID);
  for (const method of [
    "setField",
    "setCreators",
    "setType",
    "save",
    "saveTx",
    "erase",
    "eraseTx",
    "reload",
    "addRelatedItem",
    "removeRelatedItem",
    "addTag",
    "removeTag",
    "addToCollection",
    "removeFromCollection",
    "setCollections",
  ]) {
    item[method] = trap(method);
  }
  state.items.set(item.id, item);
  return item;
}

function registerCollection(options = {}) {
  const collection = {
    id: state.nextId++,
    key: options.key,
    libraryID: options.libraryID ?? 1,
    deleted: options.deleted ?? false,
  };
  state.collections.set(collection.libraryID + ":" + collection.key, collection);
  return collection;
}

const LIBRARIES = {
  1: { libraryID: 1, libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, libraryType: "group", editable: false, filesEditable: false },
  3: { libraryID: 3, libraryType: "group", editable: undefined, filesEditable: undefined },
  4: { libraryID: 4, libraryType: "group", editable: true, filesEditable: true },
  5: { libraryID: 5, libraryType: "group", editable: true, filesEditable: true, deleted: true },
  6: { libraryID: 6, libraryType: "feed", editable: true, filesEditable: true },
};

function parseFakeDate(str) {
  const s = String(str).trim();
  let m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(s);
  if (m) return { year: m[1], month: m[2] || "", day: m[3] || "" };
  m = /^([A-Za-z]+)\s+(\d{4})$/.exec(s);
  if (m) {
    const months = {
      january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
      july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    };
    const month = months[m[1].toLowerCase()];
    if (month) return { year: m[2], month: String(month), day: "" };
  }
  return { year: "", month: "", day: "" };
}

class FakeSearch {
  constructor() {
    this.libraryID = null;
    this.conditions = [];
  }
  addCondition(name, operator, value) {
    this.conditions.push([name, operator, value]);
  }
  async search() {
    state.counters.searchCalls++;
    if (state.hooks.searchThrow) throw new Error("SECRET_SEARCH_TOKEN_77aa");
    if (state.hooks.searchInvalid) return { invalid: true };
    const includeDeleted = this.conditions.some(
      (c) => c[0] === "includeDeleted" && c[1] === "true",
    );
    const excluded = new Set(
      this.conditions
        .filter((c) => c[0] === "itemType" && c[1] === "isNot")
        .map((c) => c[2]),
    );
    return [...state.items.values()]
      .filter((item) => item.libraryID === this.libraryID)
      .filter((item) => !excluded.has(TYPE_NAMES[item.itemTypeID]))
      .filter((item) => includeDeleted || !item.deleted)
      .map((item) => item.id);
  }
}

function installZotero() {
  globalThis.Zotero = {
    debug() {},
    log() {},
    logError() {},
    Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
    Libraries: {
      userLibraryID: 1,
      get: (id) => {
        state.counters.libraryLookups++;
        if (state.hooks.libraryGetThrow) throw new Error("SECRET_LIBRARY_TOKEN_a1b2");
        return LIBRARIES[id] || false;
      },
      getAll: () => Object.values(LIBRARIES),
    },
    Items: {
      getAsync: async (ids) => {
        state.counters.itemLoadCalls++;
        if (state.hooks.itemsGetThrow) throw new Error("SECRET_ITEMS_TOKEN_5c6d");
        if (!Array.isArray(ids)) {
          const item = state.items.get(ids);
          if (!item) return false;
          if (state.hooks.itemsGetOmitIds?.has(ids)) return false;
          return item;
        }
        const out = [];
        for (const id of ids) {
          if (state.hooks.itemsGetOmitIds?.has(id)) continue;
          const item = state.items.get(id);
          if (item) out.push(item);
        }
        if (state.hooks.returnMismatchedLibraryId === ids[0]) {
          out.push({
            ...out[0],
            id: out[0].id,
            libraryID: 999,
            key: out[0].key,
            getField: out[0].getField,
            getCreators: out[0].getCreators,
            isRegularItem: out[0].isRegularItem,
          });
        }
        if (state.hooks.itemsGetReturnNonArray) return { invalid: true };
        return out;
      },
      getAll: (...args) => {
        state.counters.writeCalls++;
        throw new Error("Items.getAll must not be used: " + args.length);
      },
    },
    Item: function () {
      state.counters.itemConstructCalls++;
      throw new Error("Item construction must not be used");
    },
    Collections: {
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        state.counters.collectionLookups++;
        if (state.hooks.collectionLookupThrow) {
          throw new Error("SECRET_COLLECTION_TOKEN_4e5f");
        }
        if (state.hooks.collectionIdentityMismatch) {
          return {
            id: 99,
            libraryID: libraryID + 1,
            key,
            deleted: false,
          };
        }
        return state.collections.get(libraryID + ":" + key) || false;
      },
    },
    Search: FakeSearch,
    ItemTypes: {
      getTypes: () => {
        if (state.hooks.itemTypesThrow) throw new Error("SECRET_TYPES_TOKEN_8e9f");
        return Object.entries(TYPE_NAMES).map(([id, name]) => ({
          id: Number(id),
          name,
        }));
      },
      getName: (id) => TYPE_NAMES[id] || "",
      getID: (name) => TYPE_IDS[name] || false,
    },
    ItemFields: {
      getID: (name) => FIELD_IDS[name] || false,
      getName: (id) => FIELD_NAMES[id] || false,
      isValidForType: (fieldID, typeID) => (TYPE_FIELDS[typeID] || []).includes(fieldID),
      getFieldIDFromTypeAndBase: (typeID, baseFieldID) => {
        for (const fieldID of TYPE_FIELDS[typeID] || []) {
          if (BASE_OF_TYPE_FIELD[fieldID] === baseFieldID) return fieldID;
        }
        return false;
      },
      getBaseIDFromTypeAndField: (typeID, fieldID) =>
        (TYPE_FIELDS[typeID] || []).includes(fieldID)
          ? BASE_OF_TYPE_FIELD[fieldID] || false
          : false,
      isMultiline: (fieldID) => fieldID === 5,
      isDate: (fieldID) => fieldID === 11,
    },
    CreatorTypes: {
      getID: (name) => CREATOR_IDS[name] || false,
      getName: (id) => CREATOR_NAMES[id] || false,
      getTypesForItemType: (typeID) =>
        (TYPE_CREATORS[typeID] || []).map((id) => ({
          id,
          name: CREATOR_NAMES[id],
        })),
      itemTypeHasCreators: (typeID) => (TYPE_CREATORS[typeID] || []).length > 0,
    },
    Date: {
      strToMultipart: (str) => {
        if (!str) return "";
        const p = parseFakeDate(str);
        const year = p.year ? p.year.padStart(4, "0") : "0000";
        const month = p.month ? p.month.padStart(2, "0") : "00";
        const day = p.day ? p.day.padStart(2, "0") : "00";
        return year + "-" + month + "-" + day + " " + str;
      },
      multipartToStr: (multi) => (typeof multi === "string" && multi.length > 11 ? multi.slice(11) : ""),
    },
    DB: {
      queryAsync: () => {
        state.counters.dbCalls++;
        throw new Error("direct DB query trap");
      },
      executeTransaction: () => {
        state.counters.dbCalls++;
        throw new Error("direct DB transaction trap");
      },
      valueQueryAsync: () => {
        state.counters.dbCalls++;
        throw new Error("direct DB value trap");
      },
    },
    HTTP: {
      request: () => {
        state.counters.networkCalls++;
        throw new Error("network trap");
      },
    },
    File: {
      putContentsAsync: trap("File.putContentsAsync"),
      getContentsAsync: () => {
        state.counters.fileCalls++;
        throw new Error("file read trap");
      },
    },
    Translate: function () {
      state.counters.fileCalls++;
      throw new Error("translator trap");
    },
    Attachments: {
      importFromFile: trap("Attachments.importFromFile"),
      linkFromFile: trap("Attachments.linkFromFile"),
    },
  };
  globalThis.fetch = async () => {
    state.counters.networkCalls++;
    throw new Error("fetch trap");
  };
  globalThis.XMLHttpRequest = function () {
    state.counters.networkCalls++;
    throw new Error("xhr trap");
  };
}
installZotero();

const { outputFiles } = await build({
  stdin: {
    contents:
      'export { StreamableMCPServer } from "./streamableMCPServer";\n' +
      'export { normalizeDoi, PREVIEW_IMPORT_VERSION, PREVIEW_IMPORT_MATCH_LIMIT } from "./previewImport";\n',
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
const { StreamableMCPServer, normalizeDoi } = mod;

let server;
async function getServer() {
  server ??= new StreamableMCPServer();
  return server;
}
const call = (srv, method, params) =>
  srv.processRequest({ jsonrpc: "2.0", id: 1, method, params });

async function preview(args) {
  const srv = await getServer();
  const res = await call(srv, "tools/call", { name: "preview_import", arguments: args });
  if (res.error) return { channel: "rpc", error: res.error };
  const text = res.result.content[0].text;
  return { channel: "ok", data: JSON.parse(text), raw: text };
}

function person(firstName, lastName, roleID = 1) {
  return { creatorTypeID: roleID, firstName, lastName, fieldMode: 0 };
}
function org(name, roleID = 1) {
  return { creatorTypeID: roleID, firstName: "", lastName: name, fieldMode: 1 };
}

function assertZeroSideEffects() {
  assert.equal(state.counters.writeCalls, 0, "zero write calls");
  assert.equal(state.counters.networkCalls, 0, "zero network calls");
  assert.equal(state.counters.dbCalls, 0, "zero direct DB calls");
  assert.equal(state.counters.itemConstructCalls, 0, "no temporary Item constructed");
  assert.equal(state.counters.fileCalls, 0, "zero file/translator calls");
}

function validRecord(overrides = {}) {
  return {
    libraryID: 1,
    itemType: "journalArticle",
    fields: {
      title: "A Synthetic Study of Offline Previews",
      date: "2024",
      DOI: "doi:10.1000/ABC.123",
      publicationTitle: "Journal of Synthetic Tests",
      volume: "0",
    },
    creators: [
      { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
      { creatorType: "author", name: "Synthetic Institute" },
    ],
    tags: ["synthetic-tag", "  synthetic-tag  "],
    collectionKeys: ["COLAAAA1"],
    ...overrides,
  };
}

function codes(list) {
  return (list || []).map((b) => (typeof b === "string" ? b : b.code));
}

test("setup sanity", () => {
  resetState();
  assert.ok(StreamableMCPServer);
});

test("normalizeDoi handles case, prefixes, whitespace, URL forms, trailing punctuation and errors", () => {
  const ok = (input, expected, changes) => {
    const r = normalizeDoi(input);
    assert.equal(r.ok, true, input);
    assert.equal(r.normalized, expected, input);
    if (changes) for (const c of changes) assert.ok(r.changes.includes(c), input + ":" + c);
  };
  ok("10.1000/ABC", "10.1000/abc", ["lowercased"]);
  ok("  doi:10.1000/AbC  ", "10.1000/abc", ["trimmed", "prefix_removed", "lowercased"]);
  ok("DOI: 10.1000/AbC", "10.1000/abc", ["prefix_removed", "lowercased"]);
  ok("https://doi.org/10.1000/AbC.", "10.1000/abc", ["prefix_removed", "trailing_punctuation_removed", "lowercased"]);
  ok("http://dx.doi.org/10.1000/AbC,", "10.1000/abc", ["prefix_removed", "trailing_punctuation_removed", "lowercased"]);
  ok("doi.org/10.1000/ABC", "10.1000/abc", ["prefix_removed", "lowercased"]);
  ok("10.1000/abc(1)", "10.1000/abc(1)");
  ok("10.1000/abc).", "10.1000/abc)");
  ok("10.1000/abc;", "10.1000/abc;");
  ok("10.1000/abc-2_A:B", "10.1000/abc-2_a:b");
  ok("https://doi.org/10.1000%2FAbC", "10.1000/abc");
  for (const bad of [
    "not-a-doi",
    "11.1000/abc",
    "10.123/abc",
    "10.1000/",
    "10.1000/abc def",
    "10.1000/abc\nnext",
    "https://example.com/10.1000/abc",
    "doi:",
    "",
    "10.1000/.",
    "10.1000/abc\u0000def",
  ]) {
    const r = normalizeDoi(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(typeof r.code, "string");
  }
});

test("normalizeDoi separates resolver query and fragment before single path decoding and rejects unsafe forms", () => {
  const ok = (input, expected) => {
    const r = normalizeDoi(input);
    assert.equal(r.ok, true, input + " -> " + JSON.stringify(r));
    assert.equal(r.normalized, expected, input);
    return r;
  };
  const withQuery = ok("https://doi.org/10.1000/Control?source=QUERY_SENTINEL_9f3a#frag", "10.1000/control");
  assert.equal(JSON.stringify(withQuery).includes("QUERY_SENTINEL"), false);
  ok("http://dx.doi.org/10.1000/Control#part", "10.1000/control");
  ok("doi.org/10.1000/Control?via=test", "10.1000/control");
  ok("https://doi.org/10.1000/Control%23part", "10.1000/control#part");
  ok("https://doi.org/10.1000/Control%3Fpart", "10.1000/control?part");
  ok("10.1000/Control#part", "10.1000/control#part");
  ok("10.1000/Control?part=1", "10.1000/control?part=1");
  ok("https://doi.org/10.1000/Control?encoded=%00", "10.1000/control");
  for (const bad of [
    "https://doi.org/10.1000/control%ZZ",
    "https://doi.org/10.1000/control%00",
    "https://doi.org/10.1000/control%20x",
    "https://doi.org/10.1000/control%0A",
    "doi.org/10.1000/control%ZZ",
    "https://example.org/10.1000/control",
    "https://doi.org.evil.example/10.1000/control",
  ]) {
    const r = normalizeDoi(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(typeof r.code, "string");
  }
});

test("DOI resolver query, fragment and stored variants exact-match without leaking query content", async () => {
  resetState();
  registerItem({
    key: "STOREQ01",
    fields: { title: "Unrelated One", DOI: "https://doi.org/10.1000/ControlX?via=stored#frag" },
  });
  registerItem({
    key: "STOREQ02",
    fields: { title: "Unrelated Two", DOI: "https://doi.org/10.1000/controlx" },
  });
  registerItem({
    key: "STOREB01",
    fields: { title: "Unrelated Three", DOI: "10.1000/controlx#part" },
  });
  const cases = [
    ["https://doi.org/10.1000/ControlX?source=QUERY_SENTINEL&x=%00", ["STOREQ01", "STOREQ02"]],
    ["https://doi.org/10.1000/ControlX#part", ["STOREQ01", "STOREQ02"]],
    ["10.1000/ControlX", ["STOREQ01", "STOREQ02"]],
    ["10.1000/ControlX#part", ["STOREB01"]],
  ];
  for (const [input, expectedKeys] of cases) {
    const r = await preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "Different Request Title", DOI: input },
    });
    assert.equal(r.channel, "ok");
    assert.equal(r.data.record.valid, true, JSON.stringify(r.data.blockers));
    assert.equal(r.data.dedupe.complete, true, input);
    assert.equal(r.data.dedupe.status, "complete", input);
    assert.deepEqual(
      r.data.dedupe.exact.active.items.map((x) => x.key).sort(),
      expectedKeys,
      input,
    );
    assert.equal(JSON.stringify(r.data).includes("QUERY_SENTINEL"), false);
    assert.equal(logs.join("\n").includes("QUERY_SENTINEL"), false);
  }
  const storedChoice = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Different Request Title", DOI: "10.1000/ControlX" },
  });
  assert.equal(
    storedChoice.data.dedupe.exact.active.items.some((x) => x.key === "STOREQ01"),
    true,
  );
  const sentinel = "QUERY_SENTINEL_7d2e";
  for (const bad of [
    "https://doi.org/10.1000/control%ZZ?q=" + sentinel,
    "https://doi.org/10.1000/control%00?q=" + sentinel,
    "https://example.org/10.1000/control?q=" + sentinel,
  ]) {
    const r = await preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "Sentinel Error Check", DOI: bad },
    });
    assert.equal(r.channel, "ok");
    assert.equal(r.data.record.valid, false);
    assert.ok(codes(r.data.blockers).includes("invalid_identifier"));
    assert.equal(JSON.stringify(r.data).includes(sentinel), false);
    assert.equal(logs.join("\n").includes(sentinel), false);
  }
  assertZeroSideEffects();
});

test("type-specific title and date fields resolve base and canonical names and reject alias conflicts", async () => {
  for (const spec of SPECIAL_TYPE_SPECS) {
    for (const mode of ["canonical", "base"]) {
      resetState();
      const fields =
        mode === "canonical"
          ? {
              [spec.titleField]: "Mapped Title",
              ...(spec.dateField ? { [spec.dateField]: "2024-02-29" } : {}),
            }
          : { title: "Mapped Title", ...(spec.dateField ? { date: "2024-02-29" } : {}) };
      const r = await preview({ libraryID: 1, itemType: spec.name, fields });
      assert.equal(r.channel, "ok");
      assert.equal(
        r.data.record.valid,
        true,
        JSON.stringify({ type: spec.name, mode, blockers: r.data.blockers }),
      );
      assert.equal(r.data.record.fields[spec.titleField], "Mapped Title");
      if (spec.titleField !== "title") {
        assert.equal(
          Object.prototype.hasOwnProperty.call(r.data.record.fields, "title"),
          false,
          spec.name + " keeps actual writable field name",
        );
      }
      if (spec.dateField) {
        assert.equal(r.data.record.fields[spec.dateField], "2024-02-29");
        assert.equal(r.data.missing.optional.includes("date"), false);
      }
      if (mode === "base" && spec.titleField !== "title") {
        assert.ok(
          r.data.record.differences.some(
            (x) =>
              x.path === "fields." + spec.titleField &&
              x.change === "canonical_field_name",
          ),
          spec.name,
        );
      }
    }
    if (spec.titleField !== "title") {
      resetState();
      const conflict = await preview({
        libraryID: 1,
        itemType: spec.name,
        fields: { [spec.titleField]: "Canonical", title: "Alias" },
      });
      assert.equal(conflict.data.record.valid, false, spec.name + " title alias");
      assert.ok(
        codes(conflict.data.blockers).includes("field_alias_conflict"),
        spec.name + " title alias blocker",
      );
    }
    if (spec.dateField && spec.dateField !== "date") {
      resetState();
      const conflict = await preview({
        libraryID: 1,
        itemType: spec.name,
        fields: { [spec.titleField]: "T", date: "2024", [spec.dateField]: "2024" },
      });
      assert.equal(conflict.data.record.valid, false, spec.name + " date alias");
      assert.ok(
        codes(conflict.data.blockers).includes("field_alias_conflict"),
        spec.name + " date alias blocker",
      );
    }
    resetState();
    const missing = await preview({
      libraryID: 1,
      itemType: spec.name,
      fields: spec.dateField ? { [spec.dateField]: "2024" } : {},
    });
    assert.equal(missing.data.record.valid, false, spec.name + " missing title");
    assert.ok(missing.data.missing.required.includes("title"));
    assert.ok(codes(missing.data.blockers).includes("missing_required_field"));
    if (spec.dateField) {
      resetState();
      const badDate = await preview({
        libraryID: 1,
        itemType: spec.name,
        fields: { [spec.titleField]: "T", [spec.dateField]: "2023-02-29" },
      });
      assert.equal(badDate.data.record.valid, false, spec.name + " invalid mapped date");
      assert.ok(codes(badDate.data.blockers).includes("invalid_date"));
    }
  }
  assertZeroSideEffects();
});

test("library candidates with type-specific title and date fields are read through native base mapping", async () => {
  for (const spec of SPECIAL_TYPE_SPECS) {
    resetState();
    registerItem({
      key: "MAPPED01",
      itemTypeID: TYPE_IDS[spec.name],
      fields: {
        [spec.titleField]: "Mapped Candidate Title",
        ...(spec.dateField ? { [spec.dateField]: "2024" } : {}),
      },
    });
    const r = await preview({
      libraryID: 1,
      itemType: spec.name,
      fields: {
        title: "Mapped Candidate Title",
        ...(spec.dateField ? { date: "2024" } : {}),
      },
    });
    assert.equal(r.data.record.valid, true, spec.name);
    assert.equal(r.data.dedupe.complete, true, spec.name);
    assert.equal(r.data.dedupe.weak.active.totalCount, 1, spec.name);
    const entry = r.data.dedupe.weak.active.items[0];
    assert.equal(entry.key, "MAPPED01");
    if (spec.dateField) {
      assert.equal(entry.signals.year, "match", spec.name);
      assert.ok(entry.basis.includes("year_match"), spec.name);
    } else {
      assert.equal(entry.signals.year, "both_missing", spec.name);
    }
  }
  assertZeroSideEffects();
});

test("calendar date validation rejects impossible Gregorian dates and silent native normalization while preserving valid forms", async () => {
  const cases = [
    ["2023-02-29", false],
    ["2024-02-29", true],
    ["1900-02-29", false],
    ["2000-02-29", true],
    ["2100-02-29", false],
    ["2400-02-29", true],
    ["2024-04-31", false],
    ["2024-04-30", true],
    ["2024-06-31", false],
    ["2024-09-31", false],
    ["2024-11-31", false],
    ["2023-02-28", true],
    ["2024-13-01", false],
    ["2024-02-40", false],
    ["2024-01-31", true],
  ];
  for (const [value, valid] of cases) {
    resetState();
    const r = await preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "T", date: value },
    });
    assert.equal(
      r.data.record.valid,
      valid,
      value + " " + JSON.stringify(codes(r.data.blockers)),
    );
    if (!valid) assert.ok(codes(r.data.blockers).includes("invalid_date"), value);
  }
  for (const value of ["2024", "2024-02", "May 2024"]) {
    resetState();
    const r = await preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "T", date: value },
    });
    assert.equal(r.data.record.valid, true, value);
    assert.equal(r.data.record.fields.date, value);
    assert.ok(r.data.warnings.includes("partial_date"), value);
  }
  const savedDate = globalThis.Zotero.Date;
  const originalStrToMultipart = savedDate.strToMultipart;
  const normalized = [];
  try {
    globalThis.Zotero.Date = {
      ...savedDate,
      strToMultipart: (str) =>
        str === "2023-02-29"
          ? "2023-03-01 2023-03-01"
          : str === "2024-04-31"
            ? "2024-05-01 2024-05-01"
            : originalStrToMultipart(str),
    };
    for (const value of ["2023-02-29", "2024-04-31"]) {
      normalized.push([
        value,
        await preview({
          libraryID: 1,
          itemType: "journalArticle",
          fields: { title: "T", date: value },
        }),
      ]);
    }
  } finally {
    globalThis.Zotero.Date = savedDate;
  }
  for (const [value, r] of normalized) {
    assert.equal(r.data.record.valid, false, value + " normalized by native parser");
    assert.ok(codes(r.data.blockers).includes("invalid_date"), value);
  }
  for (const spec of SPECIAL_TYPE_SPECS.filter((x) => x.dateField)) {
    for (const [value, valid] of [
      ["2023-02-29", false],
      ["2024-04-31", false],
      ["2024-02-29", true],
      ["2000-02-29", true],
    ]) {
      resetState();
      const r = await preview({
        libraryID: 1,
        itemType: spec.name,
        fields: { [spec.titleField]: "T", [spec.dateField]: value },
      });
      assert.equal(r.data.record.valid, valid, spec.name + " " + value);
    }
  }
  assertZeroSideEffects();
});

test("dedupe distinguishes normal empty candidate fields from abnormal null/undefined values", async () => {
  for (const abnormal of [null, undefined]) {
    resetState();
    const item = registerItem({
      key: "BADVAL01",
      fields: { title: "Abnormal Field Title", DOI: "10.9100/x" },
    });
    const original = item.getField;
    item.getField = (name, ...rest) =>
      name === "DOI" ? abnormal : original(name, ...rest);
    const r = await preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "Abnormal Field Title", DOI: "10.9100/x" },
    });
    assert.equal(r.data.dedupe.complete, false, String(abnormal));
    assert.equal(r.data.dedupe.status, "incomplete");
    assert.ok(r.data.dedupe.incompleteReasons.includes("candidate_field_unreadable"));
    assert.equal(r.data.dedupe.exact.active.totalCount, 0);
    assert.equal(r.data.dedupe.risk.level, "unknown");
    assert.ok(r.data.warnings.includes("dedupe_incomplete"));
  }
  resetState();
  registerItem({
    key: "EMPTYDOI1",
    fields: { title: "Normal Empty Title", DOI: "" },
  });
  const normal = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Normal Empty Title", DOI: "10.9100/x" },
  });
  assert.equal(normal.data.dedupe.complete, true);
  assert.equal(
    normal.data.dedupe.incompleteReasons.includes("candidate_field_unreadable"),
    false,
  );
  assert.equal(normal.data.dedupe.weak.active.totalCount, 1);
  assertZeroSideEffects();
});

test("dedupe marks unverifiable creator roles incomplete instead of silently using the first editor", async () => {
  const request = (creators = []) =>
    preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "Weak Role Title" },
      creators,
    });
  resetState();
  registerItem({
    key: "ROLE001",
    fields: { title: "Weak Role Title" },
    creators: [person("B", "Editor", 2), person("A", "Person", 1)],
  });
  const savedGetName = globalThis.Zotero.CreatorTypes.getName;
  let thrown;
  try {
    globalThis.Zotero.CreatorTypes.getName = () => {
      throw new Error("SECRET_ROLE_TOKEN_3c1d");
    };
    thrown = await request([{ creatorType: "author", firstName: "A", lastName: "Person" }]);
  } finally {
    globalThis.Zotero.CreatorTypes.getName = savedGetName;
  }
  assert.equal(thrown.data.dedupe.complete, false);
  assert.equal(thrown.data.dedupe.status, "incomplete");
  assert.ok(thrown.data.dedupe.incompleteReasons.includes("candidate_creator_roles_unavailable"));
  assert.equal(thrown.data.dedupe.weak.active.totalCount, 1);
  assert.equal(
    thrown.data.dedupe.weak.active.items[0].signals.firstAuthor,
    "candidate_unreadable",
  );
  assert.equal(thrown.data.dedupe.risk.level, "unknown");
  assert.equal(JSON.stringify(thrown.data).includes("SECRET_ROLE_TOKEN"), false);
  assert.equal(logs.join("\n").includes("SECRET_ROLE_TOKEN"), false);

  for (const value of [undefined, null, 42, { role: "author" }, ""]) {
    resetState();
    registerItem({
      key: "ROLE002",
      fields: { title: "Weak Role Title" },
      creators: [person("A", "Person", 1)],
    });
    try {
      globalThis.Zotero.CreatorTypes.getName = () => value;
      const r = await request([{ creatorType: "author", firstName: "A", lastName: "Person" }]);
      assert.equal(r.data.dedupe.complete, false, JSON.stringify(value));
      assert.equal(r.data.dedupe.status, "incomplete");
      assert.ok(r.data.dedupe.incompleteReasons.includes("candidate_creator_role_unverifiable"));
      assert.equal(
        r.data.dedupe.weak.active.items[0].signals.firstAuthor,
        "candidate_unreadable",
      );
      assert.equal(r.data.dedupe.risk.level, "unknown");
    } finally {
      globalThis.Zotero.CreatorTypes.getName = savedGetName;
    }
  }

  resetState();
  registerItem({
    key: "ROLE003",
    fields: { title: "Weak Role Title" },
    creators: [person("A", "Person", 1)],
  });
  let missing;
  try {
    globalThis.Zotero.CreatorTypes.getName = undefined;
    missing = await request([]);
  } finally {
    globalThis.Zotero.CreatorTypes.getName = savedGetName;
  }
  assert.equal(missing.data.dedupe.complete, false);
  assert.ok(missing.data.dedupe.incompleteReasons.includes("candidate_creator_roles_unavailable"));

  const run = async (key, creators, requestCreators) => {
    resetState();
    registerItem({ key, fields: { title: "Weak Role Title" }, creators });
    return request(requestCreators);
  };
  const noAuthors = await run(
    "ROLE004",
    [],
    [{ creatorType: "author", firstName: "A", lastName: "Person" }],
  );
  assert.equal(noAuthors.data.dedupe.complete, true);
  assert.equal(
    noAuthors.data.dedupe.weak.active.items[0].signals.firstAuthor,
    "candidate_missing",
  );

  const onlyEditor = await run(
    "ROLE005",
    [person("B", "Editor", 2)],
    [{ creatorType: "author", firstName: "A", lastName: "Person" }],
  );
  assert.equal(onlyEditor.data.dedupe.complete, true);
  assert.equal(
    onlyEditor.data.dedupe.weak.active.items[0].signals.firstAuthor,
    "mismatch",
  );
  assert.ok(
    onlyEditor.data.dedupe.weak.active.items[0].conflicts.includes(
      "first_author_mismatch",
    ),
  );

  const editorThenAuthor = await run(
    "ROLE006",
    [person("B", "Editor", 2), person("A", "Person", 1)],
    [{ creatorType: "author", firstName: "A", lastName: "Person" }],
  );
  assert.equal(editorThenAuthor.data.dedupe.complete, true);
  assert.equal(
    editorThenAuthor.data.dedupe.weak.active.items[0].signals.firstAuthor,
    "match",
  );
  assert.ok(editorThenAuthor.data.dedupe.weak.active.items[0].basis.includes("first_author_match"));

  const orgAuthor = await run(
    "ROLE007",
    [org("Synthetic Institute", 1)],
    [{ creatorType: "author", name: "Synthetic Institute" }],
  );
  assert.equal(orgAuthor.data.dedupe.complete, true);
  assert.equal(
    orgAuthor.data.dedupe.weak.active.items[0].signals.firstAuthor,
    "match",
  );
  assertZeroSideEffects();
});

test("tools/list exposes preview_import as read-only with strict schema and no approval/execution parameters", async () => {
  resetState();
  setPref(false);
  const srv = await getServer();
  const { result } = await call(srv, "tools/list");
  const tool = result.tools.find((t) => t.name === "preview_import");
  assert.ok(tool, "preview_import listed while writes disabled");
  assert.equal(tool.inputSchema.type, "object");
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [
    "collectionKeys",
    "creators",
    "fields",
    "itemType",
    "libraryID",
    "tags",
  ]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.required, ["itemType"]);
  assert.match(tool.description, /read-only/i);
  assert.match(tool.description, /executed:false|executed.*false/i);
  assert.match(tool.description, /never.*(create|save|fetch|network)/i);
  for (const name of [
    "create_collection",
    "update_collection",
    "delete_collection",
    "add_items_to_collection",
    "remove_items_from_collection",
    "write_note",
    "write_tag",
    "write_metadata",
    "write_item",
    "write_saved_search",
    "write_library_tag",
    "note_write",
    "note_write_batch",
    "annotate_pdf",
    "reader_open",
    "library_delete",
  ]) {
    assert.equal(result.tools.some((t) => t.name === name), false, name);
  }
});

test("valid manual journal article previews with normalization, differences, permissions and write-gate separation", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  const r = await preview(validRecord());
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  const d = r.data;
  assert.equal(d.previewImportVersion, mod.PREVIEW_IMPORT_VERSION);
  assert.equal(d.readOnly, true);
  assert.equal(d.executed, false);
  assert.equal(d.imported, false);
  assert.equal(d.executionAvailable, false);
  assert.equal(d.status, "preview_ready");
  assert.equal(d.record.valid, true);
  assert.equal(d.record.itemType, "journalArticle");
  assert.equal(d.record.itemTypeID, 1);
  assert.equal(d.record.fields.title, "A Synthetic Study of Offline Previews");
  assert.equal(d.record.fields.DOI, "10.1000/abc.123");
  assert.equal(d.record.fields.volume, "0");
  assert.equal(d.record.fields.date, "2024");
  assert.deepEqual(d.record.creators, [
    { creatorType: "author", kind: "person", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "author", kind: "organization", name: "Synthetic Institute" },
  ]);
  assert.deepEqual(d.record.tags, ["synthetic-tag"]);
  assert.deepEqual(d.record.collectionKeys, ["COLAAAA1"]);
  assert.deepEqual(d.missing, { required: [], optional: [] });
  assert.ok(d.record.differences.some((x) => x.path === "fields.DOI" && x.change === "prefix_removed"));
  assert.ok(d.record.differences.some((x) => x.path === "fields.DOI" && x.change === "lowercased"));
  assert.ok(d.record.differences.some((x) => x.path === "tags" && x.change === "duplicate_removed"));
  assert.ok(d.warnings.includes("write_gate_disabled"));
  assert.ok(d.warnings.includes("partial_date"));
  assert.ok(d.warnings.includes("duplicate_tags_removed"));
  assert.equal(d.target.libraryID, 1);
  assert.equal(d.target.libraryType, "user");
  assert.equal(d.target.exists, true);
  assert.equal(d.target.deleted, false);
  assert.equal(d.target.valid, true);
  assert.deepEqual(d.permissions, {
    editable: true,
    filesEditable: true,
    managerWriteEnabled: false,
    canEditItems: false,
    canEditFiles: false,
  });
  assert.equal(d.writeGate.enabled, false);
  assert.deepEqual(d.collections, [
    { key: "COLAAAA1", exists: true, deleted: false, status: "ok", valid: true },
  ]);
  assert.equal(d.dedupe.status, "complete");
  assert.equal(d.dedupe.complete, true);
  assert.equal(d.dedupe.scannedCount, 0);
  assert.deepEqual(d.blockers, []);
  assertZeroSideEffects();
});

test("omitted libraryID defaults to personal library, explicit invalid or unknown library never falls back", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  const omitted = await preview(
    (() => {
      const r = validRecord();
      delete r.libraryID;
      return r;
    })(),
  );
  assert.equal(omitted.channel, "ok");
  assert.equal(omitted.data.target.libraryID, 1);
  for (const bad of [
    { ...validRecord(), libraryID: "1" },
    { ...validRecord(), libraryID: 0 },
    { ...validRecord(), libraryID: -1 },
    { ...validRecord(), libraryID: 1.5 },
    { ...validRecord(), libraryID: 999 },
    { ...validRecord(), libraryRef: "user" },
  ]) {
    const r = await preview(bad);
    assert.equal(r.channel, "rpc", JSON.stringify(bad.libraryID ?? bad.libraryRef));
    assert.equal(r.error.code, -32603);
    assert.match(r.error.message, /preview_import rejected \(/);
  }
  assert.equal(state.counters.libraryLookups, 2, "only omitted default and well-formed unknown 999 reached lookup");
  assertZeroSideEffects();
});

test("envelope rejection: batch arrays, unknown properties, dangerous execution/approval/path/script keys and numeric type strings", async () => {
  resetState();
  const badInputs = [
    [],
    [{ itemType: "journalArticle" }],
    { ...validRecord(), execute: true },
    { ...validRecord(), issueWriteApproval: true },
    { ...validRecord(), approvalToken: "x".repeat(16) },
    { ...validRecord(), action: "create" },
    { ...validRecord(), path: "D:\\secret.txt" },
    { ...validRecord(), url: "https://example.com" },
    { ...validRecord(), script: "alert(1)" },
    { ...validRecord(), items: [{ itemType: "journalArticle" }] },
    { ...validRecord(), fields: [] },
    { ...validRecord(), creators: {} },
    { ...validRecord(), tags: "tag" },
    { ...validRecord(), collectionKeys: "COLAAAA1" },
    { ...validRecord(), itemType: undefined },
    { ...validRecord(), itemType: 1 },
    { ...validRecord(), itemType: "1" },
    { ...validRecord(), itemType: "Journal Article" },
    { ...validRecord(), itemType: "attachment" },
    { ...validRecord(), itemType: "note" },
    { ...validRecord(), itemType: "annotation" },
    { ...validRecord(), itemType: "notARealType" },
  ];
  for (const bad of badInputs) {
    const r = await preview(bad);
    assert.equal(r.channel, "rpc", JSON.stringify(bad).slice(0, 60));
    assert.equal(r.error.code, -32603);
    assert.match(r.error.message, /preview_import rejected \(/);
  }
  assert.equal(state.counters.libraryLookups, 0);
  assertZeroSideEffects();
});

test("library read-only, unknown permission, deleted and feed libraries are blocked with distinct reasons", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  const ro = await preview({ ...validRecord(), libraryID: 2 });
  assert.equal(ro.channel, "ok");
  assert.equal(ro.data.status, "blocked");
  assert.equal(ro.data.record.valid, true);
  assert.equal(ro.data.target.valid, false);
  assert.ok(codes(ro.data.blockers).includes("library_read_only"));
  assert.equal(ro.data.permissions.editable, false);
  const unknown = await preview({ ...validRecord(), libraryID: 3 });
  assert.ok(codes(unknown.data.blockers).includes("library_permission_unknown"));
  assert.equal(unknown.data.permissions.editable, null);
  const deleted = await preview({ ...validRecord(), libraryID: 5 });
  assert.ok(codes(deleted.data.blockers).includes("library_deleted"));
  const feed = await preview({ ...validRecord(), libraryID: 6 });
  assert.ok(codes(feed.data.blockers).includes("library_type_unsupported"));
  assertZeroSideEffects();
});

test("write gate enabled is reported separately from data validity but never authorizes an import", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  setPref(true);
  const r = await preview(validRecord());
  assert.equal(r.channel, "ok");
  assert.equal(r.data.executed, false);
  assert.equal(r.data.executionAvailable, false);
  assert.equal(r.data.imported, false);
  assert.equal(r.data.writeGate.enabled, true);
  assert.equal(r.data.permissions.managerWriteEnabled, true);
  assert.equal(r.data.permissions.canEditItems, true);
  assert.equal(r.data.warnings.includes("write_gate_disabled"), false);
  assertZeroSideEffects();
});

test("fields validation covers minimum record, unknown/system/inapplicable fields, alias conflicts, null/empty/whitespace and string zero", async () => {
  resetState();
  const missing = await preview({ libraryID: 1, itemType: "journalArticle", fields: {} });
  assert.equal(missing.channel, "ok");
  assert.equal(missing.data.status, "blocked");
  assert.equal(missing.data.record.valid, false);
  assert.ok(codes(missing.data.blockers).includes("missing_required_field"));
  assert.deepEqual(missing.data.missing.required, ["title"]);

  const nullTitle = await preview({ libraryID: 1, itemType: "journalArticle", fields: { title: null } });
  assert.ok(codes(nullTitle.data.blockers).includes("missing_required_field"));
  assert.deepEqual(nullTitle.data.missing.required, ["title"]);

  const emptyTitle = await preview({ libraryID: 1, itemType: "journalArticle", fields: { title: "" } });
  assert.ok(codes(emptyTitle.data.blockers).includes("missing_required_field"));

  const whitespaceTitle = await preview({ libraryID: 1, itemType: "journalArticle", fields: { title: "   " } });
  assert.ok(codes(whitespaceTitle.data.blockers).includes("invalid_field_value"));
  assert.deepEqual(whitespaceTitle.data.missing.required, [], "whitespace-only is illegal, not missing");

  const unknown = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Valid title", notAField: "x" },
  });
  assert.ok(codes(unknown.data.blockers).includes("unknown_field"));

  const blocked = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Valid title", key: "ABCD1234", itemID: 1, dateAdded: "2024" },
  });
  assert.ok(codes(blocked.data.blockers).includes("system_field"));

  const inapplicable = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Valid title", ISBN: "9780306406157" },
  });
  assert.ok(codes(inapplicable.data.blockers).includes("field_not_valid_for_type"));

  const alias = await preview({
    libraryID: 1,
    itemType: "bookSection",
    fields: { title: "Chapter", bookTitle: "Book A", proceedingsTitle: "Proc B" },
  });
  assert.ok(codes(alias.data.blockers).includes("field_alias_conflict"));
  const aliasCanonical = await preview({
    libraryID: 1,
    itemType: "bookSection",
    fields: { title: "Chapter", publicationTitle: "Book Alias", bookTitle: "Book Canonical" },
  });
  assert.ok(codes(aliasCanonical.data.blockers).includes("field_alias_conflict"));

  const nonString = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Valid", volume: 0, issue: ["1"] },
  });
  const blockers = codes(nonString.data.blockers);
  assert.ok(blockers.includes("invalid_field_value"));
  assert.equal(nonString.data.record.fields.volume, undefined, "numeric 0 is not string 0");

  const zeroStrings = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "0", volume: "0", issue: "0", pages: "0" },
  });
  assert.equal(zeroStrings.channel, "ok");
  assert.equal(zeroStrings.data.record.valid, true);
  assert.equal(zeroStrings.data.record.fields.title, "0");
  assert.equal(zeroStrings.data.record.fields.volume, "0");
  assert.equal(zeroStrings.data.record.fields.issue, "0");
  assert.equal(zeroStrings.data.record.fields.pages, "0");

  const canonical = await preview({
    libraryID: 1,
    itemType: "conferencePaper",
    fields: { title: "Conference paper", publicationTitle: "Proceedings of Tests" },
  });
  assert.equal(canonical.channel, "ok");
  assert.equal(canonical.data.record.valid, true);
  assert.equal(canonical.data.record.fields.proceedingsTitle, "Proceedings of Tests");
  assert.equal(canonical.data.record.fields.publicationTitle, undefined);
  assert.ok(
    canonical.data.record.differences.some(
      (x) => x.path === "fields.proceedingsTitle" && x.change === "canonical_field_name",
    ),
  );
  assertZeroSideEffects();
});

test("date, abstract, language, identifiers and URL validation and normalization", async () => {
  resetState();
  const good = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: {
      title: "  e\u0301tude  ",
      abstractNote: "Line one\r\nLine two\r\n",
      date: "May 2024",
      language: "en-US",
      DOI: " https://doi.org/10.1000/AbC. ",
      ISSN: "1234-567X",
      PMID: "12345678",
      url: " https://example.org/paper.pdf ",
      journalAbbreviation: "J Synthetic",
    },
  });
  assert.equal(good.channel, "ok");
  const d = good.data;
  assert.equal(d.record.valid, true, JSON.stringify(d.blockers));
  assert.equal(d.record.fields.title, "\u00e9tude");
  assert.equal(d.record.fields.abstractNote, "Line one\nLine two");
  assert.equal(d.record.fields.date, "May 2024");
  assert.equal(d.record.fields.DOI, "10.1000/abc");
  assert.equal(d.record.fields.url, "https://example.org/paper.pdf");
  assert.equal(d.record.fields.ISSN, "1234-567X");
  assert.equal(d.record.fields.PMID, "12345678");
  assert.ok(d.record.differences.some((x) => x.path === "fields.title" && x.change === "trimmed"));
  assert.ok(d.record.differences.some((x) => x.path === "fields.title" && x.change === "unicode_normalized"));
  assert.ok(d.record.differences.some((x) => x.path === "fields.abstractNote" && x.change === "linebreak_normalized"));
  assert.ok(d.record.differences.some((x) => x.path === "fields.DOI" && x.change === "prefix_removed"));
  assert.ok(d.record.differences.some((x) => x.path === "fields.DOI" && x.change === "trailing_punctuation_removed"));
  assert.ok(d.record.fields.abstractNote.includes("\n"));

  const invalidCases = [
    [{ title: "T", date: "not a date" }, "invalid_date"],
    [{ title: "T", date: "2024-13-01" }, "invalid_date"],
    [{ title: "T", date: "2024-02-40" }, "invalid_date"],
    [{ title: "T", DOI: "not-a-doi" }, "invalid_identifier"],
    [{ title: "T", DOI: "10.123/abc" }, "invalid_identifier"],
    [{ title: "T", URL: "https://x" }, "unknown_field"],
    [{ title: "T", url: "javascript:alert(1)" }, "invalid_url"],
    [{ title: "T", url: "file:///D:/secret.pdf" }, "invalid_url"],
    [{ title: "T", url: "https://example.org/a b" }, "invalid_url"],
    [{ title: "T", ISSN: "12345" }, "invalid_identifier"],
    [{ title: "T", PMID: "12x45" }, "invalid_identifier"],
    [{ title: "T", abstractNote: "   " }, "invalid_field_value"],
    [{ title: "<script>alert(1)</script>" }, "unsafe_content"],
    [{ title: "Bad\u0000null" }, "unsafe_content"],
    [{ title: "T", language: "a".repeat(70) }, "value_too_long"],
  ];
  for (const [fields, expectedCode] of invalidCases) {
    const r = await preview({ libraryID: 1, itemType: "journalArticle", fields });
    assert.equal(r.channel, "ok", JSON.stringify(fields));
    assert.ok(codes(r.data.blockers).includes(expectedCode), JSON.stringify(fields) + " expected " + expectedCode + " got " + codes(r.data.blockers));
  }
  const isbnBook = await preview({
    libraryID: 1,
    itemType: "book",
    fields: { title: "Book", ISBN: "978-0-306-40615-7" },
  });
  assert.equal(isbnBook.data.record.valid, true);
  const badIsbn = await preview({
    libraryID: 1,
    itemType: "book",
    fields: { title: "Book", ISBN: "978-0-306-40615" },
  });
  assert.ok(codes(badIsbn.data.blockers).includes("invalid_identifier"));

  const unusualLanguage = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T", language: "English (US)" },
  });
  assert.ok(unusualLanguage.data.warnings.includes("language_format_unusual"));
  assertZeroSideEffects();
});

test("creators preserve order and distinguish organizations from people while validating roles and names", async () => {
  resetState();
  const good = await preview({
    libraryID: 1,
    itemType: "book",
    fields: { title: "Book with creators" },
    creators: [
      { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
      { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
      { creatorType: "editor", name: "0" },
      { creatorType: "translator", lastName: "SingleName" },
    ],
  });
  assert.equal(good.channel, "ok");
  assert.equal(good.data.record.valid, true, JSON.stringify(good.data.blockers));
  assert.deepEqual(good.data.record.creators, [
    { creatorType: "author", kind: "person", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "author", kind: "person", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "editor", kind: "organization", name: "0" },
    { creatorType: "translator", kind: "person", firstName: "", lastName: "SingleName" },
  ]);

  const noCreators = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "No creators" },
  });
  assert.equal(noCreators.data.record.valid, true);
  assert.ok(noCreators.data.warnings.includes("no_creators"));
  assert.ok(noCreators.data.warnings.includes("no_date"));
  assert.deepEqual(noCreators.data.missing.optional, ["creators", "date", "DOI"]);

  const invalidCreators = [
    [{ creatorType: "author", firstName: "A", lastName: "B", extra: 1 }, "invalid_creator"],
    [{ creatorType: "unknownRole", lastName: "B" }, "unknown_creator_type"],
    [{ creatorType: "translator", lastName: "B" }, "creator_type_not_allowed"],
    [{ lastName: "B" }, "invalid_creator"],
    [{ creatorType: "author", name: "Org", firstName: "A", lastName: "B" }, "ambiguous_creator_form"],
    [{ creatorType: "author", name: "  " }, "whitespace_only_name"],
    [{ creatorType: "author", name: 0 }, "invalid_creator"],
    [{ creatorType: "author", lastName: "   " }, "whitespace_only_name"],
    [{ creatorType: "author", firstName: "   ", lastName: "B" }, "whitespace_only_name"],
    [{ creatorType: "author", firstName: 3, lastName: "B" }, "invalid_creator"],
    [{ creatorType: "author", lastName: "B", name: "Org" }, "ambiguous_creator_form"],
    ["not-an-object", "invalid_creator"],
    [null, "invalid_creator"],
  ];
  for (const [creator, expected] of invalidCreators) {
    const r = await preview({
      libraryID: 1,
      itemType: "journalArticle",
      fields: { title: "T" },
      creators: [creator],
    });
    assert.equal(r.channel, "ok");
    assert.ok(codes(r.data.blockers).includes(expected), JSON.stringify(creator) + " expected " + expected + " got " + codes(r.data.blockers));
  }

  const trimmed = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    creators: [{ creatorType: "author", firstName: " Ada ", lastName: " Lovelace " }],
  });
  assert.equal(trimmed.data.record.valid, true, JSON.stringify(trimmed.data.blockers));
  assert.equal(trimmed.data.record.creators[0].firstName, "Ada");
  assert.equal(trimmed.data.record.creators[0].lastName, "Lovelace");
  assertZeroSideEffects();
});

test("tags and collection keys validation, normalization and cross-library collection isolation", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  registerCollection({ key: "COLTRASH", deleted: true });
  registerCollection({ key: "COLBBBB2", libraryID: 4 });

  const tags = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Tags" },
    tags: [" 0 ", "tag", "tag", "  "],
  });
  assert.equal(tags.channel, "ok");
  assert.deepEqual(tags.data.record.tags, ["0", "tag"]);
  assert.ok(tags.data.warnings.includes("duplicate_tags_removed"));
  assert.ok(codes(tags.data.blockers).includes("invalid_tag"));

  for (const badTag of [1, null, {}, [], "x".repeat(600), "<script>x</script>"]) {
    const r = await preview({ libraryID: 1, itemType: "journalArticle", fields: { title: "T" }, tags: [badTag] });
    assert.ok(codes(r.data.blockers).includes("invalid_tag"), JSON.stringify(badTag));
  }

  const cols = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Collections" },
    collectionKeys: [" COLAAAA1 ", "COLAAAA1", "COLTRASH", "COLBBBB2", "COLNONE1"],
  });
  assert.equal(cols.channel, "ok");
  assert.deepEqual(
    cols.data.collections.map((c) => [c.key, c.status, c.valid]),
    [
      ["COLAAAA1", "ok", true],
      ["COLTRASH", "trashed", false],
      ["COLBBBB2", "not_found", false],
      ["COLNONE1", "not_found", false],
    ],
  );
  const colBlocker = codes(cols.data.blockers);
  assert.ok(colBlocker.includes("collection_trashed"));
  assert.ok(colBlocker.includes("collection_not_found"));
  assert.ok(cols.data.warnings.includes("duplicate_collection_keys_removed"));

  for (const badCol of [1, "12345678", "1234/567", "COL-AAAA1", "", "x".repeat(40)]) {
    const r = await preview({ libraryID: 1, itemType: "journalArticle", fields: { title: "T" }, collectionKeys: [badCol] });
    assert.equal(r.channel, "ok", JSON.stringify(badCol));
    assert.ok(codes(r.data.blockers).includes("invalid_collection_key"), JSON.stringify(badCol));
  }

  state.hooks.collectionIdentityMismatch = true;
  const mismatch = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    collectionKeys: ["COLAAAA1"],
  });
  assert.ok(codes(mismatch.data.blockers).includes("collection_identity_mismatch"));
  state.hooks.collectionIdentityMismatch = false;

  state.hooks.collectionLookupThrow = true;
  const thrown = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    collectionKeys: ["COLAAAA1"],
  });
  assert.equal(thrown.channel, "ok");
  assert.ok(codes(thrown.data.blockers).includes("collection_unverifiable"));
  const serialized = JSON.stringify(thrown.data) + logs.join("\n");
  assert.equal(serialized.includes("SECRET_COLLECTION_TOKEN"), false);
  state.hooks.collectionLookupThrow = false;

  const savedLookup = globalThis.Zotero.Collections.getByLibraryAndKeyAsync;
  globalThis.Zotero.Collections.getByLibraryAndKeyAsync = undefined;
  const missingCap = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    collectionKeys: ["COLAAAA1"],
  });
  globalThis.Zotero.Collections.getByLibraryAndKeyAsync = savedLookup;
  assert.ok(codes(missingCap.data.blockers).includes("collection_lookup_unavailable"));
  assertZeroSideEffects();
});

test("exact DOI duplicate detection finds multiple active and trashed matches and isolates libraries", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  registerItem({
    key: "EXACT001",
    fields: { title: "Other title", DOI: "https://doi.org/10.1000/AbC.123." },
  });
  registerItem({
    key: "EXACT002",
    fields: { title: "Another title", DOI: "doi:10.1000/abc.123" },
  });
  registerItem({
    key: "EXACTTR1",
    deleted: true,
    fields: { title: "Trashed title", DOI: "10.1000/ABC.123" },
  });
  registerItem({
    key: "WEAKALT1",
    fields: {
      title: "A Synthetic Study of Offline Previews",
      DOI: "10.9999/other",
      date: "2024",
    },
    creators: [person("Ada", "Lovelace")],
  });
  registerItem({
    key: "OTHERLIB",
    libraryID: 4,
    fields: { title: "A Synthetic Study of Offline Previews", DOI: "10.1000/abc.123" },
  });
  registerItem({
    key: "NOTE0001",
    itemTypeID: 8,
    fields: { title: "A Synthetic Study of Offline Previews", DOI: "10.1000/abc.123" },
  });

  const r = await preview(validRecord());
  assert.equal(r.channel, "ok");
  const d = r.data.dedupe;
  assert.equal(d.status, "complete");
  assert.equal(d.complete, true);
  assert.equal(d.candidateTotal, 4, "regular items in target library including trashed");
  assert.equal(d.scannedCount, 4);
  assert.equal(d.unreadableCount, 0);
  assert.equal(d.malformedCandidateDoiCount, 0);
  assert.deepEqual(d.exact.active.items.map((x) => x.key), ["EXACT001", "EXACT002"]);
  assert.deepEqual(d.exact.trashed.items.map((x) => x.key), ["EXACTTR1"]);
  assert.equal(d.exact.active.totalCount, 2);
  assert.equal(d.exact.trashed.totalCount, 1);
  assert.equal(d.multipleExactActive, true);
  assert.equal(d.weak.active.items.length, 1);
  const weak = d.weak.active.items[0];
  assert.equal(weak.key, "WEAKALT1");
  assert.equal(weak.classification, "same_title_different_work");
  assert.ok(weak.conflicts.includes("different_doi"));
  assert.ok(weak.conflicts.includes("first_author_mismatch") === false, "same author matches");
  assert.ok(weak.conflicts.includes("year_mismatch") === false, "same year matches");
  assert.equal(d.risk.level, "high");
  assert.ok(d.risk.reasons.includes("exact_doi_active"));
  assert.ok(d.risk.reasons.includes("multiple_exact_active"));
  assert.ok(d.risk.reasons.includes("trashed_exact_doi"));
  assert.ok(r.data.warnings.includes("exact_doi_match_found"));
  assert.ok(r.data.warnings.includes("multiple_exact_doi_matches"));
  assert.ok(r.data.warnings.includes("trashed_exact_doi_match_found"));
  assert.ok(r.data.warnings.includes("same_title_conflicts_found"));
  const dedupeText = JSON.stringify(d);
  assert.equal(dedupeText.includes("Other title"), false);
  assert.equal(dedupeText.includes("Another title"), false);
  assert.equal(dedupeText.includes("10.9999/other"), false);
  assert.equal(dedupeText.includes("Lovelace"), false);
  assert.equal(
    authoredFields.some(([key, field]) => key === "EXACT001" && field !== "DOI"),
    false,
    "exact DOI match does not read candidate title/creators/date",
  );
  assert.equal(
    authoredFields.some(([key, field]) => key === "OTHERLIB" || key === "NOTE0001"),
    false,
    "other library and non-regular items never read",
  );
  assertZeroSideEffects();
});

test("no DOI book uses weak title/year/first-author matching; non-conflicting candidates and title-only are classified", async () => {
  resetState();
  registerItem({
    key: "BOOKW1",
    itemTypeID: TYPE_IDS.book,
    fields: { title: "The Synthetic Book", date: "2021", ISBN: "9780306406157" },
    creators: [person("Grace", "Hopper")],
  });
  registerItem({
    key: "BOOKMISS",
    itemTypeID: TYPE_IDS.book,
    fields: { title: "The Synthetic Book", date: "", ISBN: "9780306406157" },
    creators: [],
  });
  registerItem({
    key: "BOOKAUTH",
    itemTypeID: TYPE_IDS.book,
    fields: { title: "The Synthetic Book", date: "2021" },
    creators: [org("Synthetic Press")],
  });
  const r = await preview({
    libraryID: 1,
    itemType: "book",
    fields: { title: "  The Synthetic Book. ", date: "2021", ISBN: "9780306406157" },
    creators: [{ creatorType: "author", firstName: "Grace", lastName: "Hopper" }],
  });
  assert.equal(r.channel, "ok");
  const d = r.data;
  assert.equal(d.record.valid, true, JSON.stringify(d.blockers));
  assert.equal(d.dedupe.exact.active.totalCount, 0);
  assert.equal(d.dedupe.exact.trashed.totalCount, 0);
  assert.equal(d.dedupe.weak.active.totalCount, 3);
  const byKey = Object.fromEntries(d.dedupe.weak.active.items.map((x) => [x.key, x]));
  assert.equal(byKey.BOOKW1.classification, "weak_duplicate_candidate");
  assert.ok(byKey.BOOKW1.basis.includes("normalized_title_exact"));
  assert.ok(byKey.BOOKW1.basis.includes("year_match"));
  assert.ok(byKey.BOOKW1.basis.includes("first_author_match"));
  assert.equal(byKey.BOOKW1.signals.year, "match");
  assert.equal(byKey.BOOKW1.signals.firstAuthor, "match");
  assert.equal(byKey.BOOKW1.signals.doi, "both_missing");
  assert.equal(byKey.BOOKMISS.classification, "weak_title_only");
  assert.equal(byKey.BOOKMISS.signals.year, "candidate_missing");
  assert.equal(byKey.BOOKMISS.signals.firstAuthor, "candidate_missing");
  assert.equal(byKey.BOOKAUTH.classification, "same_title_different_work");
  assert.ok(byKey.BOOKAUTH.conflicts.includes("first_author_mismatch"));
  assert.equal(d.dedupe.risk.level, "medium");
  assert.ok(d.warnings.includes("weak_title_candidates_found"));
  assertZeroSideEffects();
});

test("conference and journal versions are distinguished from same-title different works", async () => {
  resetState();
  registerItem({
    key: "CONFVER1",
    itemTypeID: TYPE_IDS.conferencePaper,
    fields: { title: "Shared Versioned Title", date: "2022", DOI: "10.1000/conf.1" },
    creators: [person("Ada", "Lovelace")],
  });
  registerItem({
    key: "OTHERWK1",
    itemTypeID: TYPE_IDS.journalArticle,
    fields: { title: "Shared Versioned Title", date: "2015", DOI: "10.1000/other.1" },
    creators: [person("Someone", "Else")],
  });
  const req = {
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Shared Versioned Title", date: "2022", DOI: "10.1000/journal.1" },
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
  };
  const r = await preview(req);
  assert.equal(r.channel, "ok");
  const items = r.data.dedupe.weak.active.items;
  const byKey = Object.fromEntries(items.map((x) => [x.key, x]));
  assert.equal(byKey.CONFVER1.classification, "conference_journal_version");
  assert.ok(byKey.CONFVER1.conflicts.includes("conference_journal_version"));
  assert.ok(byKey.CONFVER1.conflicts.includes("different_doi"));
  assert.equal(byKey.OTHERWK1.classification, "same_title_different_work");
  assert.ok(byKey.OTHERWK1.conflicts.includes("year_mismatch"));
  assert.ok(byKey.OTHERWK1.conflicts.includes("first_author_mismatch"));
  assert.ok(byKey.OTHERWK1.conflicts.includes("different_doi"));
  assert.ok(r.data.warnings.includes("conference_journal_versions_found"));
  assert.ok(r.data.warnings.includes("same_title_conflicts_found"));
  assertZeroSideEffects();
});

test("trashed-only matches are separated in every category and never reported as active", async () => {
  resetState();
  registerItem({
    key: "TRASHEX1",
    deleted: true,
    fields: { title: "Different title", DOI: "10.5000/T" },
  });
  registerItem({
    key: "TRASHWK1",
    deleted: true,
    itemTypeID: TYPE_IDS.book,
    fields: { title: "Trashed Book", date: "2020" },
    creators: [person("Ada", "Lovelace")],
  });
  const exact = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "No title match", DOI: "10.5000/t" },
  });
  assert.equal(exact.data.dedupe.exact.active.totalCount, 0);
  assert.equal(exact.data.dedupe.exact.trashed.totalCount, 1);
  assert.equal(exact.data.dedupe.exact.trashed.items[0].deleted, true);
  assert.equal(exact.data.dedupe.risk.level, "medium");
  assert.ok(exact.data.dedupe.risk.reasons.includes("trashed_exact_doi"));
  assert.ok(exact.data.warnings.includes("trashed_exact_doi_match_found"));

  const weak = await preview({
    libraryID: 1,
    itemType: "book",
    fields: { title: "Trashed Book", date: "2020" },
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
  });
  assert.equal(weak.data.dedupe.weak.active.totalCount, 0);
  assert.equal(weak.data.dedupe.weak.trashed.totalCount, 1);
  assert.equal(weak.data.dedupe.weak.trashed.items[0].deleted, true);
  assert.equal(weak.data.dedupe.risk.level, "low");
  assert.ok(weak.data.warnings.includes("trashed_weak_candidates_found"));

  const none = await preview({
    libraryID: 1,
    itemType: "book",
    fields: { title: "Completely Unique New Title", date: "2024" },
    creators: [{ creatorType: "author", firstName: "Unique", lastName: "Person" }],
  });
  assert.equal(none.data.dedupe.status, "complete");
  assert.equal(none.data.dedupe.complete, true);
  assert.equal(none.data.dedupe.exact.active.totalCount, 0);
  assert.equal(none.data.dedupe.weak.active.totalCount, 0);
  assert.equal(none.data.dedupe.risk.level, "none");
  assertZeroSideEffects();
});

test("match return limits truncate deterministically while preserving full totals", async () => {
  resetState();
  const limit = mod.PREVIEW_IMPORT_MATCH_LIMIT;
  assert.equal(typeof limit, "number");
  for (let i = 0; i < limit + 5; i++) {
    registerItem({
      key: "EXC" + String(limit + 10 - i).padStart(5, "0"),
      fields: { title: "X", DOI: "10.7000/limit" },
    });
  }
  for (let i = 0; i < limit + 3; i++) {
    registerItem({
      key: "WRK" + String(limit + 10 - i).padStart(5, "0"),
      itemTypeID: TYPE_IDS.book,
      fields: { title: "Weak Limit Title", date: "1999" },
      creators: [person("Different", "Person" + i)],
    });
  }
  const r = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Another", DOI: "10.7000/limit" },
  });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.dedupe.exact.active.totalCount, limit + 5);
  assert.equal(r.data.dedupe.exact.active.returnedCount, limit);
  assert.equal(r.data.dedupe.exact.active.truncated, true);
  assert.equal(r.data.dedupe.exact.active.items.length, limit);
  assert.deepEqual(
    r.data.dedupe.exact.active.items.map((x) => x.key),
    [...r.data.dedupe.exact.active.items.map((x) => x.key)].sort(),
  );

  const weak = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Weak Limit Title", date: "1999" },
    creators: [{ creatorType: "author", firstName: "Different", lastName: "Person0" }],
  });
  assert.equal(weak.data.dedupe.weak.active.totalCount, limit + 3);
  assert.equal(weak.data.dedupe.weak.active.returnedCount, limit);
  assert.equal(weak.data.dedupe.weak.active.truncated, true);
  assert.equal(weak.data.dedupe.weak.active.items.length, limit);
  assertZeroSideEffects();
});

test("input limits reject oversized creators, tags and collection keys", async () => {
  resetState();
  const bigCreators = Array.from({ length: 201 }, (_, i) => ({
    creatorType: "author",
    lastName: "Person" + i,
  }));
  const c = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    creators: bigCreators,
  });
  assert.equal(c.channel, "ok");
  assert.ok(codes(c.data.blockers).includes("too_many_items"));
  const bigTags = Array.from({ length: 201 }, (_, i) => "tag" + i);
  const t = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    tags: bigTags,
  });
  assert.ok(codes(t.data.blockers).includes("too_many_items"));
  const bigCols = Array.from({ length: 101 }, (_, i) => "COL" + String(i).padStart(5, "0"));
  const ck = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    collectionKeys: bigCols,
  });
  assert.ok(codes(ck.data.blockers).includes("too_many_items"));
  const longTitle = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "x".repeat(5001) },
  });
  assert.ok(codes(longTitle.data.blockers).includes("value_too_long"));
  assertZeroSideEffects();
});

test("dedupe partial failures and missing capabilities are explicit and never reported as no duplicates", async () => {
  resetState();
  registerItem({
    key: "PARTIAL1",
    fields: { title: "Partial Failure Title", DOI: "10.8000/partial", date: "2020" },
    creators: [person("Ada", "Lovelace")],
  });
  registerItem({
    key: "PARTIAL2",
    fields: { title: "Partial Failure Title", DOI: "10.8000/other", date: "2020" },
    creators: [person("Ada", "Lovelace")],
  });

  state.hooks.searchThrow = true;
  const searchFail = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title", DOI: "10.8000/partial" },
  });
  assert.equal(searchFail.channel, "ok");
  assert.equal(searchFail.data.dedupe.status, "incomplete");
  assert.equal(searchFail.data.dedupe.complete, false);
  assert.equal(searchFail.data.dedupe.candidateTotal, null);
  assert.equal(searchFail.data.dedupe.scannedCount, 0);
  assert.ok(searchFail.data.dedupe.incompleteReasons.includes("search_failed"));
  assert.ok(searchFail.data.warnings.includes("dedupe_incomplete"));
  assert.equal(searchFail.data.status, "preview_incomplete");
  assert.equal(searchFail.data.dedupe.risk.level, "unknown");
  assert.equal(JSON.stringify(searchFail.data).includes("SECRET_SEARCH_TOKEN"), false);
  state.hooks.searchThrow = false;

  state.hooks.searchInvalid = true;
  const searchInvalid = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title" },
  });
  assert.equal(searchInvalid.data.dedupe.status, "incomplete");
  assert.ok(searchInvalid.data.dedupe.incompleteReasons.includes("invalid_search_result"));
  state.hooks.searchInvalid = false;

  const targetId = [...state.items.values()].find((x) => x.key === "PARTIAL2").id;
  state.hooks.itemsGetOmitIds = new Set([targetId]);
  const loadFail = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title", DOI: "10.8000/partial" },
  });
  state.hooks.itemsGetOmitIds = undefined;
  assert.equal(loadFail.data.dedupe.status, "incomplete");
  assert.ok(loadFail.data.dedupe.incompleteReasons.some((x) => x.startsWith("candidate_load")));
  assert.equal(loadFail.data.dedupe.scannedCount, 1);
  assert.equal(loadFail.data.dedupe.exact.active.totalCount, 1, "loaded candidate match still reported");
  assert.equal(loadFail.data.dedupe.unreadableCount, 1);

  state.hooks.fieldError = (item, name) => item.key === "PARTIAL1" && name === "date";
  const readFail = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title", date: "2020" },
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
  });
  state.hooks.fieldError = undefined;
  assert.equal(readFail.data.dedupe.status, "incomplete");
  assert.ok(readFail.data.dedupe.incompleteReasons.includes("candidate_field_unreadable"));
  assert.equal(readFail.data.dedupe.weak.active.totalCount, 2);
  assert.equal(readFail.data.dedupe.weak.active.items.find((x) => x.key === "PARTIAL1").signals.year, "candidate_unreadable");
  assert.equal(JSON.stringify(readFail.data).includes("SECRET_FIELD_READ_TOKEN"), false);

  state.hooks.creatorsError = (item) => item.key === "PARTIAL1";
  const creatorFail = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title", date: "2020" },
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
  });
  state.hooks.creatorsError = undefined;
  assert.equal(creatorFail.data.dedupe.status, "incomplete");
  assert.ok(creatorFail.data.dedupe.incompleteReasons.includes("candidate_creators_unreadable"));
  assert.equal(creatorFail.data.dedupe.weak.active.items.find((x) => x.key === "PARTIAL1").signals.firstAuthor, "candidate_unreadable");

  const savedSearch = globalThis.Zotero.Search;
  globalThis.Zotero.Search = undefined;
  const noSearch = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title" },
  });
  globalThis.Zotero.Search = savedSearch;
  assert.equal(noSearch.data.dedupe.status, "incomplete");
  assert.ok(noSearch.data.dedupe.incompleteReasons.includes("search_unavailable"));

  const savedGetAsync = globalThis.Zotero.Items.getAsync;
  globalThis.Zotero.Items.getAsync = undefined;
  const noLoader = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Partial Failure Title" },
  });
  globalThis.Zotero.Items.getAsync = savedGetAsync;
  assert.equal(noLoader.data.dedupe.status, "incomplete");
  assert.ok(noLoader.data.dedupe.incompleteReasons.includes("item_loader_unavailable"));

  const malformedItem = registerItem({
    key: "MALFORM1",
    fields: { title: "Malformed DOI item", DOI: "not-a-doi" },
  });
  registerItem({
    key: "MALFORM2",
    fields: { title: "Different", DOI: "10.8000/partial" },
  });
  const malformed = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Different", DOI: "10.8000/partial" },
  });
  assert.equal(malformed.data.dedupe.status, "complete");
  assert.ok(malformed.data.dedupe.malformedCandidateDoiCount >= 1);
  assert.ok(malformed.data.warnings.includes("malformed_candidate_doi_present"));
  assert.ok(malformedItem);
  assertZeroSideEffects();
});

test("dedupe detects candidate identity/library mismatches and marks incomplete when a read cannot be verified", async () => {
  resetState();
  const item = registerItem({
    key: "BADLIB01",
    fields: { title: "Mismatch Title", DOI: "10.8100/x" },
  });
  state.hooks.returnMismatchedLibraryId = item.id;
  // Load an extra item with a different library id in the same chunk.
  const originalGetAsync = globalThis.Zotero.Items.getAsync;
  globalThis.Zotero.Items.getAsync = async (ids) => {
    const actual = await originalGetAsync(ids);
    return [
      ...actual,
      {
        id: actual[0].id,
        key: "MISMATCH",
        libraryID: 4,
        itemTypeID: 1,
        deleted: false,
        getField: () => "Mismatch Title",
        getCreators: () => [],
      },
    ];
  };
  const r = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Mismatch Title", DOI: "10.8100/x" },
  });
  globalThis.Zotero.Items.getAsync = originalGetAsync;
  assert.equal(r.channel, "ok");
  assert.equal(r.data.dedupe.status, "incomplete");
  assert.ok(r.data.dedupe.incompleteReasons.includes("candidate_library_mismatch"));
  assert.equal(r.data.dedupe.exact.active.items.some((x) => x.key === "MISMATCH"), false);
  assertZeroSideEffects();
});

test("missing native capabilities block or error safely with distinct codes and never fall back", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  const savedDate = globalThis.Zotero.Date;
  globalThis.Zotero.Date = undefined;
  const noDate = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T", date: "2024" },
  });
  globalThis.Zotero.Date = savedDate;
  assert.equal(noDate.channel, "ok");
  assert.ok(codes(noDate.data.blockers).includes("date_validation_unavailable"));

  const savedCreators = globalThis.Zotero.CreatorTypes;
  globalThis.Zotero.CreatorTypes = undefined;
  const noCreators = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
    creators: [{ creatorType: "author", lastName: "X" }],
  });
  globalThis.Zotero.CreatorTypes = savedCreators;
  assert.equal(noCreators.channel, "ok");
  assert.ok(codes(noCreators.data.blockers).includes("creator_schema_unavailable"));

  const savedTypes = globalThis.Zotero.ItemTypes;
  globalThis.Zotero.ItemTypes = undefined;
  const noTypes = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
  });
  globalThis.Zotero.ItemTypes = savedTypes;
  assert.equal(noTypes.channel, "rpc");
  assert.match(noTypes.error.message, /type_schema_unavailable/);

  const savedFields = globalThis.Zotero.ItemFields;
  globalThis.Zotero.ItemFields = undefined;
  const noFields = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
  });
  globalThis.Zotero.ItemFields = savedFields;
  assert.equal(noFields.channel, "rpc");
  assert.match(noFields.error.message, /field_schema_unavailable/);

  const savedLibraries = globalThis.Zotero.Libraries;
  globalThis.Zotero.Libraries = { userLibraryID: 1 };
  const noLibraries = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "T" },
  });
  globalThis.Zotero.Libraries = savedLibraries;
  assert.equal(noLibraries.channel, "rpc");
  assert.match(noLibraries.error.message, /library_unverifiable/);
  assertZeroSideEffects();
});

test("native exceptions and unknown properties are sanitized in responses and logs", async () => {
  resetState();
  registerItem({
    key: "ERRCAND1",
    fields: { title: "Error Title", DOI: "10.8200/x" },
  });
  state.hooks.libraryGetThrow = true;
  const libErr = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Error Title" },
  });
  state.hooks.libraryGetThrow = false;
  assert.equal(libErr.channel, "rpc");
  assert.match(libErr.error.message, /library_unverifiable/);
  assert.equal(JSON.stringify(libErr.error).includes("SECRET_LIBRARY_TOKEN"), false);
  assert.equal(logs.join("\n").includes("SECRET_LIBRARY_TOKEN"), false);
  assert.equal(logs.join("\n").includes("Error Title"), false);

  state.hooks.fieldError = (item, name) => item.key === "ERRCAND1" && name === "DOI";
  const fieldErr = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Error Title" },
  });
  state.hooks.fieldError = undefined;
  assert.equal(fieldErr.channel, "ok");
  assert.equal(fieldErr.data.dedupe.status, "incomplete");
  assert.equal(JSON.stringify(fieldErr.data).includes("SECRET_FIELD_READ_TOKEN"), false);
  assert.equal(logs.join("\n").includes("SECRET_FIELD_READ_TOKEN"), false);

  const unknownKey = "sk-" + "SECRET_KEY_VALUE_123456";
  const unknown = await preview({
    ...validRecord(),
    [unknownKey]: true,
  });
  assert.equal(unknown.channel, "rpc");
  assert.equal(JSON.stringify(unknown.error).includes(unknownKey), false);
  assert.equal(logs.join("\n").includes(unknownKey), false);
  assertZeroSideEffects();
});

test("dedupe skipped explicitly when record cannot supply any identifier", async () => {
  resetState();
  const r = await preview({
    libraryID: 1,
    itemType: "journalArticle",
    fields: { notAField: "x" },
  });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.status, "blocked");
  assert.equal(r.data.dedupe.status, "skipped");
  assert.equal(r.data.dedupe.complete, false);
  assert.ok(r.data.dedupe.incompleteReasons.includes("insufficient_request_identifiers"));
  assert.ok(r.data.warnings.includes("dedupe_skipped"));
  assertZeroSideEffects();
});

test("repeated calls are byte-stable and never modify storage", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  registerItem({
    key: "STABLE01",
    fields: { title: "Stable Call Title", DOI: "10.8300/x", date: "2024" },
    creators: [person("Ada", "Lovelace")],
  });
  const req = {
    libraryID: 1,
    itemType: "journalArticle",
    fields: { title: "Stable Call Title", DOI: "10.8300/X", date: "2024" },
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
    tags: [],
    collectionKeys: ["COLAAAA1"],
  };
  const a = await preview(req);
  const b = await preview(req);
  assert.equal(a.channel, "ok");
  assert.equal(b.channel, "ok");
  assert.equal(a.raw, b.raw);
  assert.equal(a.data.executed, false);
  assert.equal(a.data.dedupe.exact.active.totalCount, 1);
  assertZeroSideEffects();
});
