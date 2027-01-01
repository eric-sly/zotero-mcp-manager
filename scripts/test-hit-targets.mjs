// Run with node --test scripts/test-hit-targets.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
]);
let collections = new Map();
const items = new Map();
const cacheTexts = new Map();
const typeNames = { 1: "journalArticle", 2: "book", 3: "thesis", 4: "attachment", 5: "note", 6: "annotation" };
const typeIDs = new Map(Object.entries(typeNames).map(([id, name]) => [name, Number(id)]));
let attachmentSearchOverride = null;
let duplicateAttachmentIDs = null;
let searchCalls = 0;

function addCollection(id, key, libraryID, deleted = false) {
  const col = { id, key, libraryID, deleted, name: key };
  collections.set(id, col);
  return col;
}

function makeItem(cfg) {
  const id = cfg.id;
  const type = cfg.type || "journalArticle";
  const key = cfg.key || "K" + String(id).padStart(7, "0");
  const libraryID = cfg.libraryID ?? 1;
  const item = {
    id, key, itemType: type, itemTypeID: typeIDs.get(type) || 1,
    libraryID, deleted: cfg.deleted ?? false,
    title: cfg.title ?? "Item " + id,
    date: cfg.date ?? "2022",
    DOI: cfg.DOI ?? "",
    ISBN: cfg.ISBN ?? "",
    dateAdded: cfg.dateAdded ?? "2024-01-01 00:00:00",
    dateModified: cfg.dateModified ?? "2024-01-01 00:00:00",
    cols: cfg.cols ?? [],
    tags: cfg.tags ?? [],
    creators: cfg.creators ?? [["Alice", "Zhang"]],
    getField(field) {
      if (field === "title") return this.title;
      if (field === "date") return this.date;
      if (field === "DOI") return this.DOI;
      if (field === "ISBN") return this.ISBN;
      if (field === "dateAdded") return this.dateAdded;
      if (field === "dateModified") return this.dateModified;
      return "";
    },
    getCreators() { return this.creators.map(([firstName, lastName]) => ({ firstName, lastName })); },
    getTags() { return this.tags.map((tag) => (typeof tag === "string" ? { tag, type: 0 } : { tag: tag.tag, type: tag.type ?? 0 })); },
    getCollections() {
      return this.cols.filter((cid) => {
        const col = collections.get(cid);
        if (!col) throw new Error("Collection missing");
        return !col.deleted;
      });
    },
    getAttachments() {
      return [...items.values()].filter((x) => x.isAttachment() && !x.deleted && x.parentID === this.id).map((x) => x.id);
    },
    getNotes() {
      return [...items.values()].filter((x) => x.isNote() && !x.deleted && x.parentID === this.id).map((x) => x.id);
    },
    isAttachment: () => type === "attachment",
    isNote: () => type === "note",
    isAnnotation: () => type === "annotation",
    isRegularItem: () => !["attachment", "note", "annotation"].includes(type),
  };
  if (type === "attachment") {
    item.getAttachments = () => { throw new Error("Zotero native: attachments have no child attachments"); };
    item.attachmentFilename = cfg.filename ?? key + ".pdf";
    item.attachmentContentType = cfg.contentType ?? "application/pdf";
    item.attachmentLinkMode = cfg.linkMode ?? 0;
    item.parentID = cfg.parentID === undefined ? false : cfg.parentID;
    item.parentItemID = item.parentID;
    item.parentKey = cfg.parentKey !== undefined ? cfg.parentKey : (cfg.parentID ? (items.get(cfg.parentID)?.key || false) : false);
    Object.defineProperty(item, "parentItem", { configurable: true, get() { return this.parentID ? items.get(this.parentID) || undefined : undefined; } });
    item.getAnnotations = () => [];
    item.getFilePath = () => "/synthetic/" + item.attachmentFilename;
    item.isPDFAttachment = () => item.isAttachment() && item.attachmentLinkMode !== 3 && item.attachmentContentType === "application/pdf";
    item.isFileAttachment = () => item.isAttachment() && item.attachmentLinkMode !== 3;
    if (cfg.cacheText !== undefined) cacheTexts.set("cache-" + id, cfg.cacheText);
  }
  if (type === "note") {
    item.getNotes = () => { throw new Error("Zotero native: notes have no child notes"); };
    item.parentID = cfg.parentID === undefined ? false : cfg.parentID;
    item.parentItemID = item.parentID;
    item.parentKey = cfg.parentKey !== undefined ? cfg.parentKey : (cfg.parentID ? (items.get(cfg.parentID)?.key || false) : false);
    Object.defineProperty(item, "parentItem", { configurable: true, get() { return this.parentID ? items.get(this.parentID) || undefined : undefined; } });
    item.noteHtml = cfg.noteHtml ?? "<p>Synthetic note</p>";
    item.getNote = () => item.noteHtml;
  }
  items.set(id, item);
  return item;
}

function addRegular(cfg) { return makeItem({ ...cfg, type: cfg.type || "book" }); }
function addAttachment(cfg) { return makeItem({ ...cfg, type: "attachment" }); }
function addNote(cfg) { return makeItem({ ...cfg, type: "note" }); }

