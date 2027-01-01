// Run with node --test scripts/test-annotation-targets.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
]);
const items = new Map();
let annotationSearchOverride = null;
let noteSearchOverride = null;
let searchCalls = 0;
const typeNames = { 1: "journalArticle", 2: "book", 4: "attachment", 5: "note", 6: "annotation" };
const typeIDs = new Map(Object.entries(typeNames).map(([id, name]) => [name, Number(id)]));

function addItem(cfg) {
  const id = cfg.id;
  const type = cfg.type;
  const key = cfg.key || "K" + String(id).padStart(7, "0");
  const libraryID = cfg.libraryID ?? 1;
  const item = {
    id, key, itemType: type, itemTypeID: typeIDs.get(type) || 1,
    libraryID, deleted: cfg.deleted ?? false,
    title: cfg.title ?? "Item " + id,
    date: cfg.date ?? "2020",
    tags: cfg.tags ?? [],
    creators: cfg.creators ?? [["Alice", "Zhang"]],
    dateAdded: cfg.dateAdded ?? "2026-01-01 00:00:00",
    dateModified: cfg.dateModified ?? "2026-01-01 00:00:00",
    parentID: cfg.parentID === undefined ? false : cfg.parentID,
    parentItemID: cfg.parentID === undefined ? false : cfg.parentID,
    parentKey: cfg.parentKey !== undefined ? cfg.parentKey : false,
    getField(field) {
      if (field === "title") return this.title;
      if (field === "date") return this.date;
      return "";
    },
    getCreators: () => item.creators.map(([firstName, lastName]) => ({ firstName, lastName })),
    getTags: () => item.tags.map((tag) => (typeof tag === "string" ? { tag, type: 0 } : { tag: tag.tag, type: tag.type ?? 0 })),
    isAttachment: () => type === "attachment",
    isNote: () => type === "note",
    isAnnotation: () => type === "annotation",
    isRegularItem: () => !["attachment", "note", "annotation"].includes(type),
  };
  Object.defineProperty(item, "parentItem", {
    configurable: true,
    get() {
      if (cfg.parentGetter) return cfg.parentGetter();
      return this.parentID ? items.get(this.parentID) || undefined : undefined;
    },
  });
  if (type === "attachment") {
    item.attachmentFilename = cfg.filename ?? key + ".pdf";
    item.attachmentContentType = cfg.contentType ?? "application/pdf";
    item.attachmentLinkMode = cfg.linkMode ?? 0;
    item.isPDFAttachment = () => item.isAttachment() && item.attachmentContentType === "application/pdf";
    item.isFileAttachment = () => item.isAttachment() && item.attachmentLinkMode !== 3;
    item.getAnnotations = (includeTrashed) => [...items.values()]
      .filter((x) => x.isAnnotation() && x.parentID === item.id && (includeTrashed || !x.deleted));
  }
  if (type === "regular") item.isRegularItem = () => true;
  if (type === "note") {
    item.noteHtml = cfg.noteHtml ?? "<p>Synthetic note</p>";
    item.getNote = () => item.noteHtml;
  }
  if (type === "annotation") {
    item.annotationType = cfg.annotationType ?? "highlight";
    item.annotationText = cfg.annotationText ?? "A".repeat(20);
    item.annotationComment = cfg.annotationComment ?? "";
    item.annotationColor = cfg.annotationColor ?? "#ffd400";
    item.annotationPageLabel = cfg.annotationPageLabel ?? "1";
    item.annotationSortIndex = cfg.annotationSortIndex ?? "00001|000000|00000";
  }
  items.set(id, item);
  return item;
}
function addRegular(cfg) { return addItem({ ...cfg, type: "regular", itemTypeIsRegular: true }); }
function addPDF(cfg) {
  const pdf = addItem({ ...cfg, type: "attachment" });
  pdf.isRegularItem = () => false;
  return pdf;
}
function addNote(cfg) { return addItem({ ...cfg, type: "note" }); }
function addAnn(cfg) {
  const ann = addItem({ ...cfg, type: "annotation" });
  ann.isRegularItem = () => false;
  return ann;
}

