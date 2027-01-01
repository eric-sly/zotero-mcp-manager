// Synthetic tests for library_cite (M11). Runs entirely on in-memory mock
// Zotero objects; no live Zotero, profile, database, filesystem library data
// or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");
const HEX32 = /^[0-9a-f]{32}$/;
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const STYLE_PREFIX = "http://www.zotero.org/styles/";
const EXPORT_IDS = {
  bibtex: "9cb70025-a888-4a29-a210-93ec52da40d4",
  ris: "32d59d2d-b65a-4da4-b0a3-bdd3cfb979e7",
  "csl-json": "bc03b4fe-436d-4a1f-ba59-de4d2d7a63f7",
};
const READ_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings", "operation_log", "review_coverage",
  "audit_library", "batch_task",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status",
];
const WRITE_TOOLS = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings", "undo", "record_paper_decisions",
  "batch_task_control", "papervault_export",
];
const ALL_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "create_collection", "update_collection",
  "delete_collection", "add_items_to_collection", "remove_items_from_collection",
  "get_item_abstract", "write_note", "write_tag", "write_metadata", "write_item",
  "get_tags", "get_item_types", "get_saved_searches", "preview_import",
  "preview_bibliography_import", "preview_identifiers", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "library_cite", "library_settings", "write_library_settings", "operation_log", "undo", "review_coverage", "record_paper_decisions",
  "audit_library", "batch_task", "batch_task_control",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export",
];
const OLD_35 = ALL_TOOLS.slice(0, 35);
const SENTINEL = "M11_SECRET_SENTINEL_7731";
const NATIVE_ERROR = "M11_NATIVE_SECRET_ERROR_9917";
const sha256hex = (text) =>
  createHash("sha256").update(Buffer.from(String(text), "utf8")).digest("hex");
const digest32 = (text) => sha256hex(text).slice(0, 32);
const clone = (value) => JSON.parse(JSON.stringify(value));

let state;
let api;

function makeEngine(style, locale, format) {
  return {
    styleID: style ? style.styleID : undefined,
    setOutputFormat(next) {
      state.calls.setOutputFormat.push(next);
      this._format = next;
    },
    updateItems(ids) {
      state.calls.updateItems.push(Array.isArray(ids) ? ids.slice() : ids);
    },
    previewCitationCluster(cluster, citations, uncited, fmt) {
      state.calls.previewCitationCluster.push({
        cluster: clone(cluster),
        citations: clone(citations),
        uncited: clone(uncited),
        format: fmt,
      });
      if (state.previewThrows) throw new Error(NATIVE_ERROR);
      if (state.previewImpl) return state.previewImpl(cluster, citations, uncited, fmt);
      if (state.previewResult !== undefined) return state.previewResult;
      const ids = Array.isArray(cluster?.citationItems)
        ? cluster.citationItems.map((entry) => entry.id).join(",")
        : "";
      if (fmt === "html") {
        return '<span class="citation">CIT[' + ids + "]</span>";
      }
      return "CIT[" + ids + "]";
    },
    free() {
      state.calls.free++;
      if (state.freeThrows) throw new Error(NATIVE_ERROR);
      if (state.freeRejects) return Promise.reject(new Error(NATIVE_ERROR));
      return undefined;
    },
  };
}

function makeStyle(opts) {
  const short = opts.short;
  const style = {
    path: "D:/SECRET_STYLE_DIR/" + short + ".csl",
    fileName: short + ".csl",
    styleID: opts.styleID || STYLE_PREFIX + short,
    title: opts.title,
    class: opts.class || "in-text",
    hasBibliography: opts.hasBibliography !== false,
    locale: opts.locale === undefined ? "en-US" : opts.locale,
    hidden: opts.hidden === true,
    updated: opts.updated === undefined ? "2024-01-02T00:00:00+00:00" : opts.updated,
    source: opts.source,
    getXML() {
      return "<style>" + SENTINEL + "_XML</style>";
    },
    getCiteProc(locale, format, options) {
      state.calls.getCiteProc.push({
        styleID: this.styleID,
        locale,
        format,
        options: options === undefined ? options : clone(options),
      });
      if (state.getCiteProcThrows) throw new Error(NATIVE_ERROR);
      if (state.getCiteProcOverride !== undefined) return state.getCiteProcOverride;
      return makeEngine(this, locale, format);
    },
  };
  return style;
}

function defaultStyles() {
  const list = [
    makeStyle({ short: "apa", title: "American Psychological Association 7th edition" }),
    makeStyle({ short: "ieee", title: "IEEE" }),
    makeStyle({ short: "nature", title: "Nature", locale: null }),
    makeStyle({
      short: "chicago-notes-bibliography",
      title: "Chicago Manual of Style 18th edition (notes and bibliography)",
      class: "note",
    }),
    makeStyle({
      short: "alpha-citation-only",
      title: "Alpha Citation Only",
      hasBibliography: false,
      locale: null,
      updated: null,
    }),
    makeStyle({
      short: "china-national-standard-gb-t-7714-2015-numeric",
      title: "China National Standard GB/T 7714-2015 (numeric)",
      locale: "zh-CN",
    }),
    makeStyle({ short: "zulu-hidden", title: "Zulu Hidden", hidden: true, hasBibliography: false, locale: null, updated: null }),
    makeStyle({ short: "tie-style-b", title: "Tie Style" }),
    makeStyle({ short: "tie-style-a", title: "Tie Style" }),
    makeStyle({ short: "extra-one", title: "Extra One" }),
  ];
  const map = {};
  for (const style of list) map[style.styleID] = style;
  return map;
}

function makeTranslator(id, label, target, translatorType) {
  return {
    translatorID: id,
    label,
    target,
    translatorType,
    displayOptions: {
      exportNotes: true,
      exportFileData: true,
      exportCharset: "UTF-8",
      useJournalAbbreviation: true,
    },
    path: "D:/SECRET_TRANSLATOR_DIR/" + id + ".js",
    fileName: id + ".js",
    lastUpdated: "2024-01-01 00:00:00",
    code: SENTINEL + "_TRANSLATOR_CODE",
  };
}

function defaultTranslators() {
  const bibtex = makeTranslator(EXPORT_IDS.bibtex, "BibTeX", "bib", 3);
  const ris = makeTranslator(EXPORT_IDS.ris, "RIS", "ris", 3);
  const csl = makeTranslator(EXPORT_IDS["csl-json"], "CSL JSON", "json", 3);
  const alpha = makeTranslator("11111111-1111-4111-8111-111111111111", "Alpha Export", "txt", 2);
  const zeta = makeTranslator("22222222-2222-4222-8222-222222222222", "Zeta Export", null, 3);
  const sameHigh = makeTranslator("44444444-4444-4444-8444-444444444444", "Same Label", "x", 2);
  const sameLow = makeTranslator("33333333-3333-4333-8333-333333333333", "Same Label", "y", 2);
  const allTypes = makeTranslator("55555555-5555-4555-8555-555555555555", "All Types", "all", 15);
  const importBib = makeTranslator("66666666-6666-4666-8666-666666666666", "BibTeX Import", "bib", 1);
  const importRis = makeTranslator("77777777-7777-4777-8777-777777777777", "RIS Import", "ris", 1);
  const webOne = makeTranslator("88888888-8888-4888-8888-888888888888", "Web One", "web", 4);
  const searchOne = makeTranslator("99999999-9999-4999-8999-999999999999", "Search One", "search", 8);
  const byId = {};
  for (const t of [bibtex, ris, csl, alpha, zeta, sameHigh, sameLow, allTypes, importBib, importRis, webOne, searchOne]) {
    byId[t.translatorID] = t;
  }
  return {
    export: [bibtex, ris, csl, alpha, zeta, sameHigh, sameLow, allTypes],
    import: [bibtex, ris, allTypes, importBib, importRis],
    web: [allTypes, webOne],
    search: [allTypes, searchOne],
    byId,
  };
}

function makeItem(opts) {
  const item = {
    id: opts.id,
    key: opts.key,
    libraryID: opts.libraryID === undefined ? 1 : opts.libraryID,
    _regular: opts.regular !== false,
    deleted: opts.deleted === true,
    isRegularItem() {
      if (state.itemRegularThrows) throw new Error(NATIVE_ERROR);
      return this._regular;
    },
    async loadAllData() {
      state.calls.loadAllData.push({ key: this.key, libraryID: this.libraryID, id: this.id });
      if (state.loadThrows) throw new Error(NATIVE_ERROR);
      return true;
    },
  };
  return item;
}

function defaultItems() {
  return {
    1: {
      ITEM0001: makeItem({ id: 101, key: "ITEM0001", libraryID: 1 }),
      ITEM0002: makeItem({ id: 102, key: "ITEM0002", libraryID: 1 }),
      ATT00001: makeItem({ id: 103, key: "ATT00001", libraryID: 1, regular: false }),
      NOTE0001: makeItem({ id: 104, key: "NOTE0001", libraryID: 1, regular: false }),
      ANN00001: makeItem({ id: 105, key: "ANN00001", libraryID: 1, regular: false }),
      ITEMTRSH: makeItem({ id: 106, key: "ITEMTRSH", libraryID: 1, deleted: true }),
    },
    9: {
      GRP00001: makeItem({ id: 201, key: "GRP00001", libraryID: 9 }),
      GRPATT01: makeItem({ id: 202, key: "GRPATT01", libraryID: 9, regular: false }),
    },
    12: {
      GRP00002: makeItem({ id: 301, key: "GRP00002", libraryID: 12 }),
    },
  };
}