function setupBase() {
  items.clear();
  cacheTexts.clear();
  collections = new Map();
  addCollection(101, "COLLIVE1", 1);
  addCollection(102, "COLLIVE2", 1);
  addCollection(201, "COLGRP01", 9);
  attachmentSearchOverride = null;
  duplicateAttachmentIDs = null;
  searchCalls = 0;

  addRegular({ id: 1, key: "PARENT01", type: "book", title: "Parent Alpha", date: "2024", tags: ["tagA"], cols: [101], creators: [["Alice", "Zhang"]] });
  addRegular({ id: 2, key: "PARENT02", type: "journalArticle", title: "Parent Beta", date: "2023", tags: ["tagB"], cols: [102], creators: [["Bob", "Smith"]] });
  addRegular({ id: 3, key: "PARENT03", type: "thesis", title: "Same Target", date: "2022", tags: [], cols: [] });
  addRegular({ id: 4, key: "PARENT04", type: "book", title: "Deleted Parent", date: "2022", deleted: true });
  addRegular({ id: 5, key: "PARENT05", type: "book", title: "Same Target", date: "2022", tags: [], cols: [] });

  for (let i = 0; i < 4; i++) {
    const id = 11 + i;
    addAttachment({
      id, key: "ATT" + String(id).padStart(5, "0"), parentID: 1,
      title: "Shared Source " + (i + 1), filename: "source-" + (i + 1) + ".pdf",
      cacheText: i < 2 ? "ZQ-MATCH attachment " + (i + 1) : "unrelated attachment " + (i + 1),
    });
  }
  addAttachment({ id: 15, key: "ATT00015", parentID: 2, title: "Shared Source Five", filename: "source-5.pdf", cacheText: "ZQ-MATCH attachment 5" });
  addAttachment({ id: 16, key: "STAND001", parentID: false, title: "Shared Source Standalone", filename: "standalone.pdf", cacheText: "ZQ-MATCH standalone attachment" });
  addAttachment({ id: 17, key: "DELATT01", parentID: 2, title: "Shared Source Deleted", filename: "deleted.pdf", deleted: true });
  addAttachment({ id: 20, key: "ATT00020", parentID: 4, title: "Shared Source DeletedParent", filename: "deleted-parent.pdf" });
  addAttachment({ id: 6, key: "P3ATT001", parentID: 3, title: "Page Source Three", filename: "page-3.pdf" });
  addAttachment({ id: 7, key: "P5ATT001", parentID: 5, title: "Page Source Five", filename: "page-5.pdf" });
  addAttachment({ id: 8, key: "P2ATT002", parentID: 2, title: "Page Source Two", filename: "page-2.pdf" });
  addNote({ id: 21, key: "NOTE0001", parentID: 1, noteHtml: "<p>ZQ-MATCH note under parent alpha</p>" });
  addNote({ id: 22, key: "NOTE0002", parentID: false, noteHtml: "<p>ZQ-MATCH standalone note</p>" });
  addNote({ id: 23, key: "NOTE0003", parentID: 2, noteHtml: "<p>unrelated note</p>" });
  addRegular({ id: 31, key: "G9ITEM01", type: "book", title: "Group Parent", libraryID: 9 });
}

globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
class FakeSearch {
  constructor() { this.libraryID = null; this.conditions = []; }
  addCondition(...args) { this.conditions.push(args); }
  async search() {
    searchCalls++;
    if (this.conditions.some(([k, o, v]) => k === "itemType" && o === "is" && v === "attachment")) {
      if (attachmentSearchOverride) return attachmentSearchOverride.slice();
      return [...items.values()]
        .filter((x) => x.libraryID === this.libraryID && x.isAttachment() && !x.deleted && !(x.parentID && items.get(x.parentID)?.deleted))
        .map((x) => x.id);
    }
    const isNote = this.conditions.some(([k, o, v]) => k === "itemType" && o === "is" && v === "note");
    if (isNote) {
      return [...items.values()].filter((x) => x.libraryID === this.libraryID && x.isNote() && !x.deleted).map((x) => x.id);
    }
    let pool = [...items.values()].filter((x) => x.libraryID === this.libraryID && !x.deleted);
    for (const [condition, operator, value] of this.conditions) {
      if (condition === "itemType" && operator === "isNot") pool = pool.filter((x) => x.itemType !== value);
      else if (condition === "itemType" && operator === "is") pool = pool.filter((x) => x.itemType === value);
      else if (condition === "quicksearch-everything") pool = pool.filter((x) => [x.title, x.date].concat((x.creators || []).map((c) => c.join(" "))).some((v) => String(v).toLowerCase().includes(String(value).toLowerCase())));
      else if (condition === "title") pool = pool.filter((x) => String(x.title || "").toLowerCase().includes(String(value).toLowerCase()));
      else if (condition === "creator") pool = pool.filter((x) => x.getCreators().map((c) => (c.firstName + " " + c.lastName).toLowerCase()).join(" ").includes(String(value).toLowerCase()));
      else if (condition === "date") pool = pool.filter((x) => String(x.date || "") === String(value) || String(x.date || "").startsWith(String(value)));
      else if (condition === "collection") {
        const col = [...collections.values()].find((c) => c.libraryID === this.libraryID && c.key === value);
        pool = col ? pool.filter((x) => x.cols.includes(col.id)) : [];
      } else if (condition === "tag") pool = pool.filter((x) => x.tags.some((t) => (typeof t === "string" ? t : t.tag).toLowerCase().includes(String(value).toLowerCase())));
      else if (condition === "attachment") pool = pool.filter((x) => (String(value) === "true") === (x.isAttachment() ? false : x.getAttachments().length > 0));
      else if (condition === "note") pool = pool.filter((x) => (String(value) === "true") === (x.isNote() ? false : x.getNotes().length > 0));
      else if (condition === "DOI") pool = pool.filter((x) => String(x.DOI || "").toLowerCase().includes(String(value).toLowerCase()));
      else if (condition === "ISBN") pool = pool.filter((x) => String(x.ISBN || "").toLowerCase().includes(String(value).toLowerCase()));
    }
    return pool.map((x) => x.id);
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
    async getByLibraryAndKeyAsync(libraryID, key) { return [...collections.values()].find((c) => c.libraryID === libraryID && c.key === key) || false; },
    async getAsync(id) { return collections.get(id) || false; },
    get(id) { return collections.get(id) || false; },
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
  },
  FullText: {
    isCachedMIMEType: (type) => type === "application/pdf",
    getItemCacheFile: (item) => ({ path: "cache-" + item.id }),
    findItemsWithContent: async () => null,
  },
  MIME: { isTextType: (type) => type === "text/plain" },
  File: { getContentsAsync: async (path) => globalThis.IOUtils.readUTF8(path) },
  DB: { columnQueryAsync: async () => [], valueQueryAsync: async () => null },
  Search: FakeSearch,
  Searches: { async getAsync() { return false; }, async getByLibraryAndKeyAsync() { return false; }, async getAll() { return []; } },
};
globalThis.IOUtils = {
  async readUTF8(path) {
    if (!cacheTexts.has(path)) throw Object.assign(new Error("missing"), { name: "NotFoundError" });
    return cacheTexts.get(path);
  },
};
globalThis.Components = {
  classes: { "@mozilla.org/parserutils;1": { getService: () => ({ convertToPlainText: (html) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&") }) } },
  interfaces: { nsIDocumentEncoder: { OutputRaw: 1 } },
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
async function expectError(args, pattern) {
  const r = await rawCall("search_library", args);
  assert.equal(r.channel, "rpc", JSON.stringify(args));
  assert.equal(r.error.code, -32603, JSON.stringify(args));
  if (pattern) assert.match(r.error.message, pattern, JSON.stringify(args));
  assert.equal(Object.hasOwn(r, "data"), false);
  return r;
}
const originalSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (cb, delay, ...args) => (Number(delay) >= 10000 ? { unref() {}, ref() {} } : originalSetTimeout(cb, delay, ...args));

test("attachment metadata target mapping aggregates 4+ sources, maps parent and preserves standalone attachment identity", async () => {
  setupBase();
  const r = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", sort: "title", direction: "asc", limit: 10 });
  const keys = r.results.map((x) => x.key).sort();
  assert.deepEqual(keys, ["PARENT01", "PARENT02", "STAND001"]);
  assert.equal(r.pagination.total, 3);
  const p1 = r.results.find((x) => x.key === "PARENT01");
  assert.equal(p1.itemType, "book");
  assert.equal(p1.targetKey, "PARENT01");
  assert.equal(p1.sourceCount, 4);
  assert.equal(p1.hitSources.length, 4);
  assert.deepEqual(p1.hitSources.map((s) => s.key).sort(), ["ATT00011", "ATT00012", "ATT00013", "ATT00014"]);
  assert.ok(p1.hitSources.every((s) => s.type === "attachment" && s.targetKey === "PARENT01" && s.parentKey === "PARENT01"));
  assert.deepEqual(p1.sourceCounts, { attachment: 4, note: 0, annotation: 0 });
  assert.equal(p1.attachments.length, 3);
  assert.equal(p1.attachmentsTruncated, true);
  assert.equal(p1.totalAttachments, 4);
  const s1 = r.results.find((x) => x.key === "STAND001");
  assert.equal(s1.itemType, "attachment");
  assert.equal(s1.targetKey, "STAND001");
  assert.equal(s1.sourceCount, 1);
  assert.equal(s1.hitSources[0].key, "STAND001");
  assert.equal(s1.hitSources[0].targetKey, "STAND001");
  assert.equal(s1.hitSources[0].parentKey, null);
  assert.equal(r.mapping.mode, "target");
  assert.equal(r.mapping.sourceHits, 6);
  assert.equal(r.mapping.uniqueSources, 6);
  assert.equal(r.mapping.duplicateSources, 0);
  assert.equal(r.mapping.targetsMatched, 3);
  assert.equal(r.mapping.targetsReturned, 3);
  assert.deepEqual(r.mapping.bySourceType, { attachment: 6, note: 0, annotation: 0 });
  assert.ok(r.searchFeatures.includes("targetMapping"));
});

test("source matching and target filtering apply in order and intersect title, tags, collection and year", async () => {
  setupBase();
  const sourceOnly = await call("search_library", { itemType: "attachment", q: "parent alpha", targetMode: "target", limit: 10 });
  assert.equal(sourceOnly.results.length, 0);
  assert.equal(sourceOnly.mapping.sourceHits, 0);
  assert.equal(sourceOnly.mapping.targetsReturned, 0);

  const byTitle = await call("search_library", { itemType: "attachment", q: "shared", title: "Parent Alpha", targetMode: "target", limit: 10 });
  assert.deepEqual(byTitle.results.map((x) => x.key), ["PARENT01"]);
  assert.equal(byTitle.results[0].sourceCount, 4);
  assert.equal(byTitle.pagination.total, 1);

  const byTag = await call("search_library", { itemType: "attachment", q: "shared", tags: ["tagB"], targetMode: "target", limit: 10 });
  assert.deepEqual(byTag.results.map((x) => x.key), ["PARENT02"]);
  assert.equal(byTag.results[0].sourceCount, 1);

  const byCollection = await call("search_library", { itemType: "attachment", q: "shared", collection: "COLLIVE1", targetMode: "target", limit: 10 });
  assert.deepEqual(byCollection.results.map((x) => x.key), ["PARENT01"]);

  const byYear = await call("search_library", { itemType: "attachment", q: "shared", year: "2023", targetMode: "target", limit: 10 });
  assert.deepEqual(byYear.results.map((x) => x.key), ["PARENT02"]);

  const miss = await call("search_library", { itemType: "attachment", q: "shared", title: "No Such Target", targetMode: "target", limit: 10 });
  assert.equal(miss.results.length, 0);
  assert.equal(miss.mapping.sourceHits, 6);
  assert.equal(miss.mapping.targetsMatched, 3);
  assert.equal(miss.mapping.targetsReturned, 0);
});

test("target mapping deduplicates sources and paginates after aggregation with stable ties", async () => {
  setupBase();
  attachmentSearchOverride = [11, 11, 12];
  const dup = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", limit: 10 });
  assert.equal(dup.results.length, 1);
  assert.equal(dup.mapping.sourceHits, 3);
  assert.equal(dup.mapping.uniqueSources, 2);
  assert.equal(dup.mapping.duplicateSources, 1);
  const p1 = dup.results.find((x) => x.key === "PARENT01");
  assert.equal(p1.sourceCount, 2);
  assert.deepEqual(p1.hitSources.map((s) => s.key), ["ATT00011", "ATT00012"]);

  setupBase();
  const all = await call("search_library", { itemType: "attachment", q: "page source", targetMode: "target", sort: "title", direction: "asc", limit: 10 });
  assert.equal(all.pagination.total, 3);
  const expected = ["PARENT02", "PARENT03", "PARENT05"];
  for (let offset = 0; offset < 3; offset++) {
    const page = await call("search_library", { itemType: "attachment", q: "page source", targetMode: "target", sort: "title", direction: "asc", limit: 1, offset });
    assert.equal(page.pagination.total, 3);
    assert.equal(page.pagination.hasMore, offset + 1 < 3);
    assert.deepEqual(page.results.map((x) => x.key), [expected[offset]]);
  }
  const emptyPage = await call("search_library", { itemType: "attachment", q: "page source", targetMode: "target", sort: "title", direction: "asc", limit: 1, offset: 3 });
  assert.equal(emptyPage.results.length, 0);
  assert.equal(emptyPage.pagination.total, 3);
  assert.equal(emptyPage.pagination.hasMore, false);
});

test("targetMode source/default keeps legacy standalone search and rejects invalid or mixing parameters", async () => {
  setupBase();
  const legacy = await call("search_library", { itemType: "attachment", q: "shared", sort: "title", direction: "asc", limit: 10 });
  assert.deepEqual(legacy.results.map((x) => x.key), ["STAND001"]);
  assert.deepEqual(legacy.searchFeatures, ["standalone_attachments"]);
  assert.equal(Object.hasOwn(legacy, "mapping"), false);
  assert.equal(Object.hasOwn(legacy.results[0], "hitSources"), false);
  const explicitSource = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "source", limit: 10 });
  assert.deepEqual(explicitSource.results.map((x) => x.key), ["STAND001"]);
  assert.equal(Object.hasOwn(explicitSource, "mapping"), false);

  await expectError({ targetMode: "target" }, /targetMode.*requires fulltext or itemType/);
  for (const value of ["bad", "", null, false, 1, [], {}]) {
    await expectError({ itemType: "attachment", targetMode: value }, /Invalid targetMode/);
  }
  const cond = await rawCall("search_library", { conditions: { field: "hasPDF", operator: "is", value: true }, targetMode: "target" });
  assert.equal(cond.channel, "rpc");
  assert.match(cond.error.message, /Cannot combine conditions with search parameter: targetMode/);
  const saved = await rawCall("search_library", { savedSearchKey: "AAAA1111", targetMode: "target" });
  assert.equal(saved.channel, "rpc");
  assert.match(saved.error.message, /Cannot combine saved search execution/);
  await expectError({ itemType: "attachment", q: "shared", targetMode: "target", key: "STAND001" }, /targetMode.*key|itemID/);
});

test("fulltext targetMode maps attachment and note hits to parent targets and preserves standalone objects", async () => {
  setupBase();
  const r = await call("search_library", { fulltext: "ZQ-MATCH", fulltextOperator: "contains", targetMode: "target", sort: "title", direction: "asc", limit: 10 });
  assert.equal(r.pagination.total, 4);
  const p1 = r.results.find((x) => x.key === "PARENT01");
  assert.ok(p1);
  assert.equal(p1.targetKey, "PARENT01");
  assert.equal(p1.sourceCount, 3);
  assert.deepEqual(p1.sourceCounts, { attachment: 2, note: 1, annotation: 0 });
  assert.deepEqual(p1.hitSources.map((s) => s.type + ":" + s.key).sort(), ["attachment:ATT00011", "attachment:ATT00012", "note:NOTE0001"]);
  assert.ok(p1.fulltextMatch && p1.fulltextMatch.attachments.length === 2 && p1.fulltextMatch.notes.length === 1);
  const s1 = r.results.find((x) => x.key === "STAND001");
  assert.ok(s1 && s1.itemType === "attachment" && s1.targetKey === "STAND001" && s1.sourceCount === 1);
  const n2 = r.results.find((x) => x.key === "NOTE0002");
  assert.ok(n2 && n2.itemType === "note" && n2.targetKey === "NOTE0002" && n2.sourceCount === 1);
  assert.equal(r.mapping.mode, "target");
  assert.equal(r.mapping.sourceHits, 6);
  assert.equal(r.mapping.uniqueSources, 6);
  assert.equal(r.mapping.targetsMatched, 4);
  assert.equal(r.mapping.targetsReturned, 4);
  assert.deepEqual(r.mapping.bySourceType, { attachment: 4, note: 2, annotation: 0 });

  const byTag = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", tags: ["tagB"], limit: 10 });
  assert.deepEqual(byTag.results.map((x) => x.key), ["PARENT02"]);
  const byTitle = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", title: "Parent Alpha", limit: 10 });
  assert.deepEqual(byTitle.results.map((x) => x.key), ["PARENT01"]);
  assert.equal(byTitle.results[0].sourceCount, 3);
  const byCollection = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", collection: "COLLIVE2", limit: 10 });
  assert.deepEqual(byCollection.results.map((x) => x.key), ["PARENT02"]);
  const byYear = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", year: "2024", limit: 10 });
  assert.deepEqual(byYear.results.map((x) => x.key), ["PARENT01"]);
  const none = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", title: "No Such Target", limit: 10 });
  assert.equal(none.results.length, 0);
  assert.equal(none.mapping.targetsMatched, 4);
  assert.equal(none.mapping.targetsReturned, 0);

  setupBase();
  const legacy = await call("search_library", { fulltext: "ZQ-MATCH", sort: "title", direction: "asc", limit: 10 });
  assert.equal(legacy.pagination.total, 4);
  assert.equal(Object.hasOwn(legacy, "mapping"), false);
  assert.equal(Object.hasOwn(legacy.results[0], "hitSources"), false);
  assert.ok(legacy.results.some((x) => x.key === "PARENT01" && x.fulltextMatch));
});

test("fulltext targetMode paginates targets after aggregation and deduplicates repeated sources", async () => {
  setupBase();
  const all = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "title", direction: "asc", limit: 10 });
  const expected = all.results.map((x) => x.key);
  assert.equal(expected.length, 4);
  const pages = [];
  for (let offset = 0; offset < 4; offset++) {
    const page = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "title", direction: "asc", limit: 1, offset });
    assert.equal(page.pagination.total, 4);
    assert.equal(page.pagination.hasMore, offset + 1 < 4);
    pages.push(...page.results.map((x) => x.key));
  }
  assert.deepEqual(pages, expected);

  setupBase();
  attachmentSearchOverride = [11, 11];
  const dup = await call("search_library", { fulltext: "ZQ-MATCH", fulltextMode: "attachment", targetMode: "target", limit: 10 });
  assert.equal(dup.pagination.total, 1);
  assert.equal(dup.mapping.sourceHits, 2);
  assert.equal(dup.mapping.uniqueSources, 1);
  assert.equal(dup.mapping.duplicateSources, 1);
  assert.equal(dup.results[0].key, "PARENT01");
  assert.equal(dup.results[0].sourceCount, 1);
});

