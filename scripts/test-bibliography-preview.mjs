// Synthetic tests for the read-only preview_bibliography_import tool.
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
  3: [1, 3, 5, 7, 10, 11, 12, 15, 16, 18, 19],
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
  1: [1, 2, 3],
  2: [1, 2, 3],
  3: [1, 2, 4],
  4: [1, 2],
  5: [1],
  6: [1, 2],
  7: [],
  8: [],
  9: [],
};

function setPref(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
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
    "setField", "setCreators", "setType", "save", "saveTx", "erase",
    "eraseTx", "reload", "addRelatedItem", "removeRelatedItem", "addTag",
    "removeTag", "addToCollection", "removeFromCollection", "setCollections",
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
  m = /^(\d{4})\s+([A-Za-z]+)$/.exec(s);
  if (m) {
    const months = {
      january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
      july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    };
    const month = months[m[2].toLowerCase()];
    if (month) return { year: m[1], month: String(month), day: "" };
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
      getAll: trap("Items.getAll"),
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
        return state.collections.get(libraryID + ":" + key) || false;
      },
    },
    Search: FakeSearch,
    ItemTypes: {
      getTypes: () => Object.entries(TYPE_NAMES).map(([id, name]) => ({
        id: Number(id),
        name,
      })),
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
      multipartToStr: (multi) =>
        typeof multi === "string" && multi.length > 11 ? multi.slice(11) : "",
    },
    DB: {
      queryAsync: trap("DB.queryAsync"),
      executeTransaction: trap("DB.executeTransaction"),
      valueQueryAsync: trap("DB.valueQueryAsync"),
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
      'export { BIBLIOGRAPHY_PREVIEW_VERSION } from "./bibliographyPreview";\n',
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
const call = (srv, method, params) =>
  srv.processRequest({ jsonrpc: "2.0", id: 1, method, params });

async function bib(args) {
  const srv = await getServer();
  const res = await call(srv, "tools/call", {
    name: "preview_bibliography_import",
    arguments: args,
  });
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

const DOI = "10.8300/Synth.001";
const TITLE = "A Synthetic Study of Offline Previews";
const JOURNAL = "Journal of Synthetic Tests";

const RIS_TEXT = [
  "TY  - JOUR",
  "TI  - " + TITLE,
  "AU  - Lovelace, Ada",
  "AU  - {Synthetic Institute}",
  "PY  - 2024",
  "T2  - " + JOURNAL,
  "VL  - 12",
  "IS  - 3",
  "SP  - 10",
  "EP  - 20",
  "DO  - https://doi.org/" + DOI,
  "ER  - ",
].join("\r\n");

const BIBTEX_TEXT = [
  "@article{synth2024,",
  "  title = {A Synthetic Study of {Offline} Previews},",
  "  author = {Lovelace, Ada and {Synthetic Institute}},",
  "  year = {2024},",
  "  journal = {" + JOURNAL + "},",
  "  volume = {12},",
  "  number = {3},",
  "  pages = {10--20},",
  "  doi = {10.8300/Synth.001},",
  "}",
].join("\n");

const CSL_OBJECT = {
  type: "article-journal",
  id: "synth2024",
  title: TITLE,
  author: [
    { family: "Lovelace", given: "Ada" },
    { literal: "Synthetic Institute" },
  ],
  issued: { "date-parts": [[2024]] },
  "container-title": JOURNAL,
  volume: "12",
  issue: "3",
  page: "10-20",
  DOI: DOI,
};
const CSL_TEXT = JSON.stringify([CSL_OBJECT]);

test("setup sanity", () => {
  resetState();
  assert.ok(StreamableMCPServer);
  assert.equal(mod.BIBLIOGRAPHY_PREVIEW_VERSION, 1);
});

test("tools/list exposes preview_identifiers as 19th read-only tool and library_cite as 20th, 16 writes hidden, 36 enabled, keeping preview_bibliography_import as 18th", async () => {
  resetState();
  const srv = await getServer();
  setPref(false);
  let list = await call(srv, "tools/list", {});
  let names = list.result.tools.map((t) => t.name);
  assert.equal(names.length, 30);
  assert.equal(names[17], "preview_bibliography_import");
  assert.equal(names[18], "preview_identifiers");
  assert.equal(names[19], "library_cite");
  assert.deepEqual(names.slice(0, 17), [
    "get_libraries", "search_library", "search_libraries", "search_annotations",
    "get_item_details", "get_annotations", "get_content", "get_collections",
    "search_collections", "get_collection_details", "get_collection_items",
    "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
    "get_saved_searches", "preview_import",
  ]);
  const tool = list.result.tools.find((t) => t.name === "preview_bibliography_import");
  assert.ok(tool);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, "libraryRef"), false);
  for (const forbidden of ["approvalToken", "issueApproval", "execute", "action", "filePath", "path", "url", "script", "remote"]) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties, forbidden), false, forbidden);
  }
  assert.equal(tool.inputSchema.additionalProperties, false);
  const validate = new Ajv({ allErrors: true, logger: false }).compile(tool.inputSchema);
  assert.equal(validate({ text: RIS_TEXT }), true);
  assert.equal(validate({ bytes: [65, 66], format: "ris" }), true);
  assert.equal(validate({ text: "x", bytes: [65] }), false);
  assert.equal(validate({}), false);
  assert.equal(validate({ text: "x", filePath: "C:/secret.txt" }), false);
  assert.equal(validate({ text: "x", approvalToken: "token" }), false);
  assert.equal(validate({ text: "x", libraryRef: "user" }), false);
  assert.equal(validate({ bytes: [256] }), false);
  assert.equal(validate({ text: "x", format: "mods" }), false);
  setPref(true);
  list = await call(srv, "tools/list", {});
  names = list.result.tools.map((t) => t.name);
  assert.equal(names.length, 51);
  assert.ok(names.includes("review_coverage"));
  assert.ok(names.includes("record_paper_decisions"));
  assert.ok(names.includes("preview_bibliography_import"));
  assert.ok(names.includes("preview_identifiers"));
  assert.ok(names.includes("library_cite"));
  assert.ok(names.includes("write_item"));
  assert.ok(names.includes("write_library_tag"));
  assert.ok(names.includes("note_write"));
  assert.ok(names.includes("note_write_batch"));
  assert.ok(names.includes("annotate_pdf"));
  assert.ok(names.includes("reader_open"));
  assert.ok(names.includes("library_delete"));
  setPref(false);
  assertZeroSideEffects();
});

