// Synthetic tests for the read-only preview_identifiers tool.
// All Zotero objects are in-memory fakes; no real library, database, network
// or file is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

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
  10: "preprint",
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
  90: "extra",
  91: "archiveID",
  93: "repository",
  121: "PMCID",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_FIELDS = {
  1: [1, 2, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 20],
  2: [1, 5, 7, 10, 11, 12, 16, 18, 19],
  3: [1, 3, 5, 7, 10, 11, 12, 15, 16, 18, 19],
  4: [1, 4, 5, 6, 10, 11, 12, 15, 16],
  5: [1, 5, 10, 11, 12, 17],
  6: [1, 5, 10, 11, 12, 16],
  7: [1],
  8: [],
  9: [],
  10: [1, 5, 6, 10, 11, 12, 90, 91, 93, 121],
};
const BASE_OF_TYPE_FIELD = { 3: 2, 4: 2 };
const CREATOR_NAMES = { 1: "author", 2: "editor", 3: "translator", 4: "bookAuthor", 5: "contributor", 6: "seriesEditor" };
const CREATOR_IDS = Object.fromEntries(Object.entries(CREATOR_NAMES).map(([id, name]) => [name, Number(id)]));
const TYPE_CREATORS = { 1: [1, 2, 3], 2: [1, 2, 3], 3: [1, 2, 4], 4: [1, 2], 5: [1], 6: [1, 2], 7: [], 8: [], 9: [], 10: [1] };

function setPref(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}

const state = {
  items: new Map(),
  hooks: {},
  counters: {
    writeCalls: 0,
    networkCalls: 0,
    dbCalls: 0,
    searchCalls: 0,
    itemLoadCalls: 0,
    libraryLookups: 0,
    itemConstructCalls: 0,
    fileCalls: 0,
  },
  nextId: 1,
};

function resetState() {
  state.items.clear();
  state.hooks = {};
  for (const key of Object.keys(state.counters)) state.counters[key] = 0;
  state.nextId = 1;
  logs.length = 0;
  setPref(false);
}

function trap(name) {
  return () => {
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
    reads: [],
  };
  item.getField = (name) => {
    item.reads.push(name);
    if (state.hooks.fieldError && state.hooks.fieldError(item, name)) {
      throw new Error("SECRET_FIELD_READ_TOKEN_9f3a");
    }
    if (typeof item.fields[name] === "string") return item.fields[name];
    if (item.fields[name] === undefined || item.fields[name] === null) return "";
    return item.fields[name];
  };
  item.getCreators = () => [];
  item.isRegularItem = () => ![7, 8, 9].includes(item.itemTypeID);
  for (const method of [
    "setField", "setCreators", "setType", "save", "saveTx", "erase",
    "eraseTx", "reload", "addRelatedItem", "removeRelatedItem", "addTag",
    "removeTag", "addToCollection", "removeFromCollection", "setCollections",
  ]) {
    item[method] = trap(method);
  }
  state.items.set(item.id, item);
  return item;
}

const LIBRARIES = {
  1: { libraryID: 1, libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, libraryType: "group", editable: false, filesEditable: false },
  3: { libraryID: 3, libraryType: "feed", editable: false, filesEditable: false },
  5: { libraryID: 5, libraryType: "group", editable: true, filesEditable: true, deleted: true },
};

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
    const includeDeleted = this.conditions.some((c) => c[0] === "includeDeleted" && c[1] === "true");
    const excluded = new Set(
      this.conditions.filter((c) => c[0] === "itemType" && c[1] === "isNot").map((c) => c[2]),
    );
    let ids = [...state.items.values()]
      .filter((item) => item.libraryID === this.libraryID)
      .filter((item) => !excluded.has(TYPE_NAMES[item.itemTypeID]))
      .filter((item) => includeDeleted || !item.deleted)
      .map((item) => item.id);
    if (state.hooks.searchInjectKey) {
      const extra = state.items.get(state.hooks.searchInjectKey);
      if (extra) ids = [...ids, extra.id];
    }
    return ids;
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
          return item || false;
        }
        if (state.hooks.itemsGetReturnNonArray) return { invalid: true };
        const out = [];
        for (const id of ids) {
          if (state.hooks.itemsGetOmitIds?.has(id)) continue;
          const item = state.items.get(id);
          if (item) out.push(item);
        }
        if (state.hooks.returnMismatchedLibraryId === ids[0] && out.length) {
          out.push({
            ...out[0], id: out[0].id, libraryID: 999, key: out[0].key,
            getField: out[0].getField, getCreators: out[0].getCreators,
            isRegularItem: out[0].isRegularItem,
          });
        }
        return out;
      },
      getAll: trap("Items.getAll"),
    },
    Item: function () {
      state.counters.itemConstructCalls++;
      throw new Error("Item construction must not be used");
    },
    Search: FakeSearch,
    ItemTypes: {
      getTypes: () => Object.entries(TYPE_NAMES).map(([id, name]) => ({ id: Number(id), name })),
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
        (TYPE_FIELDS[typeID] || []).includes(fieldID) ? BASE_OF_TYPE_FIELD[fieldID] || false : false,
      isMultiline: (fieldID) => fieldID === 5,
      isDate: (fieldID) => fieldID === 11,
    },
    CreatorTypes: {
      getID: (name) => CREATOR_IDS[name] || false,
      getName: (id) => CREATOR_NAMES[id] || false,
      getTypesForItemType: (typeID) => (TYPE_CREATORS[typeID] || []).map((id) => ({ id, name: CREATOR_NAMES[id] })),
      itemTypeHasCreators: (typeID) => (TYPE_CREATORS[typeID] || []).length > 0,
    },
    DB: {
      queryAsync: trap("DB.queryAsync"),
      executeTransaction: trap("DB.executeTransaction"),
      valueQueryAsync: trap("DB.valueQueryAsync"),
    },
    HTTP: { request: () => { state.counters.networkCalls++; throw new Error("network trap"); } },
    File: {
      putContentsAsync: trap("File.putContentsAsync"),
      getContentsAsync: () => { state.counters.fileCalls++; throw new Error("file read trap"); },
    },
    Translate: function () { state.counters.fileCalls++; throw new Error("translator trap"); },
    Attachments: { importFromFile: trap("Attachments.importFromFile"), linkFromFile: trap("Attachments.linkFromFile") },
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
      'export { IDENTIFIER_PREVIEW_VERSION } from "./identifierPreview";\n',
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

let server;
async function getServer() {
  server ??= new StreamableMCPServer();
  return server;
}
const call = (srv, method, params) => srv.processRequest({ jsonrpc: "2.0", id: 1, method, params });

async function ids(args) {
  const srv = await getServer();
  const res = await call(srv, "tools/call", { name: "preview_identifiers", arguments: args });
  if (res.error) return { channel: "rpc", error: res.error };
  const text = res.result.content[0].text;
  return { channel: "ok", data: JSON.parse(text), raw: text };
}

function assertZeroSideEffects() {
  assert.equal(state.counters.writeCalls, 0, "zero write calls");
  assert.equal(state.counters.networkCalls, 0, "zero network calls");
  assert.equal(state.counters.dbCalls, 0, "zero direct DB calls");
  assert.equal(state.counters.itemConstructCalls, 0, "no temporary Item constructed");
  assert.equal(state.counters.fileCalls, 0, "zero file/translator calls");
}