test("mapping relation failures are stable errors and never fall back to standalone attachments", async () => {
  const cases = [
    ["missing parent", (a) => { a.parentID = 999; a.parentItemID = 999; a.parentKey = "MISSING1"; }, /Attachment parent not found/],
    ["id key mismatch", (a) => { a.parentKey = "PARENT02"; }, /Invalid attachment parent relation/],
    ["cross library parent", (a) => { a.parentID = 31; a.parentItemID = 31; items.get(31).libraryID = 9; a.parentKey = "G9ITEM01"; }, /Attachment parent outside the selected library/],
    ["parent wrong type", (a) => { a.parentID = 16; a.parentItemID = 16; a.parentKey = "STAND001"; }, /Invalid attachment parent type/],
    ["parent deleted state throws", (a) => { Object.defineProperty(items.get(1), "deleted", { configurable: true, get() { throw new Error("synthetic parent deleted failure"); } }); }, /Invalid attachment parent relation|Unable to verify/],
    ["source deleted state throws", (a) => { Object.defineProperty(a, "deleted", { configurable: true, get() { throw new Error("synthetic source deleted failure"); } }); }, /Unable to verify source item deletion state/],
    ["source library mismatch", (a) => { a.libraryID = 9; }, /outside the selected library/],
    ["source key missing", (a) => { a.key = ""; }, /source item identity/],
  ];
  for (const [label, mutate, pattern] of cases) {
    setupBase();
    const target = items.get(11);
    attachmentSearchOverride = [11];
    mutate(target);
    const r = await rawCall("search_library", { itemType: "attachment", q: "shared", targetMode: "target", limit: 10 });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, pattern, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
  }

  setupBase();
  attachmentSearchOverride = [20];
  const deletedParent = await call("search_library", { itemType: "attachment", targetMode: "target", limit: 10 });
  assert.equal(deletedParent.results.length, 0);
  assert.equal(deletedParent.mapping.sourceHits, 0);

  setupBase();
  attachmentSearchOverride = [11];
  items.get(1).libraryID = 9;
  const ftCross = await rawCall("search_library", { fulltext: "ZQ-MATCH", fulltextMode: "attachment", targetMode: "target", limit: 10 });
  assert.equal(ftCross.channel, "rpc");
  assert.equal(ftCross.error.code, -32603);
  assert.match(ftCross.error.message, /Attachment parent outside the selected library|outside the selected library/);

  setupBase();
  const broken = addAttachment({ id: 40, key: "BROKEN01", parentID: 999, parentKey: "MISSING9", title: "Broken", cacheText: "ZQ-MATCH broken parent" });
  broken.parentID = 999; broken.parentItemID = 999;
  const ftBroken = await rawCall("search_library", { fulltext: "ZQ-MATCH broken", fulltextMode: "attachment", targetMode: "target", limit: 10 });
  assert.equal(ftBroken.channel, "rpc");
  assert.equal(ftBroken.error.code, -32603);
  assert.match(ftBroken.error.message, /Attachment parent not found/);
  assert.ok(!ftBroken.error.message.includes("BROKEN01"));
});

