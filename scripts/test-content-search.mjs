// M02c scoped content search tests. Synthetic Zotero objects and in-memory
// files only. Read-only: spies count indexing, parsing, download, network,
// write and out-of-scope read entry points and must leave them at zero.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const sourceRoot = process.env.M02A_SRC
  ? resolve(process.env.M02A_SRC)
  : fileURLToPath(new URL("../src", import.meta.url));
const entry = sourceRoot.endsWith(".ts")
  ? sourceRoot
  : join(sourceRoot, "modules", "streamableMCPServer.ts");

const { outputFiles } = await build({
  entryPoints: [entry],
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});

const { StreamableMCPServer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

const counters = {
  indexItems: 0,
  rebuildIndex: 0,
  clearIndex: 0,
  indexPDF: 0,
  indexEPUB: 0,
  pdfGetFullText: 0,
  importFromFile: 0,
  importSnapshotFromFile: 0,
  importFromURL: 0,
  retrieveFromURL: 0,
  httpRequest: 0,
  dbWrites: 0,
  zipOpens: 0,
  byteReads: 0,
  cacheReads: 0,
  readPaths: [],
  unexpectedDbQuery: 0,
};
function forbid(name) {
  return (...args) => {
    void args;
    counters[name]++;
    throw new Error("Forbidden native call: " + name);
  };
}

/* ------------------------------------------------------------------ */
/* Synthetic library                                                   */
/* ------------------------------------------------------------------ */

const libraryID = 1;
const files = new Map();
const caches = new Map();
const cacheErrors = new Map();
const items = new Map();
const itemsByKey = new Map();
const collections = new Map();
const collectionsByKey = new Map();
const pdfIndex = new Map();
const charsStats = new Map();
const indexStates = new Map();
const zipFixtures = new Map();

function addFile(path, text) {
  files.set(path, typeof text === "string" ? Buffer.from(text, "utf8") : text);
}
function addCache(path, text) {
  caches.set(path, text);
}

function makeItem(config) {
  const item = {
    id: config.id,
    key: config.key,
    libraryID: config.libraryID ?? libraryID,
    deleted: Boolean(config.deleted),
    itemType: config.itemType ?? "journalArticle",
    itemTypeID: config.itemTypeID ?? 1,
    fields: config.fields ?? {},
    tags: (config.tags ?? []).map((tag) => ({ tag })),
    notes: config.notes ?? [],
    attachments: config.attachments ?? [],
    creators: config.creators ?? [{ firstName: "Test", lastName: "Author" }],
    noteHtml: config.noteHtml ?? null,
    contentType: config.contentType ?? null,
    filename: config.filename ?? null,
    charset: config.charset ?? "utf-8",
    filePath: config.filePath ?? "",
    linkMode: config.linkMode ?? 0,
    stored: config.stored ?? true,
    linked: config.linked ?? false,
  };
  item.getField = (name) => item.fields[name] ?? "";
  item.getCreators = () => item.creators;
  item.getTags = () => item.tags;
  item.getNotes = () => item.notes.slice();
  item.getAttachments = () => item.attachments.slice();
  item.isRegularItem = () => item.itemType !== "attachment" && item.itemType !== "note" && item.itemType !== "annotation";
  item.isAttachment = () => item.itemType === "attachment";
  item.isNote = () => item.itemType === "note";
  item.isAnnotation = () => item.itemType === "annotation";
  item.getNote = () => item.noteHtml ?? "";
  item.getNoteTitle = () => item.fields.title ?? "Note";
  item.dateModified = "2026-01-01 00:00:00";
  item.dateAdded = "2026-01-01 00:00:00";
  item.getFilePath = () => item.filePath;
  item.isStoredFileAttachment = () => item.stored;
  item.isLinkedFileAttachment = () => item.linked;
  Object.defineProperty(item, "attachmentContentType", { get: () => item.contentType });
  Object.defineProperty(item, "attachmentFilename", { get: () => item.filename });
  Object.defineProperty(item, "attachmentCharset", { get: () => item.charset });
  Object.defineProperty(item, "attachmentLinkMode", { get: () => item.linkMode });
  items.set(item.id, item);
  itemsByKey.set(item.key, item);
  return item;
}

function makeCollection(config) {
  const collection = {
    id: config.id,
    key: config.key,
    libraryID: config.libraryID ?? libraryID,
    deleted: Boolean(config.deleted),
    childIDs: config.childIDs ?? [],
    descendants: config.descendants ?? [],
    getChildItems() {
      return collection.childIDs.slice();
    },
    getDescendants() {
      return collection.descendants.slice();
    },
  };
  collections.set(collection.id, collection);
  collectionsByKey.set(collection.key, collection);
  return collection;
}

function setup() {
  items.clear();
  itemsByKey.clear();
  collections.clear();
  collectionsByKey.clear();
  pdfIndex.clear();
  charsStats.clear();
  indexStates.clear();
  zipFixtures.clear();
  files.clear();
  caches.clear();
  cacheErrors.clear();
  for (const key of Object.keys(counters)) {
    counters[key] = key === "readPaths" ? [] : 0;
  }

  const c1 = makeCollection({ id: 101, key: "COLL0001", childIDs: [1, 6, 8], descendants: [102] });
  const c2 = makeCollection({ id: 102, key: "COLL0002", childIDs: [2] });
  const c3 = makeCollection({ id: 103, key: "COLL0003", childIDs: [3, 13] });
  const cdel = makeCollection({ id: 104, key: "COLLDEL1", deleted: true, childIDs: [3] });
  const foreign = makeCollection({ id: 201, key: "COLLFRGN", libraryID: 2, childIDs: [3] });
  void cdel;
  void foreign;

  // Abstract + PDF cache (complete, page delimiters) + note.
  makeItem({
    id: 1,
    key: "AAAA0001",
    fields: { title: "Alpha One", abstractNote: "Alpha marker 001 body", date: "2020" },
    tags: ["TagA"],
    notes: [41],
    attachments: [21],
  });
  addCache("D:\\synthetic\\att21.pdf.cache", "alpha body page one\falpha body page two");
  pdfIndex.set(21, { indexedPages: 2, totalPages: 2 });

  makeItem({
    id: 2,
    key: "BBBB0002",
    fields: { title: "Beta Two", abstractNote: "nothing here", date: "2021" },
    tags: ["TagB"],
    attachments: [22],
  });
  addCache("D:\\synthetic\\att22.pdf.cache", "beta only text");
  pdfIndex.set(22, { indexedPages: 1, totalPages: 1 });

  makeItem({
    id: 3,
    key: "CCCC0003",
    fields: { title: "Gamma Three", abstractNote: "gamma outside 中文检索 测试", date: "2022" },
    tags: ["TagC"],
    attachments: [23],
  });
  addCache("D:\\synthetic\\att23.pdf.cache", "gamma secret cache");
  pdfIndex.set(23, { indexedPages: 1, totalPages: 1 });

  makeItem({
    id: 4,
    key: "DDDD0004",
    fields: { title: "Delta Four", abstractNote: "", date: "2023" },
    tags: ["TagD"],
    attachments: [24],
  });

  makeItem({
    id: 5,
    key: "EEEE0005",
    fields: { title: "Epsilon Five", abstractNote: "", date: "2023" },
    tags: ["TagE"],
    attachments: [25],
  });

  makeItem({
    id: 6,
    key: "FFFF0006",
    fields: { title: "Zeta Six", abstractNote: "", date: "2024" },
    tags: [],
    attachments: [26],
  });

  makeItem({
    id: 7,
    key: "GGGG0007",
    fields: { title: "Eta Seven", abstractNote: "eta abstract", date: "2024" },
    tags: ["TagG"],
    attachments: [27],
  });

  makeItem({
    id: 8,
    key: "HHHH0008",
    deleted: true,
    fields: { title: "Deleted Eight", abstractNote: "alpha deleted", date: "2019" },
    tags: ["TagA"],
  });

  makeItem({
    id: 9,
    key: "IIII0009",
    fields: { title: "Iota Nine", abstractNote: "", date: "2025" },
    tags: ["TagI"],
    attachments: [29],
  });
  addCache("D:\\synthetic\\att29.pdf.cache", "iota partial cache");
  pdfIndex.set(29, { indexedPages: 1, totalPages: 5 });

  makeItem({
    id: 10,
    key: "JJJJ0010",
    fields: { title: "Kappa Ten", abstractNote: "", date: "2025" },
    tags: ["TagJ"],
    attachments: [30],
  });
  pdfIndex.set(30, { indexedPages: 0, totalPages: 4 });

  makeItem({
    id: 11,
    key: "KKKK0011",
    fields: { title: "Lambda Eleven", abstractNote: "", date: "2025" },
    tags: ["TagK"],
    attachments: [31],
  });
  pdfIndex.set(31, { indexedPages: 2, totalPages: 2 });

  makeItem({
    id: 12,
    key: "LLLL0012",
    fields: { title: "Mu Twelve", abstractNote: "", date: "2025" },
    tags: ["TagL"],
    attachments: [32],
  });
  addCache("D:\\synthetic\\att32.pdf.cache", "mu page one\fmu page two\fmu page three");
  pdfIndex.set(32, { indexedPages: 5, totalPages: 5 });

  // Notes and attachments (ids are global objects).
  makeItem({
    id: 41,
    key: "NOTE0001",
    itemType: "note",
    noteHtml: "<p>note alpha and beta text</p>",
  });
  makeItem({
    id: 21,
    key: "ATT00021",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att21.pdf",
    filePath: "D:\\synthetic\\att21.pdf",
    stored: true,
  });
  makeItem({
    id: 22,
    key: "ATT00022",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att22.pdf",
    filePath: "D:\\synthetic\\att22.pdf",
    stored: true,
  });
  makeItem({
    id: 23,
    key: "ATT00023",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att23.pdf",
    filePath: "D:\\synthetic\\att23.pdf",
    stored: true,
  });
  makeItem({
    id: 24,
    key: "ATT00024",
    itemType: "attachment",
    contentType: "text/markdown",
    filename: "delta.md",
    filePath: "D:\\synthetic\\delta.md",
    stored: true,
  });
  addFile("D:\\synthetic\\delta.md", "delta original marker");

  makeItem({
    id: 25,
    key: "ATT00025",
    itemType: "attachment",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    filename: "epsilon.docx",
    filePath: "D:\\synthetic\\epsilon.docx",
    stored: true,
  });
  addFile("D:\\synthetic\\epsilon.docx", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("docx")]));
  const wNs = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  zipFixtures.set("D:\\synthetic\\epsilon.docx", {
    entries: new Map([
      ["[Content_Types].xml", "<Types/>"],
      ["word/document.xml", '<w:document xmlns:w="' + wNs + '"><w:body><w:p><w:r><w:t>epsilon docx body</w:t></w:r></w:p></w:body></w:document>'],
      ["word/header1.xml", "<w:hdr xmlns:w=\"" + wNs + "\"/>"],
    ]),
  });

  makeItem({
    id: 26,
    key: "ATT00026",
    itemType: "attachment",
    contentType: "text/html",
    filename: "zeta.html",
    filePath: "D:\\synthetic\\zeta.html",
    stored: true,
  });
  addFile("D:\\synthetic\\zeta.html", "<html><body><p>zeta html original</p></body></html>");
  addCache("D:\\synthetic\\zeta.html.cache", "zeta cached html");
  charsStats.set(26, { indexedChars: "zeta cached html".length, totalChars: "zeta cached html".length });

  makeItem({
    id: 27,
    key: "ATT00027",
    itemType: "attachment",
    contentType: "image/png",
    filename: "eta.png",
    filePath: "D:\\synthetic\\eta.png",
    stored: true,
  });

  makeItem({
    id: 29,
    key: "ATT00029",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att29.pdf",
    filePath: "D:\\synthetic\\att29.pdf",
    stored: true,
  });
  makeItem({
    id: 30,
    key: "ATT00030",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att30.pdf",
    filePath: "D:\\synthetic\\att30.pdf",
    stored: true,
  });
  makeItem({
    id: 31,
    key: "ATT00031",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att31.pdf",
    filePath: "D:\\synthetic\\att31.pdf",
    stored: true,
  });
  makeItem({
    id: 32,
    key: "ATT00032",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "att32.pdf",
    filePath: "D:\\synthetic\\att32.pdf",
    stored: true,
  });
  makeItem({
    id: 13,
    key: "STAND001",
    itemType: "attachment",
    contentType: "application/pdf",
    filename: "standalone.pdf",
    filePath: "D:\\synthetic\\standalone.pdf",
    stored: true,
  });
  addCache("D:\\synthetic\\standalone.pdf.cache", "standalone term");
  pdfIndex.set(13, { indexedPages: 1, totalPages: 1 });

  // Parent links (set after every item exists) and reverse child lists.
  const link = (childID, parentID) => {
    const child = items.get(childID);
    const parent = items.get(parentID);
    child.parentItemID = parentID;
    child.parentKey = parent.key;
    if (!parent.attachments.includes(childID) && child.itemType === "attachment") {
      parent.attachments.push(childID);
    }
    if (!parent.notes.includes(childID) && child.itemType === "note") {
      parent.notes.push(childID);
    }
  };
  link(21, 1);
  link(22, 2);
  link(23, 3);
  link(24, 4);
  link(25, 5);
  link(26, 6);
  link(27, 7);
  link(29, 9);
  link(30, 10);
  link(31, 11);
  link(32, 12);
  link(41, 1);
}