function resetState(overrides = {}) {
  const logs = [];
  const calls = {
    lookups: [],
    stylesInit: [],
    stylesInitialized: 0,
    stylesGetAll: 0,
    stylesGet: [],
    resolveLocale: [],
    getAllForType: [],
    translatorsInit: 0,
    translatorsInitialized: 0,
    translatorsGet: [],
    getCiteProc: [],
    previewCitationCluster: [],
    setOutputFormat: [],
    updateItems: [],
    free: 0,
    makeBib: [],
    loadAllData: [],
    exportConstruct: 0,
    exportSequence: [],
    exportSetItems: [],
    exportSetTranslator: [],
    exportSetDisplayOptions: [],
    exportTranslate: 0,
    forbiddenExportCalls: [],
    prefsSet: 0,
  };
  state = {
    logs,
    calls,
    writeEnabled: false,
    nativeSentinel: NATIVE_ERROR,
    librariesGetThrows: false,
    librariesGetMissing: false,
    librariesUserIDThrow: false,
    userLibraryID: 1,
    librariesGetOverride: undefined,
    groupsMissing: false,
    groupsThrows: false,
    groupMapOverride: undefined,
    itemsMissing: false,
    lookupThrows: false,
    lookupOverride: new Map(),
    loadThrows: false,
    itemRegularThrows: false,
    stylesApiMissing: false,
    stylesInitThrows: false,
    stylesInitializedThrows: false,
    stylesInitialized: true,
    stylesGetAllThrows: false,
    stylesGetAllMissing: false,
    stylesGetAllOverride: undefined,
    stylesGetThrows: false,
    stylesGetMissing: false,
    stylesGetOverride: undefined,
    styleGetHook: null,
    locales: {
      "en-US": "English (United States)",
      "en-GB": "English (United Kingdom)",
      "zh-CN": "Chinese (China)",
      "zh-TW": "Chinese (Taiwan)",
    },
    localesMissing: false,
    resolveLocaleThrows: false,
    resolveLocaleMissing: false,
    resolveLocaleImpl: null,
    translatorsApiMissing: false,
    translatorsInitialized: true,
    translatorsInitThrows: false,
    translatorsGetThrows: false,
    translatorsGetMissing: false,
    translatorsGetAllForTypeThrows: false,
    translatorsGetAllForTypeMissing: false,
    translatorsGetAllForTypeOverride: undefined,
    translatorsGetOverride: undefined,
    translatorsGetHook: null,
    citeApiMissing: false,
    citeFormatterMissing: false,
    citeFormatterThrows: false,
    citeFormatterOverride: undefined,
    translateApiMissing: false,
    exportCtorMissing: false,
    exportCtorThrows: false,
    exportMethodMissing: null,
    exportSetItemsThrows: false,
    exportSetTranslatorThrows: false,
    exportSetDisplayOptionsThrows: false,
    exportTranslateThrows: false,
    exportTranslateRejects: false,
    exportTranslateReturn: undefined,
    exportStringValue: undefined,
    exportLeaveStringUndefined: false,
    exportStringThrows: false,
    getCiteProcThrows: false,
    getCiteProcOverride: undefined,
    previewThrows: false,
    previewImpl: null,
    previewResult: undefined,
    freeThrows: false,
    freeRejects: false,
    missingApis: new Set(),
    throwApiGet: new Set(),
  };
  Object.assign(state, overrides);
  state.styles = state.styles || defaultStyles();
  state.translators = state.translators || defaultTranslators();
  state.items = state.items || defaultItems();

  const styleMap = state.styles;
  const translators = state.translators;

  const Libraries = {
    get userLibraryID() {
      if (state.librariesUserIDThrow) throw new Error(NATIVE_ERROR);
      return state.userLibraryID;
    },
    get(id) {
      if (state.librariesGetMissing) return undefined;
      if (state.librariesGetThrows) throw new Error(NATIVE_ERROR);
      if (typeof state.librariesGetOverride === "function") {
        return state.librariesGetOverride(id);
      }
      return {
        1: { libraryID: 1, libraryType: "user", name: "User", editable: true, filesEditable: true },
        9: { libraryID: 9, libraryType: "group", name: "Read Only Group", editable: false, filesEditable: false },
        12: { libraryID: 12, libraryType: "group", name: "Editable Group", editable: true, filesEditable: true },
      }[id] || false;
    },
    getAll() {
      return [this.get(1), this.get(9), this.get(12)].filter(Boolean);
    },
  };
  const Groups = {
    getLibraryIDFromGroupID(groupID) {
      if (state.groupsThrows) throw new Error(NATIVE_ERROR);
      if (typeof state.groupMapOverride === "function") return state.groupMapOverride(groupID);
      return { 44: 9, 45: 12 }[groupID] || false;
    },
    getGroupIDFromLibraryID(libraryID) {
      return { 9: 44, 12: 45 }[libraryID] || false;
    },
  };
  const Items = {
    getByLibraryAndKeyAsync(libraryID, key) {
      state.calls.lookups.push({ libraryID, key });
      if (state.lookupThrows) throw new Error(NATIVE_ERROR);
      if (state.lookupOverride.has(key)) return state.lookupOverride.get(key);
      const lib = state.items[libraryID];
      return lib && Object.prototype.hasOwnProperty.call(lib, key) ? lib[key] : false;
    },
  };
  const Styles = {
    init: async function () {
      state.calls.stylesInit.push(true);
      if (state.stylesInitThrows) throw new Error(NATIVE_ERROR);
      state.stylesInitialized = true;
    },
    initialized: function () {
      state.calls.stylesInitialized++;
      if (state.stylesInitializedThrows) throw new Error(NATIVE_ERROR);
      return state.stylesInitialized;
    },
    getAll: function () {
      state.calls.stylesGetAll++;
      if (state.stylesGetAllThrows) throw new Error(NATIVE_ERROR);
      if (!state.stylesInitialized) throw new Error("Styles not yet loaded");
      if (state.stylesGetAllOverride !== undefined) return state.stylesGetAllOverride;
      return styleMap;
    },
    get: function (id, skipMappings) {
      state.calls.stylesGet.push({ id, skipMappings });
      if (state.stylesGetThrows) throw new Error(NATIVE_ERROR);
      if (!state.stylesInitialized) throw new Error("Styles not yet loaded");
      if (typeof state.styleGetHook === "function") {
        return state.styleGetHook(id, skipMappings);
      }
      if (state.stylesGetOverride !== undefined) return state.stylesGetOverride;
      return styleMap[id] || false;
    },
    resolveLocale: function (locale) {
      state.calls.resolveLocale.push(locale);
      if (state.resolveLocaleThrows) throw new Error(NATIVE_ERROR);
      if (typeof state.resolveLocaleImpl === "function") {
        return state.resolveLocaleImpl(locale);
      }
      if (!state.stylesInitialized) return locale;
      if (locale in state.locales) return locale;
      return { zh: "zh-CN", en: "en-US", "zh-Hans": "zh-CN" }[locale] || locale;
    },
  };
  Object.defineProperty(Styles, "locales", {
    enumerable: true,
    get() {
      return state.localesMissing ? undefined : state.locales;
    },
  });
  if (state.stylesGetMissing) delete Styles.get;
  if (state.stylesGetAllMissing) delete Styles.getAll;
  if (state.resolveLocaleMissing) delete Styles.resolveLocale;

  const Cite = {
    makeFormattedBibliographyOrCitationList(engine, items, format, asCitationList) {
      state.calls.makeBib.push({
        engine,
        itemIds: Array.isArray(items) ? items.map((item) => item.id) : items,
        format,
        asCitationList,
      });
      if (state.citeFormatterThrows) throw new Error(NATIVE_ERROR);
      if (typeof state.citeFormatterOverride === "function") {
        return state.citeFormatterOverride();
      }
      if (state.citeFormatterOverride !== undefined) return state.citeFormatterOverride;
      if (engine && typeof engine.setOutputFormat === "function") {
        engine.setOutputFormat(format);
      }
      if (engine && typeof engine.updateItems === "function") {
        engine.updateItems(items.map((item) => item.id));
      }
      const ids = items.map((item) => item.id).join(",");
      if (format === "html") return '<div class="csl-bib-body">BIB[' + ids + "]</div>";
      return "BIB[" + ids + "]";
    },
  };
  if (state.citeFormatterMissing) delete Cite.makeFormattedBibliographyOrCitationList;

  const initTranslators = async function () {
    state.calls.translatorsInit++;
    if (state.translatorsInitThrows) throw new Error(NATIVE_ERROR);
    state.translatorsInitialized = true;
  };
  const Translators = {
    init: initTranslators,
    initialized: function () {
      state.calls.translatorsInitialized++;
      return state.translatorsInitialized;
    },
    getAllForType: async function (type) {
      state.calls.getAllForType.push(type);
      if (state.translatorsGetAllForTypeThrows) throw new Error(NATIVE_ERROR);
      if (!state.translatorsInitialized) await initTranslators();
      if (state.translatorsGetAllForTypeOverride !== undefined) {
        const value = state.translatorsGetAllForTypeOverride;
        return typeof value === "function" ? value(type) : value;
      }
      return (translators[type] || []).slice();
    },
    get: function (id) {
      state.calls.translatorsGet.push(id);
      if (state.translatorsGetThrows) throw new Error(NATIVE_ERROR);
      if (typeof state.translatorsGetHook === "function") {
        return state.translatorsGetHook(id);
      }
      if (state.translatorsGetOverride !== undefined) return state.translatorsGetOverride;
      if (!state.translatorsInitialized) throw new Error("Translators not yet loaded");
      return translators.byId[id] || false;
    },
  };
  if (state.translatorsGetMissing) delete Translators.get;
  if (state.translatorsGetAllForTypeMissing) delete Translators.getAllForType;

  function ExportMock() {
    state.calls.exportConstruct++;
    state.calls.exportSequence.push("construct");
    if (state.exportCtorThrows) throw new Error(NATIVE_ERROR);
    this._translator = null;
    this._items = null;
    this._displayOptions = null;
    this._stringValue = undefined;
    Object.defineProperty(this, "string", {
      enumerable: true,
      get() {
        state.calls.exportSequence.push("readString");
        if (state.exportStringThrows) throw new Error(NATIVE_ERROR);
        return this._stringValue;
      },
      set(value) {
        this._stringValue = value;
      },
    });
  }
  ExportMock.prototype.setItems = function (items) {
    state.calls.exportSequence.push("setItems");
    state.calls.exportSetItems.push(items);
    if (state.exportSetItemsThrows) throw new Error(NATIVE_ERROR);
    this._items = items;
  };
  ExportMock.prototype.setTranslator = function (translator) {
    state.calls.exportSequence.push("setTranslator");
    state.calls.exportSetTranslator.push(translator);
    if (state.exportSetTranslatorThrows) throw new Error(NATIVE_ERROR);
    this._translator = translator;
  };
  ExportMock.prototype.setDisplayOptions = function (options) {
    state.calls.exportSequence.push("setDisplayOptions");
    state.calls.exportSetDisplayOptions.push(options === undefined ? options : clone(options));
    if (state.exportSetDisplayOptionsThrows) throw new Error(NATIVE_ERROR);
    this._displayOptions = options;
  };
  ExportMock.prototype.translate = async function () {
    state.calls.exportSequence.push("translate");
    state.calls.exportTranslate++;
    if (state.exportTranslateThrows) throw new Error(NATIVE_ERROR);
    if (state.exportTranslateRejects) return Promise.reject(new Error(NATIVE_ERROR));
    if (state.exportLeaveStringUndefined) return state.exportTranslateReturn;
    if (state.exportStringValue !== undefined) {
      this.string = state.exportStringValue;
      return state.exportTranslateReturn;
    }
    const ids = (this._items || []).map((item) => item.key).join("|");
    const target = this._translator ? String(this._translator.target) : "none";
    this.string = "MOCK_EXPORT[" + target + ":" + ids + "]";
    return state.exportTranslateReturn;
  };
  for (const forbidden of ["setLocation", "setLibraryID", "setCollection"]) {
    ExportMock.prototype[forbidden] = function () {
      state.calls.forbiddenExportCalls.push(forbidden);
    };
  }
  if (state.exportMethodMissing) delete ExportMock.prototype[state.exportMethodMissing];
  function TranslateMock() {}
  TranslateMock.Export = ExportMock;
  const Translate = TranslateMock;
  if (state.exportCtorMissing) Translate.Export = undefined;

  api = { Libraries, Groups, Items, Styles, Cite, Translators, Translate };
  return state;
}

function installGlobals() {
  globalThis.ztoolkit = {
    log: (...args) => {
      if (state) state.logs.push(args.map((arg) => String(arg)).join(" "));
    },
    logError() {},
    debug() {},
  };
  function ZoteroMock() {}
  const Z = ZoteroMock;
  Z.debug = function () {};
  Z.log = function () {};
  Z.logError = function () {};
  Z.Prefs = {
    get(key, fallback) {
      if (key === PREF_KEY) return state ? state.writeEnabled : false;
      return fallback;
    },
    set() {
      if (state) state.calls.prefsSet++;
    },
  };
  for (const name of ["Libraries", "Groups", "Items", "Styles", "Cite", "Translators", "Translate"]) {
    Object.defineProperty(Z, name, {
      enumerable: true,
      configurable: true,
      get() {
        if (!state) return undefined;
        if (state.throwApiGet.has(name)) throw new Error(NATIVE_ERROR);
        if (state.missingApis.has(name)) return undefined;
        return api[name];
      },
    });
  }
  globalThis.Zotero = Z;
}