test("embedded image attachments under notes map to the note target while ordinary attachments under notes are rejected", async () => {
  setupBase();
  addNote({ id: 24, key: "NOTE0004", parentID: false, noteHtml: "<p>Parent note</p>" });
  const embedded = addAttachment({
    id: 25, key: "EMBIMG01", parentID: 24, parentKey: "NOTE0004",
    title: "Embedded Image", filename: "image.png", contentType: "image/png", linkMode: 4,
  });
  embedded.isEmbeddedImageAttachment = () => true;
  attachmentSearchOverride = [25];
  const mapped = await call("search_library", { itemType: "attachment", targetMode: "target", limit: 10 });
  assert.equal(mapped.results.length, 1);
  assert.equal(mapped.results[0].key, "NOTE0004");
  assert.equal(mapped.results[0].itemType, "note");
  assert.equal(mapped.results[0].targetKey, "NOTE0004");
  assert.equal(mapped.results[0].sourceCount, 1);
  assert.equal(mapped.results[0].hitSources[0].key, "EMBIMG01");
  assert.equal(mapped.results[0].hitSources[0].parentKey, "NOTE0004");
  assert.equal(mapped.results[0].hitSources[0].targetKey, "NOTE0004");

  setupBase();
  addNote({ id: 24, key: "NOTE0004", parentID: false, noteHtml: "<p>Parent note</p>" });
  addAttachment({ id: 25, key: "NOTEMB01", parentID: 24, parentKey: "NOTE0004", title: "Ordinary File Under Note", linkMode: 0 });
  attachmentSearchOverride = [25];
  const rejected = await rawCall("search_library", { itemType: "attachment", targetMode: "target", limit: 10 });
  assert.equal(rejected.channel, "rpc");
  assert.equal(rejected.error.code, -32603);
  assert.match(rejected.error.message, /Invalid attachment parent type/);
});


function setTargetTimes(idsAndTimes) {
  for (const [id, field, value] of idsAndTimes) {
    items.get(id)[field] = value;
  }
}