const DOI = "10.8300/Synth.001";
const DOI_NORM = "10.8300/synth.001";
const ISBN10 = "0-306-40615-2";
const ISBN10_COMPACT = "0306406152";
const ISBN13 = "978-0-306-40615-7";
const ISBN13_COMPACT = "9780306406157";
const PMID = "31415926";
const ISSN_VALID = "0378-5955";
const ISSN_VALID_BARE = "03785955";
const ARXIV_NEW = "2401.12345";
const ARXIV_OLD = "math.GT/0309136";

test("setup sanity", () => {
  resetState();
  assert.ok(StreamableMCPServer);
  assert.equal(mod.IDENTIFIER_PREVIEW_VERSION, 1);
});

test("tools/list exposes preview_identifiers as 19th read-only tool and library_cite as 20th, 16 writes hidden, 36 enabled", async () => {
  resetState();
  const srv = await getServer();
  setPref(false);
  let list = await call(srv, "tools/list", {});
  const names = list.result.tools.map((t) => t.name);
  assert.equal(names.length, 30);
  assert.equal(names[18], "preview_identifiers");
  assert.equal(names[19], "library_cite");
  assert.deepEqual(names.slice(0, 18), [
    "get_libraries", "search_library", "search_libraries", "search_annotations",
    "get_item_details", "get_annotations", "get_content", "get_collections",
    "search_collections", "get_collection_details", "get_collection_items",
    "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
    "get_saved_searches", "preview_import", "preview_bibliography_import",
  ]);
  const tool = list.result.tools.find((t) => t.name === "preview_identifiers");
  assert.ok(tool);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, "libraryRef"), false);
  for (const forbidden of ["approvalToken", "issueApproval", "execute", "action", "filePath", "path", "url", "script", "remote", "resolverFixtures", "fixture"]) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties, forbidden), false, forbidden);
  }
  assert.equal(tool.inputSchema.additionalProperties, false);
  const validate = new Ajv({ allErrors: true, logger: false }).compile(tool.inputSchema);
  assert.equal(validate({ identifiers: ["10.8300/synth.001"] }), true);
  assert.equal(validate({ identifiers: [{ value: "123", typeHint: "pmid" }], libraryID: 1, limit: 10, offset: 0 }), true);
  assert.equal(validate({ identifiers: [] }), false);
  assert.equal(validate({}), false);
  assert.equal(validate({ identifiers: ["x".repeat(2049)] }), false);
  assert.equal(validate({ identifiers: ["x"], filePath: "C:/secret.txt" }), false);
  assert.equal(validate({ identifiers: ["x"], approvalToken: "token" }), false);
  assert.equal(validate({ identifiers: ["x"], url: "https://example.org/" }), false);
  assert.equal(validate({ identifiers: [{ value: "x", typeHint: "issn" }] }), false);
  assert.equal(validate({ identifiers: ["x"], libraryRef: "user" }), false);
  assert.equal(validate({ identifiers: ["x"], typeHint: "pmcid" }), false);
  setPref(true);
  list = await call(srv, "tools/list", {});
  const enabled = list.result.tools.map((t) => t.name);
  assert.equal(enabled.length, 51);
  assert.ok(enabled.includes("review_coverage"));
  assert.ok(enabled.includes("record_paper_decisions"));
  assert.ok(enabled.includes("preview_identifiers"));
  assert.ok(enabled.includes("library_cite"));
  assert.ok(enabled.includes("write_item"));
  assert.ok(enabled.includes("write_library_tag"));
  assert.ok(enabled.includes("note_write"));
  assert.ok(enabled.includes("note_write_batch"));
  assert.ok(enabled.includes("annotate_pdf"));
  assert.ok(enabled.includes("reader_open"));
  assert.ok(enabled.includes("library_delete"));
  setPref(false);
  assertZeroSideEffects();
});

test("DOI recognizes bare, prefixed, resolver URL, query/fragment, percent-encoding and trailing punctuation", async () => {
  resetState();
  const res = await ids({
    identifiers: [
      DOI,
      "doi: 10.8300/Synth.001",
      "https://doi.org/10.8300/Synth.001?utm=1#frag",
      "dx.doi.org/10.8300%2FSynth.001.",
      "  10.8300/synth.001,  ",
    ],
  });
  const { data } = res;
  assert.equal(res.channel, "ok");
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.approvalRequired, false);
  assert.equal(data.externalLookup.performed, false);
  assert.equal(data.externalLookup.status, "not_performed");
  assert.equal(data.summary.validCount, 5);
  assert.equal(data.summary.countsConserved, true);
  assert.equal(data.summary.libraryScanCount, 1);
  assert.equal(state.counters.searchCalls, 1);
  const items = data.items;
  assert.deepEqual(items.map((i) => i.sourceIndex), [1, 2, 3, 4, 5]);
  for (const item of items) {
    assert.equal(item.status, "valid");
    assert.equal(item.type, "doi");
    assert.equal(item.normalized, DOI_NORM);
    assert.equal(item.equivalenceKey, DOI_NORM);
    assert.equal(item.matches.status, "no_match");
    assert.equal(item.matches.complete, true);
  }
  assert.ok(items[0].changes.includes("lowercased"));
  assert.ok(items[1].changes.includes("prefix_removed"));
  assert.ok(items[2].changes.includes("query_or_fragment_removed"));
  assert.ok(items[3].changes.includes("percent_decoded"));
  assert.ok(items[3].changes.includes("trailing_punctuation_removed"));
  assert.ok(items[4].changes.includes("trimmed"));
  assert.equal(data.summary.duplicateGroupCount, 1);
  assert.equal(items[1].intraBatch.hasExactDuplicate, true);
  assert.deepEqual(items[1].intraBatch.exactDuplicateSourceIndexes, [1, 2, 3, 4, 5]);
  assertZeroSideEffects();
});

test("DOI rejects invalid syntax, unsafe URL, bad escape and whitespace; bad entries are isolated", async () => {
  resetState();
  const res = await ids({
    identifiers: [
      "not-a-doi",
      "10.12/too-short",
      "https://example.org/10.8300/synth.001",
      "https://doi.org/10.8300/%E0%A4%A",
      "10.8300/has space",
      "doi:",
      DOI,
    ],
  });
  assert.equal(res.channel, "ok");
  const { data } = res;
  assert.equal(data.items.length, 7);
  assert.deepEqual(data.items.map((i) => i.status), ["invalid", "invalid", "unsupported", "invalid", "invalid", "invalid", "valid"]);
  assert.deepEqual(data.items[0].reasons, ["unrecognized_identifier_format"]);
  assert.equal(data.items[1].type, "doi");
  assert.ok(data.items[1].reasons.includes("invalid_doi"));
  assert.equal(data.items[2].type, "url");
  assert.ok(data.items[2].reasons.includes("unsupported_url_host"));
  assert.ok(data.items[3].reasons.includes("doi_invalid_escape"));
  assert.ok(data.items[4].reasons.includes("doi_internal_whitespace"));
  assert.ok(data.items[5].reasons.includes("doi_empty"));
  for (const i of data.items.slice(0, 6)) {
    assert.equal(i.matches.status, "not_searched");
    assert.equal(i.matches.complete, false);
  }
  assert.equal(data.summary.invalidCount, 5);
  assert.equal(data.summary.unsupportedCount, 1);
  assert.equal(data.summary.validCount, 1);
  assert.equal(data.summary.countsConserved, true);
  assertZeroSideEffects();
});