test("three formats map to equivalent Zotero fields, creators, type, DOI and date with sources", async () => {
  resetState();
  const expected = {
    title: TITLE,
    date: "2024",
    publicationTitle: JOURNAL,
    volume: "12",
    issue: "3",
    pages: "10-20",
    DOI: "10.8300/synth.001",
  };
  for (const [format, text] of [
    ["ris", RIS_TEXT],
    ["bibtex", BIBTEX_TEXT],
    ["csl-json", CSL_TEXT],
  ]) {
    const r = await bib({ text, format });
    assert.equal(r.channel, "ok", format);
    assert.equal(r.data.status, "preview_ready", format + ":" + JSON.stringify(r.data.records?.[0]?.preview?.blockers));
    assert.equal(r.data.records.length, 1);
    const rec = r.data.records[0];
    assert.equal(rec.status, "preview_ready", format);
    assert.equal(rec.preview.record.itemType, "journalArticle");
    for (const [field, value] of Object.entries(expected)) {
      assert.equal(rec.preview.record.fields[field], value, format + "." + field);
    }
    assert.deepEqual(
      rec.preview.record.creators.map((c) => [c.creatorType, c.kind, c.firstName || "", c.lastName || "", c.name || ""]),
      [
        ["author", "person", "Ada", "Lovelace", ""],
        ["author", "organization", "", "", "Synthetic Institute"],
      ],
      format,
    );
    assert.equal(typeof rec.fieldSources.title, "object", format);
    assert.ok(rec.fieldSources.title.length >= 1, format);
    assert.equal(rec.preview.readOnly, true);
    assert.equal(rec.preview.executed, false);
    assert.equal(rec.intraBatch.status, "complete");
    assert.deepEqual(rec.intraBatch.candidates, []);
  }
  assertZeroSideEffects();
});

test("RIS handles CRLF, continuation lines, repeated authors, unknown tags and field sources", async () => {
  resetState();
  const text = [
    "TY  - JOUR",
    "TI  - First Synthetic Title",
    "      continued subtitle",
    "AU  - Doe, Jane",
    "AU  - Doe, Jane",
    "AU  - Roe, Richard",
    "PY  - 2023",
    "JO  - Journal of Synthetic Tests",
    "N1  - retained note",
    "ID  - rec-1",
    "ER  - ",
    "",
    "TY  - BOOK",
    "TI  - Synthetic Book",
    "AU  - {Synthetic Publisher Group}",
    "PY  - 2020",
    "PB  - Synthetic Press",
    "SN  - 978-3-16-148410-0",
    "ER  - ",
  ].join("\n");
  const r = await bib({ text, format: "ris" });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.input.format, "ris");
  assert.equal(r.data.summary.detectedRecordCount, 2);
  assert.equal(r.data.summary.processedRecordCount, 2);
  assert.equal(r.data.summary.readyCount, 2);
  const first = r.data.records[0];
  assert.equal(first.preview.record.fields.title, "First Synthetic Title continued subtitle");
  assert.equal(first.preview.record.creators.length, 3, "duplicate author preserved");
  assert.equal(first.preview.record.creators[1].lastName, "Doe");
  assert.equal(first.fieldSources.title.length, 1);
  assert.equal(first.fieldSources.title[0].tag, "TI");
  assert.ok(first.unmapped.some((u) => u.key === "N1" && u.value === "retained note"));
  assert.ok(first.location.startLine >= 1 && first.location.endLine > first.location.startLine);
  const second = r.data.records[1];
  assert.equal(second.preview.record.itemType, "book");
  assert.equal(second.preview.record.fields.ISBN, "978-3-16-148410-0");
  assert.equal(second.preview.record.creators[0].kind, "organization");
  assertZeroSideEffects();
});