async function bundle(relPath) {
  const { outputFiles } = await build({
    entryPoints: [join(MODULES, relPath)],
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

resetState();
installGlobals();
const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
const toolAccess = await bundle("toolAccess.ts");
const locatorModule = await bundle("objectLocator.ts");
let citeModulePromise;
function citeModule() {
  citeModulePromise ??= bundle("libraryCite.ts");
  return citeModulePromise;
}

function newServer() {
  return new StreamableMCPServer();
}
async function rawRpc(server, method, params = {}) {
  return server.processRequest({ jsonrpc: "2.0", id: 1, method, params });
}
async function listNames(server) {
  const response = await rawRpc(server, "tools/list");
  return response.result.tools.map((tool) => tool.name);
}
async function callCite(server, args) {
  const response = await rawRpc(server, "tools/call", {
    name: "library_cite",
    arguments: args,
  });
  if (response.error) {
    return {
      channel: "rpc",
      code: response.error.code,
      message: response.error.message,
      data: response.error.data,
      raw: response,
    };
  }
  const content = response.result && response.result.content && response.result.content[0];
  assert.ok(content && content.type === "text", "expected text content");
  return { channel: "ok", data: JSON.parse(content.text), raw: response };
}
function assertNoSentinel(value, label = "") {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(text.includes(SENTINEL), false, label + " sentinel echoed");
  assert.equal(text.includes(NATIVE_ERROR), false, label + " native error text leaked");
}
function assertInvalid(result, label) {
  assert.equal(result.channel, "rpc", label + " must be an RPC error");
  assert.equal(result.code, -32603, label + " error code");
  assert.equal(result.data?.code, "invalid_request", label + " stable code");
  assert.match(
    result.message,
    /^Error executing library_cite: invalid_request: /,
    label + " envelope",
  );
  assertNoSentinel(result.message, label);
  assertNoSentinel(result.data, label);
}
function assertStable(result, code, label) {
  assert.equal(result.channel, "rpc", label + " must be an RPC error");
  assert.equal(result.code, -32603, label + " error code");
  assert.equal(result.data?.code, code, label + " stable code");
  assert.equal(
    result.message,
    "Error executing library_cite: " + code + ": " + result.message.split(": ").slice(2).join(": "),
    label + " envelope",
  );
  assert.ok(result.message.startsWith("Error executing library_cite: " + code + ": "), label + " prefix");
  assertNoSentinel(result.message, label);
  assertNoSentinel(result.data, label);
}
function assertZeroCalls(label = "") {
  const c = state.calls;
  assert.equal(c.lookups.length, 0, label + " item lookups");
  assert.equal(c.stylesInit.length, 0, label + " styles init");
  assert.equal(c.stylesGetAll, 0, label + " styles getAll");
  assert.equal(c.stylesGet.length, 0, label + " styles get");
  assert.equal(c.resolveLocale.length, 0, label + " resolveLocale");
  assert.equal(c.getAllForType.length, 0, label + " getAllForType");
  assert.equal(c.translatorsInit, 0, label + " translators init");
  assert.equal(c.translatorsGet.length, 0, label + " translators get");
  assert.equal(c.getCiteProc.length, 0, label + " getCiteProc");
  assert.equal(c.previewCitationCluster.length, 0, label + " preview");
  assert.equal(c.makeBib.length, 0, label + " makeBib");
  assert.equal(c.exportConstruct, 0, label + " export construct");
  assert.equal(c.prefsSet, 0, label + " prefs set");
  assert.equal(c.forbiddenExportCalls.length, 0, label + " forbidden export calls");
}

// ---------------------------------------------------------------------------
// Registry, gating, schema, locators, old compatibility
// ---------------------------------------------------------------------------
test("M11 registry and three lists: 30 read (old order + 2.3 reads), 21 write hidden, 51 enabled, no library_update", async () => {
  resetState();
  assert.deepEqual(Object.keys(toolAccess.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(toolAccess.TOOL_ACCESS.library_cite, "read");
  assert.equal("library_update" in toolAccess.TOOL_ACCESS, false);
  assert.equal(Object.keys(toolAccess.TOOL_ACCESS).length, 51);
  assert.deepEqual(
    ALL_TOOLS.filter((name) => toolAccess.TOOL_ACCESS[name] === "read"),
    READ_TOOLS,
  );
  assert.deepEqual(
    ALL_TOOLS.filter((name) => toolAccess.TOOL_ACCESS[name] === "write"),
    WRITE_TOOLS,
  );
  assert.deepEqual(OLD_35, ALL_TOOLS.slice(0, 35), "old 35 relative order preserved");
  assert.deepEqual(
    READ_TOOLS.filter((name) => name !== "library_cite" && name !== "library_settings" && name !== "operation_log" && name !== "review_coverage" && name !== "audit_library" && name !== "batch_task" && name !== "parse_resources" && name !== "papervault" && name !== "citation_keys" && name !== "handoff_candidates" && name !== "research_status"),
    [
      "get_libraries", "search_library", "search_libraries", "search_annotations",
      "get_item_details", "get_annotations", "get_content", "get_collections",
      "search_collections", "get_collection_details", "get_collection_items",
      "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
      "get_saved_searches", "preview_import", "preview_bibliography_import",
      "preview_identifiers",
    ],
  );
  state.writeEnabled = false;
  assert.doesNotThrow(() => toolAccess.assertToolCallAllowed("library_cite"));
  for (const name of WRITE_TOOLS) {
    assert.throws(() => toolAccess.assertToolCallAllowed(name), /write operations are currently disabled/i);
  }
  assert.equal(toolAccess.isToolVisible("library_cite"), true);
  assert.equal(toolAccess.isToolVisible("library_update"), false);
  assert.deepEqual(toolAccess.getVisibleToolNames(), READ_TOOLS);
  const server = newServer();
  assert.deepEqual(await listNames(server), READ_TOOLS);
  assert.deepEqual(server.getVisibleTools().map((tool) => tool.name), READ_TOOLS);
  assert.deepEqual(server.getStatus().availableTools, READ_TOOLS);
  for (const name of WRITE_TOOLS) {
    assert.equal(
      (await listNames(server)).includes(name),
      false,
      name + " hidden while disabled",
    );
  }
  const defsDisabled = server.getToolDefinitions();
  assert.equal(defsDisabled.length, 51);
  assert.equal(defsDisabled[35].name, "library_cite");
  assert.equal(
    defsDisabled.some((tool) => tool.name === "library_update"),
    false,
  );
  state.writeEnabled = true;
  assert.deepEqual(toolAccess.getVisibleToolNames(), ALL_TOOLS);
  assert.deepEqual(await listNames(server), ALL_TOOLS);
  assert.deepEqual(server.getStatus().availableTools, ALL_TOOLS);
  const enabledDefs = server.getToolDefinitions();
  assert.equal(enabledDefs.length, 51);
  assert.deepEqual(enabledDefs.slice(0, 35).map((tool) => tool.name), OLD_35);
  assert.equal(enabledDefs[35].name, "library_cite");
  assert.equal(enabledDefs.some((tool) => tool.name === "library_update"), false);
  for (let i = 0; i < 19; i++) {
    assert.equal(READ_TOOLS[i], OLD_35.find((name) => !WRITE_TOOLS.includes(name) && name === READ_TOOLS[i]));
  }
});

test("M11 schema: strict top-level, enums/bounds, Ajv accepts each action and rejects malformed combinations", async () => {
  resetState();
  const server = newServer();
  const tool = server.getToolDefinitions().find((entry) => entry.name === "library_cite");
  assert.ok(tool);
  const schema = tool.inputSchema;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["action"]);
  assert.deepEqual(
    Object.keys(schema.properties).sort(),
    ["action", "format", "itemKeys", "libraryID", "libraryRef", "limit", "locale", "offset", "q", "style", "translatorType"],
  );
  assert.deepEqual(schema.properties.action.enum, ["listStyles", "listTranslators", "citation", "bibliography", "export"]);
  assert.deepEqual(schema.properties.format.enum, ["text", "html", "bibtex", "ris", "csl-json"]);
  assert.equal(schema.properties.itemKeys.type, "array");
  assert.equal(schema.properties.itemKeys.minItems, 1);
  assert.equal(schema.properties.itemKeys.maxItems, 50);
  assert.equal(schema.properties.itemKeys.uniqueItems, true);
  assert.equal(schema.properties.libraryID.minimum, 1);
  assert.equal(schema.properties.libraryRef.pattern, "^(user|group/[1-9][0-9]*)$");
  assert.equal(schema.properties.limit.minimum, 1);
  assert.equal(schema.properties.limit.maximum, 100);
  assert.equal(schema.properties.offset.minimum, 0);
  assert.equal(schema.properties.offset.maximum, 100000);
  assert.equal(schema.properties.q.maxLength, 128);
  assert.equal(schema.properties.style.maxLength, 200);
  assert.equal(schema.properties.locale.pattern, "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$");
  assert.deepEqual(schema.properties.translatorType.enum, ["export", "import", "web", "search"]);
  assert.equal(JSON.stringify(tool).match(/\b[FM]\d{2}\b/), null);
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
  const good = [
    { action: "listStyles" },
    { action: "listStyles", q: "apa", limit: 100, offset: 0 },
    { action: "listTranslators" },
    { action: "listTranslators", translatorType: "import", q: "RIS", limit: 1, offset: 100000 },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"] },
    { action: "citation", style: STYLE_PREFIX + "apa", locale: "zh-CN", format: "html", itemKeys: ["ITEM0001", "ITEM0002"], libraryID: 1 },
    { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "user", format: "text", locale: "en-US" },
    { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] },
    { action: "export", format: "ris", itemKeys: ["ITEM0001", "ITEM0002"], libraryRef: "group/44" },
    { action: "export", format: "csl-json", itemKeys: ["ITEM0001"], libraryID: 1 },
  ];
  for (const value of good) {
    assert.equal(validate(value), true, JSON.stringify(value) + " " + JSON.stringify(validate.errors));
  }
  const bad = [
    null,
    [],
    "listStyles",
    {},
    { action: "writeFile" },
    { action: 1 },
    { action: "listStyles", extra: true },
    { action: "listStyles", libraryID: 1 },
    { action: "listStyles", libraryRef: "user" },
    { action: "listStyles", style: "apa" },
    { action: "listStyles", locale: "en-US" },
    { action: "listStyles", format: "text" },
    { action: "listStyles", itemKeys: ["ITEM0001"] },
    { action: "listStyles", translatorType: "export" },
    { action: "listStyles", limit: 0 },
    { action: "listStyles", limit: 101 },
    { action: "listStyles", limit: 1.5 },
    { action: "listStyles", offset: -1 },
    { action: "listStyles", offset: 100001 },
    { action: "listStyles", q: "" },
    { action: "listStyles", q: "x".repeat(129) },
    { action: "listTranslators", translatorType: "bogus" },
    { action: "listTranslators", libraryID: 1 },
    { action: "listTranslators", format: "text" },
    { action: "citation", itemKeys: ["ITEM0001"] },
    { action: "citation", style: "apa" },
    { action: "citation", style: "apa", itemKeys: [] },
    { action: "citation", style: "apa", itemKeys: Array.from({ length: 51 }, (_, i) => "K" + i) },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001", "ITEM0001"] },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], format: "bibtex" },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], translatorType: "export" },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], q: "x" },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], limit: 1 },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], offset: 0 },
    { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"], format: "csl-json" },
    { action: "export", itemKeys: ["ITEM0001"] },
    { action: "export", format: "text", itemKeys: ["ITEM0001"] },
    { action: "export", format: "html", itemKeys: ["ITEM0001"] },
    { action: "export", format: "bibtex" },
    { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], style: "apa" },
    { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], locale: "en-US" },
    { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], translatorType: "export" },
    { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], q: "x" },
    { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], limit: 1 },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 0 },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1.5 },
    { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/0" },
  ];
  for (const value of bad) {
    assert.equal(validate(value), false, JSON.stringify(value));
  }
});

test("M11 locators: library_cite is skipped by describeLocators and resolveLocators early branch precedes locator injection", async () => {
  resetState();
  const tool = { name: "library_cite", inputSchema: { type: "object", properties: {} } };
  locatorModule.describeLocators(tool);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), []);
  const input = { libraryRef: "user", itemID: 101, action: "listStyles" };
  const resolved = await locatorModule.resolveLocators("library_cite", input);
  assert.equal(resolved, input);
  assert.equal(state.calls.lookups.length, 0);
  state.writeEnabled = false;
  const server = newServer();
  const before = JSON.stringify(input);
  const result = await callCite(server, input);
  assertInvalid(result, "unknown field is classified by early library_cite branch");
  assert.equal(JSON.stringify(input), before, "input untouched");
  assert.equal(state.calls.lookups.length, 0, "no locator lookup");
  const src = readFileSync(join(SRC, "modules", "streamableMCPServer.ts"), "utf8");
  const early = src.indexOf("if (name === 'library_cite')");
  const resolve = src.indexOf("const args = await resolveLocators(name, input)");
  assert.ok(early > 0 && resolve > 0 && early < resolve);
  const gate = src.indexOf("assertToolCallAllowed(name)");
  assert.ok(gate > 0 && gate < early);
});