function setupBase() {
  items.clear();
  annotationSearchOverride = null;
  noteSearchOverride = null;
  searchCalls = 0;
  const p1 = addRegular({ id: 1, key: "PARENT01", title: "Paper One", date: "2020", tags: ["paperTag"] });
  const p2 = addRegular({ id: 2, key: "PARENT02", title: "Paper Two", date: "2021", tags: [] });
  const pdf1 = addPDF({ id: 11, key: "PDF00001", parentID: 1, parentKey: "PARENT01", title: "PDF One" });
  const pdf1b = addPDF({ id: 12, key: "PDF00002", parentID: 1, parentKey: "PARENT01", title: "PDF One B" });
  const pdf2 = addPDF({ id: 13, key: "PDF00003", parentID: 2, parentKey: "PARENT02", title: "PDF Two" });
  const pdf3 = addPDF({ id: 14, key: "PDF00004", parentID: false, parentKey: false, title: "Standalone PDF" });
  const pdfDeleted = addPDF({ id: 15, key: "PDF00005", parentID: 2, parentKey: "PARENT02", title: "Trashed PDF", deleted: true });
  p1.getAttachments = (includeTrashed) => [11, 12].filter((id) => includeTrashed || !items.get(id).deleted);
  p1.getNotes = () => [31];
  p2.getAttachments = (includeTrashed) => [13, 15].filter((id) => includeTrashed || !items.get(id).deleted);
  p2.getNotes = () => [];

  addAnn({ id: 41, key: "ANN00001", parentID: 11, parentKey: "PDF00001", annotationColor: "#ffd400", tags: ["annTag"], annotationText: "Ann one synthetic quote" });
  addAnn({ id: 42, key: "ANN00002", parentID: 11, parentKey: "PDF00001", annotationColor: "#ff6666", annotationText: "Ann two synthetic quote" });
  addAnn({ id: 43, key: "ANN00003", parentID: 11, parentKey: "PDF00001", annotationColor: "#ffd400", annotationText: "Ann three synthetic quote" });
  addAnn({ id: 44, key: "ANN00004", parentID: 12, parentKey: "PDF00002", annotationColor: "#ffd400", annotationText: "Ann four synthetic quote" });
  addAnn({ id: 45, key: "ANN00005", parentID: 13, parentKey: "PDF00003", annotationColor: "#ffd400", annotationText: "Ann five synthetic quote" });
  addAnn({ id: 46, key: "ANN00006", parentID: 14, parentKey: "PDF00004", annotationColor: "#ffd400", annotationText: "Ann six synthetic quote" });
  addAnn({ id: 47, key: "ANN00007", parentID: 15, parentKey: "PDF00005", annotationColor: "#ffd400", annotationText: "Ann seven on deleted PDF" });

  const note1 = addNote({ id: 31, key: "NOTE0001", parentID: 1, parentKey: "PARENT01", noteHtml: "<p>Child note synthetic</p>", tags: ["noteTag"] });
  const note2 = addNote({ id: 32, key: "NOTE0002", parentID: false, parentKey: false, noteHtml: "<p>Standalone note synthetic</p>", tags: ["noteTag"] });
  note1.getField = (f) => (f === "title" ? "Child Note" : "");
  note2.getField = (f) => (f === "title" ? "Standalone Note" : "");
}

globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
class FakeSearch {
  constructor() { this.libraryID = null; this.conditions = []; }
  addCondition(...args) { this.conditions.push(args); }
  async search() {
    searchCalls++;
    const isAnn = this.conditions.some(([k, o, v]) => k === "itemType" && o === "is" && v === "annotation");
    if (isAnn) {
      if (annotationSearchOverride) return annotationSearchOverride.slice();
      const live = (x) => {
        if (!x || x.deleted) return false;
        if (x.isAnnotation()) {
          const parent = x.parentID ? items.get(x.parentID) : null;
          if (!parent || parent.deleted) return false;
          if (parent.parentID && items.get(parent.parentID)?.deleted) return false;
          return true;
        }
        if (x.isNote()) {
          if (!x.parentID) return true;
          const parent = items.get(x.parentID);
          return !!parent && !parent.deleted;
        }
        return true;
      };
      return [...items.values()].filter((x) => x.libraryID === this.libraryID && x.isAnnotation() && live(x)).map((x) => x.id);
    }
    const isNote = this.conditions.some(([k, o, v]) => k === "itemType" && o === "is" && v === "note");
    if (isNote) {
      if (noteSearchOverride) return noteSearchOverride.slice();
      return [...items.values()].filter((x) => x.libraryID === this.libraryID && x.isNote() && !x.deleted).map((x) => x.id);
    }
    return [];
  }
}
globalThis.Zotero = {
  debug() {}, log() {}, logError() {},
  Prefs: { get: (_key, fallback) => fallback },
  Libraries: { userLibraryID: 1, getAll: () => [...libs.values()], get: (id) => libs.get(id) || false },
  Groups: { getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : false), getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : false) },
  ItemTypes: {
    getID(v) { const k = String(v); if (typeNames[k] !== undefined) return Number(k); return typeIDs.has(k) ? typeIDs.get(k) : false; },
    getName(v) { const k = String(v); if (typeNames[k] !== undefined) return typeNames[k]; return typeIDs.has(k) ? k : ""; },
  },
  Collections: {
    async getByLibraryAndKeyAsync() { return false; },
    async getAsync() { return false; },
    get() { return false; },
  },
  Items: {
    async getAsync(ids) {
      if (!Array.isArray(ids)) ids = [ids];
      return ids.map((id) => items.get(id)).filter(Boolean);
    },
    get(id) { return items.get(id) || false; },
    async getByLibraryAndKeyAsync(libraryID, key) {
      return [...items.values()].find((x) => x.libraryID === libraryID && x.key === key) || false;
    },
    async getAll(libraryID) { return [...items.values()].filter((x) => x.libraryID === libraryID); },
  },
  Search: FakeSearch,
  Searches: { async getAsync() { return false; }, async getByLibraryAndKeyAsync() { return false; }, async getAll() { return []; } },
};

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url))],
  platform: "node", bundle: true, format: "esm", write: false,
});
const { StreamableMCPServer } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const server = new StreamableMCPServer();
async function rawCall(name, args = {}) {
  const response = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}
async function call(name, args = {}) {
  const r = await rawCall(name, args);
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  return r.data;
}
async function annotations(args = {}) {
  return await call("search_annotations", { types: ["highlight"], mode: "complete", limit: 100, ...args });
}
async function expectError(args, pattern) {
  const r = await rawCall("search_annotations", { types: ["highlight"], mode: "complete", limit: 100, ...args });
  assert.equal(r.channel, "rpc", JSON.stringify(args));
  assert.equal(r.error.code, -32603, JSON.stringify(args));
  if (pattern) assert.match(r.error.message, pattern, JSON.stringify(args));
  assert.equal(Object.hasOwn(r, "data"), false, JSON.stringify(args));
  return r;
}

test("default annotation view keeps per-annotation results and pagination; target view is explicit", async () => {
  setupBase();
  const legacy = await annotations({ colors: ["#ffd400"] });
  assert.equal(legacy.metadata.pagination.total, 5);
  assert.equal(legacy.data.length, 5);
  assert.ok(legacy.data.every((row) => row.itemKey && row.parentKey && typeof row.type === "string"));
  assert.equal(Object.hasOwn(legacy, "resultMode"), false);
  assert.equal(Object.hasOwn(legacy, "mapping"), false);
  assert.ok(!Object.hasOwn(legacy.data[0], "sourceItemKey"));
  for (const bad of ["bad", "", null, false, 1, [], {}]) {
    const before = searchCalls;
    await expectError({ colors: ["#ffd400"], resultMode: bad }, /Invalid resultMode/);
    assert.equal(searchCalls, before);
  }
});