function makeZipReader() {
  let fixture = null;
  let names = [];
  let index = 0;
  return {
    open(file) {
      counters.zipOpens++;
      const path = typeof file === "string" ? file : file?.path;
      const found = zipFixtures.get(path);
      if (!found) throw new Error("zip fixture missing: " + path);
      fixture = found;
      names = Array.from(found.entries.keys());
      index = 0;
    },
    findEntries() {
      index = 0;
      return { hasMore: () => index < names.length, getNext: () => names[index++] };
    },
    hasEntry(name) {
      return Boolean(fixture && fixture.entries.has(name));
    },
    getEntry(name) {
      const value = fixture?.entries.get(name) ?? "";
      return { name, realSize: value.length, actualSize: value.length };
    },
    getInputStream(name) {
      const value = fixture?.entries.get(name);
      if (typeof value !== "string") throw new Error("zip entry missing: " + name);
      return { __text: value };
    },
    close() {
      fixture = null;
      names = [];
    },
  };
}

globalThis.ztoolkit = { log() {} };
globalThis.Components = {
  interfaces: {
    nsIZipReader: {},
    nsIFile: {},
    nsIConverterInputStream: { DEFAULT_REPLACEMENT_CHARACTER: 0xfffd },
    nsIDocumentEncoder: { OutputRaw: 1 },
    nsIParserUtils: {},
  },
  classes: {
    "@mozilla.org/file/local;1": {
      createInstance: () => ({
        path: "",
        initWithPath(value) {
          this.path = value;
          return this;
        },
      }),
    },
    "@mozilla.org/libjar/zip-reader;1": {
      createInstance: () => makeZipReader(),
    },
    "@mozilla.org/parserutils;1": {
      getService: () => ({
        convertToPlainText: (html) => String(html).replace(/<[^>]*>/g, ""),
      }),
    },
    "@mozilla.org/intl/converter-input-stream;1": {
      createInstance: () => ({
        __text: "",
        __pos: 0,
        init(stream) {
          this.__text = typeof stream?.__text === "string" ? stream.__text : "";
          this.__pos = 0;
        },
        readString(size, out) {
          if (this.__pos >= this.__text.length) return 0;
          const part = this.__text.slice(this.__pos, this.__pos + size);
          this.__pos += part.length;
          out.value = part;
          return part.length;
        },
        close() {},
      }),
    },
  },
};