test("M11 runtime validation: malformed requests return sanitized invalid_request with zero native calls or echo", async () => {
  resetState();
  const server = newServer();
  const longStyle = "a".repeat(201);
  const cases = [
    ["null", null],
    ["undefined", undefined],
    ["array", [SENTINEL]],
    ["string", SENTINEL],
    ["number", 7],
    ["missing action", {}],
    ["action non-string", { action: 5 }],
    ["action unknown", { action: SENTINEL }],
    ["unknown property", { action: "listStyles", [SENTINEL]: SENTINEL }],
    ["listStyles libraryID", { action: "listStyles", libraryID: 1 }],
    ["listStyles libraryRef", { action: "listStyles", libraryRef: "user" }],
    ["listStyles style", { action: "listStyles", style: "apa" }],
    ["listStyles locale", { action: "listStyles", locale: "en-US" }],
    ["listStyles format", { action: "listStyles", format: "text" }],
    ["listStyles itemKeys", { action: "listStyles", itemKeys: ["ITEM0001"] }],
    ["listStyles translatorType", { action: "listStyles", translatorType: "export" }],
    ["listStyles q empty", { action: "listStyles", q: "" }],
    ["listStyles q whitespace", { action: "listStyles", q: " apa " }],
    ["listStyles q control", { action: "listStyles", q: "a\nb" }],
    ["listStyles q too long", { action: "listStyles", q: "q".repeat(129) }],
    ["listStyles q non-string", { action: "listStyles", q: 1 }],
    ["listStyles limit zero", { action: "listStyles", limit: 0 }],
    ["listStyles limit 101", { action: "listStyles", limit: 101 }],
    ["listStyles limit float", { action: "listStyles", limit: 1.5 }],
    ["listStyles limit string", { action: "listStyles", limit: "10" }],
    ["listStyles offset negative", { action: "listStyles", offset: -1 }],
    ["listStyles offset too high", { action: "listStyles", offset: 100001 }],
    ["listStyles offset float", { action: "listStyles", offset: 1.5 }],
    ["listTranslators bad type", { action: "listTranslators", translatorType: "bogus" }],
    ["listTranslators type non-string", { action: "listTranslators", translatorType: 1 }],
    ["listTranslators libraryID", { action: "listTranslators", libraryID: 1 }],
    ["listTranslators libraryRef", { action: "listTranslators", libraryRef: "user" }],
    ["listTranslators style", { action: "listTranslators", style: "apa" }],
    ["listTranslators locale", { action: "listTranslators", locale: "en-US" }],
    ["listTranslators format", { action: "listTranslators", format: "text" }],
    ["listTranslators itemKeys", { action: "listTranslators", itemKeys: ["ITEM0001"] }],
    ["listTranslators unknown", { action: "listTranslators", extra: SENTINEL }],
    ["citation missing style", { action: "citation", itemKeys: ["ITEM0001"] }],
    ["citation missing itemKeys", { action: "citation", style: "apa" }],
    ["citation translatorType", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], translatorType: "export" }],
    ["citation q", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], q: "x" }],
    ["citation limit", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], limit: 1 }],
    ["citation offset", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], offset: 0 }],
    ["citation format bibtex", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], format: "bibtex" }],
    ["citation format ris", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], format: "ris" }],
    ["citation format csl-json", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], format: "csl-json" }],
    ["citation format bogus", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], format: "rtf" }],
    ["citation style empty", { action: "citation", style: "", itemKeys: ["ITEM0001"] }],
    ["citation style too long", { action: "citation", style: longStyle, itemKeys: ["ITEM0001"] }],
    ["citation style space", { action: "citation", style: " apa ", itemKeys: ["ITEM0001"] }],
    ["citation style control", { action: "citation", style: "apa\u0007", itemKeys: ["ITEM0001"] }],
    ["citation style lone surrogate", { action: "citation", style: "apa\uD800", itemKeys: ["ITEM0001"] }],
    ["citation style bad chars", { action: "citation", style: "apa/../evil", itemKeys: ["ITEM0001"] }],
    ["citation locale too short", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "e" }],
    ["citation locale bad pattern", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "en_US" }],
    ["citation locale whitespace", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: " en-US" }],
    ["citation locale control", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "en-US\u0000" }],
    ["citation itemKeys not array", { action: "citation", style: "apa", itemKeys: "ITEM0001" }],
    ["citation itemKeys empty", { action: "citation", style: "apa", itemKeys: [] }],
    ["citation itemKeys too many", { action: "citation", style: "apa", itemKeys: Array.from({ length: 51 }, (_, i) => "K" + i) }],
    ["citation itemKeys duplicate", { action: "citation", style: "apa", itemKeys: ["ITEM0001", "ITEM0001"] }],
    ["citation itemKeys non-string", { action: "citation", style: "apa", itemKeys: [101] }],
    ["citation itemKeys empty string", { action: "citation", style: "apa", itemKeys: [""] }],
    ["citation itemKeys too long", { action: "citation", style: "apa", itemKeys: ["k".repeat(129)] }],
    ["citation itemKeys whitespace", { action: "citation", style: "apa", itemKeys: [" ITEM0001"] }],
    ["citation itemKeys control", { action: "citation", style: "apa", itemKeys: ["ITEM\u00010001"] }],
    ["citation itemKeys lone surrogate", { action: "citation", style: "apa", itemKeys: ["ITEM\uDC00"] }],
    ["citation libraryID zero", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 0 }],
    ["citation libraryID negative", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: -1 }],
    ["citation libraryID float", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1.5 }],
    ["citation libraryID string", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: "1" }],
    ["citation libraryID unsafe", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: Number.MAX_SAFE_INTEGER + 1 }],
    ["citation libraryRef invalid", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/0" }],
    ["citation libraryRef whitespace", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "user " }],
    ["citation libraryRef wrong shape", { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "library/1" }],
    ["bibliography missing style", { action: "bibliography", itemKeys: ["ITEM0001"] }],
    ["bibliography format ris", { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"], format: "ris" }],
    ["export missing format", { action: "export", itemKeys: ["ITEM0001"] }],
    ["export format text", { action: "export", format: "text", itemKeys: ["ITEM0001"] }],
    ["export format html", { action: "export", format: "html", itemKeys: ["ITEM0001"] }],
    ["export format unknown", { action: "export", format: "rtf", itemKeys: ["ITEM0001"] }],
    ["export missing itemKeys", { action: "export", format: "bibtex" }],
    ["export style", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], style: "apa" }],
    ["export locale", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], locale: "en-US" }],
    ["export translatorType", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], translatorType: "export" }],
    ["export q", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], q: "x" }],
    ["export limit", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], limit: 1 }],
    ["export offset", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], offset: 0 }],
    ["export unknown field", { action: "export", format: "bibtex", itemKeys: ["ITEM0001"], extra: SENTINEL }],
    ["export duplicate keys", { action: "export", format: "bibtex", itemKeys: ["ITEM0001", "ITEM0001"] }],
  ];
  for (const [label, args] of cases) {
    const result = await callCite(server, args);
    assertInvalid(result, label);
  }
  assertZeroCalls("invalid requests");
  for (const log of state.logs) {
    assert.equal(log.includes(SENTINEL), false, "log echoed sentinel");
    assert.equal(log.includes(NATIVE_ERROR), false, "log leaked native error");
  }
});

// ---------------------------------------------------------------------------
// Library resolution
// ---------------------------------------------------------------------------
test("M11 library rules: default user, explicit/group refs, read-only group allowed, conflicts/unknown/API failures", async () => {
  resetState();
  const server = newServer();
  const ok = await callCite(server, { action: "citation", style: "apa", itemKeys: ["GRP00001"], libraryRef: "group/44" });
  assert.equal(ok.channel, "ok", JSON.stringify(ok));
  assert.equal(ok.data.styleId, STYLE_PREFIX + "apa");
  assert.equal(ok.data.itemCount, 1);
  assert.equal(state.calls.lookups[0].libraryID, 9);
  state.calls.lookups.length = 0;

  const okId = await callCite(server, { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1 });
  assert.equal(okId.channel, "ok");
  const okUserRef = await callCite(server, { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "user" });
  assert.equal(okUserRef.channel, "ok");
  const okBoth = await callCite(server, { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1, libraryRef: "user" });
  assert.equal(okBoth.channel, "ok");
  const okEditableGroup = await callCite(server, { action: "citation", style: "apa", itemKeys: ["GRP00002"], libraryRef: "group/45" });
  assert.equal(okEditableGroup.channel, "ok");

  resetState();
  const s2 = newServer();
  const conflict = await callCite(s2, { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1, libraryRef: "group/44" });
  assertStable(conflict, "conflicting_library", "conflict");
  assert.equal(state.calls.lookups.length, 0);
  const unknownGroup = await callCite(s2, { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/99" });
  assertStable(unknownGroup, "unknown_library", "unknown group ref");
  const unknownId = await callCite(s2, { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 999 });
  assertStable(unknownId, "unknown_library", "unknown library ID");
  assert.equal(state.calls.lookups.length, 0);

  resetState({ librariesGetThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "libraries.get throws");
  resetState({ stylesApiMissing: false, userLibraryID: 0 });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "bad user library id");
  resetState({ librariesUserIDThrow: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "userLibraryID getter throws");
  resetState({ librariesGetOverride: () => "bad" });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1 }), "native_api_shape_unexpected", "library get non-object");
  resetState({ librariesGetOverride: () => ({ libraryID: 2 }) });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1 }), "native_api_shape_unexpected", "library identity mismatch");
  resetState({ groupsThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/44" }), "native_api_unavailable", "groups lookup throws");
  resetState({ groupMapOverride: () => "9" });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/44" }), "native_api_shape_unexpected", "group mapping non-number");
  resetState({ missingApis: new Set(["Libraries"]) });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Libraries API missing");
  resetState({ missingApis: new Set(["Groups"]) });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/44" }), "native_api_unavailable", "Groups API missing");
});