test("BibTeX handles nested braces, quoted commas, escapes, organizations, duplicate keys and macros/crossref", async () => {
  resetState();
  const text = [
    "% leading comment",
    "@article{dupKey,",
    "  title = {Nested {Braces {Deep}} and a, comma},",
    "  author = {Lovelace, Ada and {Synthetic Institute}},",
    "  journal = \"Journal, with comma\",",
    "  year = 2024,",
    "  note = {Escaped \\& and \\_ and {\\textbf{untrusted}} \\input{do-not-open}},",
    "  file = {/secret/local/attachment.pdf},",
    "  doi = {10.8300/dup1},",
    "}",
    "@article{dupKey,",
    "  title = {Second Duplicate Key Entry},",
    "  author = {Roe, Richard},",
    "  year = {2024},",
    "  doi = {10.8300/dup2},",
    "}",
    "@article{macroEntry,",
    "  title = {Macro Entry},",
    "  author = {Doe, Jane},",
    "  year = 2024,",
    "  journal = journalMacro,",
    "}",
    "@article{crossrefEntry,",
    "  title = {Crossref Entry},",
    "  author = {Doe, Jane},",
    "  year = 2024,",
    "  crossref = {parentKey},",
    "}",
  ].join("\n");
  const r = await bib({ text, format: "bibtex" });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.summary.processedRecordCount, 4);
  const first = r.data.records[0];
  assert.equal(first.preview.record.fields.title, "Nested Braces Deep and a, comma");
  assert.equal(first.preview.record.fields.publicationTitle, "Journal, with comma");
  assert.ok(first.warnings.includes("latex_command_preserved"));
  assert.ok(first.unmapped.some((u) => u.key === "file" && u.redacted === true));
  assert.equal(JSON.stringify(first.unmapped).includes("/secret/local"), false, "local pointer redacted");
  assert.ok(first.blockers.some((b) => b.code === "duplicate_citation_key"));
  assert.equal(r.data.records[1].status, "blocked");
  assert.ok(r.data.records[1].blockers.some((b) => b.code === "duplicate_citation_key"));
  assert.ok(r.data.records[2].status === "blocked");
  assert.ok(r.data.records[2].blockers.some((b) => b.code === "unsupported_macro"));
  assert.ok(r.data.records[3].blockers.some((b) => b.code === "unsupported_crossref"));
  assertZeroSideEffects();
});

test("BibTeX pagination fields normalize ranges and malformed entry is isolated", async () => {
  resetState();
  const text = [
    "@article{good1,",
    "  title = {Good Record},",
    "  author = {Doe, Jane},",
    "  year = {2024},",
    "  pages = {1--9},",
    "}",
    "@article{broken,",
    "  title = {Broken Record},",
    "  author = {Doe, Jane},",
    "  year = {2024},",
    "  volume = {1},",
    "  pages = {1--8},",
    "  journal = {Unclosed",
    "@article{afterBroken,",
    "  title = {After Broken},",
    "  author = {Doe, Jane},",
    "  year = {2024},",
    "}",
  ].join("\n");
  const r = await bib({ text, format: "bibtex" });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.records[0].status, "preview_ready");
  assert.equal(r.data.records[0].preview.record.fields.pages, "1-9");
  assert.ok(r.data.records.some((x) => x.status === "parse_error"));
  const balanced = Object.values(r.data.summary).every((v) => typeof v !== "number" || Number.isFinite(v));
  assert.ok(balanced);
  assert.equal(
    r.data.summary.readyCount + r.data.summary.incompleteCount + r.data.summary.blockedCount +
      r.data.summary.parseErrorCount + r.data.summary.needsReviewCount,
    r.data.summary.processedRecordCount,
  );
  assertZeroSideEffects();
});

test("CSL JSON handles single object, date-parts, bad element isolation and structure errors", async () => {
  resetState();
  const single = await bib({ text: JSON.stringify(CSL_OBJECT), format: "csl-json" });
  assert.equal(single.data.records.length, 1);
  assert.equal(single.data.records[0].status, "preview_ready");
  assert.equal(single.data.records[0].preview.record.fields.date, "2024");

  const fullDate = await bib({
    format: "csl-json",
    text: JSON.stringify({
      type: "article-journal",
      title: "Full Date Study",
      author: [{ family: "Lovelace", given: "Ada" }],
      issued: { "date-parts": [[2024, 2, 29]] },
    }),
  });
  assert.equal(fullDate.data.records[0].preview.record.fields.date, "2024-02-29");

  const mixed = await bib({
    format: "csl-json",
    text: JSON.stringify([
      CSL_OBJECT,
      { type: "article-journal", title: "Bad Author", author: "not-an-array" },
      "not-an-object",
      { type: "unknown-type", title: "Unsupported Type" },
      { type: "article-journal", title: "Bad Date", issued: { "date-parts": [[2024, 13]] } },
    ]),
  });
  assert.equal(mixed.channel, "ok");
  assert.equal(mixed.data.summary.processedRecordCount, 5);
  assert.equal(mixed.data.records[0].status, "preview_ready");
  assert.equal(mixed.data.records[1].status, "blocked");
  assert.equal(mixed.data.records[2].status, "parse_error");
  assert.equal(mixed.data.records[3].status, "blocked");
  assert.ok(mixed.data.records[3].blockers.some((b) => b.code === "unsupported_item_type"));
  assert.equal(mixed.data.records[4].status, "blocked");
  assert.ok(mixed.data.records[4].blockers.some((b) => b.code.includes("date")));

  const invalid = await bib({ format: "csl-json", text: "[{" });
  assert.equal(invalid.channel, "ok");
  assert.equal(invalid.data.status, "input_error");
  assert.ok(invalid.data.inputErrors.some((e) => e.code === "invalid_json"));
  assertZeroSideEffects();
});