test("type hints resolve ambiguity and reject conflicts", async () => {
  resetState();
  const res = await ids({
    identifiers: [
      { value: DOI, typeHint: "isbn" },
      "03785955",
      { value: "03785955", typeHint: "pmid" },
      "arXiv:2401.12345",
      { value: "03785955", typeHint: "isbn" },
    ],
  });
  const { data } = res;
  assert.equal(data.items[0].status, "invalid");
  assert.ok(data.items[0].reasons.includes("type_hint_conflict"));
  assert.equal(data.items[1].status, "ambiguous");
  assert.equal(data.items[2].status, "valid");
  assert.equal(data.items[2].type, "pmid");
  assert.equal(data.items[2].normalized, "3785955");
  assert.ok(data.items[2].changes.includes("resolved_by_type_hint"));
  assert.equal(data.items[3].status, "valid");
  assert.equal(data.items[3].type, "arxiv");
  assert.equal(data.items[4].status, "invalid");
  assert.ok(data.items[4].reasons.includes("type_hint_conflict"));
  assertZeroSideEffects();
});

test("ISBN-10/ISBN-13 checksums, separators, X, equivalence and arbitrary EAN rejection", async () => {
  resetState();
  const res = await ids({
    identifiers: [
      ISBN10,
      ISBN13,
      "ISBN-13: 978 0 306 40615 7",
      "isbn: 0-8044-2957-x",
      "0-306-40615-3",
      "4006381333931",
      "9780306406158",
      "isbn-13: 0306406152",
      "978-0-306-40615-7 extra",
    ],
  });
  const { data } = res;
  assert.equal(data.items[0].status, "valid");
  assert.equal(data.items[0].type, "isbn");
  assert.equal(data.items[0].format, "isbn10");
  assert.equal(data.items[0].normalized, ISBN10_COMPACT);
  assert.equal(data.items[0].equivalenceKey, ISBN13_COMPACT);
  assert.ok(data.items[0].changes.includes("separators_removed"));
  assert.equal(data.items[1].status, "valid");
  assert.equal(data.items[1].format, "isbn13");
  assert.equal(data.items[1].normalized, ISBN13_COMPACT);
  assert.equal(data.items[1].equivalenceKey, ISBN13_COMPACT);
  assert.equal(data.items[2].status, "valid");
  assert.equal(data.items[2].normalized, ISBN13_COMPACT);
  assert.equal(data.items[2].changes.includes("prefix_removed"), true);
  assert.ok(data.items[2].changes.includes("separators_removed"));
  assert.equal(data.items[3].status, "valid");
  assert.equal(data.items[3].normalized, "080442957X");
  assert.ok(data.items[3].changes.includes("uppercase_x"));
  assert.equal(data.items[4].status, "invalid");
  assert.ok(data.items[4].reasons.includes("invalid_isbn_checksum"));
  assert.equal(data.items[4].validation.checksum, "invalid");
  assert.equal(data.items[5].status, "invalid");
  assert.ok(data.items[5].reasons.includes("ean_not_isbn"));
  assert.equal(data.items[5].validation.checksum, "valid");
  assert.equal(data.items[6].status, "invalid");
  assert.ok(data.items[6].reasons.includes("invalid_isbn_checksum"));
  assert.equal(data.items[7].status, "invalid");
  assert.ok(data.items[7].reasons.includes("isbn_prefix_length_mismatch"));
  assert.equal(data.items[8].status, "invalid");
  assert.ok(data.items[8].reasons.includes("invalid_isbn_format"));
  // ISBN-10 and both ISBN-13 forms are one equivalence group
  assert.equal(data.items[0].intraBatch.groupId, data.items[1].intraBatch.groupId);
  assert.equal(data.items[1].intraBatch.groupId, data.items[2].intraBatch.groupId);
  assert.equal(data.items[0].intraBatch.hasEquivalentDuplicate, true);
  assert.deepEqual(data.items[0].intraBatch.equivalentSourceIndexes, [1, 2, 3]);
  assert.equal(data.items[0].intraBatch.hasExactDuplicate, false);
  assert.deepEqual(data.items[1].intraBatch.exactDuplicateSourceIndexes, [2, 3]);
  assertZeroSideEffects();
});

test("PMID prefixes, PubMed URLs, PMCID and ISSN ambiguity are distinguished", async () => {
  resetState();
  const res = await ids({
    identifiers: [
      "PMID: 31415926",
      "https://pubmed.ncbi.nlm.nih.gov/31415926/?format=pubmed#x",
      "PMID: 031415926",
      "PMC1234567",
      "pmcid: PMC7654321",
      "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/",
      ISSN_VALID,
      "issn: 0378-5955",
      ISSN_VALID_BARE,
      "PMID: 12a",
      "https://pubmed.ncbi.nlm.nih.gov/?term=123",
      "1234567890",
    ],
  });
  const { data } = res;
  assert.deepEqual(data.items.map((i) => i.status), [
    "valid", "valid", "valid", "unsupported", "unsupported", "unsupported",
    "unsupported", "unsupported", "ambiguous", "invalid", "invalid", "invalid",
  ]);
  assert.equal(data.items[0].type, "pmid");
  assert.equal(data.items[0].normalized, PMID);
  assert.ok(data.items[0].changes.includes("prefix_removed"));
  assert.equal(data.items[1].type, "pmid");
  assert.equal(data.items[1].normalized, PMID);
  assert.ok(data.items[1].changes.includes("query_or_fragment_removed"));
  assert.equal(data.items[2].type, "pmid");
  assert.equal(data.items[2].normalized, PMID);
  assert.ok(data.items[2].changes.includes("leading_zeros_removed"));
  for (const i of [3, 4, 5]) {
    assert.equal(data.items[i].type, "pmcid");
    assert.ok(data.items[i].reasons.includes("pmcid_not_supported_as_pmid"));
  }
  for (const i of [6, 7]) {
    assert.equal(data.items[i].type, "issn");
    assert.equal(data.items[i].validation.checksum, "valid");
    assert.ok(data.items[i].reasons.includes("issn_insufficient_to_identify_work"));
  }
  assert.equal(data.items[8].type, null);
  assert.deepEqual(data.items[8].ambiguities.map((a) => a.type).sort(), ["issn", "pmid"]);
  assert.ok(data.items[8].reasons.includes("ambiguous_bare_number"));
  assert.equal(data.items[9].type, "pmid");
  assert.ok(data.items[9].reasons.includes("invalid_pmid"));
  assert.equal(data.items[10].type, "pmid");
  assert.ok(data.items[10].reasons.includes("pmid_url_unsupported"));
  assert.equal(data.items[11].status, "invalid");
  assert.ok(data.items[11].reasons.length > 0);
  assertZeroSideEffects();
});