globalThis.IOUtils = {
  async exists(path) {
    return files.has(path) || caches.has(path) || path === "D:\\synthetic" || path === "D:\\";
  },
  async stat(path) {
    if (path === "D:\\" || path === "D:\\synthetic") {
      return { type: "directory", isSymlink: false, size: 0 };
    }
    if (files.has(path)) {
      return { type: "regular", isSymlink: false, size: files.get(path).length };
    }
    throw Object.assign(new Error("File not found: " + path), { name: "NotFoundError" });
  },
  async read(path) {
    counters.byteReads++;
    if (!files.has(path)) {
      throw Object.assign(new Error("File not found: " + path), { name: "NotFoundError" });
    }
    return new Uint8Array(files.get(path));
  },
  async readUTF8(path) {
    counters.cacheReads++;
    counters.readPaths.push(path);
    if (cacheErrors.has(path)) throw cacheErrors.get(path);
    if (!caches.has(path)) {
      throw Object.assign(new Error("File not found: " + path), { name: "NotFoundError" });
    }
    return caches.get(path);
  },
};

class FakeSearch {
  constructor() {
    this.conditions = [];
    this.libraryID = libraryID;
  }
  addCondition(name, operator, value) {
    this.conditions.push({ name, operator, value });
  }
  async search() {
    const includeDeleted = this.conditions.some(
      (c) => c.name === "includeDeleted" && String(c.value) === "true",
    );
    const onlyDeleted = this.conditions.some(
      (c) => c.name === "deleted" && String(c.value) === "true",
    );
    return Array.from(items.values())
      .filter((item) => {
        if (!includeDeleted && !onlyDeleted && item.deleted) return false;
        if (onlyDeleted && !item.deleted) return false;
        for (const condition of this.conditions) {
          if (condition.name !== "itemType") continue;
          const type = item.itemType;
          if (condition.operator === "is" && type !== condition.value) return false;
          if (condition.operator === "isNot" && type === condition.value) return false;
        }
        return true;
      })
      .map((item) => item.id);
  }
}

globalThis.Zotero = {
  debug() {},
  log() {},
  logError() {},
  Prefs: { get: (_key, fallback) => fallback },
  Libraries: {
    userLibraryID: libraryID,
    getAll: () => [{ libraryID: 1 }, { libraryID: 2 }],
    get: (id) => (id === 1 || id === 2 ? { libraryID: id } : false),
  },
  ItemTypes: {
    getName: () => "journalArticle",
    getID: () => 1,
  },
  CreatorTypes: { getName: () => "author" },
  Search: FakeSearch,
  Items: {
    async getAsync(value) {
      if (Array.isArray(value)) {
        return value.map((id) => items.get(id)).filter(Boolean);
      }
      return items.get(value) || false;
    },
    get(id) {
      return items.get(id) || false;
    },
    async getByLibraryAndKeyAsync(lib, key) {
      const item = itemsByKey.get(key);
      return item && item.libraryID === lib ? item : false;
    },
  },
  Collections: {
    async getAsync(id) {
      return collections.get(id) || false;
    },
    async getByLibraryAndKeyAsync(lib, key) {
      const collection = collectionsByKey.get(key);
      return collection && collection.libraryID === lib ? collection : false;
    },
  },
  FullText: {
    INDEX_STATE_UNAVAILABLE: 0,
    INDEX_STATE_UNINDEXED: 1,
    INDEX_STATE_PARTIAL: 2,
    INDEX_STATE_INDEXED: 3,
    INDEX_STATE_QUEUED: 4,
    isCachedMIMEType: (type) =>
      type === "application/pdf" || type === "text/html" || type === "application/epub+zip",
    getItemCacheFile: (att) => {
      const path = att.getFilePath?.();
      return path ? { path: path + ".cache" } : null;
    },
    getPages: async (itemID) => pdfIndex.get(itemID),
    getIndexedState: async (att) => indexStates.get(att.id) ?? 3,
    indexItems: forbid("indexItems"),
    rebuildIndex: forbid("rebuildIndex"),
    clearIndex: forbid("clearIndex"),
    indexPDF: forbid("indexPDF"),
    indexEPUB: forbid("indexEPUB"),
    clearItemWords: forbid("clearIndex"),
    purgeUnusedWords: forbid("clearIndex"),
  },
  PDFWorker: { getFullText: forbid("pdfGetFullText") },
  Attachments: {
    getStorageDirectory: () => ({
      path: "D:\\synthetic",
      isDirectory: () => true,
      isSymlink: () => false,
      parent: { path: "D:\\", isDirectory: () => true, isSymlink: () => false },
    }),
    importFromFile: forbid("importFromFile"),
    importSnapshotFromFile: forbid("importSnapshotFromFile"),
    importFromURL: forbid("importFromURL"),
    retrieveFromURL: forbid("retrieveFromURL"),
  },
  HTTP: { request: forbid("httpRequest") },
  File: {
    async getContentsAsync(path) {
      counters.cacheReads++;
      if (caches.has(path)) return caches.get(path);
      if (files.has(path)) return files.get(path).toString("utf8");
      throw Object.assign(new Error("File not found: " + path), { name: "NotFoundError" });
    },
  },
  DB: {
    async columnQueryAsync() {
      return [];
    },
    async rowQueryAsync(sql, params) {
      const id = Array.isArray(params) ? params[0] : params;
      if (!/fulltextItems/.test(String(sql)) || !/indexedChars/.test(String(sql))) {
        counters.unexpectedDbQuery++;
        throw new Error("unexpected SQL: " + sql);
      }
      const entry = charsStats.get(id);
      if (entry === undefined) return false;
      return entry;
    },
    async valueQueryAsync() {
      counters.dbWrites++;
      throw new Error("DB writes are forbidden");
    },
  },
};

const originalSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) =>
  Number(delay) >= 10000 ? { unref() {}, ref() {} } : originalSetTimeout(callback, delay, ...args);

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
async function call(args = {}) {
  const result = await rawCall("search_library", args);
  assert.equal(result.channel, "ok", JSON.stringify(result.error));
  return result.data;
}
async function expectError(args, pattern) {
  const result = await rawCall("search_library", args);
  assert.equal(result.channel, "rpc", JSON.stringify(args));
  assert.equal(result.error.code, -32603);
  if (pattern) assert.match(result.error.message, pattern);
  return result;
}

/* ------------------------------------------------------------------ */

test("scope intersects library, collections, subcollections, tags and explicit items", async () => {
  setup();
  const direct = await call({ contentSearch: { groups: [["alpha"]], scope: { collections: ["COLL0001"] } } });
  assert.deepEqual(direct.results.map((row) => row.key), ["AAAA0001"]);
  assert.equal(direct.contentSearch.scope.candidates, 2); // A and F
  assert.equal(direct.contentSearch.scope.collections.resolved, 1);

  const sub = await call({ contentSearch: { groups: [["only"]], scope: { collections: ["COLL0001"], includeSubcollections: true } } });
  assert.deepEqual(sub.results.map((row) => row.key), ["BBBB0002"]);

  const tag = await call({ contentSearch: { groups: [["alpha"]], scope: { tags: ["taga"] } } });
  assert.deepEqual(tag.results.map((row) => row.key), ["AAAA0001"]);

  const intersect = await call({ contentSearch: { groups: [["alpha"]], scope: { collections: ["COLL0001"], tags: ["TagA"] } } });
  assert.deepEqual(intersect.results.map((row) => row.key), ["AAAA0001"]);

  const item = await call({ contentSearch: { groups: [["beta"]], scope: { itemKeys: ["BBBB0002"] } } });
  assert.deepEqual(item.results.map((row) => row.key), ["BBBB0002"]);

  const emptyCollections = await call({ contentSearch: { groups: [["alpha"]], scope: { collections: [] } } });
  assert.equal(emptyCollections.results.length, 0);
  assert.equal(emptyCollections.contentSearch.scope.candidates, 0);
  assert.equal(emptyCollections.contentSearch.coverage.status, "empty_scope");

  const emptyItems = await call({ contentSearch: { groups: [["alpha"]], scope: { itemKeys: [] } } });
  assert.equal(emptyItems.results.length, 0);
  assert.equal(emptyItems.contentSearch.scope.candidates, 0);

  const emptyTags = await call({ contentSearch: { groups: [["alpha"]], scope: { tags: [] } } });
  assert.equal(emptyTags.results.length, 0);
  assert.equal(emptyTags.contentSearch.scope.candidates, 0);

  const emptyCollectionIDs = await call({ contentSearch: { groups: [["alpha"]], scope: { collectionIDs: [] } } });
  assert.equal(emptyCollectionIDs.results.length, 0);
  assert.equal(emptyCollectionIDs.contentSearch.scope.candidates, 0);

  const emptyItemIDs = await call({ contentSearch: { groups: [["alpha"]], scope: { itemIDs: [] } } });
  assert.equal(emptyItemIDs.results.length, 0);
  assert.equal(emptyItemIDs.contentSearch.scope.candidates, 0);

  await expectError(
    { contentSearch: { groups: [["alpha"]], scope: { collections: ["COLL0001"], collectionIDs: [] } } },
    /Conflicting contentSearch collections and collectionIDs/,
  );
  await expectError(
    { contentSearch: { groups: [["alpha"]], scope: { itemKeys: ["AAAA0001"], itemIDs: [] } } },
    /Conflicting contentSearch itemKeys and itemIDs/,
  );
});

test("invalid, deleted, cross-library and non-regular scope members are rejected before reading", async () => {
  setup();
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { collections: ["MISSING1"] } } }, /not found in selected library/);
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { collections: ["COLLDEL1"] } } }, /collection is deleted/);
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { collections: ["COLLFRGN"] } } }, /not found in selected library/);
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { itemKeys: ["ATT00021"] } } }, /not a regular item/);
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { itemKeys: ["HHHH0008"] } } }, /item is deleted/);
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { itemKeys: ["NOPE9999"] } } }, /not found in selected library/);
  await expectError(
    { contentSearch: { groups: [["alpha"]], scope: { collections: ["COLL0001"], collectionIDs: [102] } } },
    /Conflicting contentSearch collections and collectionIDs/,
  );
  await expectError(
    { contentSearch: { groups: [["alpha"]], scope: { itemKeys: ["AAAA0001"], itemIDs: [2] } } },
    /Conflicting contentSearch itemKeys and itemIDs/,
  );
  assert.equal(counters.cacheReads, 0);
});

test("groups combine within and across targets with any/all semantics", async () => {
  setup();
  const crossSource = await call({ contentSearch: { groups: [["alpha"], ["beta"]], acrossGroups: "all" } });
  assert.deepEqual(crossSource.results.map((row) => row.key), ["AAAA0001"]);
  assert.deepEqual(crossSource.results[0].contentMatch.groupsMatched, [0, 1]);
  const sources = crossSource.results[0].contentMatch.sources;
  assert.ok(sources.some((source) => source.type === "abstract" && source.hitCount === 1));
  const noteSource = sources.find((source) => source.type === "note");
  assert.ok(noteSource && noteSource.hits.some((hitRow) => hitRow.term.toLowerCase() === "beta"));

  const withinAll = await call({ contentSearch: { groups: [["alpha", "beta"]], withinGroup: "all" } });
  assert.deepEqual(withinAll.results.map((row) => row.key), ["AAAA0001"]);

  const withinMiss = await call({ contentSearch: { groups: [["alpha", "epsilon"]], withinGroup: "all" } });
  assert.equal(withinMiss.results.length, 0);

  const acrossAny = await call({ contentSearch: { groups: [["marker"], ["gamma"]], acrossGroups: "any" } });
  const keys = acrossAny.results.map((row) => row.key).sort();
  assert.deepEqual(keys, ["AAAA0001", "CCCC0003"]);

  const acrossAllSeparate = await call({ contentSearch: { groups: [["marker"], ["gamma"]], acrossGroups: "all" } });
  assert.equal(acrossAllSeparate.results.length, 0, "different targets must not complete each other");
});