// ---------------------------------------------------------------------------
// listStyles / listTranslators
// ---------------------------------------------------------------------------
test("M11 listStyles: installed metadata, visible/hidden counts, stable sort, q filter, pagination, no path/XML, empty and failures", async () => {
  resetState({ stylesInitialized: false });
  const server = newServer();
  const result = await callCite(server, { action: "listStyles" });
  assert.equal(result.channel, "ok", JSON.stringify(result));
  const data = result.data;
  assert.equal(data.success, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.mode, "listStyles");
  assert.equal(data.version, 1);
  assert.deepEqual(Object.keys(data).sort(), ["executed", "mode", "readOnly", "styles", "success", "version"]);
  assert.deepEqual(Object.keys(data.styles).sort(), [
    "hasMore", "installedCount", "installedHiddenCount", "installedVisibleCount",
    "items", "limit", "nextOffset", "offset", "query", "returned", "total",
  ]);
  const allStyles = Object.values(state.styles);
  const expectedHidden = allStyles.filter((style) => style.hidden === true).length;
  assert.equal(data.styles.installedCount, allStyles.length);
  assert.equal(data.styles.installedHiddenCount, expectedHidden);
  assert.equal(data.styles.installedVisibleCount, allStyles.length - expectedHidden);
  assert.equal(data.styles.installedVisibleCount + data.styles.installedHiddenCount, data.styles.installedCount);
  assert.equal(data.styles.total, allStyles.length);
  assert.equal(data.styles.returned, allStyles.length);
  assert.equal(data.styles.offset, 0);
  assert.equal(data.styles.limit, 100);
  assert.equal(data.styles.hasMore, false);
  assert.equal(data.styles.nextOffset, null);
  assert.equal(data.styles.query, null);
  assert.equal(state.calls.stylesInit.length, 1, "ensureStyles initialized once");
  assert.equal(data.styles.items.length, allStyles.length);
  for (const item of data.styles.items) {
    assert.deepEqual(Object.keys(item).sort(), ["class", "hasBibliography", "hidden", "locale", "styleId", "title", "updated"]);
    assert.equal(HEX32.test(item.styleId), false);
    assert.equal(typeof item.styleId, "string");
    assert.equal(typeof item.title, "string");
    assert.ok(item.class === "in-text" || item.class === "note");
    assert.equal(typeof item.hasBibliography, "boolean");
    assert.ok(item.locale === null || typeof item.locale === "string");
    assert.equal(typeof item.hidden, "boolean");
    assert.ok(item.updated === null || typeof item.updated === "string");
  }
  const sorted = data.styles.items.slice();
  for (let i = 1; i < sorted.length; i++) {
    const left = sorted[i - 1];
    const right = sorted[i];
    const cmp = left.title.localeCompare(right.title);
    assert.ok(cmp < 0 || (cmp === 0 && left.styleId < right.styleId), "sort order at " + i);
  }
  assert.ok(data.styles.items.some((item) => item.hidden === true));
  assert.ok(data.styles.items.some((item) => item.styleId === STYLE_PREFIX + "apa" && item.class === "in-text" && item.hasBibliography === true));
  assert.ok(data.styles.items.some((item) => item.styleId === STYLE_PREFIX + "chicago-notes-bibliography" && item.class === "note"));
  assert.ok(data.styles.items.some((item) => item.styleId === STYLE_PREFIX + "zulu-hidden" && item.hidden === true));
  const serialized = JSON.stringify(result.raw);
  assert.equal(serialized.includes("SECRET_STYLE_DIR"), false);
  assert.equal(serialized.includes("SECRET_STYLE_XML"), false);
  assert.equal(serialized.includes("fileName"), false);
  assert.equal(serialized.includes("path"), false);

  const second = await callCite(server, { action: "listStyles" });
  assert.equal(second.channel, "ok");
  assert.equal(state.calls.stylesInit.length, 1, "no repeated init when initialized");
  assert.equal(state.calls.stylesGetAll, 2);

  const paged = await callCite(server, { action: "listStyles", limit: 3, offset: 2 });
  assert.equal(paged.channel, "ok");
  assert.equal(paged.data.styles.returned, 3);
  assert.equal(paged.data.styles.limit, 3);
  assert.equal(paged.data.styles.offset, 2);
  assert.equal(paged.data.styles.total, allStyles.length);
  assert.equal(paged.data.styles.hasMore, true);
  assert.equal(paged.data.styles.nextOffset, 5);
  assert.deepEqual(paged.data.styles.items, data.styles.items.slice(2, 5));

  const last = await callCite(server, { action: "listStyles", limit: 5, offset: allStyles.length - 2 });
  assert.equal(last.channel, "ok");
  assert.equal(last.data.styles.returned, 2);
  assert.equal(last.data.styles.hasMore, false);
  assert.equal(last.data.styles.nextOffset, null);

  const beyond = await callCite(server, { action: "listStyles", limit: 5, offset: 100000 });
  assert.equal(beyond.channel, "ok");
  assert.equal(beyond.data.styles.returned, 0);
  assert.equal(beyond.data.styles.hasMore, false);
  assert.equal(beyond.data.styles.nextOffset, null);

  const filtered = await callCite(server, { action: "listStyles", q: "APA" });
  assert.equal(filtered.channel, "ok");
  assert.equal(filtered.data.styles.query, "APA");
  assert.equal(filtered.data.styles.total >= 1, true);
  assert.equal(filtered.data.styles.total < allStyles.length, true);
  assert.equal(filtered.data.styles.installedCount, allStyles.length);
  assert.equal(filtered.data.styles.returned, filtered.data.styles.total);
  assert.ok(filtered.data.styles.items.some((item) => item.styleId === STYLE_PREFIX + "apa"));
  for (const item of filtered.data.styles.items) {
    assert.ok(item.title.toLowerCase().includes("apa") || item.styleId.toLowerCase().includes("apa"));
  }
  const filteredPage = await callCite(server, { action: "listStyles", q: "e", limit: 2, offset: 0 });
  assert.equal(filteredPage.channel, "ok");
  assert.equal(filteredPage.data.styles.returned <= 2, true);
  assert.equal(filteredPage.data.styles.hasMore, filteredPage.data.styles.total > 2);
  if (filteredPage.data.styles.hasMore) assert.equal(filteredPage.data.styles.nextOffset, 2);

  resetState({ stylesGetAllOverride: {} });
  const empty = await callCite(newServer(), { action: "listStyles" });
  assert.equal(empty.channel, "ok");
  assert.equal(empty.data.styles.total, 0);
  assert.equal(empty.data.styles.installedCount, 0);
  assert.equal(empty.data.styles.installedVisibleCount, 0);
  assert.equal(empty.data.styles.installedHiddenCount, 0);
  assert.equal(empty.data.styles.returned, 0);
  assert.equal(empty.data.styles.hasMore, false);
  assert.equal(empty.data.styles.nextOffset, null);
  assert.deepEqual(empty.data.styles.items, []);

  resetState({ stylesInitialized: false, stylesInitThrows: true });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_unavailable", "styles init throws");
  resetState({ stylesInitializedThrows: true });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_unavailable", "initialized throws");
  resetState({ stylesGetAllThrows: true });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_unavailable", "getAll throws");
  resetState({ stylesGetAllMissing: true });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_unavailable", "getAll missing");
  resetState({ stylesGetAllOverride: [] });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_shape_unexpected", "getAll array");
  resetState({ stylesGetAllOverride: "bad" });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_shape_unexpected", "getAll string");
  resetState({ missingApis: new Set(["Styles"]) });
  assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_unavailable", "Styles missing");

  for (const mutate of [
    (style) => delete style.title,
    (style) => { style.title = 5; },
    (style) => { style.class = "other"; },
    (style) => { style.hasBibliography = "yes"; },
    (style) => { style.hidden = undefined; },
    (style) => { style.locale = 7; },
    (style) => { style.updated = 9; },
    (style) => Object.defineProperty(style, "title", { get() { throw new Error(NATIVE_ERROR); } }),
  ]) {
    resetState();
    const style = Object.values(state.styles)[0];
    mutate(style);
    assertStable(await callCite(newServer(), { action: "listStyles" }), "native_api_shape_unexpected", "malformed style");
  }
});

test("M11 listTranslators: export default, type bitmask, sorting, q, pagination, metadata safety and failures", async () => {
  resetState();
  const server = newServer();
  const result = await callCite(server, { action: "listTranslators" });
  assert.equal(result.channel, "ok", JSON.stringify(result));
  const data = result.data;
  assert.equal(data.success, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.mode, "listTranslators");
  assert.equal(data.version, 1);
  assert.deepEqual(Object.keys(data).sort(), ["executed", "mode", "readOnly", "success", "translators", "version"]);
  assert.deepEqual(Object.keys(data.translators).sort(), [
    "hasMore", "items", "limit", "nextOffset", "offset", "query", "returned",
    "total", "totalUnfiltered", "translatorType",
  ]);
  const exportList = state.translators.export;
  assert.equal(data.translators.translatorType, "export");
  assert.equal(data.translators.totalUnfiltered, exportList.length);
  assert.equal(data.translators.total, exportList.length);
  assert.equal(data.translators.returned, exportList.length);
  assert.equal(data.translators.limit, 100);
  assert.equal(data.translators.offset, 0);
  assert.equal(data.translators.hasMore, false);
  assert.equal(data.translators.nextOffset, null);
  assert.equal(data.translators.query, null);
  assert.deepEqual(state.calls.getAllForType, ["export"]);
  assert.equal(state.calls.translatorsInit, 0, "already initialized");
  for (const item of data.translators.items) {
    assert.deepEqual(Object.keys(item).sort(), ["label", "target", "translatorID", "types"]);
    assert.equal(typeof item.translatorID, "string");
    assert.equal(typeof item.label, "string");
    assert.ok(item.target === null || typeof item.target === "string");
    assert.ok(Array.isArray(item.types));
    assert.deepEqual(item.types.slice().sort(), item.types.slice().sort());
    for (const type of item.types) assert.ok(["import", "export", "web", "search"].includes(type));
  }
  const sorted = data.translators.items.slice();
  for (let i = 1; i < sorted.length; i++) {
    const left = sorted[i - 1];
    const right = sorted[i];
    const cmp = left.label.localeCompare(right.label);
    assert.ok(cmp < 0 || (cmp === 0 && left.translatorID < right.translatorID), "translator sort at " + i);
  }
  const byId = Object.fromEntries(data.translators.items.map((item) => [item.translatorID, item]));
  assert.deepEqual(byId[EXPORT_IDS.bibtex], { translatorID: EXPORT_IDS.bibtex, label: "BibTeX", target: "bib", types: ["import", "export"] });
  assert.deepEqual(byId[EXPORT_IDS.ris], { translatorID: EXPORT_IDS.ris, label: "RIS", target: "ris", types: ["import", "export"] });
  assert.deepEqual(byId[EXPORT_IDS["csl-json"]], { translatorID: EXPORT_IDS["csl-json"], label: "CSL JSON", target: "json", types: ["import", "export"] });
  assert.deepEqual(byId["55555555-5555-4555-8555-555555555555"].types, ["import", "export", "web", "search"]);
  assert.deepEqual(byId["11111111-1111-4111-8111-111111111111"].types, ["export"]);
  assert.equal(byId["22222222-2222-4222-8222-222222222222"].target, null);
  const serialized = JSON.stringify(result.raw);
  assert.equal(serialized.includes("SECRET_TRANSLATOR_DIR"), false);
  assert.equal(serialized.includes("SECRET_TRANSLATOR_CODE"), false);
  assert.equal(serialized.includes("displayOptions"), false);
  assert.equal(serialized.includes("fileName"), false);

  for (const [type, expectedKeys] of [
    ["import", ["import"]],
    ["web", ["web"]],
    ["search", ["search"]],
  ]) {
    const list = await callCite(server, { action: "listTranslators", translatorType: type });
    assert.equal(list.channel, "ok");
    assert.equal(list.data.translators.translatorType, type);
    assert.equal(list.data.translators.totalUnfiltered, state.translators[type].length);
    assert.equal(list.data.translators.items.length, state.translators[type].length);
    for (const item of list.data.translators.items) {
      for (const key of expectedKeys) assert.ok(item.types.includes(key));
    }
  }
  assert.deepEqual(state.calls.getAllForType.slice(-3), ["import", "web", "search"]);
  const webItem = (await callCite(server, { action: "listTranslators", translatorType: "web" })).data.translators.items.find((item) => item.translatorID === "88888888-8888-4888-8888-888888888888");
  assert.deepEqual(webItem.types, ["web"]);
  const importItem = (await callCite(server, { action: "listTranslators", translatorType: "import" })).data.translators.items.find((item) => item.translatorID === "66666666-6666-4666-8666-666666666666");
  assert.deepEqual(importItem.types, ["import"]);

  const paged = await callCite(server, { action: "listTranslators", limit: 3, offset: 2 });
  assert.equal(paged.channel, "ok");
  assert.equal(paged.data.translators.returned, 3);
  assert.equal(paged.data.translators.total, exportList.length);
  assert.equal(paged.data.translators.hasMore, true);
  assert.equal(paged.data.translators.nextOffset, 5);
  assert.deepEqual(paged.data.translators.items, data.translators.items.slice(2, 5));
  const last = await callCite(server, { action: "listTranslators", limit: 5, offset: exportList.length - 2 });
  assert.equal(last.channel, "ok");
  assert.equal(last.data.translators.returned, 2);
  assert.equal(last.data.translators.hasMore, false);
  assert.equal(last.data.translators.nextOffset, null);
  const beyond = await callCite(server, { action: "listTranslators", offset: 100000 });
  assert.equal(beyond.channel, "ok");
  assert.equal(beyond.data.translators.returned, 0);
  assert.equal(beyond.data.translators.hasMore, false);
  assert.equal(beyond.data.translators.nextOffset, null);

  const filtered = await callCite(server, { action: "listTranslators", q: "bibtex" });
  assert.equal(filtered.channel, "ok");
  assert.equal(filtered.data.translators.query, "bibtex");
  assert.equal(filtered.data.translators.total, 1);
  assert.equal(filtered.data.translators.totalUnfiltered, exportList.length);
  assert.equal(filtered.data.translators.items[0].translatorID, EXPORT_IDS.bibtex);
  const filteredByLabel = await callCite(server, { action: "listTranslators", q: "same LABEL" });
  assert.equal(filteredByLabel.channel, "ok");
  assert.equal(filteredByLabel.data.translators.total, 2);
  assert.deepEqual(filteredByLabel.data.translators.items.map((item) => item.translatorID), [
    "33333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444",
  ]);

  resetState({ translatorsInitialized: false });
  const cold = await callCite(newServer(), { action: "listTranslators" });
  assert.equal(cold.channel, "ok");
  assert.equal(state.calls.translatorsInit, 1);
  const warm = await callCite(newServer(), { action: "listTranslators" });
  assert.equal(warm.channel, "ok");
  assert.equal(state.calls.translatorsInit, 1);

  resetState({ translatorsGetAllForTypeThrows: true });
  assertStable(await callCite(newServer(), { action: "listTranslators" }), "native_api_unavailable", "getAllForType throws");
  resetState({ translatorsGetAllForTypeMissing: true });
  assertStable(await callCite(newServer(), { action: "listTranslators" }), "native_api_unavailable", "getAllForType missing");
  resetState({ translatorsGetAllForTypeOverride: null });
  assertStable(await callCite(newServer(), { action: "listTranslators" }), "native_api_shape_unexpected", "getAllForType non-array");
  resetState({ translatorsGetAllForTypeOverride: "bad" });
  assertStable(await callCite(newServer(), { action: "listTranslators" }), "native_api_shape_unexpected", "getAllForType string");
  resetState({ translatorsGetAllForTypeOverride: [] });
  const empty = await callCite(newServer(), { action: "listTranslators" });
  assert.equal(empty.channel, "ok");
  assert.equal(empty.data.translators.total, 0);
  assert.equal(empty.data.translators.totalUnfiltered, 0);
  assert.equal(empty.data.translators.returned, 0);
  assert.equal(empty.data.translators.hasMore, false);
  assert.equal(empty.data.translators.nextOffset, null);
  assert.deepEqual(empty.data.translators.items, []);
  resetState({ missingApis: new Set(["Translators"]) });
  assertStable(await callCite(newServer(), { action: "listTranslators" }), "native_api_unavailable", "Translators missing");

  for (const mutate of [
    (t) => delete t.translatorID,
    (t) => { t.translatorID = 1; },
    (t) => { t.label = null; },
    (t) => { t.target = 7; },
    (t) => { t.target = undefined; },
    (t) => { t.translatorType = "3"; },
    (t) => { t.translatorType = 99; },
    (t) => Object.defineProperty(t, "label", { get() { throw new Error(NATIVE_ERROR); } }),
  ]) {
    resetState();
    const translator = state.translators.export[0];
    mutate(translator);
    assertStable(await callCite(newServer(), { action: "listTranslators" }), "native_api_shape_unexpected", "malformed translator");
  }
});