test("explicit reference list parses structured lines, line citations, and flags uncertain/identifier-only", async () => {
  resetState();
  const text = [
    JSON.stringify({
      type: "article-journal",
      title: "Structured JSON Line",
      authors: ["Lovelace, Ada", "{Synthetic Institute}"],
      year: 2024,
      journal: JOURNAL,
      doi: "10.8300/refjson",
    }),
    "author: Doe, Jane | title: Structured Key Value | year: 2023 | journal: Journal of Synthetic Tests | doi: 10.8300/refkv",
    "Lovelace, Ada. (2024). Line Citation Title. Journal of Synthetic Tests. doi:10.8300/refline",
    "10.8300/identifieronly",
    "An indeterminate free text fragment without any clear citation structure at all",
    "Author A (2024). Uncertain line without clear source",
  ].join("\n");
  const r = await bib({ text, format: "reference-list" });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.summary.detectedRecordCount, 6);
  assert.equal(r.data.summary.readyCount >= 3, true, JSON.stringify(r.data.records.map((x) => [x.status, x.blockers])));
  const recs = r.data.records;
  assert.equal(recs[0].preview.record.fields.title, "Structured JSON Line");
  assert.equal(recs[0].preview.record.creators.length, 2);
  assert.equal(recs[0].preview.record.creators[1].kind, "organization");
  assert.equal(recs[1].preview.record.fields.title, "Structured Key Value");
  assert.equal(recs[1].preview.record.fields.volume, undefined);
  assert.equal(recs[2].preview.record.fields.title, "Line Citation Title");
  assert.equal(recs[2].preview.record.fields.date, "2024");
  assert.equal(recs[2].preview.record.fields.DOI, "10.8300/refline");
  assert.equal(recs[3].status, "needs_review");
  assert.equal(recs[3].review.kind, "identifier_only");
  assert.equal(recs[3].preview, null);
  assert.equal(recs[4].status, "needs_review");
  assert.equal(recs[4].review.kind, "unstructured_reference");
  assert.equal(recs[4].preview, null);
  assertZeroSideEffects();
});

test("encoding: text BOM, UTF-8 bytes with BOM, UTF-16LE/BE and BOM-less bytes decode; bad bytes are rejected loudly", async () => {
  resetState();
  const utf8 = new TextEncoder().encode(RIS_TEXT);
  const bom8 = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8]);
  const utf16le = new Uint8Array(2 + RIS_TEXT.length * 2);
  utf16le[0] = 0xff; utf16le[1] = 0xfe;
  for (let i = 0; i < RIS_TEXT.length; i += 1) {
    const c = RIS_TEXT.charCodeAt(i);
    utf16le[2 + i * 2] = c & 0xff;
    utf16le[2 + i * 2 + 1] = c >> 8;
  }
  const utf16be = new Uint8Array(2 + RIS_TEXT.length * 2);
  utf16be[0] = 0xfe; utf16be[1] = 0xff;
  for (let i = 0; i < RIS_TEXT.length; i += 1) {
    const c = RIS_TEXT.charCodeAt(i);
    utf16be[2 + i * 2] = c >> 8;
    utf16be[2 + i * 2 + 1] = c & 0xff;
  }
  for (const [label, args, expectedEncoding] of [
    ["textBom", { text: "\ufeff" + RIS_TEXT }, "utf-8"],
    ["utf8Bom", { bytes: [...bom8] }, "utf-8"],
    ["utf8NoBom", { bytes: [...utf8] }, "utf-8"],
    ["utf16le", { bytes: [...utf16le] }, "utf-16le"],
    ["utf16be", { bytes: [...utf16be] }, "utf-16be"],
  ]) {
    const r = await bib(args);
    assert.equal(r.channel, "ok", label);
    assert.equal(r.data.status, "preview_ready", label + ":" + JSON.stringify(r.data.inputErrors));
    assert.equal(r.data.input.encoding, expectedEncoding, label);
    assert.equal(r.data.records[0].preview.record.fields.title, TITLE, label);
  }
  for (const [label, bytes] of [
    ["badUtf8", [0x54, 0x49, 0x20, 0xc3, 0x28]],
    ["overlong", [0xc0, 0xaf]],
    ["surrogateUtf8", [0xed, 0xa0, 0x80]],
    ["oddUtf16", [0xff, 0xfe, 0x41]],
    ["loneUtf16Surrogate", [0x00, 0xd8]],
  ]) {
    const r = await bib({ bytes });
    assert.equal(r.channel, "ok", label);
    assert.equal(r.data.status, "input_error", label);
    assert.equal(r.data.records.length, 0, label);
    assert.ok(r.data.inputErrors.length >= 1, label);
  }
  const empty = await bib({ text: "   \r\n\t" });
  assert.equal(empty.data.status, "input_error");
  assert.equal(empty.data.inputErrors[0].code, "empty_input");
  const mismatch = await bib({ bytes: [...utf16le], encoding: "utf-8" });
  assert.equal(mismatch.data.status, "input_error");
  assertZeroSideEffects();
});

test("format auto-detection, explicit priority, mixed and undetermined inputs report clear reasons", async () => {
  resetState();
  const autoRis = await bib({ text: RIS_TEXT });
  assert.equal(autoRis.data.input.format, "ris");
  const autoBib = await bib({ text: BIBTEX_TEXT });
  assert.equal(autoBib.data.input.format, "bibtex");
  const autoCsl = await bib({ text: CSL_TEXT });
  assert.equal(autoCsl.data.input.format, "csl-json");
  const autoPlain = await bib({ text: "just some plain words without structure" });
  assert.equal(autoPlain.data.status, "input_error");
  assert.ok(autoPlain.data.inputErrors.some((e) => e.code === "format_undetermined"));
  const explicitMismatch = await bib({ text: BIBTEX_TEXT, format: "ris" });
  assert.equal(explicitMismatch.data.status, "input_error");
  assert.ok(explicitMismatch.data.inputErrors.some((e) => e.code === "format_mismatch" || e.code === "mixed_format"));
  const mixed = await bib({ text: RIS_TEXT + "\n@article{x, title={Y}}\n" });
  assert.equal(mixed.data.status, "input_error");
  assert.ok(mixed.data.inputErrors.some((e) => e.code === "mixed_format"));
  assertZeroSideEffects();
});