test("hits expose exact UTF-16 offsets, bounded snippets and case-insensitive literal matching", async () => {
  setup();
  const r = await call({ contentSearch: { groups: [["ALPHA"]], scope: { itemKeys: ["AAAA0001"] }, sources: ["abstract"] } });
  assert.equal(r.results.length, 1);
  const source = r.results[0].contentMatch.sources[0];
  assert.equal(source.type, "abstract");
  const hit = source.hits[0];
  assert.equal(hit.term, "ALPHA");
  const text = "Alpha marker 001 body";
  assert.equal(text.slice(hit.start, hit.end), "Alpha");
  assert.equal(hit.snippet, text.slice(hit.snippetStart, hit.snippetEnd));
  assert.ok(hit.snippet.includes("Alpha"));

  const cjk = await call({ contentSearch: { groups: [["中文检索"]], scope: { itemKeys: ["CCCC0003"] }, sources: ["abstract"] } });
  const cjkHit = cjk.results[0].contentMatch.sources[0].hits[0];
  const cjkText = "gamma outside 中文检索 测试";
  assert.equal(cjkText.slice(cjkHit.start, cjkHit.end), "中文检索");
  assert.equal(cjkHit.start, cjkText.indexOf("中文检索"));

  const emoji = await call({ contentSearch: { groups: [["😀"]], scope: { itemKeys: ["EEEE0005"] }, sources: ["abstract"] } });
  assert.equal(emoji.results.length, 0);

  // Surrogate pair offsets are UTF-16 code units (2 units for one emoji).
  items.get(5).fields.abstractNote = "CD😀EF";
  const emoji2 = await call({ contentSearch: { groups: [["😀"]], scope: { itemKeys: ["EEEE0005"] }, sources: ["abstract"] } });
  const emojiHit = emoji2.results[0].contentMatch.sources[0].hits[0];
  assert.equal(emojiHit.start, 2);
  assert.equal(emojiHit.end, 4);
  assert.equal("CD😀EF".slice(emojiHit.start, emojiHit.end), "😀");

  items.get(5).fields.abstractNote = "aaaa";
  const overlap = await call({
    contentSearch: { groups: [["aa"]], scope: { itemKeys: ["EEEE0005"] }, sources: ["abstract"], snippetsPerSource: 5 },
  });
  const starts = overlap.results[0].contentMatch.sources[0].hits.map((hitRow) => hitRow.start);
  assert.deepEqual(starts, [0, 1, 2]);

  const truncated = await call({
    contentSearch: { groups: [["aa"]], scope: { itemKeys: ["EEEE0005"] }, sources: ["abstract"], snippetsPerSource: 2 },
  });
  assert.equal(truncated.results[0].contentMatch.sources[0].hitCount, 2);
  assert.equal(truncated.results[0].contentMatch.sources[0].truncated, true);
});

test("page numbers come only from verified delimiters and stay unknown otherwise", async () => {
  setup();
  const r = await call({ contentSearch: { groups: [["page two"]], scope: { itemKeys: ["AAAA0001"] } } });
  const pdf = r.results[0].contentMatch.sources.find((source) => source.type === "attachment");
  assert.equal(pdf.pageMapping, "form_feed");
  assert.equal(pdf.hits[0].pageKnown, true);
  assert.equal(pdf.hits[0].page, 2);

  const one = await call({ contentSearch: { groups: [["page one"]], scope: { itemKeys: ["AAAA0001"] } } });
  const pdfOne = one.results[0].contentMatch.sources.find((source) => source.type === "attachment");
  assert.equal(pdfOne.hits[0].page, 1);

  const mismatch = await call({ contentSearch: { groups: [["mu page two"]], scope: { itemKeys: ["LLLL0012"] } } });
  const bad = mismatch.results[0].contentMatch.sources.find((source) => source.type === "attachment");
  assert.equal(bad.pageMapping, "unavailable");
  assert.equal(bad.hits[0].page, null);
  assert.equal(bad.hits[0].pageKnown, false);

  const abstract = await call({ contentSearch: { groups: [["marker"]], scope: { itemKeys: ["AAAA0001"] }, sources: ["abstract"] } });
  assert.equal(abstract.results[0].contentMatch.sources[0].hits[0].pageKnown, false);
});

test("source families, original files and cache-only PDF rules are explicit", async () => {
  setup();
  const excludedText = await call({ contentSearch: { groups: [["delta"]], scope: { itemKeys: ["DDDD0004"] } } });
  assert.equal(excludedText.results.length, 0);
  assert.equal(excludedText.contentSearch.totals.targetsNoMatch, 1);
  assert.equal(counters.byteReads, 0, "original file must not be read when originalFiles is false");
  assert.ok(excludedText.contentSearch.coverage.sources.excluded >= 1);

  const original = await call({
    contentSearch: { groups: [["delta"]], scope: { itemKeys: ["DDDD0004"] }, originalFiles: true },
  });
  assert.deepEqual(original.results.map((row) => row.key), ["DDDD0004"]);
  const md = original.results[0].contentMatch.sources.find((source) => source.type === "attachment");
  assert.equal(md.sourceKind, "original_file");
  assert.equal(md.read, "ok");
  assert.equal(md.coverage, "covered");
  assert.equal(md.hits[0].snippet, "delta original marker");

  const docx = await call({
    contentSearch: { groups: [["epsilon"]], scope: { itemKeys: ["EEEE0005"] }, originalFiles: true },
  });
  assert.deepEqual(docx.results.map((row) => row.key), ["EEEE0005"]);
  const docxSource = docx.results[0].contentMatch.sources.find((source) => source.type === "attachment");
  assert.equal(docxSource.coverage, "partial");
  assert.equal(docxSource.coverageReason, "docx_uncovered_parts");
  assert.equal(docxSource.format, "docx");

  const htmlOriginal = await call({
    contentSearch: { groups: [["zeta html original"]], scope: { itemKeys: ["FFFF0006"] }, originalFiles: true },
  });
  assert.equal(htmlOriginal.results.length, 1);
  assert.equal(
    htmlOriginal.results[0].contentMatch.sources.find((source) => source.type === "attachment").sourceKind,
    "html_file",
  );

  const htmlCache = await call({ contentSearch: { groups: [["zeta cached"]], scope: { itemKeys: ["FFFF0006"] } } });
  assert.equal(htmlCache.results.length, 1);
  assert.equal(
    htmlCache.results[0].contentMatch.sources.find((source) => source.type === "attachment").sourceKind,
    "fulltext_cache",
  );

  const sourcesOnlyAbstract = await call({
    contentSearch: { groups: [["beta"]], scope: { itemKeys: ["AAAA0001"] }, sources: ["abstract"] },
  });
  assert.equal(sourcesOnlyAbstract.results.length, 0);
  assert.equal(sourcesOnlyAbstract.contentSearch.coverage.targets.examined, 1);
});