test("target view aggregates multiple annotations and attachments by target and preserves three identities", async () => {
  setupBase();
  const r = await annotations({ resultMode: "targets", colors: ["#ffd400"] });
  const keys = r.data.map((x) => x.key);
  assert.deepEqual(keys.slice().sort(), ["PARENT01", "PARENT02", "PDF00004"]);
  assert.equal(r.metadata.pagination.total, 3);
  assert.equal(r.resultMode, "targets");
  const p1 = r.data.find((x) => x.key === "PARENT01");
  assert.equal(p1.itemType, "journalArticle");
  assert.equal(p1.targetKey, "PARENT01");
  assert.equal(p1.targetLibraryID, 1);
  assert.equal(p1.sourceCount, 3);
  assert.deepEqual(p1.sourceCounts, { attachment: 0, note: 0, annotation: 3 });
  assert.deepEqual(p1.sources.map((s) => s.id).sort(), ["ANN00001", "ANN00003", "ANN00004"]);
  for (const s of p1.sources) {
    assert.equal(s.itemKey, s.id);
    assert.equal(s.targetKey, "PARENT01");
    assert.equal(s.sourceItemKey, "PARENT01");
    assert.ok(["PDF00001", "PDF00002"].includes(s.parentKey));
    assert.equal(typeof s.text, "string");
  }
  const pdf3 = r.data.find((x) => x.key === "PDF00004");
  assert.equal(pdf3.itemType, "attachment");
  assert.equal(pdf3.targetKey, "PDF00004");
  assert.equal(pdf3.sourceCount, 1);
  assert.equal(pdf3.sources[0].id, "ANN00006");
  assert.equal(pdf3.sources[0].parentKey, "PDF00004");
  assert.equal(pdf3.sources[0].sourceItemKey, "PDF00004");
  assert.equal(r.mapping.mode, "target");
  assert.equal(r.mapping.sourceHits, 5);
  assert.equal(r.mapping.uniqueSources, 5);
  assert.equal(r.mapping.duplicateSources, 0);
  assert.equal(r.mapping.targetsMatched, 3);
  assert.equal(r.mapping.targetsReturned, 3);
  assert.deepEqual(r.mapping.bySourceType, { attachment: 0, note: 0, annotation: 5 });

  const p2 = r.data.find((x) => x.key === "PARENT02");
  assert.equal(p2.sourceCount, 1);
  assert.equal(p2.sources[0].parentKey, "PDF00003");
});

test("target view deduplicates repeated annotation sources and paginates aggregated targets stably", async () => {
  setupBase();
  annotationSearchOverride = [41, 41, 43, 44];
  const dup = await annotations({ resultMode: "targets", colors: ["#ffd400"] });
  assert.equal(dup.metadata.pagination.total, 1);
  assert.equal(dup.data[0].key, "PARENT01");
  assert.equal(dup.data[0].sourceCount, 3);
  assert.equal(dup.mapping.sourceHits, 4);
  assert.equal(dup.mapping.uniqueSources, 3);
  assert.equal(dup.mapping.duplicateSources, 1);

  setupBase();
  const full = await annotations({ resultMode: "targets", colors: ["#ffd400"] });
  const expected = full.data.map((x) => x.key);
  assert.equal(new Set(expected).size, 3);
  const pages = [];
  for (let offset = 0; offset < 3; offset++) {
    const page = await annotations({ resultMode: "targets", colors: ["#ffd400"], limit: 1, offset });
    assert.equal(page.metadata.pagination.total, 3);
    assert.equal(page.metadata.pagination.hasMore, offset + 1 < 3);
    assert.equal(page.metadata.pagination.nextOffset, offset + 1 < 3 ? offset + 1 : undefined);
    pages.push(...page.data.map((x) => x.key));
  }
  assert.deepEqual(pages, expected);
  const emptyPage = await annotations({ resultMode: "targets", colors: ["#ffd400"], limit: 1, offset: 3 });
  assert.equal(emptyPage.data.length, 0);
  assert.equal(emptyPage.metadata.pagination.total, 3);
  assert.equal(emptyPage.metadata.pagination.hasMore, false);
});

test("source filters q, colors, tags and strict item scope apply before target mapping", async () => {
  setupBase();
  const color = await annotations({ resultMode: "targets", colors: ["#ff6666"] });
  assert.equal(color.metadata.pagination.total, 1);
  assert.equal(color.data[0].key, "PARENT01");
  assert.deepEqual(color.data[0].sources.map((s) => s.id), ["ANN00002"]);

  const tag = await annotations({ resultMode: "targets", tags: ["annTag"], colors: ["#ffd400"] });
  assert.equal(tag.metadata.pagination.total, 1);
  assert.equal(tag.data[0].key, "PARENT01");
  assert.deepEqual(tag.data[0].sources.map((s) => s.id), ["ANN00001"]);

  const query = await annotations({ resultMode: "targets", q: "Ann six synthetic" });
  assert.equal(query.metadata.pagination.total, 1);
  assert.equal(query.data[0].key, "PDF00004");
  assert.equal(query.data[0].sources[0].id, "ANN00006");

  const strict = await annotations({ resultMode: "targets", itemScope: "strict", itemKeys: ["PARENT01", "PDF00004"], colors: ["#ffd400"] });
  assert.deepEqual(strict.data.map((x) => x.key).sort(), ["PARENT01", "PDF00004"]);
  const sp1 = strict.data.find((x) => x.key === "PARENT01");
  assert.equal(sp1.sourceCount, 3);
  assert.ok(sp1.sources.every((s) => s.sourceItemKey === "PARENT01"));
  const sp3 = strict.data.find((x) => x.key === "PDF00004");
  assert.equal(sp3.sources[0].sourceItemKey, "PDF00004");
});