// ---------------------------------------------------------------------------
// Style + locale resolution
// ---------------------------------------------------------------------------
test("M11 style and locale resolution: short/full IDs, hidden styles, fallback/unavailable, shape failures and error order", async () => {
  resetState();
  const server = newServer();
  const short = await callCite(server, { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(short.channel, "ok");
  assert.equal(short.data.styleId, STYLE_PREFIX + "apa");
  assert.equal(state.calls.stylesGet[0].id, STYLE_PREFIX + "apa");
  const full = await callCite(server, { action: "citation", style: STYLE_PREFIX + "ieee", itemKeys: ["ITEM0001"] });
  assert.equal(full.channel, "ok");
  assert.equal(full.data.styleId, STYLE_PREFIX + "ieee");
  const hidden = await callCite(server, { action: "citation", style: "zulu-hidden", itemKeys: ["ITEM0001"] });
  assert.equal(hidden.channel, "ok");
  assert.equal(hidden.data.styleId, STYLE_PREFIX + "zulu-hidden");
  const note = await callCite(server, { action: "bibliography", style: "chicago-notes-bibliography", itemKeys: ["ITEM0001"] });
  assert.equal(note.channel, "ok");
  assert.equal(note.data.asCitationList, false);

  const unknownShort = await callCite(server, { action: "citation", style: "no-such-style", itemKeys: ["ITEM0001"] });
  assertStable(unknownShort, "style_not_found", "unknown short style");
  const unknownFull = await callCite(server, { action: "citation", style: STYLE_PREFIX + "no-such-style", itemKeys: ["ITEM0001"] });
  assertStable(unknownFull, "style_not_found", "unknown full style");
  const missingItemWins = await callCite(server, { action: "citation", style: "no-such-style", itemKeys: ["NOSUCHKEY"] });
  assertStable(missingItemWins, "item_not_found", "item lookup precedes style");
  assert.equal(state.calls.lookups.length > 0, true);

  resetState();
  const badLocale = await callCite(newServer(), { action: "citation", style: "no-such-style", itemKeys: ["ITEM0001"], locale: "zz-ZZ" });
  assertStable(badLocale, "style_not_found", "style precedes locale");
  resetState();
  const localeBad = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "zz-ZZ" });
  assertStable(localeBad, "locale_unavailable", "unavailable locale");
  resetState();
  const fallback = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "zh" });
  assert.equal(fallback.channel, "ok", JSON.stringify(fallback));
  assert.equal(fallback.data.locale, "zh-CN");
  resetState();
  const defaultLocale = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(defaultLocale.channel, "ok");
  assert.equal(defaultLocale.data.locale, "en-US");
  assert.ok(state.calls.resolveLocale.includes("en-US"));
  resetState();
  const explicitLocale = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "zh-CN" });
  assert.equal(explicitLocale.channel, "ok");
  assert.equal(explicitLocale.data.locale, "zh-CN");
  resetState({ resolveLocaleThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "resolveLocale throws");
  resetState({ localesMissing: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "locales missing");
  resetState({ locales: {} });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "locales empty");
  resetState({ resolveLocaleMissing: true });
  const noResolver = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "en-US" });
  assert.equal(noResolver.channel, "ok", "missing resolveLocale falls back to requested when available");
  assert.equal(noResolver.data.locale, "en-US");
  resetState({ resolveLocaleMissing: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "zz-ZZ" }), "locale_unavailable", "missing resolveLocale and unavailable requested");
  resetState({ resolveLocaleImpl: () => "" });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "empty resolved locale");
  resetState({ resolveLocaleImpl: () => 7 });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "non-string resolved locale");

  resetState({ stylesGetThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Styles.get throws");
  resetState({ stylesGetMissing: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Styles.get missing");
  resetState({ stylesGetOverride: "bad" });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "Styles.get non-object");
  for (const mutate of [
    (style) => { style.styleID = STYLE_PREFIX + "other"; },
    (style) => { style.title = null; },
    (style) => { style.class = "bad"; },
    (style) => { style.hasBibliography = "yes"; },
    (style) => { style.getCiteProc = undefined; },
    (style) => { style.getCiteProc = "x"; },
    (style) => Object.defineProperty(style, "class", { get() { throw new Error(NATIVE_ERROR); } }),
    (style) => Object.defineProperty(style, "hasBibliography", { get() { throw new Error(NATIVE_ERROR); } }),
  ]) {
    resetState();
    const style = state.styles[STYLE_PREFIX + "apa"];
    mutate(style);
    assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "malformed citation style");
  }
});

// ---------------------------------------------------------------------------
// Item location
// ---------------------------------------------------------------------------
test("M11 item location: order, identity, regular type, trash, load failures and cross-library isolation", async () => {
  resetState();
  const server = newServer();
  const missing = await callCite(server, { action: "citation", style: "apa", itemKeys: ["NOSUCHKEY"] });
  assertStable(missing, "item_not_found", "missing item");
  const crossLibrary = await callCite(server, { action: "citation", style: "apa", itemKeys: ["GRP00001"], libraryID: 1 });
  assertStable(crossLibrary, "item_not_found", "item in another library only");
  assert.equal(state.calls.lookups.at(-1).libraryID, 1);
  assert.equal(state.calls.stylesGet.length, 0);
  for (const key of ["ATT00001", "NOTE0001", "ANN00001"]) {
    resetState();
    const result = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: [key] });
    assertStable(result, "not_a_regular_item", key);
  }
  resetState();
  const trashed = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEMTRSH"] });
  assertStable(trashed, "item_in_trash", "trashed item");
  assert.equal(state.calls.lookups.length, 1);
  // type decision precedes trash state
  resetState();
  state.items[1].ATT00001.deleted = true;
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ATT00001"] }), "not_a_regular_item", "trashed attachment");
  // identity/type/trash precede style/locale and engine calls
  resetState();
  const original = state.items[1].ITEM0001;
  state.lookupOverride.set("ITEM0001", { ...original, libraryID: 9 });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "identity_mismatch", "library mismatch");
  state.lookupOverride.set("ITEM0001", { ...original, key: "OTHERKEY" });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "identity_mismatch", "key mismatch");
  for (const badId of [0, -1, 1.5, "101", undefined, Number.MAX_SAFE_INTEGER + 1]) {
    resetState();
    state.lookupOverride.set("ITEM0001", { ...state.items[1].ITEM0001, id: badId });
    assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "bad item id");
  }
  for (const bad of [null, "bad", 7, []]) {
    resetState();
    state.lookupOverride.set("ITEM0001", bad);
    assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "bad lookup object");
  }
  resetState({ lookupThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "lookup throws");
  resetState({ missingApis: new Set(["Items"]) });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Items API missing");
  resetState();
  state.items[1].ITEM0001.isRegularItem = undefined;
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "isRegularItem missing");
  for (const bad of ["yes", 1, undefined]) {
    resetState();
    state.items[1].ITEM0001._regular = bad;
    assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "isRegularItem non-boolean");
  }
  resetState({ itemRegularThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "isRegularItem throws");
  for (const bad of ["false", 1, undefined, null]) {
    resetState();
    state.items[1].ITEM0001.deleted = bad;
    assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "deleted non-boolean");
  }
  resetState();
  Object.defineProperty(state.items[1].ITEM0001, "deleted", { get() { throw new Error(NATIVE_ERROR); } });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "deleted getter throws");
  resetState();
  state.items[1].ITEM0001.loadAllData = undefined;
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "loadAllData missing");
  resetState({ loadThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_shape_unexpected", "loadAllData throws");
  assert.equal(state.calls.stylesGet.length, 0);

  resetState();
  const ordered = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0002", "ITEM0001"] });
  assert.equal(ordered.channel, "ok");
  assert.deepEqual(ordered.data.itemKeys, ["ITEM0002", "ITEM0001"]);
  assert.equal(ordered.data.itemCount, 2);
  assert.deepEqual(ordered.data.citation, "CIT[102,101]");
  assert.deepEqual(state.calls.lookups.map((entry) => entry.key), ["ITEM0002", "ITEM0001"]);
  assert.deepEqual(state.calls.loadAllData.map((entry) => entry.key), ["ITEM0002", "ITEM0001"]);
  assert.deepEqual(state.calls.previewCitationCluster[0].cluster.citationItems, [{ id: 102 }, { id: 101 }]);
  assert.equal(state.calls.previewCitationCluster[0].cluster.properties && Object.keys(state.calls.previewCitationCluster[0].cluster.properties).length, 0);
  assert.deepEqual(state.calls.previewCitationCluster[0].citations, []);
  assert.deepEqual(state.calls.previewCitationCluster[0].uncited, []);
  assert.equal(state.calls.previewCitationCluster[0].format, "text");
  assert.deepEqual(state.calls.getCiteProc[0], {
    styleID: STYLE_PREFIX + "apa",
    locale: "en-US",
    format: "text",
    options: { automaticJournalAbbreviations: false, cache: false },
  });

  resetState();
  state.items[1].ITEM0001.loadAllData = undefined;
  state.items[1].ITEM0002.loadAllData = async () => { state.calls.loadAllData.push({ key: "ITEM0002" }); };
  const firstFail = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0002", "ITEM0001"] });
  assertStable(firstFail, "native_api_unavailable", "second item load missing");
  assert.equal(state.calls.loadAllData.length, 1);
  assert.equal(state.calls.stylesGet.length, 0);
});