test("coverage separates complete misses, partial, unindexed, read failures and held-out sources", async () => {
  setup();
  cacheErrors.set("D:\\synthetic\\att31.pdf.cache", Object.assign(new Error("EACCES: permission denied"), { name: "NotAllowedError", code: "EACCES" }));
  const all = await call({
    limit: 500,
    contentSearch: { groups: [["no-such-term-anywhere"]], scanLimit: 1000 },
  });
  const coverage = all.contentSearch.coverage;
  assert.equal(coverage.scanComplete, true);
  assert.equal(coverage.status, "partial");
  assert.equal(coverage.targets.noMatch, 7); // A,B,C,D,E,F,G within requested sources
  assert.equal(coverage.targets.undetermined, 4); // I partial, J unindexed, K read error, L page mismatch
  assert.equal(coverage.targets.matched, 0);
  assert.equal(coverage.targets.notScanned, 0);
  assert.ok(coverage.sources.partial >= 1, "iota partial cache");
  assert.ok(coverage.sources.unindexed >= 1, "kappa has no cache");
  assert.ok(coverage.sources.unknown >= 1, "page structure mismatch stays a distinct state");
  assert.ok(coverage.sources.read_error >= 1, "lambda cache read error");
  assert.deepEqual(
    all.contentSearch.undetermined.map((row) => row.key).sort(),
    ["IIII0009", "JJJJ0010", "KKKK0011", "LLLL0012"],
  );

  const empty = await call({ contentSearch: { groups: [["alpha"]], scope: { collections: [] } } });
  assert.equal(empty.contentSearch.coverage.complete, true);
  assert.equal(empty.contentSearch.coverage.status, "empty_scope");
});

test("pagination is a stable cursor walk with no duplicates or gaps", async () => {
  setup();
  const full = await call({ limit: 500, contentSearch: { groups: [["a"]], scanLimit: 1000 } });
  const fullKeys = full.results.map((row) => row.key);
  const fullMatched = full.contentSearch.totals.targetsMatched;

  const seen = [];
  let cursor = null;
  let calls = 0;
  do {
    const page = await call({
      limit: 2,
      contentSearch: {
        groups: [["a"]],
        scanLimit: 2,
        ...(cursor ? { cursor } : {}),
      },
    });
    seen.push(...page.results.map((row) => row.key));
    cursor = page.contentSearch.continuation?.cursor ?? null;
    calls++;
    assert.ok(calls < 20);
  } while (cursor);
  assert.deepEqual(seen, fullKeys);
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(seen.length, fullMatched);

  const emptyPage = await call({
    limit: 5,
    contentSearch: { groups: [["no-such-term-anywhere"]], scanLimit: 1 },
  });
  assert.equal(emptyPage.results.length, 0);
  assert.ok(emptyPage.contentSearch.continuation.cursor);
  assert.equal(emptyPage.contentSearch.coverage.scanComplete, false);

  const mismatch = await rawCall("search_library", {
    contentSearch: { groups: [["alpha"]], cursor: emptyPage.contentSearch.continuation.cursor },
  });
  assert.equal(mismatch.channel, "rpc");
  assert.match(mismatch.error.message, /cursor does not match this query/);

  await expectError({ contentSearch: { groups: [["alpha"]] }, offset: 5 }, /contentSearch does not support offset/);
});

test("contentSearch rejects incompatible parameters and unknown nested fields", async () => {
  setup();
  await expectError({ contentSearch: { groups: [["alpha"]] }, q: "alpha" }, /Cannot combine contentSearch with search parameter: q/);
  await expectError({ contentSearch: { groups: [["alpha"]] }, fulltext: "alpha" }, /fulltext/);
  await expectError({ contentSearch: { groups: [["alpha"]] }, itemType: "journalArticle" }, /itemType/);
  await expectError({ contentSearch: { groups: [["alpha"]] }, conditions: { field: "hasTags", operator: "is", value: true } }, /conditions/);
  await expectError({ contentSearch: { groups: [["alpha"]] }, savedSearchKey: "AAAA1111" }, /savedSearchKey/);
  await expectError({ contentSearch: { groups: [] } }, /groups must be a non-empty array/);
  await expectError({ contentSearch: { groups: [[""]] } }, /must not be empty/);
  await expectError({ contentSearch: { groups: [["alpha"]], withinGroup: "some" } }, /withinGroup/);
  await expectError({ contentSearch: { groups: [["alpha"]], sources: [] } }, /sources/);
  await expectError({ contentSearch: { groups: [["alpha"]], bogus: 1 } }, /does not accept parameter: bogus/);
  await expectError({ contentSearch: { groups: [["alpha"]], scope: { bogus: 1 } } }, /scope does not accept parameter: bogus/);
  await expectError({ contentSearch: { groups: [["alpha"]], scanLimit: 5000 } }, /scanLimit/);
});

test("legacy search_library, conditions and fulltext output are unchanged without contentSearch", async () => {
  setup();
  const legacy = await call({ fulltext: "alpha", fulltextMode: "both", limit: 10 });
  assert.ok(Array.isArray(legacy.results), JSON.stringify(legacy));
  assert.ok(legacy.results.some((row) => row.key === "AAAA0001"));
  assert.ok(legacy.results[0].fulltextMatch);
  assert.equal(Object.hasOwn(legacy, "contentSearch"), false);

  const conditions = await call({ conditions: { field: "hasTags", operator: "is", value: true }, limit: 10 });
  assert.ok(conditions.results.length >= 1);
  assert.equal(Object.hasOwn(conditions, "contentSearch"), false);

  const plain = await call({ limit: 5 });
  assert.ok(plain.results.length > 0);
  assert.equal(Object.hasOwn(plain, "contentSearch"), false);
});

test("scoped search never reads out-of-scope objects and never triggers side effects", async () => {
  setup();
  const scoped = await call({
    contentSearch: { groups: [["gamma"]], scope: { tags: ["TagA"] } },
  });
  assert.equal(scoped.results.length, 0);
  assert.equal(counters.readPaths.some((p) => p.includes("att23")), false, "no cache read for out-of-scope items");
  assert.equal(counters.byteReads, 0);
  assert.equal(counters.zipOpens, 0);
  assert.equal(counters.indexItems, 0);
  assert.equal(counters.pdfGetFullText, 0);
  assert.equal(counters.importFromFile, 0);
  assert.equal(counters.importFromURL, 0);
  assert.equal(counters.retrieveFromURL, 0);
  assert.equal(counters.httpRequest, 0);
  assert.equal(counters.dbWrites, 0);
  assert.equal(counters.unexpectedDbQuery, 0);

  const hit = await call({ contentSearch: { groups: [["alpha"]], scope: { tags: ["TagA"] } } });
  assert.equal(hit.results.length, 1);
  assert.equal(counters.indexItems, 0);
  assert.equal(counters.pdfGetFullText, 0);
  assert.equal(counters.httpRequest, 0);
  assert.equal(counters.dbWrites, 0);
});

/* ------------------------------------------------------------------ */
/* M02c-FIX regressions                                                */
/* ------------------------------------------------------------------ */