test("intra-batch duplicates use normalized DOI/title/year/author and never claim zero when incomplete", async () => {
  resetState();
  const text = JSON.stringify([
    {
      type: "article-journal", id: "a",
      title: "Same Synthetic Title", author: [{ family: "Lovelace", given: "Ada" }],
      issued: { "date-parts": [[2024]] }, DOI: "10.8300/DUP.1",
    },
    {
      type: "article-journal", id: "b",
      title: "Different Synthetic Title", author: [{ family: "Other", given: "Bob" }],
      issued: { "date-parts": [[2020]] }, DOI: "https://doi.org/10.8300/dup.1",
    },
    {
      type: "article-journal", id: "c",
      title: "Same Synthetic Title", author: [{ family: "Lovelace", given: "Ada" }],
      issued: { "date-parts": [[2024]] }, DOI: "10.8300/other",
    },
    {
      type: "book", id: "d",
      publisher: "Synthetic Press",
    },
  ]);
  const r = await bib({ text, format: "csl-json" });
  assert.equal(r.channel, "ok");
  const recs = r.data.records;
  assert.deepEqual(recs[0].intraBatch.candidates.map((c) => c.sourceIndex), [2, 3]);
  const byIndex = new Map(recs[0].intraBatch.candidates.map((c) => [c.sourceIndex, c]));
  assert.equal(byIndex.get(2).classification, "exact_doi_match");
  assert.ok(byIndex.get(2).basis.includes("normalized_doi_exact"));
  assert.equal(byIndex.get(3).conflicts.includes("different_doi"), true);
  assert.equal(recs[1].intraBatch.candidates[0].classification, "exact_doi_match");
  assert.equal(recs[3].intraBatch.complete, false);
  assert.ok(recs[3].intraBatch.reasons.includes("insufficient_request_identifiers"));
  assert.equal(recs[0].intraBatch.complete, false);
  assert.ok(recs[0].intraBatch.reasons.includes("batch_incomparable_records"));
  assertZeroSideEffects();
});

test("library dedupe reuses a single bounded candidate index across all records", async () => {
  resetState();
  registerItem({
    key: "ACTIVE01",
    fields: { title: TITLE, DOI: DOI, date: "2024" },
    creators: [person("Ada", "Lovelace")],
  });
  registerItem({
    key: "TRASH001",
    deleted: true,
    fields: { title: "Trashed Synthetic Title", DOI: "10.8300/trashed", date: "2024" },
  });
  const text = JSON.stringify([
    CSL_OBJECT,
    {
      type: "article-journal",
      title: "A Second Offline Study",
      author: [{ family: "Doe", given: "Jane" }],
      issued: { "date-parts": [[2022]] },
      DOI: "10.8300/second",
    },
    {
      type: "article-journal",
      title: "Trashed Synthetic Title",
      author: [{ family: "Roe", given: "Rick" }],
      issued: { "date-parts": [[2024]] },
      DOI: "10.8300/third",
    },
  ]);
  const r = await bib({ text, format: "csl-json", limit: 10 });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.summary.libraryScanCount, 1, "one library scan for three records");
  assert.equal(state.counters.searchCalls, 1);
  assert.equal(state.counters.itemLoadCalls, 1);
  assert.ok(r.data.summary.candidateScannedCount >= 2);
  assert.equal(r.data.records[0].preview.dedupe.exact.active.items[0].key, "ACTIVE01");
  assert.equal(r.data.records[0].preview.dedupe.complete, true);
  assert.equal(r.data.records[1].preview.dedupe.risk.level, "none");
  assert.equal(r.data.records[2].preview.dedupe.weak.trashed.items[0].key, "TRASH001");
  assertZeroSideEffects();
});

test("collection and library boundaries reuse M04a blockers without creating anything", async () => {
  resetState();
  registerCollection({ key: "COLAAAA1" });
  registerCollection({ key: "COLTRASH", deleted: true });
  registerCollection({ key: "COLGROUPX", libraryID: 2 });
  const ok = await bib({ text: RIS_TEXT, format: "ris", collectionKeys: ["COLAAAA1"] });
  assert.equal(ok.data.records[0].status, "preview_ready");
  assert.equal(ok.data.records[0].preview.collections[0].valid, true);
  for (const key of ["COLMISSIN", "COLTRASH", "COLGROUPX"]) {
    const r = await bib({ text: RIS_TEXT, format: "ris", collectionKeys: [key] });
    assert.equal(r.data.records[0].status, "blocked", key);
    assert.ok(r.data.records[0].blockers.length > 0, key);
  }
  const readOnlyLibrary = await bib({ text: RIS_TEXT, format: "ris", libraryID: 2 });
  assert.equal(readOnlyLibrary.channel, "ok");
  assert.equal(readOnlyLibrary.data.records[0].status, "blocked");
  assert.equal(readOnlyLibrary.data.records[0].preview.target.permissions.editable, false);
  const unknown = await bib({ text: RIS_TEXT, format: "ris", libraryID: 999 });
  assert.equal(unknown.channel, "rpc");
  assert.equal(unknown.error.code, -32603);
  assert.match(unknown.error.message, /preview_bibliography_import|preview_import/);
  assert.equal(JSON.stringify(logs).includes("SECRET"), false);
  assertZeroSideEffects();
});