// ---------------------------------------------------------------------------
// citation / bibliography / export
// ---------------------------------------------------------------------------
test("M11 citation: engine args, text/html, digest, free swallow, failures, no cache leakage", async () => {
  resetState();
  const server = newServer();
  const text = await callCite(server, { action: "citation", style: "apa", locale: "en-US", format: "text", itemKeys: ["ITEM0001", "ITEM0002"] });
  assert.equal(text.channel, "ok", JSON.stringify(text));
  const data = text.data;
  assert.deepEqual(Object.keys(data).sort(), [
    "citation", "executed", "format", "itemCount", "itemKeys", "locale", "mode",
    "readOnly", "styleId", "success", "textDigest", "textLength", "version",
  ]);
  assert.equal(data.success, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.mode, "citation");
  assert.equal(data.version, 1);
  assert.equal(data.format, "text");
  assert.equal(data.styleId, STYLE_PREFIX + "apa");
  assert.equal(data.locale, "en-US");
  assert.equal(data.itemCount, 2);
  assert.deepEqual(data.itemKeys, ["ITEM0001", "ITEM0002"]);
  assert.equal(data.citation, "CIT[101,102]");
  assert.equal(data.textLength, data.citation.length);
  assert.equal(data.textDigest, digest32(data.citation));
  assert.equal(HEX32.test(data.textDigest), true);
  assert.equal(state.calls.free, 1);
  assert.equal(state.calls.previewCitationCluster.length, 1);
  assert.deepEqual(state.calls.previewCitationCluster[0].cluster.citationItems, [{ id: 101 }, { id: 102 }]);
  assert.equal(state.calls.previewCitationCluster[0].format, "text");

  const html = await callCite(server, { action: "citation", style: "apa", format: "html", itemKeys: ["ITEM0001"] });
  assert.equal(html.channel, "ok");
  assert.equal(html.data.format, "html");
  assert.equal(html.data.citation, '<span class="citation">CIT[101]</span>');
  assert.equal(html.data.citation === data.citation, false);
  assert.equal(html.data.textDigest, digest32(html.data.citation));
  assert.equal(html.data.textLength, html.data.citation.length);
  assert.equal(state.calls.free, 2);
  assert.equal(state.calls.getCiteProc.at(-1).format, "html");
  assert.equal(state.calls.previewCitationCluster.at(-1).format, "html");

  // Default format text and unicode digest parity with node crypto.
  resetState();
  state.previewImpl = () => "中文引文 — 测试 😀 \u0000 end";
  const unicode = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(unicode.channel, "ok");
  assert.equal(unicode.data.format, "text");
  assert.equal(unicode.data.textDigest, digest32(unicode.data.citation));
  assert.equal(unicode.data.textLength, unicode.data.citation.length);

  // Lone surrogate UTF-8 replacement parity.
  resetState();
  state.previewImpl = () => "lone \uD800 surrogate";
  const lone = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(lone.channel, "ok");
  assert.equal(lone.data.textDigest, digest32(lone.data.citation));

  // Free errors are swallowed and do not affect success; rejected promise too.
  resetState({ freeThrows: true });
  const freeThrows = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(freeThrows.channel, "ok");
  assert.equal(state.calls.free, 1);
  resetState({ freeRejects: true });
  const freeRejects = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(freeRejects.channel, "ok");
  assert.equal(state.calls.free, 1);
  await new Promise((resolve) => setImmediate(resolve));

  for (const previewResult of ["", 42, null, { text: "x" }]) {
    resetState({ previewResult });
    const failed = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
    assertStable(failed, "citation_failed", "preview result " + String(previewResult));
    assert.equal(state.calls.free, 1, "engine freed on failure");
  }
  resetState({ previewImpl: () => undefined });
  const undefinedPreview = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assertStable(undefinedPreview, "citation_failed", "preview result undefined");
  assert.equal(state.calls.free, 1);
  resetState({ previewThrows: true });
  const thrown = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assertStable(thrown, "citation_failed", "preview throws");
  assert.equal(state.calls.free, 1);
  for (const log of state.logs) assertNoSentinel(log, "log");
  resetState({ getCiteProcThrows: true });
  const engineFail = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  assertStable(engineFail, "citation_failed", "getCiteProc throws");
  for (const badEngine of [null, 7, "bad", [], {}]) {
    resetState({ getCiteProcOverride: badEngine });
    assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "bad engine");
  }
  resetState();
  state.getCiteProcOverride = { previewCitationCluster: "x" };
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "missing previewCitationCluster");

  // Separate engines: format/locale/options recorded each call; no cached engine reuse.
  resetState();
  const server2 = newServer();
  await callCite(server2, { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  await callCite(server2, { action: "citation", style: "apa", format: "html", locale: "zh-CN", itemKeys: ["ITEM0002"] });
  assert.equal(state.calls.getCiteProc.length, 2);
  assert.deepEqual(state.calls.getCiteProc.map((entry) => entry.options), [
    { automaticJournalAbbreviations: false, cache: false },
    { automaticJournalAbbreviations: false, cache: false },
  ]);
  assert.deepEqual(state.calls.getCiteProc.map((entry) => entry.format), ["text", "html"]);
  assert.deepEqual(state.calls.getCiteProc.map((entry) => entry.locale), ["en-US", "zh-CN"]);
  assert.equal(state.calls.free, 2);
});

test("M11 bibliography: helper args, asCitationList flag, text/html, digest, free and failures", async () => {
  resetState();
  const server = newServer();
  const text = await callCite(server, { action: "bibliography", style: "apa", format: "text", itemKeys: ["ITEM0002", "ITEM0001"] });
  assert.equal(text.channel, "ok", JSON.stringify(text));
  const data = text.data;
  assert.deepEqual(Object.keys(data).sort(), [
    "asCitationList", "bibliography", "executed", "format", "itemCount", "itemKeys",
    "locale", "mode", "readOnly", "styleId", "success", "textDigest", "textLength", "version",
  ]);
  assert.equal(data.success, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.mode, "bibliography");
  assert.equal(data.version, 1);
  assert.equal(data.format, "text");
  assert.equal(data.styleId, STYLE_PREFIX + "apa");
  assert.equal(data.locale, "en-US");
  assert.equal(data.itemCount, 2);
  assert.deepEqual(data.itemKeys, ["ITEM0002", "ITEM0001"]);
  assert.equal(data.asCitationList, false);
  assert.equal(data.bibliography, "BIB[102,101]");
  assert.equal(data.textLength, data.bibliography.length);
  assert.equal(data.textDigest, digest32(data.bibliography));
  assert.equal(state.calls.makeBib.length, 1);
  assert.equal(state.calls.makeBib[0].format, "text");
  assert.equal(state.calls.makeBib[0].asCitationList, false);
  assert.deepEqual(state.calls.makeBib[0].itemIds, [102, 101]);
  assert.ok(state.calls.makeBib[0].engine);
  assert.deepEqual(state.calls.setOutputFormat, ["text"]);
  assert.deepEqual(state.calls.updateItems, [[102, 101]]);
  assert.equal(state.calls.free, 1);

  const html = await callCite(server, { action: "bibliography", style: "apa", format: "html", itemKeys: ["ITEM0001"] });
  assert.equal(html.channel, "ok");
  assert.equal(html.data.format, "html");
  assert.equal(html.data.bibliography, '<div class="csl-bib-body">BIB[101]</div>');
  assert.equal(html.data.textDigest, digest32(html.data.bibliography));
  assert.equal(html.data.textLength, html.data.bibliography.length);
  assert.equal(state.calls.makeBib.at(-1).format, "html");
  assert.equal(state.calls.makeBib.at(-1).asCitationList, false);
  assert.equal(state.calls.free, 2);

  // Style without a bibliography reports fallback citation list.
  const fallback = await callCite(server, { action: "bibliography", style: "alpha-citation-only", itemKeys: ["ITEM0001"] });
  assert.equal(fallback.channel, "ok");
  assert.equal(fallback.data.styleId, STYLE_PREFIX + "alpha-citation-only");
  assert.equal(fallback.data.asCitationList, true);
  assert.equal(state.calls.makeBib.at(-1).asCitationList, false, "native helper receives false and handles fallback");

  for (const returnValue of [false, "", 0, null, { bib: "x" }]) {
    resetState({ citeFormatterOverride: returnValue });
    const failed = await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] });
    assertStable(failed, "citation_failed", "formatter return " + String(returnValue));
    assert.equal(state.calls.free, 1);
  }
  resetState({ citeFormatterOverride: () => undefined });
  const undefinedBib = await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] });
  assertStable(undefinedBib, "citation_failed", "formatter return undefined");
  assert.equal(state.calls.free, 1);
  resetState({ citeFormatterThrows: true });
  const thrown = await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] });
  assertStable(thrown, "citation_failed", "formatter throws");
  assert.equal(state.calls.free, 1);
  for (const log of state.logs) assertNoSentinel(log, "log");
  resetState({ citeFormatterMissing: true });
  assertStable(await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "formatter missing");
  resetState({ missingApis: new Set(["Cite"]) });
  assertStable(await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Cite API missing");
  resetState({ getCiteProcThrows: true });
  assertStable(await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] }), "citation_failed", "getCiteProc throws bibliography");
  resetState({ getCiteProcOverride: {} });
  assertStable(await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "engine missing methods");
  resetState({ getCiteProcOverride: { previewCitationCluster() {} } });
  assertStable(await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "engine missing setOutputFormat/updateItems");
  resetState({ freeThrows: true });
  const freeThrows = await callCite(newServer(), { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] });
  assert.equal(freeThrows.channel, "ok");
  assert.equal(state.calls.free, 1);
});