test("target view maps child and standalone notes and keeps note identity semantics", async () => {
  setupBase();
  const r = await annotations({ resultMode: "targets", types: ["note"], tags: ["noteTag"] });
  assert.equal(r.metadata.pagination.total, 2);
  const parent = r.data.find((x) => x.key === "PARENT01");
  assert.ok(parent);
  assert.equal(parent.sourceCount, 1);
  assert.equal(parent.sources[0].type, "note");
  assert.equal(parent.sources[0].id, "NOTE0001");
  assert.equal(parent.sources[0].parentKey, "PARENT01");
  assert.equal(parent.sources[0].sourceItemKey, "PARENT01");
  const standalone = r.data.find((x) => x.key === "NOTE0002");
  assert.ok(standalone);
  assert.equal(standalone.itemType, "note");
  assert.equal(standalone.sources[0].sourceItemKey, "NOTE0002");
  assert.equal(standalone.sources[0].parentKey, undefined);
});

test("target view validates annotation and attachment parent chains and never falls back to standalone", async () => {
  const cases = [
    ["missing attachment parent", () => {
      const ann = addAnn({ id: 51, key: "ANNMISS1", parentID: 999, parentKey: "MISSING1", annotationColor: "#ffd400" });
      annotationSearchOverride = [51];
    }, /Annotation parent not found/],
    ["annotation parent wrong type", () => {
      addAnn({ id: 52, key: "ANNWRONG", parentID: 1, parentKey: "PARENT01", annotationColor: "#ffd400" });
      annotationSearchOverride = [52];
    }, /Invalid annotation parent type/],
    ["annotation parent cross library", () => {
      addPDF({ id: 19, key: "PDFX0002", libraryID: 9, parentID: false, parentKey: false });
      addAnn({ id: 53, key: "ANNLIB01", parentID: 19, parentKey: "PDFX0002", annotationColor: "#ffd400" });
      annotationSearchOverride = [53];
    }, /Annotation parent outside the selected library/],
    ["annotation id key conflict", () => {
      addAnn({ id: 54, key: "ANNID001", parentID: 11, parentKey: "PDF00002", annotationColor: "#ffd400" });
      annotationSearchOverride = [54];
    }, /Invalid annotation parent relation/],
    ["attachment parent missing", () => {
      addPDF({ id: 21, key: "PDFBROK1", parentID: 999, parentKey: "MISSINGB" });
      addAnn({ id: 55, key: "ANNPDFB1", parentID: 21, parentKey: "PDFBROK1", annotationColor: "#ffd400" });
      annotationSearchOverride = [55];
    }, /Attachment parent not found/],
    ["attachment parent cross library", () => {
      const groupParent = addRegular({ id: 31, key: "G9KEY001", libraryID: 9 });
      addPDF({ id: 22, key: "PDFCROSS", parentID: 31, parentKey: "G9KEY001" });
      addAnn({ id: 56, key: "ANNCROSS", parentID: 22, parentKey: "PDFCROSS", annotationColor: "#ffd400" });
      annotationSearchOverride = [56];
    }, /Attachment parent outside the selected library/],
    ["source deleted state throws", () => {
      const ann = items.get(41);
      Object.defineProperty(ann, "deleted", { configurable: true, get() { throw new Error("synthetic annotation deleted failure"); } });
      annotationSearchOverride = [41];
    }, /Unable to verify source item deletion state/],
    ["annotation parent getter relation mismatch", () => {
      addAnn({ id: 57, key: "ANNPGET1", parentID: 11, parentKey: "PDF00001", annotationColor: "#ffd400", parentGetter: () => items.get(12) });
      annotationSearchOverride = [57];
    }, /Annotation source identity mismatch/],
  ];
  for (const [label, prepare, pattern] of cases) {
    setupBase();
    prepare();
    const r = await rawCall("search_annotations", { types: ["highlight"], mode: "complete", limit: 100, colors: ["#ffd400"], resultMode: "targets" });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, pattern, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
  }

  setupBase();
  items.get(15).deleted = true;
  annotationSearchOverride = [47];
  const deletedTarget = await annotations({ resultMode: "targets", colors: ["#ffd400"] });
  assert.equal(deletedTarget.data.some((x) => x.key === "PARENT02" && x.sources.some((s) => s.id === "ANN00007")), false);
});