test("limits reject oversized input, bad bytes, deep nesting, too many records and paginate output with conservation", async () => {
  resetState();
  const tooBig = await bib({ text: "T".repeat(524289) });
  assert.equal(tooBig.channel, "rpc");
  assert.match(tooBig.error.message, /preview_bibliography_import rejected|too_large/);
  const badBytes = await bib({ bytes: [1, 256] });
  assert.equal(badBytes.channel, "rpc");
  const deep = await bib({ text: "[".repeat(80) + "]".repeat(80), format: "csl-json" });
  assert.equal(deep.data.status, "input_error");
  assert.ok(deep.data.inputErrors.some((e) => e.code === "nesting_depth_exceeded"));
  const many = [];
  for (let i = 0; i < 201; i += 1) {
    many.push({ type: "article-journal", title: "Record " + i, DOI: "10.8300/m" + i });
  }
  const over = await bib({ text: JSON.stringify(many), format: "csl-json" });
  assert.equal(over.data.status, "input_error");
  assert.ok(over.data.inputErrors.some((e) => e.code === "record_limit_exceeded"));
  assert.equal(over.data.summary.detectedRecordCount, 201);
  assert.equal(over.data.summary.processedRecordCount, 0);
  assert.equal(over.data.summary.omittedRecordCount, 201);
  const page = await bib({ text: CSL_TEXT, format: "csl-json", offset: 0, limit: 1 });
  assert.equal(page.data.records.length, 1);
  assert.equal(page.data.pagination.truncated, false);
  const pageOver = await bib({ text: CSL_TEXT, format: "csl-json", offset: 5, limit: 1 });
  assert.equal(pageOver.data.records.length, 0);
  assert.equal(pageOver.data.summary.returnedRecordCount, 0);
  assert.equal(pageOver.data.records.length + pageOver.data.pagination.omittedCount, pageOver.data.summary.processedRecordCount);
  assertZeroSideEffects();
});

test("per-record blockers, invalid fields and script markup do not leak sentinels into logs or errors", async () => {
  resetState();
  const sentinel = "SENTINEL_RAW_VALUE_7f3a";
  const text = [
    "TY  - JOUR",
    "TI  - " + sentinel,
    "AU  - Doe, Jane",
    "PY  - 2024",
    "DO  - not-a-doi-" + sentinel,
    "ER  - ",
    "TY  - JOUR",
    "TI  - <script>alert(1)</script>",
    "ER  - ",
  ].join("\n");
  const r = await bib({ text, format: "ris" });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.records.length, 2);
  assert.equal(r.data.records[0].status, "blocked");
  assert.ok(r.data.records[0].blockers.some((b) => b.code === "invalid_identifier"));
  assert.equal(r.data.records[1].status, "blocked");
  assert.ok(r.data.records[1].blockers.some((b) => b.code === "unsafe_content"));
  assert.equal(logs.join("\n").includes(sentinel), false, "logs never contain raw input");
  const bad = await bib({ text: RIS_TEXT, format: "ris", approvalToken: "no" });
  assert.equal(bad.channel, "rpc");
  assert.equal(JSON.stringify(logs).includes("approvalToken"), false);
  assertZeroSideEffects();
});

test("malformed request shapes fail sanitized at the tool boundary", async () => {
  resetState();
  for (const args of [
    {},
    { text: RIS_TEXT, bytes: [1] },
    { text: 42 },
    { bytes: "abc" },
    { text: RIS_TEXT, format: "unknown" },
    { text: RIS_TEXT, offset: -1 },
    { text: RIS_TEXT, limit: 0 },
    { text: RIS_TEXT, encoding: "utf-16le" },
    { text: RIS_TEXT, unknown: true },
  ]) {
    const r = await bib(args);
    assert.equal(r.channel, "rpc", JSON.stringify(args).slice(0, 80));
    assert.equal(r.error.code, -32603);
    assert.equal(typeof r.error.message, "string");
  }
  assertZeroSideEffects();
});

test("CSL accessed is access-only semantics and never invents publication date or date conflict", async () => {
  resetState();
  const base = { type: "article-journal", title: "Accessed Semantics Synthetic" };
  const accessOnly = await bib({
    format: "csl-json",
    text: JSON.stringify([{ ...base, accessed: { "date-parts": [[2025]] } }, { ...base, title: "Second Accessed Record" }]),
  });
  assert.equal(accessOnly.data.records[0].status, "preview_ready");
  assert.equal(accessOnly.data.records[0].preview.record.fields.date, undefined);
  assert.equal(accessOnly.data.records[0].sourceConflicts.some((c) => c.field === "date"), false);
  assert.ok(accessOnly.data.records[0].unmapped.some((u) => u.key === "accessed" && /access/i.test(String(u.reason || ""))));
  assert.ok(accessOnly.data.records[0].warnings.some((w) => w.includes("access")));
  assert.equal(accessOnly.data.records[0].preview.dedupe.requestBasis.year, false);
  assert.equal(accessOnly.data.records[1].status, "preview_ready");

  const both = await bib({
    format: "csl-json",
    text: JSON.stringify([{ ...base, issued: { "date-parts": [[2020]] }, accessed: { "date-parts": [[2025]] } }]),
  });
  assert.equal(both.data.records[0].status, "preview_ready");
  assert.equal(both.data.records[0].preview.record.fields.date, "2020");
  assert.equal(both.data.records[0].sourceConflicts.some((c) => c.field === "date"), false);
  assert.ok(both.data.records[0].unmapped.some((u) => u.key === "accessed"));

  // When the native schema supports accessDate, map it independently, never as date.
  const nextFieldId = Math.max(...Object.keys(FIELD_NAMES).map(Number)) + 1;
  FIELD_IDS.accessDate = nextFieldId;
  FIELD_NAMES[nextFieldId] = "accessDate";
  TYPE_FIELDS[1].push(nextFieldId);
  try {
    const supported = await bib({
      format: "csl-json",
      text: JSON.stringify({ ...base, issued: { "date-parts": [[2020]] }, accessed: { "date-parts": [[2025, 6, 15]] } }),
    });
    assert.equal(supported.data.records[0].status, "preview_ready");
    assert.equal(supported.data.records[0].preview.record.fields.date, "2020");
    assert.equal(supported.data.records[0].preview.record.fields.accessDate, "2025-06-15");
    assert.equal(supported.data.records[0].sourceConflicts.some((c) => c.field === "date"), false);
    assert.ok(supported.data.records[0].fieldSources.accessDate.length >= 1);
  } finally {
    delete FIELD_IDS.accessDate;
    delete FIELD_NAMES[nextFieldId];
    TYPE_FIELDS[1] = TYPE_FIELDS[1].filter((id) => id !== nextFieldId);
  }
  assertZeroSideEffects();
});