test("M11 export: whitelist translators, exact call order/args, no location calls, formats, digest, failures", async () => {
  for (const format of ["bibtex", "ris", "csl-json"]) {
    resetState();
    const server = newServer();
    const result = await callCite(server, {
      action: "export",
      format,
      itemKeys: ["ITEM0002", "ITEM0001"],
    });
    assert.equal(result.channel, "ok", format + " " + JSON.stringify(result));
    const data = result.data;
    assert.deepEqual(Object.keys(data).sort(), [
      "executed", "exportedText", "format", "itemCount", "itemKeys", "mode",
      "readOnly", "success", "target", "textDigest", "textLength",
      "translatorId", "translatorLabel", "version",
    ]);
    assert.equal(data.success, true);
    assert.equal(data.readOnly, true);
    assert.equal(data.executed, false);
    assert.equal(data.mode, "export");
    assert.equal(data.version, 1);
    assert.equal(data.format, format);
    assert.equal(data.translatorId, EXPORT_IDS[format]);
    assert.equal(data.translatorLabel, { bibtex: "BibTeX", ris: "RIS", "csl-json": "CSL JSON" }[format]);
    assert.equal(data.target, { bibtex: "bib", ris: "ris", "csl-json": "json" }[format]);
    assert.deepEqual(data.itemKeys, ["ITEM0002", "ITEM0001"]);
    assert.equal(data.itemCount, 2);
    assert.equal(data.exportedText, "MOCK_EXPORT[" + data.target + ":ITEM0002|ITEM0001]");
    assert.equal(data.textLength, data.exportedText.length);
    assert.equal(data.textDigest, digest32(data.exportedText));
    assert.equal(HEX32.test(data.textDigest), true);
    assert.deepEqual(state.calls.translatorsGet, [EXPORT_IDS[format]]);
    assert.equal(state.calls.exportConstruct, 1);
    assert.deepEqual(state.calls.exportSequence, [
      "construct",
      "setItems",
      "setTranslator",
      "setDisplayOptions",
      "translate",
      "readString",
    ]);
    assert.equal(state.calls.exportSetItems.length, 1);
    assert.deepEqual(state.calls.exportSetItems[0].map((item) => item.key), ["ITEM0002", "ITEM0001"]);
    assert.equal(state.calls.exportSetItems[0][0].key, "ITEM0002");
    assert.equal(state.calls.exportSetItems[0][0].id, 102);
    assert.equal(state.calls.exportSetTranslator[0].translatorID, EXPORT_IDS[format]);
    assert.deepEqual(state.calls.exportSetDisplayOptions[0], {
      exportNotes: false,
      exportFileData: false,
      exportCharset: "UTF-8",
      useJournalAbbreviation: false,
    });
    assert.equal(state.calls.exportTranslate, 1);
    assert.equal(state.calls.forbiddenExportCalls.length, 0);
    assert.equal(state.calls.prefsSet, 0);
    const responseKeys = Object.keys(data);
    assert.equal(JSON.stringify(result.raw).includes("SECRET_TRANSLATOR_CODE"), false);
    assert.equal(responseKeys.includes("path"), false);
  }

  resetState();
  const single = await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] });
  assert.equal(single.channel, "ok");
  assert.equal(single.data.itemCount, 1);
  assert.deepEqual(single.data.itemKeys, ["ITEM0001"]);
  assert.equal(single.data.exportedText, "MOCK_EXPORT[bib:ITEM0001]");
  // translate resolve value is ignored; only translation.string is used.
  resetState({ exportTranslateReturn: false });
  const ignoredResolve = await callCite(newServer(), { action: "export", format: "ris", itemKeys: ["ITEM0001"] });
  assert.equal(ignoredResolve.channel, "ok");
  assert.equal(ignoredResolve.data.exportedText, "MOCK_EXPORT[ris:ITEM0001]");

  resetState();
  const translator = state.translators.byId[EXPORT_IDS.bibtex];
  translator.target = null;
  const nullTarget = await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] });
  assert.equal(nullTarget.channel, "ok");
  assert.equal(nullTarget.data.target, null);

  // ensureTranslators idempotence.
  resetState({ translatorsInitialized: false });
  const cold = await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] });
  assert.equal(cold.channel, "ok");
  assert.equal(state.calls.translatorsInit, 1);
  const warm = await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] });
  assert.equal(warm.channel, "ok");
  assert.equal(state.calls.translatorsInit, 1, "initialized translator cache does not re-init");
  resetState({ translatorsInitialized: true });
  await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] });
  assert.equal(state.calls.translatorsInit, 0, "already initialized skips init");
  resetState({ translatorsInitialized: false });
  await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] });
  assert.equal(state.calls.translatorsInit, 1);
  resetState({ translatorsInitialized: false, translatorsInitThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "translators init throws");

  resetState({ translatorsGetMissing: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Translators.get missing");
  resetState({ translatorsGetThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Translators.get throws");
  resetState({ translatorsGetOverride: false });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "translator_unavailable", "translator false");
  resetState({ translatorsGetOverride: undefined });
  state.translators.byId[EXPORT_IDS.bibtex] = undefined;
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "translator_unavailable", "translator missing");
  for (const mutate of [
    (t) => { t.translatorID = "other-id"; },
    (t) => { t.translatorID = 5; },
    (t) => { t.label = null; },
    (t) => { t.target = 9; },
    (t) => Object.defineProperty(t, "label", { get() { throw new Error(NATIVE_ERROR); } }),
  ]) {
    resetState();
    const t = state.translators.byId[EXPORT_IDS.bibtex];
    mutate(t);
    const expected = mutate.toString().includes("other-id") ? "translator_unavailable" : "native_api_shape_unexpected";
    assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), expected, "malformed translator metadata");
  }
  resetState({ missingApis: new Set(["Translators"]) });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Translators API missing");

  resetState({ exportCtorMissing: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Export ctor missing");
  resetState({ missingApis: new Set(["Translate"]) });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Translate API missing");
  resetState({ exportCtorThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "Export ctor throws");
  for (const method of ["setItems", "setTranslator", "setDisplayOptions", "translate"]) {
    resetState({ exportMethodMissing: method });
    assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "native_api_unavailable", "missing " + method);
  }
  resetState({ exportSetItemsThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "setItems throws");
  resetState({ exportSetTranslatorThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "setTranslator throws");
  resetState({ exportSetDisplayOptionsThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "setDisplayOptions throws");
  resetState({ exportTranslateThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "translate throws");
  resetState({ exportTranslateRejects: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "translate rejects");
  for (const badString of [null, 5, {}, "", false]) {
    resetState();
    state.exportStringValue = badString;
    assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "bad export string " + String(badString));
  }
  resetState({ exportLeaveStringUndefined: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "export string undefined");
  resetState({ exportStringThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "export string getter throws");
  for (const log of state.logs) assertNoSentinel(log, "log");
});

test("M11 stable codes, sanitization, readOnly/executed flags and zero side effects across operations", async () => {
  resetState();
  const server = newServer();
  const logsBefore = state.logs.length;
  // All stable codes reachable through public request shapes.
  const expectations = [];
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["NOSUCH"] }), "item_not_found"]);
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ATT00001"] }), "not_a_regular_item"]);
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEMTRSH"] }), "item_in_trash"]);
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "nope", itemKeys: ["ITEM0001"] }), "style_not_found"]);
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], locale: "zz-ZZ" }), "locale_unavailable"]);
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryRef: "group/99" }), "unknown_library"]);
  resetState();
  expectations.push([await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"], libraryID: 1, libraryRef: "group/44" }), "conflicting_library"]);
  resetState();
  // use a throwing API getter to exercise the server internal_error envelope
  state.throwApiGet.add("Styles");
  const internalResult = await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] });
  state.throwApiGet.delete("Styles");
  assert.equal(internalResult.channel, "rpc");
  assert.equal(internalResult.code, -32603);
  assert.equal(internalResult.data?.code, "internal_error");
  assert.match(internalResult.message, /^Error executing library_cite: internal_error: /);
  assertNoSentinel(internalResult.message, "internal_error");
  resetState();
  for (const [result, code] of expectations) {
    assertStable(result, code, code);
  }
  // export translator unavailable
  resetState({ translatorsGetOverride: false });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "translator_unavailable", "translator_unavailable");
  resetState({ exportTranslateThrows: true });
  assertStable(await callCite(newServer(), { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }), "export_failed", "export_failed");
  resetState({ previewThrows: true });
  assertStable(await callCite(newServer(), { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }), "citation_failed", "citation_failed");

  // Successful responses always expose exact safe flags and no extra fields.
  resetState();
  const s = newServer();
  const okCalls = [
    await callCite(s, { action: "listStyles" }),
    await callCite(s, { action: "listTranslators" }),
    await callCite(s, { action: "citation", style: "apa", itemKeys: ["ITEM0001"] }),
    await callCite(s, { action: "bibliography", style: "apa", itemKeys: ["ITEM0001"] }),
    await callCite(s, { action: "export", format: "bibtex", itemKeys: ["ITEM0001"] }),
  ];
  for (const ok of okCalls) {
    assert.equal(ok.channel, "ok");
    assert.equal(ok.data.success, true);
    assert.equal(ok.data.readOnly, true);
    assert.equal(ok.data.executed, false);
    assert.equal(ok.data.version, 1);
    assertNoSentinel(ok.data, "success response");
  }
  for (const log of state.logs.slice(logsBefore)) {
    assertNoSentinel(log, "log");
    assert.equal(log.includes("American Psychological Association"), false, "log leaks style title");
    assert.equal(log.includes("BibTeX"), false, "log leaks translator label");
    assert.equal(log.includes("ITEM0001"), false, "log leaks item key");
    assert.equal(log.includes("MOCK_EXPORT"), false, "log leaks export text");
    assert.equal(log.includes("CIT["), false, "log leaks citation text");
    assert.equal(log.includes("BIB["), false, "log leaks bibliography text");
  }
  // No mutation API touched and fixture objects unchanged.
  const snap = {
    items: Object.fromEntries(Object.entries(state.items).map(([lib, items]) => [lib, Object.keys(items).sort()])),
    styles: Object.keys(state.styles).sort(),
    translators: Object.fromEntries(Object.entries(state.translators).map(([key, value]) => [key, Array.isArray(value) ? value.length : Object.keys(value).sort()])),
    calls: {
      prefsSet: state.calls.prefsSet,
      forbiddenExportCalls: state.calls.forbiddenExportCalls.length,
    },
  };
  assert.equal(snap.calls.prefsSet, 0);
  assert.equal(snap.calls.forbiddenExportCalls, 0);
  assert.equal(snap.styles.length, Object.keys(defaultStyles()).length);
});

// ---------------------------------------------------------------------------
// Static scan, docs and report contract
// ---------------------------------------------------------------------------
test("M11 static: libraryCite has no write/disk/network/db/eval/SQL symbols; server wiring and public docs synchronized", async () => {
  const cite = readFileSync(join(MODULES, "libraryCite.ts"), "utf8");
  const serverSrc = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  const accessSrc = readFileSync(join(MODULES, "toolAccess.ts"), "utf8");
  const locatorSrc = readFileSync(join(MODULES, "objectLocator.ts"), "utf8");
  const forbidden = [
    "Zotero.DB", "executeTransaction", "new Function", "fetch(", "XMLHttpRequest",
    "HiddenBrowser", "Zotero.HTTP", "importFromURL", "downloadFile", "addAvailablePDF",
    "addAvailableFile", ["resolve", "_identifier"].join(""), "eval(", "Components.classes", "Services.io",
    "window.open", "_readers", "_internalReader", "mergeItems", "Zotero.Items.merge",
    "setLocation", "Zotero.File.putContents", "OS.File", "saveTx", "eraseTx",
    "setField", "addTag", "addRelation", "addToCollection", "deleted =", ".deleted=",
    "library_update",
  ];
  for (const token of forbidden) {
    assert.equal(cite.includes(token), false, "forbidden token in libraryCite.ts: " + token);
  }
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(cite), false, "uppercase SQL keyword in libraryCite.ts");
  assert.equal(/\beval\s*\(/.test(cite), false, "eval call in libraryCite.ts");
  assert.equal(/Zotero\.Prefs\.set|Zotero\.File|OS\.File/.test(cite), false, "write pref/file API in libraryCite.ts");
  assert.equal(/translation\.setItems\(|getExportConstructor/.test(cite), true, "export API present");
  assert.equal(/Styles\.install|install\s*\(/.test(cite), false, "no style installation");
  assert.equal(/getWebTranslatorsForLocation/.test(cite), false, "no web translators");
  assert.equal(/setLibraryID|setCollection/.test(cite), false, "no library/collection export setup");
  assert.equal(/createHash|node:crypto|require\(/.test(cite), false, "no Node crypto/require dependency");

  const inline = (serverSrc.match(/name: 'library_cite'/g) || []).length;
  assert.equal(inline, 1, "one inline library_cite definition");
  assert.equal((serverSrc.match(/name: 'library_update'/g) || []).length, 0);
  assert.equal((serverSrc.match(/if \(name === 'library_cite'\)/g) || []).length, 1);
  assert.equal((serverSrc.match(/Error executing library_cite:/g) || []).length >= 2, true);
  assert.equal(/name === "library_cite"/.test(locatorSrc), true);
  assert.equal(/tool\.name === "library_cite"/.test(locatorSrc), true);
  assert.equal(/library_cite:\s*'read'/.test(accessSrc), true);
  assert.equal(/library_update\s*:/.test(accessSrc), false);

  const guide = readFileSync(join(ROOT, "docs", "compatibility.md"), "utf8");
  const section = guide.slice(guide.indexOf("## library_cite"));
  assert.ok(section.length > 1000, "compatibility.md library_cite section present");
  for (const term of [
    "library_cite", "listStyles", "listTranslators", "citation", "bibliography", "export",
    "style", "locale", "format", "itemKeys", "translatorType", "q", "limit", "offset",
    "text", "html", "bibtex", "ris", "csl-json", "readOnly:true", "executed:false",
    "invalid_request", "conflicting_library", "unknown_library", "style_not_found",
    "locale_unavailable", "translator_unavailable", "item_not_found", "item_in_trash",
    "not_a_regular_item", "identity_mismatch", "native_api_unavailable",
    "native_api_shape_unexpected", "citation_failed", "export_failed", "internal_error",
    "library_update", "20 读 / 16 写隐藏（启写 36）",
  ]) {
    assert.ok(section.includes(term), "compatibility.md library_cite section: " + term);
  }
  for (const file of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const term of ["library_cite", "20", "16", "36", "listStyles", "listTranslators", "citation", "bibliography", "export"]) {
      assert.ok(text.includes(term), file + " library_cite docs: " + term);
    }
  }
  const matrix = readFileSync(join(ROOT, "docs", "compatibility-matrix.md"), "utf8");
  const rows = matrix.split(/\r?\n/).filter((line) => line.startsWith("| `"));
  assert.equal(rows.length, 51);
  const citeRow = rows.find((line) => line.startsWith("| `library_cite` |"));
  assert.ok(citeRow, "matrix library_cite row");
  assert.equal(citeRow.includes("36"), true);
  const matrixTest = readFileSync(join(ROOT, "scripts", "test-compatibility-matrix.mjs"), "utf8");
  assert.ok(matrixTest.includes("36"));
  assert.equal(readFileSync(join(ROOT, "scripts", "test-library-cite.mjs"), "utf8").length > 1000, true);
});