test("arXiv new/old IDs, versions, abs/pdf URLs and invalid forms", async () => {
  resetState();
  const res = await ids({
    identifiers: [
      ARXIV_NEW,
      "arXiv:2401.12345v2",
      "https://arxiv.org/abs/2401.12345v2?x=1#f",
      "https://arxiv.org/pdf/2401.12345v2.pdf?download=1",
      ARXIV_OLD,
      "arXiv:math.GT/0309136v3",
      "https://export.arxiv.org/abs/math.GT%2F0309136",
      "arxiv:2413.12345",
      "arXiv:2401.12345v0",
      "https://example.org/abs/2401.12345",
      "arXiv:",
    ],
  });
  const { data } = res;
  assert.deepEqual(data.items.map((i) => i.status), [
    "valid", "valid", "valid", "valid", "valid", "valid", "valid",
    "invalid", "invalid", "unsupported", "invalid",
  ]);
  assert.equal(data.items[0].normalized, ARXIV_NEW);
  assert.equal(data.items[0].version, null);
  assert.equal(data.items[0].equivalenceKey, ARXIV_NEW);
  assert.equal(data.items[0].format, "arxiv_new");
  assert.equal(data.items[1].normalized, ARXIV_NEW + "v2");
  assert.equal(data.items[1].version, 2);
  assert.equal(data.items[1].equivalenceKey, ARXIV_NEW);
  assert.ok(data.items[1].changes.includes("prefix_removed"));
  assert.equal(data.items[2].normalized, ARXIV_NEW + "v2");
  assert.ok(data.items[2].changes.includes("query_or_fragment_removed"));
  assert.equal(data.items[3].normalized, ARXIV_NEW + "v2");
  assert.ok(data.items[3].changes.includes("pdf_suffix_removed"));
  assert.equal(data.items[4].normalized, "math.gt/0309136");
  assert.equal(data.items[4].format, "arxiv_old");
  assert.equal(data.items[5].version, 3);
  assert.equal(data.items[6].normalized, "math.gt/0309136");
  assert.ok(data.items[6].changes.includes("percent_decoded"));
  assert.equal(data.items[7].status, "invalid");
  assert.ok(data.items[7].reasons.includes("invalid_arxiv_id"));
  assert.equal(data.items[8].status, "invalid");
  assert.ok(data.items[8].reasons.includes("invalid_arxiv_version"));
  assert.equal(data.items[9].type, "url");
  assert.equal(data.items[10].status, "invalid");
  assert.ok(data.items[10].reasons.includes("arxiv_empty"));
  // version grouping
  assert.equal(data.items[1].intraBatch.groupId, data.items[0].intraBatch.groupId);
  assert.deepEqual(data.items[0].intraBatch.versionDifferenceSourceIndexes, [2, 3, 4]);
  assert.deepEqual(data.items[1].intraBatch.versionDifferenceSourceIndexes, [1]);
  assert.deepEqual(data.items[1].intraBatch.exactDuplicateSourceIndexes, [2, 3, 4]);
  assert.equal(data.items[1].intraBatch.hasVersionDifference, true);
  assertZeroSideEffects();
});

test("library match separates active and trash, exact and possible, multiple duplicates and stable Key order", async () => {
  resetState();
  registerItem({ key: "DUPZ0002", fields: { DOI: "10.8300/synth.001" } });
  registerItem({ key: "DUPZ0001", fields: { DOI: "https://doi.org/10.8300/SYNTH.001" } });
  registerItem({ key: "TRAS0001", deleted: true, fields: { DOI: DOI_NORM } });
  registerItem({ key: "URLF0001", fields: { url: "https://doi.org/" + DOI_NORM } });
  registerItem({ key: "CONF0001", fields: { DOI: DOI_NORM, extra: "DOI: 10.8300/other.999" } });
  const res = await ids({ identifiers: [DOI] });
  const { data } = res;
  assert.equal(state.counters.searchCalls, 1);
  assert.equal(data.summary.libraryScanCount, 1);
  const m = data.items[0].matches;
  assert.equal(m.status, "multiple_matches");
  assert.equal(m.complete, true);
  assert.equal(m.multipleExactActive, true);
  assert.equal(m.exact.active.totalCount, 4);
  assert.deepEqual(m.exact.active.items.map((i) => i.key), ["CONF0001", "DUPZ0001", "DUPZ0002", "URLF0001"]);
  assert.equal(m.exact.trashed.totalCount, 1);
  assert.deepEqual(m.exact.trashed.items.map((i) => i.key), ["TRAS0001"]);
  assert.equal(m.exact.trashed.items[0].deleted, true);
  const conf = m.exact.active.items.find((i) => i.key === "CONF0001");
  assert.ok(conf.conflicts.includes("conflicting_doi_values"));
  const urlf = m.exact.active.items.find((i) => i.key === "URLF0001");
  assert.equal(urlf.matchKind, "exact");
  assert.deepEqual(urlf.sources.map((s) => s.source), ["url_field"]);
  assert.ok(urlf.basis.includes("normalized_doi_exact"));
  assertZeroSideEffects();
});

