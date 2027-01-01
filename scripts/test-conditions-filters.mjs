// Run with node --test scripts/test-conditions-filters.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User" }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44" }],
]);
const collections = new Map([
  [101, { id: 101, key: "COLLIVE1", libraryID: 1, name: "Live Collection", deleted: false }],
  [102, { id: 102, key: "COLCHILD", libraryID: 1, name: "Live Child", parentID: 101, deleted: false }],
  [103, { id: 103, key: "COLTRASH", libraryID: 1, name: "Trashed Collection", deleted: true }],
  [104, { id: 104, key: "COLCHIL2", libraryID: 1, name: "Live Under Trash", parentID: 103, deleted: false }],
  [201, { id: 201, key: "COLGROUP", libraryID: 9, name: "Group Collection", deleted: false }],
]);
const typeDefs = [
  { id: 1, name: "journalArticle" },
  { id: 2, name: "book" },
  { id: 3, name: "thesis" },
  { id: 4, name: "attachment" },
  { id: 5, name: "note" },
  { id: 6, name: "annotation" },
  { id: 10001, name: "customReport" },
];
const typeById = new Map(typeDefs.map((t) => [t.id, t]));
const typeByKey = new Map();
for (const t of typeDefs) {
  typeByKey.set(String(t.id), t);
  typeByKey.set(t.name, t);
}

let searchCalls = 0;
let itemsGetCalls = 0;
let scalarGetCalls = 0;
let scopeCalls = [];
let collectionCalls = [];
let attachmentCalls = [];
let candidateOverride = null;
let candidatesByLibrary = { 1: [], 9: [] };
let omitCandidateIds = new Set();
let itemsArrayBehavior = null;
let itemsScalarBehavior = null;
let scopeError = null;
const items = new Map();
const attachments = new Map();