test("target summaries validate all attachment relations on metadata and fulltext paths", async () => {
  const metadataArgs = { itemType: "attachment", q: "shared", title: "Parent Alpha", targetMode: "target", limit: 10 };
  const fulltextArgs = { fulltext: "ZQ-MATCH", fulltextOperator: "contains", targetMode: "target", limit: 10 };

  for (const [label, ids] of [
    ["foreign first", [99, 11, 12, 13, 14]],
    ["foreign after three", [11, 12, 13, 14, 99]],
    ["wrong sibling parent", [15]],
  ]) {
    for (const [path, args] of [["metadata", metadataArgs], ["fulltext", fulltextArgs]]) {
      setupBase();
      addAttachment({ id: 99, key: "FOREIGN1", libraryID: 9, parentID: 2, parentKey: "PARENT02", title: "Foreign Attachment", filename: "foreign.pdf" });
      items.get(1).getAttachments = () => ids.slice();
      const r = await rawCall("search_library", args);
      assert.equal(r.channel, "rpc", path + " " + label);
      assert.equal(r.error.code, -32603, path + " " + label);
      assert.match(r.error.message, /attachment relation|Unable to read attachments/i, path + " " + label);
      assert.equal(Object.hasOwn(r, "data"), false, path + " " + label);
      assert.ok(!r.error.message.includes("FOREIGN1") && !r.error.message.includes("foreign.pdf"), path + " " + label);
    }
  }

  const invalidCases = [
    ["missing attachment", () => [999], /attachment relation/i],
    ["wrong object type", () => [21], /attachment relation/i],
    ["deleted attachment", () => [17], /attachment relation/i],
    ["attachment id mismatch", () => { const a = items.get(11); a.id = 911; return [11]; }, /attachment relation/i],
    ["attachment parent key mismatch", () => { items.get(11).parentKey = "PARENT02"; return [11]; }, /attachment relation/i],
    ["read failure", () => { throw new Error("synthetic summary read failure"); }, /Unable to read attachments/i],
  ];
  for (const [label, readAttachments, pattern] of invalidCases) {
    setupBase();
    items.get(1).getAttachments = readAttachments;
    const r = await rawCall("search_library", metadataArgs);
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, pattern, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
  }

  setupBase();
  const meta = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", title: "Parent Alpha", limit: 10 });
  const m1 = meta.results[0];
  assert.equal(m1.key, "PARENT01");
  assert.equal(m1.attachments.length, 3);
  assert.equal(m1.attachmentsTruncated, true);
  assert.equal(m1.totalAttachments, 4);
  assert.equal(m1.hitSources.length, 4);

  setupBase();
  const ft = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", limit: 10 });
  const f1 = ft.results.find((x) => x.key === "PARENT01");
  assert.ok(f1);
  assert.equal(f1.attachments.length, 3);
  assert.equal(f1.attachmentsTruncated, true);
  assert.equal(f1.totalAttachments, 4);
  assert.equal(f1.hitSources.length, 3);
});

test("target time sorting uses UTC milliseconds and stable key ties for metadata and fulltext", async () => {
  for (const field of ["dateAdded", "dateModified"]) {
    setupBase();
    setTargetTimes([
      [1, field, "2023-01-01 00:00:00"],
      [2, field, "2022-01-01 00:00:00"],
      [16, field, "2021-01-01 00:00:00"],
      [22, field, "2024-01-01 00:00:00"],
    ]);
    const ftAsc = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: field, direction: "asc", limit: 10 });
    assert.deepEqual(ftAsc.results.map((x) => x.key), ["STAND001", "PARENT02", "PARENT01", "NOTE0002"], field);
    const ftDesc = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: field, direction: "desc", limit: 10 });
    assert.deepEqual(ftDesc.results.map((x) => x.key), ["NOTE0002", "PARENT01", "PARENT02", "STAND001"], field);
    const ftScored = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: field, direction: "asc", relevanceScoring: true, limit: 10 });
    assert.deepEqual(ftScored.results.map((x) => x.key), ftAsc.results.map((x) => x.key), field + " scored");
    const ftScoredDesc = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: field, direction: "desc", relevanceScoring: true, limit: 10 });
    assert.deepEqual(ftScoredDesc.results.map((x) => x.key), ftDesc.results.map((x) => x.key), field + " scored desc");

    const metaAsc = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", sort: field, direction: "asc", limit: 10 });
    assert.deepEqual(metaAsc.results.map((x) => x.key), ["STAND001", "PARENT02", "PARENT01"], field + " metadata asc");
    const metaDesc = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", sort: field, direction: "desc", limit: 10 });
    assert.deepEqual(metaDesc.results.map((x) => x.key), ["PARENT01", "PARENT02", "STAND001"], field + " metadata desc");
  }

  setupBase();
  for (const id of [1, 2, 16, 22]) items.get(id).dateModified = "2022-02-02 02:02:02";
  for (const direction of ["asc", "desc"]) {
    const ftTie = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "dateModified", direction, limit: 10 });
    assert.deepEqual(ftTie.results.map((x) => x.key), ["NOTE0002", "PARENT01", "PARENT02", "STAND001"], "fulltext tie " + direction);
    const metaTie = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", sort: "dateModified", direction, limit: 10 });
    assert.deepEqual(metaTie.results.map((x) => x.key), ["PARENT01", "PARENT02", "STAND001"], "metadata tie " + direction);
  }

  setupBase();
  items.get(1).dateModified = "2024-03-01T02:00:00+08:00";
  items.get(2).dateModified = "2024-02-29T23:00:00Z";
  const utcAsc = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", includeAttachments: "false", sort: "dateModified", direction: "asc", limit: 10 });
  assert.deepEqual(utcAsc.results.map((x) => x.key), ["PARENT01", "PARENT02"]);
  const utcDesc = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", includeAttachments: "false", sort: "dateModified", direction: "desc", limit: 10 });
  assert.deepEqual(utcDesc.results.map((x) => x.key), ["PARENT02", "PARENT01"]);

  setupBase();
  items.get(1).dateModified = "2024-03-01T02:00:00+08:00";
  items.get(2).dateModified = "2024-02-29T18:00:00Z";
  for (const direction of ["asc", "desc"]) {
    const sameInstant = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", includeAttachments: "false", sort: "dateModified", direction, limit: 10 });
    assert.deepEqual(sameInstant.results.map((x) => x.key), ["PARENT01", "PARENT02"], "same instant " + direction);
  }

  setupBase();
  setTargetTimes([
    [1, "dateModified", "2024-03-01T00:00:00.001Z"],
    [2, "dateModified", "2024-02-29T23:59:59.999Z"],
    [16, "dateModified", "2024-01-01 00:00:00"],
    [22, "dateModified", "2024-06-01 00:00:00"],
  ]);
  const ftMsAsc = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "dateModified", direction: "asc", limit: 10 });
  assert.deepEqual(ftMsAsc.results.map((x) => x.key), ["STAND001", "PARENT02", "PARENT01", "NOTE0002"]);
  const ftMsDesc = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "dateModified", direction: "desc", limit: 10 });
  assert.deepEqual(ftMsDesc.results.map((x) => x.key), ["NOTE0002", "PARENT01", "PARENT02", "STAND001"]);

  setupBase();
  setTargetTimes([
    [1, "dateModified", "2023-01-01 00:00:00"],
    [2, "dateModified", "2022-01-01 00:00:00"],
    [16, "dateModified", "2021-01-01 00:00:00"],
    [22, "dateModified", "2024-01-01 00:00:00"],
  ]);
  const metaExpected = ["STAND001", "PARENT02", "PARENT01"];
  for (const [offset, expected] of [[0, ["STAND001"]], [1, ["PARENT02"]], [2, ["PARENT01"]], [3, []]]) {
    const page = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", sort: "dateModified", direction: "asc", limit: 1, offset });
    assert.equal(page.pagination.total, 3);
    assert.equal(page.pagination.hasMore, offset < 2);
    assert.deepEqual(page.results.map((x) => x.key), expected);
    assert.equal(metaExpected.length, 3);
  }
  const ftExpected = ["STAND001", "PARENT02", "PARENT01", "NOTE0002"];
  const joined = [];
  for (let offset = 0; offset <= 4; offset++) {
    const page = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "dateModified", direction: "asc", limit: 1, offset });
    assert.equal(page.pagination.total, 4);
    assert.equal(page.pagination.hasMore, offset < 3);
    if (offset < 4) assert.deepEqual(page.results.map((x) => x.key), [ftExpected[offset]]);
    else assert.deepEqual(page.results, []);
    joined.push(...page.results.map((x) => x.key));
  }
  assert.deepEqual(joined, ftExpected);

  for (const [label, args] of [
    ["metadata dateModified", { itemType: "attachment", q: "shared", targetMode: "target", sort: "dateModified", direction: "asc", limit: 10 }],
    ["metadata dateAdded", { itemType: "attachment", q: "shared", targetMode: "target", sort: "dateAdded", direction: "asc", limit: 10 }],
    ["fulltext dateModified", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "dateModified", direction: "asc", limit: 10 }],
    ["fulltext dateAdded", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "dateAdded", direction: "asc", limit: 10 }],
  ]) {
    setupBase();
    const field = args.sort;
    items.get(1)[field] = "not-a-timestamp";
    const r = await rawCall("search_library", args);
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, new RegExp('Unable to read sort field "' + field + '"'), label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
  }
});