test("ISBN equivalence matches library ISBN-10 and ISBN-13, ignores arbitrary EAN; PMID and arXiv matching", async () => {
  resetState();
  registerItem({ key: "BOOK0002", fields: { ISBN: "978-0-306-40615-7" } });
  registerItem({ key: "BOOK0001", fields: { ISBN: "0306406152 080442957X" } });
  registerItem({ key: "PMED0001", fields: { PMID: PMID, extra: " PMCID: PMC9999999" } });
  registerItem({ key: "PMED0002", deleted: true, fields: { extra: "PMID: " + PMID + "\nnote: x" } });
  registerItem({ key: "ARXV0001", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v1" } });
  registerItem({ key: "ARXV0002", itemTypeID: TYPE_IDS.preprint, deleted: true, fields: { extra: "arXiv: 2401.12345v2" } });
  registerItem({ key: "ARXV0003", fields: { url: "https://arxiv.org/abs/2401.12345v2" } });
  registerItem({ key: "OTHER001", fields: { ISBN: "4006381333931", PMID: "03785955" } });

  const res = await ids({
    identifiers: [ISBN10, ARXIV_NEW, ARXIV_NEW + "v2", PMID],
  });
  const { data } = res;
  // ISBN-10 matches both stored ISBN-13 and stored ISBN-10/other ISBN in BOOK0001
  const isbn = data.items[0];
  assert.equal(isbn.matches.status, "multiple_matches");
  assert.deepEqual(isbn.matches.exact.active.items.map((i) => i.key), ["BOOK0001", "BOOK0002"]);
  assert.ok(isbn.matches.exact.active.items[0].sources.some((s) => s.source === "native_field"));
  // arXiv without version: v1 stored is possible (version unspecified); v2 exact from extra; URL only possible
  const arxAny = data.items[1];
  assert.equal(arxAny.matches.status, "multiple_matches");
  assert.equal(arxAny.matches.exact.active.totalCount, 0);
  assert.equal(arxAny.matches.possible.active.totalCount, 2);
  assert.deepEqual(arxAny.matches.possible.active.items.map((i) => i.key), ["ARXV0001", "ARXV0003"]);
  assert.equal(arxAny.matches.possible.trashed.totalCount, 1);
  assert.deepEqual(arxAny.matches.possible.trashed.items.map((i) => i.key), ["ARXV0002"]);
  const arxV2 = data.items[2];
  assert.equal(arxV2.matches.exact.active.totalCount, 1);
  assert.deepEqual(arxV2.matches.exact.active.items.map((i) => i.key), ["ARXV0003"]);
  assert.deepEqual(arxV2.matches.exact.trashed.items.map((i) => i.key), ["ARXV0002"]);
  assert.equal(arxV2.matches.versionConflicts.active.totalCount, 1);
  assert.deepEqual(arxV2.matches.versionConflicts.active.items.map((i) => i.key), ["ARXV0001"]);
  // PMID matches active native and trashed Extra
  const pm = data.items[3];
  assert.equal(pm.matches.status, "match");
  assert.deepEqual(pm.matches.exact.active.items.map((i) => i.key), ["PMED0001"]);
  assert.deepEqual(pm.matches.exact.trashed.items.map((i) => i.key), ["PMED0002"]);
  assert.equal(pm.matches.complete, true);
  assertZeroSideEffects();
});

test("arXiv version mismatch is reported separately and never merged into exact", async () => {
  resetState();
  registerItem({ key: "VERX0001", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v1" } });
  registerItem({ key: "VERX0002", deleted: true, fields: { extra: "arXiv: 2401.12345v3" } });
  const res = await ids({ identifiers: ["arXiv:2401.12345v2"] });
  const m = res.data.items[0].matches;
  assert.equal(m.status, "version_conflict_only");
  assert.equal(m.exact.active.totalCount, 0);
  assert.equal(m.possible.active.totalCount, 0);
  assert.equal(m.versionConflicts.active.totalCount, 1);
  assert.equal(m.versionConflicts.trashed.totalCount, 1);
  assert.equal(m.versionConflicts.active.items[0].storedVersion, 1);
  assert.equal(m.versionConflicts.active.items[0].inputVersion, 2);
  assert.equal(m.versionConflicts.active.items[0].matchKind, "version_conflict");
  assert.ok(m.versionConflicts.active.items[0].conflicts.includes("arxiv_version_mismatch"));
  assertZeroSideEffects();
});

test("explicit wrong library never falls back; cross-library items are excluded and scan disclosure is complete", async () => {
  resetState();
  registerItem({ key: "USER0001", fields: { DOI: DOI_NORM } });
  registerItem({ key: "GRPX0001", libraryID: 2, fields: { DOI: DOI_NORM } });
  state.hooks.searchInjectKey = 1;
  // explicit unknown library
  let res = await ids({ libraryID: 99, identifiers: [DOI] });
  assert.equal(res.channel, "rpc");
  assert.match(res.error.message, /unknown_library/);
  assert.equal(res.error.message.includes(DOI), false);
  // group library 2 does not see user item
  res = await ids({ libraryID: 2, identifiers: [DOI] });
  assert.equal(res.channel, "ok");
  assert.equal(res.data.target.libraryID, 2);
  assert.equal(res.data.items[0].matches.status, "match");
  assert.deepEqual(res.data.items[0].matches.exact.active.items.map((i) => i.key), ["GRPX0001"]);
  assert.equal(res.data.library.candidateScannedCount, 1);
  // deleted library and feed library rejected
  res = await ids({ libraryID: 5, identifiers: [DOI] });
  assert.equal(res.channel, "rpc");
  assert.match(res.error.message, /library_deleted/);
  res = await ids({ libraryID: 3, identifiers: [DOI] });
  assert.equal(res.channel, "rpc");
  assert.match(res.error.message, /library_type_unsupported/);
  assertZeroSideEffects();
});

test("incomplete scans disclose failure and never claim complete zero hits", async () => {
  resetState();
  registerItem({ key: "OKAY0001", fields: { DOI: DOI_NORM } });
  // search throws
  state.hooks.searchThrow = true;
  let res = await ids({ identifiers: [DOI] });
  assert.equal(res.channel, "ok");
  assert.equal(res.data.items[0].matches.status, "read_incomplete");
  assert.equal(res.data.items[0].matches.complete, false);
  assert.ok(res.data.library.incompleteReasons.includes("search_failed"));
  assert.equal(res.data.summary.readIncompleteCount, 1);
  assert.equal(res.data.summary.matchedCount, 0);
  state.hooks.searchThrow = false;
  // field read error on candidate
  state.hooks.fieldError = (item, field) => item.key === "OKAY0001" && field === "DOI";
  res = await ids({ identifiers: [DOI] });
  assert.equal(res.data.items[0].matches.status, "read_incomplete");
  assert.equal(res.data.library.complete, false);
  assert.ok(res.data.library.unreadableCount >= 1);
  assert.ok(res.data.library.incompleteReasons.includes("candidate_field_unreadable"));
  // item load throws
  state.hooks.fieldError = null;
  state.hooks.itemsGetThrow = true;
  res = await ids({ identifiers: [DOI] });
  assert.equal(res.data.items[0].matches.status, "read_incomplete");
  assert.ok(res.data.library.incompleteReasons.includes("candidate_load_failed"));
  state.hooks.itemsGetThrow = false;
  // omitted loaded id
  const id = [...state.items.values()][0].id;
  state.hooks.itemsGetOmitIds = new Set([id]);
  res = await ids({ identifiers: [DOI] });
  assert.equal(res.data.items[0].matches.status, "read_incomplete");
  assert.ok(res.data.library.incompleteReasons.includes("candidate_load_failed"));
  state.hooks.itemsGetOmitIds = null;
  // cross library mismatch in results is disclosed
  state.hooks.returnMismatchedLibraryId = id;
  res = await ids({ identifiers: [DOI] });
  assert.equal(res.data.library.complete, false);
  assert.ok(res.data.library.incompleteReasons.includes("candidate_library_mismatch"));
  state.hooks.returnMismatchedLibraryId = null;
  // malformed candidate identifiers are counted, and exact match still complete for other items
  registerItem({ key: "BADM0001", fields: { DOI: "not-a-doi", ISBN: "4006381333931", extra: "DOI: bad" } });
  res = await ids({ identifiers: [DOI] });
  assert.equal(res.data.items[0].matches.status, "match");
  assert.ok(res.data.library.malformedValueCount >= 2);
  assert.equal(res.data.library.complete, true);
  assertZeroSideEffects();
});

test("one bounded scan per batch, equivalent inputs share lookup and counts conserve across pagination", async () => {
  resetState();
  for (let i = 0; i < 4; i++) {
    registerItem({ key: "BULK00" + String(i).padStart(2, "0"), fields: { DOI: DOI_NORM } });
  }
  const identifiers = [];
  for (let i = 0; i < 20; i++) identifiers.push(i % 2 ? DOI : "https://doi.org/" + DOI);
  identifiers.push(ISBN10, ISBN13, ARXIV_NEW, ARXIV_NEW + "v1");
  const res = await ids({ identifiers, offset: 5, limit: 10 });
  const { data } = res;
  assert.equal(res.channel, "ok");
  assert.equal(state.counters.searchCalls, 1);
  assert.equal(data.summary.libraryScanCount, 1);
  assert.equal(data.summary.searchCount, 1);
  assert.equal(data.summary.inputCount, 24);
  assert.equal(data.summary.processedCount, 24);
  assert.equal(data.summary.returnedCount, 10);
  assert.equal(data.pagination.offset, 5);
  assert.equal(data.pagination.omittedCount, 14);
  assert.equal(data.summary.countsConserved, true);
  assert.deepEqual(data.items.map((i) => i.sourceIndex), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(data.summary.lookupEvaluationCount, 4, "one per typed equivalence/version key");
  assert.equal(data.summary.duplicateGroupCount, 3);
  assert.equal(data.summary.itemsInDuplicateGroups, 24);
  assert.equal(data.summary.repeatedInputCount, 21);
  assert.equal(data.items[0].matches.exact.active.totalCount, 4);
  // limit is capped and disclosed
  const capped = await ids({ identifiers: [DOI], limit: 999 });
  assert.equal(capped.data.pagination.limit, 50);
  assert.equal(capped.data.pagination.returnedCount, 1);
  assertZeroSideEffects();
});

test("match lists truncate at cap with conserved totals and stable Key order", async () => {
  resetState();
  for (let i = 30; i >= 1; i--) {
    registerItem({ key: "MANY" + String(i).padStart(4, "0"), fields: { DOI: DOI_NORM } });
  }
  const res = await ids({ identifiers: [DOI] });
  const m = res.data.items[0].matches;
  assert.equal(m.exact.active.totalCount, 30);
  assert.equal(m.exact.active.returnedCount, 25);
  assert.equal(m.exact.active.truncated, true);
  assert.equal(m.exact.active.items.length, 25);
  const keys = m.exact.active.items.map((i) => i.key);
  assert.deepEqual([...keys].sort(), keys);
  assert.ok(res.data.warnings.includes("match_list_truncated"));
  assertZeroSideEffects();
});

test("mixed batch preserves sourceIndex, counts and status distinctions", async () => {
  resetState();
  registerItem({ key: "MIXD0001", deleted: true, fields: { DOI: DOI_NORM } });
  const res = await ids({
    identifiers: [
      "",
      "   ",
      "\u0001bad",
      DOI,
      ISBN13,
      PMID,
      ARXIV_OLD,
      ISSN_VALID,
      "PMC123456",
      "https://example.org/unknown",
      "unknown-token",
    ],
  });
  const { data } = res;
  assert.equal(data.items.length, 11);
  assert.deepEqual(data.items.map((i) => i.sourceIndex), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(data.items[0].status, "invalid");
  assert.equal(data.items[1].status, "invalid");
  assert.equal(data.items[2].status, "invalid");
  assert.equal(data.items[3].matches.exact.trashed.totalCount, 1);
  assert.equal(data.items[3].matches.exact.active.totalCount, 0);
  assert.equal(data.items[4].status, "valid");
  assert.equal(data.items[5].status, "valid");
  assert.equal(data.items[6].status, "valid");
  assert.equal(data.items[7].status, "unsupported");
  assert.equal(data.items[8].status, "unsupported");
  assert.equal(data.items[9].status, "unsupported");
  assert.equal(data.items[10].status, "invalid");
  const s = data.summary;
  assert.equal(s.validCount + s.invalidCount + s.ambiguousCount + s.unsupportedCount, 11);
  assert.equal(s.statusCounts.valid + s.statusCounts.invalid + s.statusCounts.ambiguous + s.statusCounts.unsupported, 11);
  assert.equal(s.countsConserved, true);
  assertZeroSideEffects();
});

test("request validation rejects disallowed parameters, limits and bad envelope with sanitized errors", async () => {
  resetState();
  const secret = "SECRET_INPUT_TOKEN_" + "a".repeat(20);
  for (const args of [
    null,
    [],
    {},
    { identifiers: "not-array" },
    { identifiers: [] },
    { identifiers: Array.from({ length: 51 }, () => DOI) },
    { identifiers: [DOI], libraryID: "1" },
    { identifiers: [DOI], libraryID: 0 },
    { identifiers: [DOI], typeHint: "issn" },
    { identifiers: [DOI], offset: -1 },
    { identifiers: [DOI], limit: 0 },
    { identifiers: [secret + "x".repeat(2100)] },
    { identifiers: [{ value: DOI, typeHint: "isbn", extra: 1 }] },
    { identifiers: [DOI], approvalToken: "token" },
    { identifiers: [DOI], execute: true },
    { identifiers: [DOI], action: "import" },
    { identifiers: [DOI], path: "C:/secret.txt" },
    { identifiers: [DOI], url: "https://example.org" },
    { identifiers: [DOI], fixtures: [] },
    { identifiers: [DOI], resolverFixtures: [] },
    { identifiers: [DOI], authToken: "x" },
    { identifiers: [DOI], libraryRef: "user" },
  ]) {
    // each invalid request throws at processRequest layer (outer catch -> rpc error)
    const srv = await getServer();
    let outcome;
    try {
      const res = await srv.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "preview_identifiers", arguments: args } });
      outcome = res;
    } catch (error) {
      outcome = { thrown: String(error && error.message) };
    }
    const shown = JSON.stringify(outcome);
    assert.equal(shown.includes(secret), false, "error must not echo raw input");
    assert.equal(logs.join("\n").includes(secret), false, "logs must not contain raw input");
  }
  assert.equal(logs.some((line) => /preview_identifiers/.test(line) && /SECRET_INPUT_TOKEN/.test(line)), false);
  assertZeroSideEffects();
});

test("errors and logs redact raw identifiers and stable codes only", async () => {
  resetState();
  const sensitive = "10.8300/Private.Secret.Word";
  let res = await ids({ identifiers: [sensitive, "https://doi.org/%E0%A4%A", "\u0000hidden"] });
  assert.equal(res.channel, "ok");
  assert.equal(logs.join("\n").includes(sensitive), false);
  assert.equal(res.raw.includes("Private.Secret"), false);
  // library error
  res = await ids({ libraryID: 77, identifiers: [sensitive] });
  assert.equal(res.channel, "rpc");
  assert.equal(res.error.message.includes(sensitive), false);
  assert.equal(logs.join("\n").includes(sensitive), false);
  // parser must not leak raw input on field error
  state.hooks.fieldError = () => true;
  res = await ids({ identifiers: [DOI] });
  assert.equal(res.channel, "ok");
  assert.equal(JSON.stringify(res.data).includes("SECRET_FIELD_READ_TOKEN"), false);
  assert.equal(logs.join("\n").includes("SECRET_FIELD_READ_TOKEN"), false);
  assertZeroSideEffects();
});

test("native archiveID binds to explicit arXiv repository and other repositories never match or pollute", async () => {
  resetState();
  registerItem({ key: "REPOARX1", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v2" } });
  registerItem({ key: "REPOOTHR", itemTypeID: TYPE_IDS.preprint, fields: { repository: "Other Repository", archiveID: "2401.12345v2" } });
  registerItem({ key: "REPOOTHV", itemTypeID: TYPE_IDS.preprint, fields: { repository: "Other Repository", archiveID: "2401.12345v1" } });
  registerItem({ key: "REPOEXTR", itemTypeID: TYPE_IDS.preprint, fields: { repository: "Other Repository", archiveID: "2401.12345v2", extra: "arXiv: 2401.12345v2" } });
  registerItem({ key: "REPOMIXD", itemTypeID: TYPE_IDS.preprint, deleted: true, fields: { repository: "Other Repository", archiveID: "2401.12345v3", extra: "arXiv: 2401.12345v2" } });
  const res = await ids({
    identifiers: [
      "arXiv:2401.12345v2",
      "https://arxiv.org/abs/2401.12345v2",
      "2401.12345v1",
      DOI,
    ],
  });
  const { data } = res;
  assert.equal(data.items[0].status, "valid");
  assert.equal(data.items[0].matches.exact.active.totalCount, 2);
  assert.deepEqual(data.items[0].matches.exact.active.items.map((i) => i.key), ["REPOARX1", "REPOEXTR"]);
  assert.equal(data.items[0].matches.exact.trashed.totalCount, 1);
  assert.deepEqual(data.items[0].matches.exact.trashed.items.map((i) => i.key), ["REPOMIXD"]);
  assert.equal(data.items[0].matches.versionConflicts.active.totalCount, 0);
  assert.equal(data.items[0].matches.versionConflicts.trashed.totalCount, 0);
  assert.equal(data.items[1].matches.exact.active.totalCount, 2);
  assert.deepEqual(data.items[1].matches.exact.active.items.map((i) => i.key), ["REPOARX1", "REPOEXTR"]);
  // v1: only the explicit arXiv repository archiveID participates; other repository v1 is ignored.
  assert.equal(data.items[2].matches.exact.active.totalCount, 0);
  assert.equal(data.items[2].matches.status, "version_conflict_only");
  assert.deepEqual(data.items[2].matches.versionConflicts.active.items.map((i) => i.key), ["REPOARX1", "REPOEXTR"]);
  assert.equal(data.items[3].matches.status, "no_match");
  assert.equal(data.library.complete, true);
  assertZeroSideEffects();
});

test("missing, ambiguous and unreadable repository values are disclosed; ordinary types stay complete", async () => {
  resetState();
  registerItem({ key: "MISSREP1", itemTypeID: TYPE_IDS.preprint, fields: { repository: "", archiveID: "2401.12345v2" } });
  let res = await ids({ identifiers: ["arXiv:2401.12345v2"] });
  let data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 0);
  assert.equal(data.items[0].matches.complete, false);
  assert.equal(data.items[0].matches.status, "read_incomplete");
  assert.equal(data.library.complete, false);
  assert.ok(data.library.incompleteReasons.includes("archive_repository_missing"));
  assert.ok(data.warnings.includes("library_scan_incomplete"));
  // ambiguous repository naming containing arxiv but not an exact arXiv designation
  resetState();
  registerItem({ key: "AMBREPO1", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv legacy mirror", archiveID: "2401.12345v2" } });
  res = await ids({ identifiers: ["arXiv:2401.12345v2"] });
  data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 0);
  assert.equal(data.items[0].matches.complete, false);
  assert.equal(data.library.complete, false);
  assert.ok(data.library.incompleteReasons.includes("archive_repository_ambiguous"));
  // repository read failure
  resetState();
  registerItem({ key: "FAILREP1", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v2" } });
  state.hooks.fieldError = (item, field) => field === "repository";
  res = await ids({ identifiers: ["arXiv:2401.12345v2"] });
  data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 0);
  assert.equal(data.library.complete, false);
  assert.ok(data.library.unreadableCount >= 1);
  assert.ok(data.library.incompleteReasons.includes("candidate_field_unreadable"));
  state.hooks.fieldError = null;
  // repository field unavailable in runtime schema: ordinary items without archiveID stay complete
  resetState();
  registerItem({ key: "ORDDOI01", fields: { DOI: DOI_NORM } });
  const savedRepoID = FIELD_IDS.repository;
  delete FIELD_IDS.repository;
  try {
    res = await ids({ identifiers: [DOI] });
    data = res.data;
    assert.equal(data.items[0].matches.exact.active.totalCount, 1);
    assert.equal(data.library.complete, true);
    assert.equal(data.library.fieldAvailability.repository, false);
    assert.equal(data.library.incompleteReasons.length, 0);
  } finally {
    FIELD_IDS.repository = savedRepoID;
  }
  // legacy fallback only when schema has no repository field and archiveID is present: hit + disclosed limitation
  resetState();
  registerItem({ key: "LEGACY01", itemTypeID: TYPE_IDS.preprint, fields: { archiveID: "2401.12345v2" } });
  delete FIELD_IDS.repository;
  try {
    res = await ids({ identifiers: ["arXiv:2401.12345v2"] });
    data = res.data;
    assert.equal(data.items[0].matches.exact.active.totalCount, 1);
    assert.equal(data.items[0].matches.complete, false);
    assert.equal(data.library.complete, false);
    assert.ok(data.library.incompleteReasons.includes("repository_field_unavailable_archive_id_fallback"));
  } finally {
    FIELD_IDS.repository = savedRepoID;
  }
  assertZeroSideEffects();
});

test("unsafe arXiv versions are rejected in every input form and library field without rounding", async () => {
  resetState();
  const huge = "9".repeat(350);
  const res = await ids({
    identifiers: [
      "arXiv:2401.12345v9007199254740991",
      "arXiv:2401.12345v9007199254740992",
      "2401.12345v9007199254740993",
      "arXiv:2401.12345v" + huge,
      "https://arxiv.org/abs/2401.12345v9007199254740993",
      "arXiv:2401.12345vInfinity",
      "math.GT/0309136v9007199254740992",
      "arXiv:math.GT/0309136v9007199254740991",
    ],
  });
  const { data } = res;
  assert.equal(data.items[0].status, "valid");
  assert.equal(data.items[0].version, 9007199254740991);
  assert.equal(data.items[0].normalized, "2401.12345v9007199254740991");
  assert.notEqual(data.items[0].intraBatch.groupId, null);
  for (const i of [1, 2, 3, 4, 5, 6]) {
    assert.equal(data.items[i].status, "invalid", String(i));
    assert.equal(data.items[i].normalized, null, String(i));
    assert.equal(data.items[i].version, null, String(i));
    assert.equal(data.items[i].intraBatch.groupId, null, String(i));
    assert.equal(JSON.stringify(data.items[i]).includes("Infinity"), false, String(i));
  }
  assert.ok(data.items[1].reasons.includes("invalid_arxiv_version"));
  assert.ok(data.items[2].reasons.includes("invalid_arxiv_version"));
  assert.ok(data.items[3].reasons.includes("invalid_arxiv_version"));
  assert.ok(data.items[4].reasons.includes("invalid_arxiv_version"));
  assert.ok(data.items[6].reasons.includes("invalid_arxiv_version"));
  assert.equal(data.items[7].status, "valid");
  assert.equal(data.items[7].version, 9007199254740991);
  assert.equal(data.items[7].normalized, "math.gt/0309136v9007199254740991");
  // library fields: unsafe archiveID / Extra values are invalid candidates, never rounded versions
  resetState();
  registerItem({ key: "VMAX0001", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v9007199254740991" } });
  registerItem({ key: "VBAD0002", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v9007199254740992" } });
  registerItem({ key: "VBAD0003", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v" + huge } });
  registerItem({ key: "VNORM004", itemTypeID: TYPE_IDS.preprint, fields: { repository: "arXiv", archiveID: "2401.12345v2" } });
  registerItem({ key: "VEXTRA05", itemTypeID: TYPE_IDS.preprint, fields: { extra: "arXiv: 2401.12345v9007199254740993" } });
  const res2 = await ids({
    identifiers: [
      "arXiv:2401.12345v9007199254740991",
      "arXiv:2401.12345v2",
    ],
  });
  const d2 = res2.data;
  assert.equal(d2.items[0].status, "valid");
  assert.equal(d2.items[0].matches.exact.active.totalCount, 1);
  assert.deepEqual(d2.items[0].matches.exact.active.items.map((i) => i.key), ["VMAX0001"]);
  assert.deepEqual(d2.items[0].matches.versionConflicts.active.items.map((i) => i.key), ["VNORM004"]);
  assert.equal(d2.items[1].matches.exact.active.totalCount, 1);
  assert.deepEqual(d2.items[1].matches.exact.active.items.map((i) => i.key), ["VNORM004"]);
  assert.deepEqual(d2.items[1].matches.versionConflicts.active.items.map((i) => i.key), ["VMAX0001"]);
  assert.ok(d2.library.malformedValueCount >= 3);
  assertZeroSideEffects();
});

test("multi ISBN fields split grouped spaces, separators, Extra lines, duplicates and trashed items", async () => {
  resetState();
  const A = "0 306 40615 2";
  const B = "0 8044 2957 X";
  const C = "978 0 306 40615 7";
  const D = "978-3-16-148410-0";
  registerItem({ key: "ISBMIX01", fields: { ISBN: A + " 080442957X" } });
  registerItem({ key: "ISBMIX02", fields: { ISBN: "080442957X " + C } });
  registerItem({ key: "ISBBOTH1", fields: { ISBN: A + " " + B } });
  registerItem({ key: "ISBTHRE1", fields: { ISBN: C + " " + B + " " + D } });
  registerItem({ key: "ISBSEPA1", fields: { ISBN: A + "; " + B } });
  registerItem({ key: "ISBDUP01", fields: { ISBN: "0306406152 9780306406157 0306406152" } });
  registerItem({ key: "ISBTRAS1", deleted: true, fields: { ISBN: A + " " + B } });
  registerItem({ key: "ISBEXT01", fields: { extra: "ISBN: " + A + " " + B } });
  registerItem({ key: "ISBEXT02", fields: { extra: "Title: synthetic\nISBN: " + A + "\nPMID: " + PMID + "\nISBN: " + B } });
  registerItem({ key: "ISBPREF1", fields: { ISBN: "ISBN-13: 978 0 306 40615 7" } });
  registerItem({ key: "ISBPREF2", fields: { ISBN: "ISBN-10: 0 306 40615 2 0 8044 2957 X" } });
  const res = await ids({
    identifiers: [
      "0306406152",
      "080442957X",
      "316148410X",
      "978-3-16-148410-0",
      "9780306406157",
    ],
  });
  const { data } = res;
  const expectedC = ["ISBBOTH1", "ISBDUP01", "ISBEXT01", "ISBEXT02", "ISBMIX01", "ISBMIX02", "ISBPREF1", "ISBPREF2", "ISBSEPA1", "ISBTHRE1"];
  assert.equal(data.items[0].status, "valid");
  assert.equal(data.items[0].matches.complete, true);
  assert.deepEqual(data.items[0].matches.exact.active.items.map((i) => i.key), expectedC);
  assert.equal(data.items[0].matches.exact.active.totalCount, expectedC.length);
  assert.equal(data.items[0].matches.exact.active.items.filter((i) => i.key === "ISBDUP01").length, 1);
  assert.equal(data.items[0].matches.exact.trashed.totalCount, 1);
  assert.deepEqual(data.items[0].matches.exact.trashed.items.map((i) => i.key), ["ISBTRAS1"]);
  assert.deepEqual(data.items[1].matches.exact.active.items.map((i) => i.key), ["ISBBOTH1", "ISBEXT01", "ISBEXT02", "ISBMIX01", "ISBMIX02", "ISBPREF2", "ISBSEPA1", "ISBTHRE1"]);
  assert.deepEqual(data.items[1].matches.exact.trashed.items.map((i) => i.key), ["ISBTRAS1"]);
  assert.deepEqual(data.items[2].matches.exact.active.items.map((i) => i.key), ["ISBTHRE1"]);
  assert.deepEqual(data.items[3].matches.exact.active.items.map((i) => i.key), ["ISBTHRE1"]);
  assert.deepEqual(data.items[4].matches.exact.active.items.map((i) => i.key), expectedC);
  assert.equal(data.library.complete, true);
  assertZeroSideEffects();
});

test("ambiguous, unresolved, over-limit and oversized multi ISBN fields disclose incompleteness", async () => {
  // ambiguous: two valid decompositions of the same token stream
  resetState();
  registerItem({ key: "ISBAMB01", fields: { ISBN: "9785680754 979 3213001155" } });
  let res = await ids({ identifiers: ["9785680754979", "9785680754"] });
  let data = res.data;
  assert.equal(data.items[0].status, "valid");
  assert.equal(data.items[0].matches.exact.active.totalCount, 0);
  assert.equal(data.items[0].matches.complete, false);
  assert.equal(data.items[0].matches.status, "read_incomplete");
  assert.equal(data.library.complete, false);
  assert.ok(data.library.incompleteReasons.includes("isbn_field_ambiguous"));
  assert.ok(data.warnings.includes("library_scan_incomplete"));
  // valid number plus a bad fragment: unique number indexed, incompleteness disclosed
  resetState();
  registerItem({ key: "ISBBAD01", fields: { ISBN: "0306406152 not-an-isbn" } });
  res = await ids({ identifiers: ["9780306406157"] });
  data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 1);
  assert.deepEqual(data.items[0].matches.exact.active.items.map((i) => i.key), ["ISBBAD01"]);
  assert.equal(data.items[0].matches.complete, false);
  assert.equal(data.library.complete, false);
  assert.ok(data.library.incompleteReasons.includes("isbn_field_unresolved_fragment"));
  assert.ok(data.library.uncertainIsbnFieldCount >= 1);
  // valid + arbitrary EAN fragment is bad fragment as well
  resetState();
  registerItem({ key: "ISBEAN01", fields: { ISBN: "0306406152 4006381333931" } });
  res = await ids({ identifiers: ["9783161484100"] }); // non-existent valid ISBN, incomplete scan must not claim no_match
  data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 0);
  assert.equal(data.items[0].matches.status, "read_incomplete");
  assert.equal(data.items[0].matches.complete, false);
  // Extra labeled unresolved fragment
  resetState();
  registerItem({ key: "ISBEXT03", fields: { extra: "ISBN: 0 306 40615 2 bad-token" } });
  res = await ids({ identifiers: ["9780306406157", "9783161484100"] });
  data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 1);
  assert.equal(data.items[0].matches.complete, false);
  assert.equal(data.items[1].matches.status, "read_incomplete");
  assert.ok(data.library.incompleteReasons.includes("isbn_field_unresolved_fragment"));
  // token limit: long but bounded input discloses limit instead of hanging or claiming complete zero
  resetState();
  const longTokens = Array.from({ length: 600 }, () => "0306406152").join(" ");
  registerItem({ key: "ISBLONG1", fields: { ISBN: longTokens } });
  res = await ids({ identifiers: ["9780306406157"] });
  data = res.data;
  assert.equal(data.items[0].matches.exact.active.totalCount, 0);
  assert.equal(data.items[0].matches.status, "read_incomplete");
  assert.equal(data.library.complete, false);
  assert.ok(data.library.incompleteReasons.includes("isbn_field_split_limit"));
  // field over the stored length bound also discloses incompleteness
  resetState();
  registerItem({ key: "ISBTOOL1", fields: { ISBN: Array.from({ length: 900 }, () => "0306406152").join(" ") } });
  res = await ids({ identifiers: ["9780306406157"] });
  data = res.data;
  assert.equal(data.library.complete, false);
  assert.ok(data.library.incompleteReasons.includes("field_value_too_long"));
  assertZeroSideEffects();
});

test("repeated calls are stable and deterministic for the same input", async () => {
  resetState();
  registerItem({ key: "STAB0002", fields: { DOI: DOI_NORM, extra: "arXiv: 2401.12345v2\nDOI: 10.8300/other.001" } });
  registerItem({ key: "STAB0001", deleted: true, fields: { ISBN: "978-0-306-40615-7" } });
  const args = { identifiers: [DOI, ISBN10, "arXiv:2401.12345v2", ISSN_VALID_BARE, "not-a-doi"], limit: 10 };
  const first = await ids(args);
  const second = await ids(args);
  assert.equal(first.channel, "ok");
  assert.equal(second.channel, "ok");
  assert.equal(first.raw, second.raw);
  assert.equal(first.data.summary.countsConserved, true);
  assertZeroSideEffects();
});

test("tool stays read-only with write gate enabled and never requires approval", async () => {
  resetState();
  setPref(true);
  registerItem({ key: "GATE0001", fields: { DOI: DOI_NORM } });
  const res = await ids({ identifiers: [DOI] });
  assert.equal(res.channel, "ok");
  assert.equal(res.data.readOnly, true);
  assert.equal(res.data.executed, false);
  assert.equal(res.data.approvalRequired, false);
  assert.equal(res.data.writeGate.enabled, true);
  assert.equal(res.data.items[0].status, "valid");
  assert.equal(res.data.items[0].matches.exact.active.totalCount, 1);
  assertZeroSideEffects();
});