test("scope collection and reloaded target identities are verified before use", async () => {
  setup();
  collectionsByKey.set("COLL0001", collections.get(103));
  await expectError(
    { contentSearch: { groups: [["gamma"]], scope: { collections: ["COLL0001"] } } },
    /contentSearch scope collection identity mismatch/,
  );
  assert.equal(counters.cacheReads, 0);
  assert.equal(counters.byteReads, 0);

  setup();
  collections.get(103).id = 999;
  await expectError(
    { contentSearch: { groups: [["gamma"]], scope: { collectionIDs: [103] } } },
    /contentSearch scope collection identity mismatch/,
  );
  assert.equal(counters.cacheReads, 0);

  setup();
  collections.get(102).id = 998;
  await expectError(
    {
      contentSearch: {
        groups: [["only"]],
        scope: { collections: ["COLL0001"], includeSubcollections: true },
      },
    },
    /contentSearch scope collection identity mismatch/,
  );
  assert.equal(counters.cacheReads, 0);

  setup();
  const getItems = Zotero.Items.getAsync;
  Zotero.Items.getAsync = async (value) =>
    Array.isArray(value) && value.length === 1 && value[0] === 1
      ? [{ ...items.get(1), key: "DIFF0001" }]
      : getItems(value);
  try {
    await expectError(
      {
        contentSearch: {
          groups: [["alpha"]],
          scope: { itemKeys: ["AAAA0001"] },
          sources: ["abstract"],
        },
      },
      /Conflicting contentSearch item identity/,
    );
  } finally {
    Zotero.Items.getAsync = getItems;
  }
  assert.equal(counters.cacheReads, 0);
  assert.equal(counters.byteReads, 0);
});

test("duplicate or misattributed child sources are rejected before any body read", async () => {
  setup();
  items.get(1).attachments.push(22);
  items.get(22).parentItemID = 1;
  items.get(22).parentKey = "AAAA0001";
  items.get(22).key = items.get(21).key;
  await expectError(
    {
      contentSearch: {
        groups: [["alpha"]],
        scope: { itemKeys: ["AAAA0001"] },
        sources: ["attachments"],
      },
    },
    /Conflicting content source identity/,
  );
  assert.equal(counters.cacheReads, 0);
  assert.equal(counters.byteReads, 0);

  setup();
  items.get(41).key = items.get(21).key;
  await expectError(
    { contentSearch: { groups: [["alpha"]], scope: { itemKeys: ["AAAA0001"] } } },
    /Conflicting content source identity/,
  );
  assert.equal(counters.cacheReads, 0);

  setup();
  items.get(1).attachments.push(22);
  await expectError(
    {
      contentSearch: {
        groups: [["alpha"]],
        scope: { itemKeys: ["AAAA0001"] },
        sources: ["attachments"],
      },
    },
    /Invalid attachment relation/,
  );
  assert.equal(counters.cacheReads, 0);
  assert.equal(counters.byteReads, 0);

  setup();
  items.get(1).attachments.push(21);
  await expectError(
    {
      contentSearch: {
        groups: [["alpha"]],
        scope: { itemKeys: ["AAAA0001"] },
        sources: ["attachments"],
      },
    },
    /Invalid attachment relation/,
  );
  assert.equal(counters.cacheReads, 0);
});

test("unicode overlaps advance by code point and snippets stay valid", async () => {
  const scan = async (text, term, options = {}) => {
    setup();
    items.get(5).fields.abstractNote = text;
    const r = await call({
      contentSearch: {
        groups: [[term]],
        scope: { itemKeys: ["EEEE0005"] },
        sources: ["abstract"],
        ...options,
      },
    });
    const source = r.results[0].contentMatch.sources[0];
    for (const hit of source.hits) {
      assert.equal(hit.snippet, text.slice(hit.snippetStart, hit.snippetEnd));
      assert.ok(hit.snippet.isWellFormed(), JSON.stringify(hit));
      assert.equal(
        text.slice(hit.start, hit.end).toLowerCase(),
        term.toLowerCase(),
      );
    }
    return { report: r, source, hits: source.hits };
  };

  const left = await scan("😀ABC", "A");
  assert.deepEqual(left.hits.map((hit) => hit.start), [2]);
  assert.equal(left.hits[0].snippetStart, 0);
  assert.equal(left.source.truncated, false);

  const right = await scan("ABC😀", "C");
  assert.deepEqual(right.hits.map((hit) => hit.start), [2]);
  assert.equal(right.hits[0].snippetEnd, 5);

  const single = await scan("a😀b", "😀");
  assert.deepEqual(single.hits.map((hit) => hit.start), [1]);
  assert.equal(single.source.truncated, false);

  const repeated = await scan("a😀b😀", "😀");
  assert.deepEqual(repeated.hits.map((hit) => hit.start), [1, 4]);
  assert.equal(repeated.source.truncated, false);

  const overlapPair = await scan("😀😀😀", "😀😀");
  assert.deepEqual(overlapPair.hits.map((hit) => hit.start), [0, 2]);
  assert.equal(overlapPair.source.truncated, false);

  const ascii = await scan("aaaa", "aa");
  assert.deepEqual(ascii.hits.map((hit) => hit.start), [0, 1, 2]);
  assert.equal(ascii.source.truncated, false);

  const zero = await scan("a😀b", "😀", { contextChars: 0 });
  assert.equal(zero.hits[0].snippet, "😀");

  const cjk = await scan("中😀文检索", "文检索");
  assert.deepEqual(cjk.hits.map((hit) => hit.start), [3]);

  const combined = await scan("e\u0301X", "e\u0301");
  assert.deepEqual(combined.hits.map((hit) => hit.start), [0]);
  assert.equal(combined.hits[0].end, 2);

  const upper = await scan("Alpha", "ALPHA");
  assert.deepEqual(upper.hits.map((hit) => hit.start), [0]);
});

test("the same span keeps every group attribution without false truncation", async () => {
  setup();
  const r = await call({
    contentSearch: {
      groups: [["alpha"], ["ALPHA"]],
      scope: { itemKeys: ["AAAA0001"] },
      sources: ["abstract"],
    },
  });
  const contentMatch = r.results[0].contentMatch;
  const groups = contentMatch.sources.flatMap((source) =>
    source.hits.map((hit) => hit.group),
  );
  assert.deepEqual([...new Set(groups)].sort(), [0, 1]);
  assert.equal(contentMatch.truncated, false);
  assert.equal(r.contentSearch.totals.snippetsReturned, 2);
  assert.equal(r.contentSearch.totals.snippetsTotal, 2);
});

test("snippet totals count only returned hits of matched targets", async () => {
  setup();
  const twoTargets = await call({
    contentSearch: {
      groups: [["marker"], ["beta only"]],
      scope: { itemKeys: ["AAAA0001", "BBBB0002"] },
    },
  });
  assert.equal(twoTargets.results.length, 0);
  assert.equal(twoTargets.contentSearch.totals.targetsMatched, 0);
  assert.equal(twoTargets.contentSearch.totals.snippetsReturned, 0);
  assert.equal(twoTargets.contentSearch.totals.snippetsTotal, 0);

  setup();
  const twoOfThree = await call({
    contentSearch: {
      groups: [["alpha"], ["neverOccurs"]],
      scope: { itemKeys: ["AAAA0001"] },
      sources: ["abstract"],
    },
  });
  assert.equal(twoOfThree.results.length, 0);
  assert.equal(twoOfThree.contentSearch.totals.snippetsReturned, 0);
  assert.equal(twoOfThree.contentSearch.totals.snippetsTotal, 0);
});