test("attachment metadata q matches title or filename case-insensitively and intersects target filters", async () => {
  setupBase();
  const byFile = await call("search_library", { itemType: "attachment", q: "SoUrCe-4.PdF", targetMode: "target", limit: 10 });
  assert.equal(byFile.pagination.total, 1);
  assert.deepEqual(byFile.results.map((x) => x.key), ["PARENT01"]);
  assert.equal(byFile.mapping.sourceHits, 1);
  assert.equal(byFile.mapping.uniqueSources, 1);
  assert.equal(byFile.mapping.targetsMatched, 1);
  assert.equal(byFile.results[0].sourceCount, 1);
  assert.deepEqual(byFile.results[0].hitSources.map((s) => s.key), ["ATT00014"]);

  const byTitle = await call("search_library", { itemType: "attachment", q: "shared source 4", targetMode: "target", limit: 10 });
  assert.equal(byTitle.pagination.total, 1);
  assert.equal(byTitle.mapping.sourceHits, 1);
  assert.deepEqual(byTitle.results[0].hitSources.map((s) => s.key), ["ATT00014"]);

  setupBase();
  items.get(14).title = "BothNeedle Title";
  items.get(14).attachmentFilename = "bothneedle.pdf";
  const both = await call("search_library", { itemType: "attachment", q: "BOTHNEEDLE", targetMode: "target", limit: 10 });
  assert.equal(both.pagination.total, 1);
  assert.equal(both.mapping.sourceHits, 1);
  assert.equal(both.mapping.uniqueSources, 1);
  assert.equal(both.mapping.duplicateSources, 0);
  assert.equal(both.results[0].sourceCount, 1);
  assert.deepEqual(both.results[0].hitSources.map((s) => s.key), ["ATT00014"]);

  setupBase();
  items.get(14).title = "";
  items.get(14).attachmentFilename = "";
  const empty = await call("search_library", { itemType: "attachment", q: "SoUrCe-4.PdF", targetMode: "target", limit: 10 });
  assert.equal(empty.pagination.total, 0);
  assert.equal(empty.mapping.sourceHits, 0);

  items.get(14).attachmentFilename = "SoUrCe-4.PdF";
  const emptyTitle = await call("search_library", { itemType: "attachment", q: "source-4.pdf", targetMode: "target", limit: 10 });
  assert.equal(emptyTitle.pagination.total, 1);
  assert.deepEqual(emptyTitle.results[0].hitSources.map((s) => s.key), ["ATT00014"]);

  setupBase();
  for (const extra of [{ collection: "COLLIVE1" }, { year: "2024" }, { tags: ["tagA"] }]) {
    const hit = await call("search_library", { itemType: "attachment", q: "SoUrCe-4.PdF", targetMode: "target", limit: 10, ...extra });
    assert.equal(hit.pagination.total, 1, JSON.stringify(extra));
    assert.deepEqual(hit.results.map((x) => x.key), ["PARENT01"], JSON.stringify(extra));
    assert.equal(hit.mapping.sourceHits, 1);
  }
  for (const extra of [{ collection: "COLLIVE2" }, { year: "2023" }, { tags: ["tagB"] }]) {
    const miss = await call("search_library", { itemType: "attachment", q: "SoUrCe-4.PdF", targetMode: "target", limit: 10, ...extra });
    assert.equal(miss.pagination.total, 0, JSON.stringify(extra));
    assert.equal(miss.mapping.sourceHits, 1, JSON.stringify(extra));
    assert.equal(miss.mapping.targetsMatched, 1, JSON.stringify(extra));
    assert.equal(miss.mapping.targetsReturned, 0, JSON.stringify(extra));
  }
});