test("CSL date-parts validates all range endpoints, calendar days and literal/date-parts conflicts", async () => {
  resetState();
  const validRange = await bib({
    format: "csl-json",
    text: JSON.stringify([
      { type: "article-journal", title: "Valid Range", issued: { "date-parts": [[2020], [2021]] } },
      { type: "article-journal", title: "Valid Leap Range", issued: { "date-parts": [[2024, 2, 29], [2024, 3, 1]] } },
    ]),
  });
  assert.equal(validRange.data.records[0].status, "preview_ready");
  assert.equal(validRange.data.records[0].preview.record.fields.date, "2020");
  assert.ok(validRange.data.records[0].warnings.includes("date_range_start_used"));
  assert.ok(validRange.data.records[0].unmapped.some((u) => /end|range/i.test(String(u.reason || ""))));
  assert.equal(validRange.data.records[1].status, "preview_ready");
  assert.equal(validRange.data.records[1].preview.record.fields.date, "2024-02-29");

  for (const [label, issued] of [
    ["badSecondType", { "date-parts": [[2023], ["invalid"]] }],
    ["badSecondCalendar", { "date-parts": [[2024, 2, 29], [2023, 2, 29]] }],
    ["badSecondMonth", { "date-parts": [[2020], [2021, 13]] }],
    ["emptyEndpoint", { "date-parts": [[2020], []] }],
    ["tooManyParts", { "date-parts": [[2020, 1, 1, 1]] }],
  ]) {
    const r = await bib({
      format: "csl-json",
      text: JSON.stringify([{ type: "article-journal", title: label, issued }, { type: "article-journal", title: "After Bad Range" }]),
    });
    assert.equal(r.data.records[0].status, "blocked", label + " status");
    assert.notEqual(r.data.records[0].status, "preview_ready", label);
    assert.equal(r.data.records[1].status, "preview_ready", label + " isolation");
    assert.equal(r.data.records.length, 2, label);
  }

  const mixed = await bib({
    format: "csl-json",
    text: JSON.stringify([
      { type: "article-journal", title: "Conflict Date", issued: { literal: "2020", "date-parts": [[2022]] } },
      { type: "article-journal", title: "Conflict Next" },
    ]),
  });
  assert.notEqual(mixed.data.records[0].status, "preview_ready");
  assert.ok(mixed.data.records[0].blockerCodes.includes("date_literal_parts_conflict") || mixed.data.records[0].warnings.some((w) => /conflict|mixed/.test(w)));
  assert.equal(mixed.data.records[1].status, "preview_ready");
  assert.equal(mixed.data.records.length, 2);

  const partial = await bib({
    format: "csl-json",
    text: JSON.stringify([
      { type: "article-journal", title: "Partial Date", issued: { "date-parts": [[2020, 5]] } },
      { type: "article-journal", title: "Missing Date" },
    ]),
  });
  assert.equal(partial.data.records[0].status, "preview_ready");
  assert.equal(partial.data.records[0].preview.record.fields.date, "2020-05");
  assert.ok(partial.data.records[0].warnings.includes("partial_date"));
  assert.equal(partial.data.records[1].status, "preview_ready");
  assert.equal(partial.data.records[1].preview.record.fields.date, undefined);
  assertZeroSideEffects();
});

test("CSL and reference-list creator literal plus family/given is reported as an identity conflict", async () => {
  resetState();
  const csl = await bib({
    format: "csl-json",
    text: JSON.stringify([
      { type: "article-journal", title: "Mixed Author CSL", author: [{ literal: "Institute", family: "Lee", given: "Ann" }] },
      { type: "article-journal", title: "Person Still Works", author: [{ family: "Lee", given: "Ann" }] },
      { type: "article-journal", title: "Org Still Works", author: [{ literal: "Institute" }] },
    ]),
  });
  assert.notEqual(csl.data.records[0].status, "preview_ready");
  assert.ok(csl.data.records[0].blockerCodes.includes("creator_literal_name_conflict") || csl.data.records[0].warnings.some((w) => /conflict|mixed/.test(w)));
  assert.ok(csl.data.records[0].unmapped.length >= 1);
  assert.equal(csl.data.records[1].status, "preview_ready");
  assert.equal(csl.data.records[1].preview.record.creators[0].kind, "person");
  assert.equal(csl.data.records[2].status, "preview_ready");
  assert.equal(csl.data.records[2].preview.record.creators[0].kind, "organization");

  const refText = [
    JSON.stringify({ type: "article-journal", title: "Mixed Author Ref", authors: [{ literal: "Institute", family: "Lee" }] }),
    JSON.stringify({ type: "article-journal", title: "Valid Ref After Mixed", authors: ["Lovelace, Ada", "{Synthetic Institute}"] }),
  ].join("\n");
  const ref = await bib({ format: "reference-list", text: refText });
  assert.equal(ref.data.records.length, 2);
  assert.notEqual(ref.data.records[0].status, "preview_ready");
  assert.ok(ref.data.records[0].blockerCodes.includes("creator_literal_name_conflict"));
  assert.ok(ref.data.records[0].unmapped.length >= 1);
  assert.equal(ref.data.records[1].status, "preview_ready");
  assert.equal(ref.data.records[1].preview.record.creators.length, 2);
  assert.equal(ref.data.records[1].preview.record.creators[1].kind, "organization");
  assertZeroSideEffects();
});