test("multi-page totals accumulate returned snippets and keep per-page invariants", async () => {
  setup();
  for (const [id, key] of [
    [1, "AAAA0001"],
    [2, "BBBB0002"],
    [3, "CCCC0003"],
    [4, "DDDD0004"],
  ]) {
    void key;
    items.get(id).fields.abstractNote = "aa";
  }
  const scope = { itemKeys: ["AAAA0001", "BBBB0002", "CCCC0003", "DDDD0004"] };
  let cursor = null;
  let sum = 0;
  let pages = 0;
  do {
    const page = await call({
      contentSearch: {
        groups: [["aa"]],
        scope,
        sources: ["abstract"],
        scanLimit: 1,
        ...(cursor ? { cursor } : {}),
      },
    });
    const cs = page.contentSearch;
    assert.equal(
      cs.totals.targetsMatched +
        cs.totals.targetsNoMatch +
        cs.totals.targetsUndetermined,
      cs.coverage.targets.examined,
    );
    assert.equal(
      cs.coverage.targets.examined + cs.coverage.targets.notScanned,
      cs.coverage.targets.candidates,
    );
    const { total, ...states } = cs.coverage.sources;
    assert.equal(
      Object.values(states).reduce((left, right) => left + right, 0),
      total,
    );
    sum += cs.totals.snippetsReturned;
    assert.equal(cs.totals.snippetsTotal, sum);
    cursor = cs.continuation?.cursor ?? null;
    pages++;
  } while (cursor && pages < 10);
  assert.equal(pages, 4);
  assert.equal(sum, 4);
});

test("cursors detect candidate-set changes and inconsistent counts before reading", async () => {
  setup();
  const byTag = {
    groups: [["alpha"]],
    scope: { tags: ["TagA", "TagB"] },
    scanLimit: 1,
  };
  const first = await call({ contentSearch: byTag });
  const cursor = first.contentSearch.continuation.cursor;
  const baseline = counters.cacheReads;
  items.get(1).tags = [];
  await expectError({ contentSearch: { ...byTag, cursor } }, /candidate set/);
  assert.equal(counters.cacheReads, baseline);
  assert.equal(counters.byteReads, 0);

  setup();
  const replaced = await call({ contentSearch: byTag });
  const replacedCursor = replaced.contentSearch.continuation.cursor;
  const replacedBaseline = counters.cacheReads;
  items.get(1).tags = ["TagC"];
  items.get(3).tags = ["TagC", "TagB"];
  await expectError(
    { contentSearch: { ...byTag, cursor: replacedCursor } },
    /candidate set/,
  );
  assert.equal(counters.cacheReads, replacedBaseline);

  setup();
  const page = await call({ contentSearch: byTag });
  const pageBaseline = counters.cacheReads;
  const state = JSON.parse(
    decodeURIComponent(page.contentSearch.continuation.cursor.slice(3)),
  );
  state.agg[1] = 99;
  await expectError(
    {
      contentSearch: {
        ...byTag,
        cursor: "v1." + encodeURIComponent(JSON.stringify(state)),
      },
    },
    /Invalid contentSearch cursor/,
  );
  assert.equal(counters.cacheReads, pageBaseline);

  setup();
  const page2 = await call({ contentSearch: byTag });
  const state2 = JSON.parse(
    decodeURIComponent(page2.contentSearch.continuation.cursor.slice(3)),
  );
  state2.after = 999;
  await expectError(
    {
      contentSearch: {
        ...byTag,
        cursor: "v1." + encodeURIComponent(JSON.stringify(state2)),
      },
    },
    /Invalid contentSearch cursor/,
  );

  setup();
  const page3 = await call({ contentSearch: byTag });
  const state3 = JSON.parse(
    decodeURIComponent(page3.contentSearch.continuation.cursor.slice(3)),
  );
  state3.agg[7][0] += 1;
  await expectError(
    {
      contentSearch: {
        ...byTag,
        cursor: "v1." + encodeURIComponent(JSON.stringify(state3)),
      },
    },
    /Invalid contentSearch cursor/,
  );

  setup();
  const stable = await call({ contentSearch: byTag });
  const next = await call({
    contentSearch: { ...byTag, scanLimit: 2, cursor: stable.contentSearch.continuation.cursor },
  });
  assert.equal(next.contentSearch.scan.complete, true);
  assert.equal(next.contentSearch.coverage.targets.examined, 2);
});

test("blank PDF caches with native pages stay undetermined", async () => {
  setup();
  addCache("D:\\synthetic\\att21.pdf.cache", "   ");
  const r = await call({
    contentSearch: {
      groups: [["never"]],
      scope: { itemKeys: ["AAAA0001"] },
      sources: ["attachments"],
    },
  });
  assert.equal(r.results.length, 0);
  assert.equal(r.contentSearch.totals.targetsNoMatch, 0);
  assert.equal(r.contentSearch.totals.targetsUndetermined, 1);
  assert.equal(r.contentSearch.coverage.status, "partial");
  assert.equal(r.contentSearch.coverage.complete, false);
  assert.ok(
    r.contentSearch.undetermined[0].reasons.includes(
      "attachment:pdf_empty_cache_unverified",
    ),
  );
  assert.equal(r.contentSearch.totals.snippetsTotal, 0);
});

test("snippet limits apply per source and per target with many sources", async () => {
  setup();
  items.get(5).fields.abstractNote = "cap";
  for (let index = 0; index < 12; index++) {
    const id = 51 + index;
    const key = "ATT000" + id;
    makeItem({
      id,
      key,
      itemType: "attachment",
      contentType: "application/pdf",
      filename: key + ".pdf",
      filePath: "D:\\synthetic\\" + key + ".pdf",
      stored: true,
    });
    items.get(id).parentItemID = 5;
    items.get(id).parentKey = "EEEE0005";
    items.get(5).attachments.push(id);
    addCache("D:\\synthetic\\" + key + ".pdf.cache", "cap cap cap");
    pdfIndex.set(id, { indexedPages: 1, totalPages: 1 });
  }
  const r = await call({
    contentSearch: {
      groups: [["cap"]],
      scope: { itemKeys: ["EEEE0005"] },
      sources: ["attachments"],
      snippetsPerSource: 3,
      snippetsPerTarget: 5,
    },
  });
  const contentMatch = r.results[0].contentMatch;
  const hits = contentMatch.sources.flatMap((source) => source.hits);
  assert.equal(hits.length, 5);
  assert.equal(contentMatch.truncated, true);
  assert.equal(r.contentSearch.totals.snippetsReturned, 5);
  assert.equal(r.contentSearch.totals.snippetsTotal, 5);
});