test("annotation target view validates pagination before searching and preserves defaults and outputMode", async () => {
  const invalidValues = [-1, 1.5, "-1", "1.5", "abc", null, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY];
  for (const value of invalidValues) {
    setupBase();
    searchCalls = 0;
    const r = await rawCall("search_annotations", { types: ["highlight"], colors: ["#ffd400"], mode: "complete", limit: value, resultMode: "targets" });
    assert.equal(r.channel, "rpc", "limit " + String(value));
    assert.equal(r.error.code, -32603, "limit " + String(value));
    assert.match(r.error.message, /limit/, "limit " + String(value));
    assert.equal(Object.hasOwn(r, "data"), false, "limit " + String(value));
    assert.equal(searchCalls, 0, "limit search " + String(value));
  }
  for (const value of invalidValues) {
    setupBase();
    searchCalls = 0;
    const r = await rawCall("search_annotations", { types: ["highlight"], colors: ["#ffd400"], mode: "complete", limit: 10, offset: value, resultMode: "targets" });
    assert.equal(r.channel, "rpc", "offset " + String(value));
    assert.equal(r.error.code, -32603, "offset " + String(value));
    assert.match(r.error.message, /offset/, "offset " + String(value));
    assert.equal(Object.hasOwn(r, "data"), false, "offset " + String(value));
    assert.equal(searchCalls, 0, "offset search " + String(value));
  }
  setupBase();
  searchCalls = 0;
  const fullInvalid = await rawCall("search_annotations", { types: ["highlight"], colors: ["#ffd400"], resultMode: "targets", outputMode: "full", limit: -1 });
  assert.equal(fullInvalid.channel, "rpc");
  assert.equal(fullInvalid.error.code, -32603);
  assert.match(fullInvalid.error.message, /limit/);
  assert.equal(searchCalls, 0);

  setupBase();
  const def = await call("search_annotations", { types: ["highlight"], colors: ["#ffd400"], resultMode: "targets" });
  assert.equal(def.metadata.pagination.limit, 15);
  assert.equal(def.metadata.pagination.offset, 0);
  assert.equal(def.data.length, 3);
  assert.equal(def.metadata.pagination.hasMore, false);
  const complete = await call("search_annotations", { types: ["highlight"], colors: ["#ffd400"], mode: "complete", resultMode: "targets" });
  assert.equal(complete.metadata.pagination.limit, 500);
  assert.equal(complete.data.length, 3);
  const stringNumeric = await call("search_annotations", { types: ["highlight"], colors: ["#ffd400"], mode: "complete", limit: "2", offset: "1", resultMode: "targets" });
  assert.equal(stringNumeric.metadata.pagination.limit, 2);
  assert.equal(stringNumeric.metadata.pagination.offset, 1);
  assert.equal(stringNumeric.data.length, 2);
  assert.equal(stringNumeric.metadata.pagination.hasMore, false);
  const zero = await call("search_annotations", { types: ["highlight"], colors: ["#ffd400"], mode: "complete", limit: 0, resultMode: "targets" });
  assert.equal(zero.data.length, 0);
  assert.equal(zero.metadata.pagination.total, 3);
  assert.equal(zero.metadata.pagination.limit, 0);
  const full = await call("search_annotations", { types: ["highlight"], colors: ["#ffd400"], resultMode: "targets", outputMode: "full", limit: 1, offset: 2 });
  assert.equal(full.data.length, 3);
  assert.equal(full.metadata.pagination.hasMore, false);
  assert.equal(full.metadata.pagination.nextOffset, undefined);

  setupBase();
  const all = await annotations({ resultMode: "targets", colors: ["#ffd400"] });
  const expected = all.data.map((x) => x.key);
  assert.equal(expected.length, 3);
  const joined = [];
  for (let offset = 0; offset <= 3; offset++) {
    const page = await annotations({ resultMode: "targets", colors: ["#ffd400"], limit: 1, offset });
    assert.equal(page.metadata.pagination.total, 3);
    assert.equal(page.metadata.pagination.hasMore, offset < 2);
    assert.equal(page.metadata.pagination.nextOffset, offset < 2 ? offset + 1 : undefined);
    if (offset < 3) assert.equal(page.data.length, 1);
    else assert.deepEqual(page.data, []);
    joined.push(...page.data.map((x) => x.key));
  }
  assert.deepEqual(joined, expected);
});