test("target attachment filters follow native object capabilities and surface real read errors", async () => {
  setupBase();
  const noChildren = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", hasAttachment: "false", limit: 10 });
  assert.equal(noChildren.pagination.total, 1);
  assert.deepEqual(noChildren.results.map((x) => x.key), ["STAND001"]);
  const withChildren = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", hasAttachment: "true", limit: 10 });
  assert.equal(withChildren.pagination.total, 2);
  assert.deepEqual(withChildren.results.map((x) => x.key).sort(), ["PARENT01", "PARENT02"]);

  setupBase();
  addNote({ id: 24, key: "NOTE0004", parentID: false, noteHtml: "<p>Parent note</p>" });
  const embedded = addAttachment({ id: 25, key: "EMBIMG01", parentID: 24, parentKey: "NOTE0004", title: "Embedded Image", filename: "image.png", contentType: "image/png", linkMode: 4 });
  embedded.isEmbeddedImageAttachment = () => true;
  attachmentSearchOverride = [25];
  const noteNoNotes = await call("search_library", { itemType: "attachment", targetMode: "target", hasNote: "false", limit: 10 });
  assert.equal(noteNoNotes.pagination.total, 1);
  assert.deepEqual(noteNoNotes.results.map((x) => x.key), ["NOTE0004"]);
  assert.equal(noteNoNotes.results[0].itemType, "note");
  const noteWithNotes = await call("search_library", { itemType: "attachment", targetMode: "target", hasNote: "true", limit: 10 });
  assert.equal(noteWithNotes.pagination.total, 0);
  assert.deepEqual(noteWithNotes.results, []);
  const noteWithAttachment = await call("search_library", { itemType: "attachment", targetMode: "target", hasAttachment: "true", limit: 10 });
  assert.equal(noteWithAttachment.pagination.total, 1);
  assert.deepEqual(noteWithAttachment.results.map((x) => x.key), ["NOTE0004"]);

  for (const [label, mutate, filter, query] of [
    ["regular attachments throw", () => { items.get(1).getAttachments = () => { throw new Error("synthetic attachments failure"); }; }, { hasAttachment: "false" }, "shared"],
    ["regular attachments non-array", () => { items.get(1).getAttachments = () => "bad"; }, { hasAttachment: "true" }, "shared"],
    ["regular notes throw", () => { items.get(1).getNotes = () => { throw new Error("synthetic notes failure"); }; }, { hasNote: "false" }, "shared"],
    ["note attachments throw", () => { items.get(24).getAttachments = () => { throw new Error("synthetic note attachments failure"); }; }, { hasAttachment: "false" }, "Embedded"],
  ]) {
    setupBase();
    addNote({ id: 24, key: "NOTE0004", parentID: false, noteHtml: "<p>Parent note</p>" });
    const emb = addAttachment({ id: 25, key: "EMBIMG01", parentID: 24, parentKey: "NOTE0004", title: "Embedded Image", filename: "image.png", contentType: "image/png", linkMode: 4 });
    emb.isEmbeddedImageAttachment = () => true;
    mutate();
    const r = await rawCall("search_library", { itemType: "attachment", q: query, targetMode: "target", limit: 10, ...filter });
    assert.equal(r.channel, "rpc", label);
    assert.equal(r.error.code, -32603, label);
    assert.match(r.error.message, /Unable to read target item metadata/, label);
    assert.equal(Object.hasOwn(r, "data"), false, label);
  }
});

test("search_library target views validate limit and offset before searching and keep pagination contracts", async () => {
  const invalidLimitValues = [-1, 1.5, "-1", "1.5", "abc", null, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY];
  const invalidOffsetValues = [-1, 1.5, "-1", "1.5", "abc", null, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY];
  const viewBases = [
    { itemType: "attachment", q: "shared", targetMode: "target", limit: 10 },
    { fulltext: "ZQ-MATCH", targetMode: "target", limit: 10 },
  ];
  for (const base of viewBases) {
    for (const value of invalidLimitValues) {
      setupBase();
      searchCalls = 0;
      const r = await rawCall("search_library", { ...base, limit: value });
      assert.equal(r.channel, "rpc", "limit " + String(value));
      assert.equal(r.error.code, -32603, "limit " + String(value));
      assert.match(r.error.message, /limit/, "limit " + String(value));
      assert.equal(Object.hasOwn(r, "data"), false, "limit " + String(value));
      assert.equal(searchCalls, 0, "limit search " + String(value));
    }
    for (const value of invalidOffsetValues) {
      setupBase();
      searchCalls = 0;
      const r = await rawCall("search_library", { ...base, offset: value });
      assert.equal(r.channel, "rpc", "offset " + String(value));
      assert.equal(r.error.code, -32603, "offset " + String(value));
      assert.match(r.error.message, /offset/, "offset " + String(value));
      assert.equal(Object.hasOwn(r, "data"), false, "offset " + String(value));
      assert.equal(searchCalls, 0, "offset search " + String(value));
    }
  }

  setupBase();
  const zeroLimited = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", mode: "minimal", limit: 0 });
  assert.equal(zeroLimited.pagination.limit, 30);
  assert.equal(zeroLimited.pagination.offset, 0);
  assert.equal(zeroLimited.pagination.total, 3);
  const capped = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", limit: 9999 });
  assert.equal(capped.pagination.limit, 500);
  assert.equal(capped.pagination.total, 3);
  const stringNumeric = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", limit: "2", offset: "1" });
  assert.equal(stringNumeric.pagination.limit, 2);
  assert.equal(stringNumeric.pagination.offset, 1);
  assert.equal(stringNumeric.pagination.total, 3);
  assert.equal(stringNumeric.pagination.hasMore, false);
  assert.equal(stringNumeric.results.length, 2);
  const pastEnd = await call("search_library", { itemType: "attachment", q: "shared", targetMode: "target", limit: 2, offset: 99 });
  assert.deepEqual(pastEnd.results, []);
  assert.equal(pastEnd.pagination.total, 3);
  assert.equal(pastEnd.pagination.hasMore, false);

  setupBase();
  const ftPastEnd = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "title", direction: "asc", limit: 1, offset: 99 });
  assert.deepEqual(ftPastEnd.results, []);
  assert.equal(ftPastEnd.pagination.total, 4);
  assert.equal(ftPastEnd.pagination.hasMore, false);
  for (let offset = 0; offset < 4; offset++) {
    const ftPage = await call("search_library", { fulltext: "ZQ-MATCH", targetMode: "target", sort: "title", direction: "asc", limit: 1, offset });
    assert.equal(ftPage.pagination.total, 4);
    assert.equal(ftPage.pagination.hasMore, offset < 3);
    assert.equal(ftPage.results.length, 1);
  }
});