function makeItem(cfg) {
  const {
    id, title, typeID = 1, date = "2020", creators = [["Alice", "Zhang"]],
    tags = [], cols = [], libraryID = 1, deleted = false,
    dateAdded = "2024-01-01 00:00:00", dateModified = "2024-01-01 00:00:00",
    attachmentIDs = [], key,
  } = cfg;
  const type = typeById.get(typeID);
  const tagEntries = tags.map((tag) => (
    typeof tag === "string" ? { tag, type: 0 } : { tag: tag.tag, type: tag.type ?? 0 }
  ));
  return {
    id,
    key: key || (libraryID === 9 ? "G" + String(id).padStart(7, "0") : "C" + String(id).padStart(7, "0")),
    itemTypeID: typeID,
    itemType: type ? type.name : "",
    libraryID,
    deleted,
    dateAdded,
    dateModified,
    attachmentIDs,
    getField(field) {
      if (field === "title") return title;
      if (field === "date") return date;
      if (field === "dateAdded") return this.dateAdded;
      if (field === "dateModified") return this.dateModified;
      return "";
    },
    getCreators: () => creators.map(([firstName, lastName]) => ({ firstName, lastName })),
    getTags: () => JSON.parse(JSON.stringify(tagEntries)),
    getCollections(includeTrashed) {
      collectionCalls.push({ id, includeTrashed });
      return cols.filter((cid) => {
        const col = collections.get(cid);
        if (!col) throw new Error("Collection " + cid + " not found");
        if (includeTrashed) return true;
        return !col.deleted;
      });
    },
    getAttachments(includeTrashed) {
      attachmentCalls.push({ id, includeTrashed });
      const list = this.attachmentIDs.slice();
      if (includeTrashed) return list;
      return list.filter((aid) => {
        const att = attachments.get(aid);
        if (!att) return true;
        try {
          return att.deleted !== true;
        } catch {
          return true;
        }
      });
    },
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

function addAttachment(id, overrides = {}) {
  const att = {
    id,
    key: "ATT" + String(id).padStart(5, "0"),
    libraryID: 1,
    parentItemID: 1,
    parentID: 1,
    parentKey: "C0000001",
    deleted: false,
    attachmentFilename: "synthetic-" + id + ".pdf",
    attachmentContentType: "application/pdf",
    attachmentLinkMode: 0,
    isAttachment() { return true; },
    isFileAttachment() { return this.isAttachment() && this.attachmentLinkMode !== 3; },
    isPDFAttachment() {
      return this.isFileAttachment() && this.attachmentContentType === "application/pdf";
    },
    ...overrides,
  };
  attachments.set(id, att);
  return att;
}

function addParentAttachment(ownerId, attId, overrides = {}) {
  const owner = items.get(ownerId);
  return addAttachment(attId, {
    libraryID: owner.libraryID,
    parentItemID: owner.id,
    parentID: owner.id,
    parentKey: owner.key,
    ...overrides,
  });
}

function setupBase() {
  items.clear();
  attachments.clear();
  searchCalls = 0;
  itemsGetCalls = 0;
  scalarGetCalls = 0;
  scopeCalls = [];
  collectionCalls = [];
  attachmentCalls = [];
  candidateOverride = null;
  omitCandidateIds = new Set();
  itemsArrayBehavior = null;
  itemsScalarBehavior = null;
  scopeError = null;
  candidatesByLibrary = { 1: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 9: [31] };

  addItem({
    id: 1, title: "Alpha Tagged PDF", tags: [{ tag: "manualTag", type: 0 }], cols: [101],
    attachmentIDs: [701], dateAdded: "2024-01-01 00:00:00", dateModified: "2024-02-01 12:00:00",
  });
  addItem({
    id: 2, title: "Beta Untagged", tags: [], cols: [], attachmentIDs: [],
    dateAdded: "2024-01-01 00:00:00", dateModified: "2024-01-01 00:00:00",
  });
  addItem({
    id: 3, title: "Gamma Auto TrashCol", tags: [{ tag: "autoTag", type: 1 }], cols: [103],
    attachmentIDs: [702], dateAdded: "2024-01-02 00:00:00", dateModified: "2024-02-01 11:59:59",
  });
  addItem({
    id: 4, title: "Delta Four PDFs", tags: [], cols: [104], attachmentIDs: [711, 712, 713, 714],
    dateAdded: "2023-12-31 16:30:00", dateModified: "2024-06-15 08:00:00",
  });
  addItem({
    id: 5, title: "Epsilon Link PDF", tags: [], cols: [103, 101], attachmentIDs: [721, 722, 723],
    dateAdded: "2024-03-01 10:00:00", dateModified: "2024-03-01 10:00:00",
  });
  addItem({
    id: 6, title: "Zeta ChildTags", tags: [], cols: [101], attachmentIDs: [731],
    dateAdded: "2024-05-05 05:05:05", dateModified: "2024-05-05 05:05:05",
  });
  addItem({
    id: 7, title: "Eta DeletedPDF", tags: [{ tag: "manualTag", type: 0 }], cols: [], attachmentIDs: [741],
    dateAdded: "2023-12-31 16:29:59", dateModified: "2024-01-01 00:00:00",
  });
  addItem({
    id: 8, title: "Theta Empty", tags: [], cols: [], attachmentIDs: [],
    dateAdded: "2024-01-01 00:00:01", dateModified: "2024-02-01 12:00:01",
  });
  addItem({
    id: 9, title: "Iota Empty Twin", tags: [], cols: [], attachmentIDs: [],
    dateAdded: "2024-01-01 00:00:01", dateModified: "2024-02-01 12:00:01",
  });
  addItem({
    id: 10, title: "Kappa Trashed Filed", tags: [{ tag: "manualTag", type: 0 }], cols: [101],
    deleted: true, attachmentIDs: [751],
    dateAdded: "2024-01-01 00:00:00", dateModified: "2024-02-01 12:00:00",
  });
  addItem({
    id: 11, title: "Lambda Trashed Unfiled", tags: [], cols: [103], deleted: true,
    attachmentIDs: [], dateAdded: "2022-01-01 00:00:00", dateModified: "2022-01-01 00:00:00",
  });
  addItem({
    id: 12, title: "Mu Trashed LiveCol", tags: [], cols: [102], deleted: true,
    attachmentIDs: [752], dateAdded: "2024-01-01 00:00:00", dateModified: "2024-01-01 00:00:00",
  });
  addItem({
    id: 31, title: "Group PDF Item", tags: [{ tag: "groupTag", type: 0 }], cols: [201],
    libraryID: 9, attachmentIDs: [761], dateAdded: "2024-01-01 00:00:00",
  });

  addParentAttachment(1, 701, { attachmentLinkMode: 0, attachmentContentType: "application/pdf" });
  addParentAttachment(3, 702, { attachmentLinkMode: 0, attachmentFilename: "synthetic-702.md", attachmentContentType: "text/markdown" });
  for (const id of [711, 712, 713, 714]) {
    addParentAttachment(4, id, { attachmentLinkMode: 0, attachmentContentType: "application/pdf" });
  }
  addParentAttachment(5, 721, { attachmentLinkMode: 3, attachmentContentType: "application/pdf" });
  addParentAttachment(5, 722, { attachmentLinkMode: 2, attachmentContentType: "application/pdf" });
  addParentAttachment(5, 723, { attachmentLinkMode: 2, attachmentFilename: "synthetic-723.md", attachmentContentType: "text/markdown" });
  addParentAttachment(6, 731, {
    attachmentLinkMode: 0, attachmentFilename: "synthetic-731.md",
    attachmentContentType: "text/markdown", tags: [{ tag: "childOnly", type: 0 }],
  });
  addParentAttachment(7, 741, { deleted: true, attachmentContentType: "application/pdf" });
  addParentAttachment(10, 751, { attachmentContentType: "application/pdf" });
  addParentAttachment(12, 752, { attachmentFilename: "synthetic-752.md", attachmentContentType: "text/markdown" });
  addParentAttachment(31, 761, { libraryID: 9, attachmentContentType: "application/pdf" });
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
    scopeCalls.push({
      libraryID: this.libraryID,
      conditions: this.conditions.map((entry) => [...entry]),
    });
    if (scopeError) throw scopeError;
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
        scalarGetCalls++;
        if (itemsScalarBehavior) return await itemsScalarBehavior(ids);
        if (attachments.has(ids)) return attachments.get(ids);
        return items.get(ids) || false;
      }
      if (itemsArrayBehavior) return await itemsArrayBehavior(ids);
      return ids.filter((id) => !omitCandidateIds.has(id)).map((id) => items.get(id)).filter(Boolean);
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
    get: (id) => collections.get(id) || false,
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
const leaf = (field, operator, value) => ({
  field,
  operator,
  value,
});
const keyOf = (id) => items.get(id)?.key || "C" + String(id).padStart(7, "0");
const keysOf = (data) => data.results.map((row) => row.key);
const sortedKeys = (data) => [...keysOf(data)].sort();
const expectedKeys = (ids) => ids.map(keyOf).sort();
async function cond(conditions, extra = {}) {
  return await call("search_library", { conditions, sort: "title", direction: "asc", limit: 100, ...extra });
}
async function expectRpcError(args, pattern) {
  const r = await rawCall("search_library", args);
  assert.equal(r.channel, "rpc", JSON.stringify(args));
  assert.equal(r.error.code, -32603, JSON.stringify(args));
  if (pattern) assert.match(r.error.message, pattern, JSON.stringify(args));
  return r;
}
async function expectNoSearch(args, pattern) {
  searchCalls = 0;
  itemsGetCalls = 0;
  const r = await expectRpcError(args, pattern);
  assert.equal(searchCalls, 0, JSON.stringify(args));
  assert.equal(itemsGetCalls, 0, JSON.stringify(args));
  return r;
}
function assertKeys(data, ids, label = "") {
  assert.deepEqual(sortedKeys(data), expectedKeys(ids), label);
  assert.equal(data.pagination.total, ids.length, label);
  assert.equal(data.results.length, Math.min(data.pagination.limit, ids.length), label);
}

test("boolean leaves unfiled, hasTags and hasPDF filter active items and support nesting and NOT", async () => {
  setupBase();
  const cases = [
    [leaf("unfiled", "is", true), [2, 3, 7, 8, 9]],
    [leaf("unfiled", "is", false), [1, 4, 5, 6]],
    [leaf("hasTags", "is", false), [2, 4, 5, 6, 8, 9]],
    [leaf("hasTags", "is", true), [1, 3, 7]],
    [leaf("hasPDF", "is", false), [2, 3, 6, 7, 8, 9]],
    [leaf("hasPDF", "is", true), [1, 4, 5]],
    [{ not: leaf("hasPDF", "is", true) }, [2, 3, 6, 7, 8, 9]],
    [{ not: { any: [leaf("hasPDF", "is", true), leaf("hasTags", "is", true)] } }, [2, 6, 8, 9]],
    [{ any: [leaf("unfiled", "is", true), leaf("hasPDF", "is", true)] }, [1, 2, 3, 4, 5, 7, 8, 9]],
    [{ all: [leaf("hasPDF", "is", true), { not: leaf("collection", "is", "COLLIVE1") }] }, [4]],
    [{ all: [{ any: [leaf("hasTags", "is", false), leaf("unfiled", "is", true)] }, leaf("hasPDF", "is", false)] }, [2, 3, 6, 7, 8, 9]],
  ];
  for (const [conditions, expected] of cases) {
    searchCalls = 0;
    const data = await cond(conditions);
    assert.equal(searchCalls, 1, JSON.stringify(conditions));
    assertKeys(data, expected, JSON.stringify(conditions));
    assert.equal(data.query.trashScope, "active");
    assert.equal(data.searchFeatures.includes("conditions"), true);
    for (const row of data.results) assert.equal(row.deleted, false, JSON.stringify(conditions));
  }
  assert.ok(collectionCalls.every((callInfo) => !callInfo.includeTrashed));
  assert.ok(attachmentCalls.every((callInfo) => !callInfo.includeTrashed));
});

test("native collection, tag and PDF metadata semantics cover trash-only collections, auto tags, fourth PDFs, URLs and deleted attachments", async () => {
  setupBase();
  const fourPdfs = await cond(leaf("hasPDF", "is", true), { limit: 10 });
  const fourRow = fourPdfs.results.find((row) => row.key === keyOf(4));
  assert.ok(fourRow);
  assert.equal(fourRow.attachments.length, 3);
  assert.equal(fourRow.attachmentsTruncated, true);
  assert.equal(fourRow.totalAttachments, 4);
  assert.deepEqual(fourRow.attachments.map((a) => a.key), ["ATT00711", "ATT00712", "ATT00713"]);

  const autoTag = await cond(leaf("hasTags", "is", true));
  assertKeys(autoTag, [1, 3, 7], "auto tag counts");

  const unfiled = await cond(leaf("unfiled", "is", true));
  assertKeys(unfiled, [2, 3, 7, 8, 9], "trash-only collection is unfiled");
  const unfiledNot = await cond(leaf("unfiled", "is", false));
  assert.ok(unfiledNot.results.some((row) => row.key === keyOf(4)), "live child of trashed collection is filed");
  assert.ok(unfiledNot.results.some((row) => row.key === keyOf(5)), "live plus trashed collections is filed");

  const noTags = await cond(leaf("hasTags", "is", false));
  assert.ok(noTags.results.some((row) => row.key === keyOf(6)), "child attachment tags are not inherited");

  const noPdf = await cond(leaf("hasPDF", "is", false));
  assert.ok(noPdf.results.some((row) => row.key === keyOf(3)), "markdown is not PDF");
  assert.ok(noPdf.results.some((row) => row.key === keyOf(7)), "deleted attachment is excluded");
  assert.ok(noPdf.results.some((row) => row.key === keyOf(6)), "markdown with tags is not PDF");

  setupBase();
  items.get(5).attachmentIDs = [721];
  const urlOnly = await cond(leaf("hasPDF", "is", false));
  assert.ok(urlOnly.results.some((row) => row.key === keyOf(5)), "URL link with PDF content type is not PDF");

  setupBase();
  items.get(5).attachmentIDs = [722];
  const linkedOnly = await cond(leaf("hasPDF", "is", true));
  assertKeys(linkedOnly, [1, 4, 5], "linked file PDF counts");
  assert.ok(attachmentCalls.every((callInfo) => !callInfo.includeTrashed));
});

test("time range leaves parse native UTC timestamps and zoned ISO 8601 inputs with exact boundaries", async () => {
  setupBase();
  const cases = [
    [leaf("dateAdded", "gte", "2024-01-01T00:00:00Z"), [1, 2, 3, 5, 6, 8, 9]],
    [leaf("dateAdded", "gt", "2024-01-01T00:00:00Z"), [3, 5, 6, 8, 9]],
    [leaf("dateAdded", "lte", "2024-01-01T00:00:00Z"), [1, 2, 4, 7]],
    [leaf("dateAdded", "lt", "2024-01-01T00:00:00Z"), [4, 7]],
    [leaf("dateAdded", "gte", "2024-01-01T08:00:00+08:00"), [1, 2, 3, 5, 6, 8, 9]],
    [leaf("dateAdded", "gte", "2024-01-01T00:30:00+08:00"), [1, 2, 3, 4, 5, 6, 8, 9]],
    [leaf("dateAdded", "lte", "2024-01-01T00:30:00+08:00"), [4, 7]],
    [leaf("dateAdded", "lte", "2024-01-01T00:29:59+08:00"), [7]],
    [leaf("dateAdded", "gte", "2024-01-01T00:00:00.001Z"), [3, 5, 6, 8, 9]],
    [leaf("dateAdded", "lte", "2024-01-01T00:00:00.000Z"), [1, 2, 4, 7]],
    [leaf("dateModified", "gte", "2024-02-01T12:00:00Z"), [1, 4, 5, 6, 8, 9]],
    [leaf("dateModified", "gt", "2024-02-01T12:00:00Z"), [4, 5, 6, 8, 9]],
    [leaf("dateModified", "gte", "2024-02-01T20:00:00+08:00"), [1, 4, 5, 6, 8, 9]],
    [leaf("dateModified", "gte", "2024-02-01T07:00:00-05:00"), [1, 4, 5, 6, 8, 9]],
    [leaf("dateModified", "lte", "2024-02-01T12:00:00Z"), [1, 2, 3, 7]],
    [leaf("dateModified", "lt", "2024-02-01T12:00:00Z"), [2, 3, 7]],
  ];
  for (const [conditions, expected] of cases) {
    const data = await cond(conditions);
    assertKeys(data, expected, JSON.stringify(conditions));
  }
  const emptyInterval = await cond({
    all: [
      leaf("dateAdded", "gte", "2024-06-01T00:00:00Z"),
      leaf("dateAdded", "lte", "2024-01-01T00:00:00Z"),
    ],
  });
  assert.deepEqual(keysOf(emptyInterval), []);
  assert.equal(emptyInterval.pagination.total, 0);
  const emptyStrict = await cond({
    all: [
      leaf("dateAdded", "gt", "2024-01-01T00:00:00Z"),
      leaf("dateAdded", "lte", "2024-01-01T00:00:00Z"),
    ],
  });
  assert.equal(emptyStrict.pagination.total, 0);
  const leapDay = await cond(leaf("dateAdded", "gte", "2024-02-29T00:00:00Z"));
  assert.ok(Array.isArray(leapDay.results));
  const crossDay = await cond({
    all: [
      leaf("dateAdded", "gte", "2023-12-31T16:29:59Z"),
      leaf("dateAdded", "lte", "2023-12-31T16:30:00Z"),
    ],
  });
  assertKeys(crossDay, [4, 7], "cross-day UTC range");
});

test("trashScope uses native deleted and includeDeleted conditions, scopes NOT and reports deleted state", async () => {
  setupBase();
  const allActive = await cond({ any: [leaf("hasPDF", "is", true), leaf("hasPDF", "is", false)] });
  assertKeys(allActive, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(scopeCalls.length, 1);
  assert.equal(scopeCalls[0].conditions.some((c) => c[0] === "deleted" || c[0] === "includeDeleted"), false);
  assert.equal(allActive.query.trashScope, "active");
  assert.ok(allActive.results.every((row) => row.deleted === false));

  setupBase();
  const activeExplicit = await cond(leaf("hasPDF", "is", true), { trashScope: "active" });
  assertKeys(activeExplicit, [1, 4, 5]);
  assert.equal(scopeCalls[0].conditions.some((c) => c[0] === "deleted" || c[0] === "includeDeleted"), false);
  assert.equal(activeExplicit.query.trashScope, "active");

  setupBase();
  const trashedAll = await cond(
    { any: [leaf("hasPDF", "is", true), leaf("hasPDF", "is", false)] },
    { trashScope: "trashed" },
  );
  assertKeys(trashedAll, [10, 11, 12], "trashed scope gets deleted condition");
  assert.ok(scopeCalls[0].conditions.some((c) => c[0] === "deleted" && c[1] === "true"));
  assert.equal(scopeCalls[0].conditions.some((c) => c[0] === "includeDeleted"), false);
  assert.equal(trashedAll.query.trashScope, "trashed");
  assert.ok(trashedAll.results.every((row) => row.deleted === true));

  assertKeys(await cond(leaf("unfiled", "is", true), { trashScope: "trashed" }), [11]);
  assertKeys(await cond(leaf("hasTags", "is", true), { trashScope: "trashed" }), [10]);
  assertKeys(await cond(leaf("hasPDF", "is", true), { trashScope: "trashed" }), [10]);
  assertKeys(await cond({ not: leaf("unfiled", "is", true) }, { trashScope: "trashed" }), [10, 12]);
  assertKeys(await cond({ not: leaf("hasPDF", "is", true) }, { trashScope: "trashed" }), [11, 12]);

  setupBase();
  const allScopes = await cond(
    { any: [leaf("hasPDF", "is", true), leaf("hasPDF", "is", false)] },
    { trashScope: "all" },
  );
  assertKeys(allScopes, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "all includes active and trashed");
  assert.ok(scopeCalls[0].conditions.some((c) => c[0] === "includeDeleted" && c[1] === "true"));
  assert.equal(scopeCalls[0].conditions.some((c) => c[0] === "deleted"), false);
  assert.equal(allScopes.query.trashScope, "all");
  const deletedByKey = new Map(allScopes.results.map((row) => [row.key, row.deleted]));
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9]) assert.equal(deletedByKey.get(keyOf(id)), false, "active flag " + id);
  for (const id of [10, 11, 12]) assert.equal(deletedByKey.get(keyOf(id)), true, "trash flag " + id);

  assertKeys(await cond({ not: leaf("unfiled", "is", true) }, { trashScope: "all" }), [1, 4, 5, 6, 10, 12]);
  assertKeys(await cond(leaf("unfiled", "is", true), { trashScope: "all" }), [2, 3, 7, 8, 9, 11]);
  assertKeys(await cond(leaf("hasTags", "is", true), { trashScope: "all" }), [1, 3, 7, 10]);
  assertKeys(await cond(leaf("hasPDF", "is", false), { trashScope: "all" }), [2, 3, 6, 7, 8, 9, 11, 12]);
  assertKeys(await cond(leaf("dateAdded", "gte", "2024-01-01T00:00:00Z"), { trashScope: "trashed" }), [10, 12]);

  setupBase();
  const group = await cond(leaf("hasPDF", "is", true), { libraryRef: "group/44" });
  assert.equal(group.query.libraryID, 9);
  assert.deepEqual(keysOf(group), ["G0000031"]);
  assertKeys(await cond(leaf("hasPDF", "is", true), { libraryRef: "group/44", trashScope: "trashed" }), []);
});

test("invalid boolean and time leaf values, operators and timestamps are rejected before search", async () => {
  setupBase();
  for (const field of ["unfiled", "hasTags", "hasPDF"]) {
    for (const operator of ["isNot", "contains", "eq", ""]) {
      await expectNoSearch(
        { conditions: leaf(field, operator, true) },
        /Unsupported operator|must be a non-empty string/,
      );
    }
    for (const value of ["true", "false", 1, 0, null, [], {}, [true], " "]) {
      await expectNoSearch(
        { conditions: leaf(field, "is", value) },
        /Invalid value for field/,
      );
    }
    await expectNoSearch({ conditions: { field, operator: "is" } }, /requires value/);
  }

  const badTimes = [
    "2024-01-01T00:00:00", "2024-01-01", "2024-01-01 00:00:00Z", "2024-01-01T00:00:00z",
    "2024-02-30T00:00:00Z", "2023-02-29T00:00:00Z", "2024-13-01T00:00:00Z",
    "2024-00-10T00:00:00Z", "2024-01-00T00:00:00Z", "2024-01-32T00:00:00Z",
    "2024-01-01T24:00:00Z", "2024-01-01T00:60:00Z", "2024-01-01T00:00:60Z",
    "2024-01-01T00:00:00+24:00", "2024-01-01T00:00:00+08:60", "2024-01-01T00:00:00+0800",
    "2024-01-01T00:00:00+08", "2024-01-01T00:00:00.Z", "2024-01-01T00:00:00.1234Z",
    " 2024-01-01T00:00:00Z", "2024-01-01T00:00:00Z ", "2024-1-01T00:00:00Z",
    "", "   ", 1700000000000, null, false, true, [], {}, ["2024-01-01T00:00:00Z"],
  ];
  for (const field of ["dateAdded", "dateModified"]) {
    for (const operator of ["is", "isNot", "contains", "eq", ""]) {
      await expectNoSearch(
        { conditions: leaf(field, operator, "2024-01-01T00:00:00Z") },
        /Unsupported operator|must be a non-empty string/,
      );
    }
    for (const value of badTimes) {
      await expectNoSearch(
        { conditions: leaf(field, "gte", value) },
        /Invalid value for field|requires value/,
      );
    }
    await expectNoSearch({ conditions: { field, operator: "gte" } }, /requires value/);
  }
});

test("trashScope validation and mixing with legacy filters or saved searches is rejected without search", async () => {
  setupBase();
  for (const trashScope of ["active", "trashed", "all", "bogus", null, "", false]) {
    await expectNoSearch({ trashScope }, /trashScope requires conditions/);
  }
  await expectNoSearch({ q: "alpha", trashScope: "all" }, /trashScope requires conditions/);
  for (const trashScope of ["", "active ", "TRASHED", "deleted", null, false, true, 0, 1, [], {}, ["active"]]) {
    await expectNoSearch(
      { conditions: leaf("hasPDF", "is", true), trashScope },
      /Invalid trashScope/,
    );
  }
  const conditions = leaf("hasPDF", "is", true);
  for (const extra of [
    { q: "alpha" }, { title: "Alpha" }, { titleOperator: "contains" }, { creator: "Alice" },
    { year: "2020" }, { itemType: "book" }, { tag: "beta" }, { tags: ["beta"] },
    { collection: "COLLIVE1" }, { key: keyOf(1) }, { collectionID: 101 },
    { fulltext: "alpha" }, { includeAttachments: "true" }, { includeNotes: "true" },
    { relevanceScoring: "true" }, { yearRange: "2020-2024" }, { doi: "10.1/x" },
    { isbn: "123" }, { hasAttachment: "true" }, { hasNote: "true" }, { unknownLegacyParam: "x" },
  ]) {
    await expectNoSearch(
      { conditions, trashScope: "trashed", ...extra },
      /Cannot combine conditions with search parameter/,
    );
  }
  searchCalls = 0;
  await expectRpcError(
    { conditions, trashScope: "trashed", itemID: 1 },
    /Cannot combine conditions with search parameter/,
  );
  assert.equal(searchCalls, 0);
  await expectNoSearch(
    { conditions, trashScope: "trashed", savedSearchKey: "AAAA1111" },
    /Cannot combine saved search execution/,
  );
  await expectNoSearch(
    { conditions, trashScope: "trashed", savedSearchKey: "" },
    /savedSearchKey must be a non-empty string/,
  );
  await expectNoSearch(
    { trashScope: "all", savedSearchKey: "AAAA1111" },
    /Cannot combine saved search execution/,
  );
  for (const bad of [{ limit: -1 }, { limit: "x" }, { limit: 1.5 }, { offset: -1 }, { offset: "x" }, { sort: "relevance" }, { sort: "title", direction: "sideways" }]) {
    await expectNoSearch({ conditions, trashScope: "trashed", ...bad });
  }
});

test("read failures for new fields, timestamps and attachment relations return tool errors instead of empty values", async () => {
  setupBase();
  const unfiledCases = [
    ["collections throw", () => { items.get(2).getCollections = () => { throw new Error("synthetic collections failure"); }; }],
    ["collections non-array", () => { items.get(2).getCollections = () => "bad"; }],
    ["collections invalid id", () => { items.get(2).getCollections = () => [0]; }],
    ["collection missing", () => { items.get(2).getCollections = () => [999]; }],
  ];
  for (const [label, mutate] of unfiledCases) {
    setupBase();
    mutate();
    searchCalls = 0;
    await expectRpcError({ conditions: leaf("unfiled", "is", true) }, /Unable to read collections for a candidate item/);
    assert.equal(searchCalls, 1, label);
  }
  setupBase();
  items.get(2).getCollections = () => { throw new Error("synthetic unrelated collections failure"); };
  const unrelatedCollections = await cond(leaf("title", "is", "Beta Untagged"));
  assertKeys(unrelatedCollections, [2]);

  const tagCases = [
    ["tags throw", () => { items.get(2).getTags = () => { throw new Error("synthetic tags failure"); }; }],
    ["tags non-array", () => { items.get(2).getTags = () => null; }],
    ["tag invalid entry", () => { items.get(2).getTags = () => [{ tag: "" }]; }],
  ];
  for (const [label, mutate] of tagCases) {
    for (const conditions of [
      leaf("hasTags", "is", false),
      { not: leaf("hasTags", "is", true) },
      { all: [leaf("title", "contains", "beta"), leaf("hasTags", "is", false)] },
    ]) {
      setupBase();
      mutate();
      await expectRpcError({ conditions }, /Unable to read tags for a candidate item/);
      assert.equal(searchCalls, 1, label + " " + JSON.stringify(conditions));
    }
  }
  setupBase();
  items.get(2).getTags = () => { throw new Error("synthetic unrelated tags failure"); };
  assertKeys(await cond(leaf("title", "is", "Beta Untagged")), [2]);

  const attachmentReadCases = [
    ["attachments throw", (item) => { item.getAttachments = () => { throw new Error("synthetic attachments failure"); }; }, /Unable to read attachments for a candidate item/],
    ["attachments non-array", (item) => { item.getAttachments = () => "bad"; }, /Unable to read attachments for a candidate item/],
    ["attachment missing", () => { attachments.delete(701); }, /Condition search returned an invalid attachment relation/],
    ["cross-library attachment", () => { attachments.get(701).libraryID = 9; }, /Condition search returned an invalid attachment relation/],
    ["wrong parent id", () => { attachments.get(701).parentItemID = 2; attachments.get(701).parentID = 2; }, /Condition search returned an invalid attachment relation/],
    ["wrong parent key", () => { attachments.get(701).parentKey = keyOf(2); }, /Condition search returned an invalid attachment relation/],
    ["not attachment object", () => { attachments.get(701).isAttachment = () => false; }, /Condition search returned an invalid attachment relation/],
    ["deleted attachment returned", (item) => { item.getAttachments = () => [741]; attachments.get(741).parentItemID = 1; attachments.get(741).parentID = 1; attachments.get(741).parentKey = keyOf(1); }, /Condition search returned an invalid attachment relation/],
    ["attachment deleted getter throws", () => { Object.defineProperty(attachments.get(701), "deleted", { configurable: true, get() { throw new Error("synthetic attachment deleted failure"); } }); }, /Condition search returned an invalid attachment relation/],
    ["attachment id mismatch", () => { attachments.get(701).id = 999; }, /Condition search returned an invalid attachment relation/],
    ["attachment key missing", () => { attachments.get(701).key = ""; }, /Condition search returned an invalid attachment relation/],
    ["isPDFAttachment throws", () => { attachments.get(701).isPDFAttachment = () => { throw new Error("synthetic pdf check failure"); }; }, /Unable to determine PDF attachment state for a candidate item/],
    ["isPDFAttachment non-boolean", () => { attachments.get(701).isPDFAttachment = () => "yes"; }, /Unable to determine PDF attachment state for a candidate item/],
    ["missing isPDFAttachment", () => { delete attachments.get(701).isPDFAttachment; }, /Unable to determine PDF attachment state for a candidate item/],
  ];
  for (const [label, mutate, pattern] of attachmentReadCases) {
    setupBase();
    const item = items.get(label === "deleted attachment returned" ? 1 : 1);
    if (label === "attachments throw" || label === "attachments non-array" || label === "deleted attachment returned") {
      mutate(item);
    } else {
      mutate(item, attachments.get(701));
    }
    await expectRpcError({ conditions: leaf("hasPDF", "is", true) }, pattern);
    assert.equal(searchCalls, 1, label);
  }
  setupBase();
  attachments.get(714).libraryID = 9;
  await expectRpcError({ conditions: leaf("hasPDF", "is", true) }, /Condition search returned an invalid attachment relation/);
  assert.equal(searchCalls, 1, "fourth invalid attachment validated");

  const timeCases = [
    ["dateAdded throw", (item) => { const original = item.getField; item.getField = (field) => { if (field === "dateAdded") throw new Error("synthetic dateAdded failure"); return original(field); }; }, "dateAdded", /Unable to read dateAdded for a candidate item/],
    ["dateModified non-string", (item) => { const original = item.getField; item.getField = (field) => { if (field === "dateModified") return 123; return original(field); }; item.dateModified = undefined; }, "dateModified", /Unable to read dateModified for a candidate item/],
    ["dateAdded malformed", (item) => { item.dateAdded = "not-a-date"; }, "dateAdded", /Unable to read dateAdded for a candidate item/],
    ["dateAdded invalid calendar", (item) => { item.dateAdded = "2023-02-29 00:00:00"; }, "dateAdded", /Unable to read dateAdded for a candidate item/],
    ["dateAdded empty", (item) => { item.dateAdded = ""; }, "dateAdded", /Unable to read dateAdded for a candidate item/],
  ];
  for (const [label, mutate, field, pattern] of timeCases) {
    setupBase();
    mutate(items.get(2));
    await expectRpcError({ conditions: leaf(field, "gte", "2024-01-01T00:00:00Z") }, pattern);
    assert.equal(searchCalls, 1, label);
  }
  setupBase();
  items.get(2).getField = (original => (field) => {
    if (field === "dateModified") throw new Error("synthetic unrelated dateModified failure");
    return original.call(items.get(2), field);
  })(items.get(2).getField);
  const unrelatedTime = await cond(leaf("dateAdded", "gte", "2024-01-01T00:00:00Z"), { sort: "title" });
  assert.ok(unrelatedTime.results.some((row) => row.key === keyOf(2)));

  setupBase();
  Object.defineProperty(items.get(2), "deleted", { configurable: true, get() { throw new Error("synthetic deleted failure"); } });
  await expectRpcError({ conditions: leaf("hasPDF", "is", false), trashScope: "all" }, /Unable to verify candidate item deletion state/);
  assert.equal(searchCalls, 1);

  setupBase();
  candidateOverride = [1, 31];
  await expectRpcError({ conditions: leaf("hasTags", "is", true), trashScope: "all" }, /outside the selected library/);
  assert.equal(searchCalls, 1);
  setupBase();
  candidateOverride = [1];
  scopeError = new Error("synthetic search failure");
  await expectRpcError({ conditions: leaf("hasPDF", "is", false) }, /Condition search could not load candidate items/);
});

test("filtering happens before pagination and tie sorting is stable across pages", async () => {
  setupBase();
  const matches = await cond(leaf("hasTags", "is", false));
  const expectedOrder = [2, 4, 5, 9, 8, 6].map(keyOf);
  assert.deepEqual(keysOf(matches), expectedOrder);
  assert.equal(matches.pagination.total, 6);
  const pages = [];
  for (const offset of [0, 2, 4, 6]) {
    const page = await cond(leaf("hasTags", "is", false), { limit: 2, offset });
    assert.equal(page.pagination.total, 6);
    assert.equal(page.pagination.limit, 2);
    assert.equal(page.pagination.offset, offset);
    assert.equal(page.pagination.hasMore, offset + 2 < 6);
    pages.push(...keysOf(page));
  }
  assert.deepEqual(pages, expectedOrder);
  assert.equal(new Set(pages).size, 6);

  const pdfPages = [0, 1, 2, 3].map(async (offset) => await cond(leaf("hasPDF", "is", true), { limit: 1, offset }));
  const pdfResults = await Promise.all(pdfPages);
  assert.deepEqual(pdfResults.map((page) => keysOf(page)), [[keyOf(1)], [keyOf(4)], [keyOf(5)], []]);
  assert.ok(pdfResults.every((page) => page.pagination.total === 3));

  setupBase();
  const tieAsc = await cond(leaf("hasPDF", "is", false), { sort: "dateModified", direction: "asc", limit: 10 });
  assert.deepEqual(keysOf(tieAsc), [2, 7, 3, 8, 9, 6].map(keyOf));
  const tieDesc = await cond(leaf("hasPDF", "is", false), { sort: "dateModified", direction: "desc", limit: 10 });
  assert.deepEqual(keysOf(tieDesc), [6, 8, 9, 3, 2, 7].map(keyOf));
  const tiePages = [];
  for (const offset of [0, 2, 4]) {
    const page = await cond(leaf("hasPDF", "is", false), { sort: "dateModified", direction: "asc", limit: 2, offset });
    assert.equal(page.pagination.total, 6);
    tiePages.push(...keysOf(page));
  }
  assert.deepEqual(tiePages, [2, 7, 3, 8, 9, 6].map(keyOf));

  setupBase();
  const undetermined = await cond({ all: [leaf("hasTags", "is", false), leaf("dateAdded", "lt", "2024-01-01T00:00:00Z")] });
  assert.deepEqual(keysOf(undetermined), [keyOf(4)]);
  assert.equal(undetermined.pagination.total, 1);
});

test("candidates across getAsync batches are fully filtered and second-batch load failures are errors", async () => {
  setupBase();
  items.clear();
  attachments.clear();
  const ids = [];
  for (let id = 1000; id <= 1501; id++) {
    ids.push(id);
    addItem({ id, title: "Batch Item " + id, tags: id === 1501 ? [{ tag: "lateTag", type: 1 }] : [], cols: [], attachmentIDs: [] });
  }
  candidatesByLibrary = { 1: ids, 9: [] };
  const first = await cond(leaf("hasTags", "is", false), { limit: 500, offset: 0, sort: "dateAdded", direction: "asc" });
  assert.equal(first.pagination.total, 501);
  assert.equal(first.results.length, 500);
  assert.equal(first.pagination.hasMore, true);
  assert.equal(first.results.some((row) => row.key === keyOf(1501)), false);
  const second = await cond(leaf("hasTags", "is", false), { limit: 500, offset: 500, sort: "dateAdded", direction: "asc" });
  assert.equal(second.pagination.total, 501);
  assert.equal(second.results.length, 1);
  assert.equal(second.pagination.hasMore, false);
  assert.deepEqual(keysOf(second), [keyOf(1500)]);
  const combined = [...keysOf(first), ...keysOf(second)];
  assert.equal(new Set(combined).size, 501);

  setupBase();
  items.clear();
  attachments.clear();
  for (let id = 1000; id <= 1501; id++) {
    ids.push(id);
    addItem({ id, title: "Batch Item " + id, tags: [], cols: [], attachmentIDs: [] });
  }
  candidatesByLibrary = { 1: Array.from({ length: 502 }, (_, i) => 1000 + i), 9: [] };
  items.get(1501).getTags = () => { throw new Error("synthetic second batch tags failure"); };
  await expectRpcError({ conditions: leaf("hasTags", "is", false) }, /Unable to read tags for a candidate item/);
  assert.equal(searchCalls, 1);

  setupBase();
  items.clear();
  attachments.clear();
  for (let id = 1000; id <= 1501; id++) {
    addItem({ id, title: "Batch Item " + id, tags: [], cols: [], attachmentIDs: [] });
  }
  candidatesByLibrary = { 1: Array.from({ length: 502 }, (_, i) => 1000 + i), 9: [] };
  omitCandidateIds = new Set([1501]);
  await expectRpcError({ conditions: leaf("hasPDF", "is", false) }, /could not load all candidate items/);
  assert.equal(searchCalls, 1);
});