test("JSON-decoded lone surrogates and control characters are rejected while valid pairs and newlines stay", async () => {
  resetState();
  const base = { type: "article-journal", title: "Decoded Character Base" };
  const cases = [
    ["highSurrogate", { title: "\ud800" }, false],
    ["lowSurrogate", { title: "\udc00" }, false],
    ["keySurrogate", { "\ud800key": "x" }, false],
    ["controlChar", { title: "Bad\u0001Title" }, false],
    ["validPair", { title: "Valid \ud83d\udcd6" }, true],
    ["validNewline", { title: "Line one\nLine two" }, true],
  ];
  for (const [label, extra, expectReady] of cases) {
    const record = { ...base, ...extra };
    const r = await bib({
      format: "csl-json",
      text: JSON.stringify([record, { ...base, title: "After " + label }]),
    });
    assert.equal(r.channel, "ok", label);
    assert.equal(r.data.records.length, 2, label);
    if (expectReady) {
      assert.equal(r.data.records[0].status, "preview_ready", label);
      if (label === "validPair") assert.equal(r.data.records[0].preview.record.fields.title, "Valid \ud83d\udcd6");
      if (label === "validNewline") assert.equal(r.data.records[0].preview.record.fields.title, "Line one Line two");
    } else {
      assert.notEqual(r.data.records[0].status, "preview_ready", label);
      assert.equal(r.data.records[0].parse.ok, false, label);
      assert.equal(r.data.records[1].status, "preview_ready", label + " isolation");
      assert.equal(JSON.stringify(r.data).includes("After " + label), true);
    }
    assert.equal(r.data.summary.countsConserved, true, label);
    assert.equal(r.data.summary.recordCountsBalanced, true, label);
  }
  assertZeroSideEffects();
});

test("reference-list JSON lines enforce nesting depth 32 and decoded character checks with isolation", async () => {
  resetState();
  const makeNested = (levels) => {
    let value = 1;
    for (let i = 0; i < levels; i += 1) value = [value];
    return JSON.stringify({ type: "article-journal", title: "Depth " + levels, extra: value });
  };
  // Root object is depth 1; extra arrays add levels. Total depth = 1 + levels.
  const atLimit = makeNested(31);
  const overLimit = makeNested(32);
  const ref = JSON.stringify({ type: "article-journal", title: "After Depth Line" });
  const at = await bib({ format: "reference-list", text: atLimit + "\n" + ref });
  assert.equal(at.data.records[0].status, "preview_ready");
  assert.equal(at.data.records[1].status, "preview_ready");
  const over = await bib({ format: "reference-list", text: overLimit + "\n" + ref });
  assert.equal(over.data.records.length, 2);
  assert.equal(over.data.records[0].status, "parse_error");
  assert.equal(over.data.records[0].parse.error.code, "nesting_depth_exceeded");
  assert.equal(over.data.records[1].status, "preview_ready");
  assert.equal(over.data.records[1].sourceIndex, 2);
  assert.equal(over.data.summary.countsConserved, true);
  assert.equal(over.data.summary.recordCountsBalanced, true);
  assert.equal(over.data.summary.intraBatchComplete, false);
  assert.ok(over.data.records[1].intraBatch.complete === false);

  const sentinel = "SENTINEL_JSON_LINE_4a8c";
  const badSurrogate = JSON.stringify({ type: "article-journal", title: "\ud800", extra: sentinel });
  const sur = await bib({ format: "reference-list", text: badSurrogate + "\n" + ref });
  assert.equal(sur.data.records.length, 2);
  assert.equal(sur.data.records[0].status, "parse_error");
  assert.equal(sur.data.records[1].status, "preview_ready");
  assert.equal(sur.data.summary.countsConserved, true);
  assert.equal(JSON.stringify(sur.error || {}).includes(sentinel), false);
  assert.equal(logs.join("\n").includes(sentinel), false);

  const badControl = JSON.stringify({ type: "article-journal", title: "Bad\u0002Title" });
  const ctrl = await bib({ format: "reference-list", text: badControl + "\n" + ref });
  assert.equal(ctrl.data.records[0].status, "parse_error");
  assert.equal(ctrl.data.records[1].status, "preview_ready");
  assertZeroSideEffects();
});

test("same title with different accessed years has no publication year dedupe signal", async () => {
  resetState();
  registerItem({
    key: "NOSIGNAL",
    fields: { title: "Accessed Year Dedupe Title", DOI: "", date: "2025" },
    creators: [person("Ann", "Lee")],
  });
  const text = JSON.stringify([
    { type: "article-journal", title: "Accessed Year Dedupe Title", author: [{ family: "Lee", given: "Ann" }], accessed: { "date-parts": [[2019]] } },
    { type: "article-journal", title: "Accessed Year Dedupe Title", author: [{ family: "Lee", given: "Ann" }], accessed: { "date-parts": [[2025]] } },
  ]);
  const r = await bib({ format: "csl-json", text, limit: 10 });
  assert.equal(r.data.records[0].status, "preview_ready");
  assert.equal(r.data.records[0].preview.record.fields.date, undefined);
  assert.equal(r.data.records[0].preview.dedupe.requestBasis.year, false);
  assert.equal(r.data.records[0].preview.dedupe.weak.active.items[0].signals.year, "request_missing");
  const cand = r.data.records[0].intraBatch.candidates.find((c) => c.sourceIndex === 2);
  assert.ok(cand);
  assert.equal(cand.signals.year, "both_missing");
  assert.equal(cand.conflicts.includes("year_mismatch"), false);
  assertZeroSideEffects();
});
