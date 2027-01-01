// M03d synthetic tests for protected bidirectional Related management.
// All objects are in-memory fakes; no real library or database is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const REL_PRED = "dc:relation";
const logs = { ztoolkit: [] };
globalThis.ztoolkit = {
  log: (...args) => logs.ztoolkit.push(args.map(String).join(" ")),
  logError: (...args) => logs.ztoolkit.push(args.map(String).join(" ")),
  debug: () => {},
};

const TYPE_NAMES = { 11: "conferencePaper", 21: "journalArticle", 3: "attachment", 27: "note" };
const FIELD_NAMES = { 1: "title", 2: "abstractNote", 6: "date", 37: "publicationTitle", 56: "proceedingsTitle", 13: "url" };
const FIELD_IDS = Object.fromEntries(Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]));
const TYPE_FIELDS = { 11: [1, 2, 56, 6, 13], 21: [1, 2, 37, 6, 13], 3: [1], 27: [] };
const LIBRARIES = {
  1: { libraryID: 1, name: "My Library", libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, name: "Other Library", libraryType: "group", editable: true, filesEditable: true },
  3: { libraryID: 3, name: "Unknown", libraryType: "group", editable: undefined, filesEditable: undefined },
  4: { libraryID: 4, name: "Read Only", libraryType: "group", editable: false, filesEditable: false },
};
const clone = (v) => JSON.parse(JSON.stringify(v));

const prefs = new Map();
const items = new Map();
const itemsById = new Map();
const objectCache = new Map();
const dbRows = new Map();
let nextId = 100;
let nextKey = 1;
let clock = 1_700_000_000_000;
let nextDateModifiedValue = "2026-01-01 00:00:00";
let freezeDateModified = null;
let txConfig = { rollbackFails: false, count: 0 };
let txDepth = 0;
let lookups = [];
let txHookLog = [];
let globalReadHooks = {};

function nextDateModified() {
  if (freezeDateModified) return freezeDateModified;
  nextDateModifiedValue = nextDateModifiedValue.replace(/(\d+)$/, (n) => String(Number(n) + 1).padStart(2, "0")).slice(0, 19);
  const d = new Date("2026-01-01T00:00:00Z");
  const total = Date.parse(nextDateModifiedValue.replace(" ", "T") + "Z");
  const t = new Date(total + 1000);
  return t.toISOString().slice(0, 19).replace("T", " ");
}

function person(role, firstName, lastName) {
  return { creatorTypeID: role, firstName, lastName, fieldMode: 0 };
}
function org(role, name) {
  return { creatorTypeID: role, firstName: "", lastName: name, fieldMode: 1 };
}

function itemURI(item) {
  return "http://zotero.org/users/local/L" + item.libraryID + "/items/" + item.key;
}
function parseItemURI(uri) {
  const m = /^http:\/\/zotero\.org\/users\/local\/L(\d+)\/items\/([A-Za-z0-9]+)$/.exec(String(uri));
  if (!m) return { libraryID: false, key: false };
  return { libraryID: Number(m[1]), key: m[2] };
}

function registerObject(obj) {
  if (obj && typeof obj === "object" && obj.id) objectCache.set(obj.id, obj);
}

function rowOf(item) {
  const relations = {};
  for (const [predicate, uris] of Object.entries(item._relations || {})) {
    relations[predicate] = [...uris];
  }
  return clone({
    itemID: item.id,
    libraryID: item.libraryID,
    key: item.key,
    itemTypeID: item.itemTypeID,
    version: item.version,
    dateModified: item.dateModified,
    deleted: item.deleted,
    fields: item._fields,
    creators: item._creators,
    tags: item._tags || [],
    collections: item._collections || [],
    notes: item._notes || [],
    attachments: item._attachments || [],
    relations,
    parentID: item.parentID === undefined ? false : item.parentID,
  });
}

function createItem(options = {}) {
  const hooks = options.hooks || {};
  const item = {
    id: options.id ?? nextId++,
    key: options.key || "REL" + String(nextKey++).padStart(5, "0"),
    libraryID: options.libraryID ?? 1,
    itemTypeID: options.itemTypeID ?? 21,
    version: options.version ?? 5,
    dateModified: options.dateModified ?? "2026-01-01 00:00:00",
    deleted: options.deleted ?? false,
    parentID: options.parentID === undefined ? false : options.parentID,
    _fields: clone(options.fields || {}),
    _creators: clone(options.creators || []),
    _tags: clone(options.tags || []),
    _collections: clone(options.collections || []),
    _notes: clone(options.notes || []),
    _attachments: clone(options.attachments || []),
    _relations: clone(options.relations || {}),
    _dirty: options.dirty === true,
    _hooks: hooks,
    _isDetached: options.isDetached === true,
    _isClone: options.isClone === true,
    _sourceRef: options.sourceRef || null,
    _saveCalls: 0,
    _addRelatedCalls: 0,
    _removeRelatedCalls: 0,
    _addRelationCalls: 0,
    _removeRelationCalls: 0,
    _setFieldCalls: 0,
    _reloadCalls: 0,
    isRegularItem() {
      return item.itemTypeID !== 3 && item.itemTypeID !== 27;
    },
    isAttachment: () => item.itemTypeID === 3,
    isNote: () => item.itemTypeID === 27,
    hasChanged: () => item._dirty === true,
    getField(name) {
      if (name === "key") return item.key;
      if (name === "itemType") return TYPE_NAMES[item.itemTypeID] || "";
      const fieldID = FIELD_IDS[name];
      if (!fieldID) return "";
      if (!(TYPE_FIELDS[item.itemTypeID] || []).includes(fieldID)) return "";
      const value = item._fields[name];
      return typeof value === "string" ? value : "";
    },
    getCreators: () => clone(item._creators),
    getTags: () => clone(item._tags),
    getCollections: () => clone(item._collections),
    getNotes: () => clone(item._notes),
    getAttachments: () => clone(item._attachments),
    getUsedFields(asNames) {
      const out = [];
      for (const [name, value] of Object.entries(item._fields)) {
        if (value === null || value === undefined || value === false || value === "") continue;
        const id = FIELD_IDS[name];
        if (!id || !(TYPE_FIELDS[item.itemTypeID] || []).includes(id)) continue;
        out.push(asNames ? name : id);
      }
      return out;
    },
    getRelations() {
      const out = {};
      for (const [predicate, uris] of Object.entries(item._relations || {})) {
        out[predicate] = [...uris];
      }
      return out;
    },
    getRelationsByPredicate(predicate) {
      return [...(item._relations[predicate] || [])];
    },
    hasRelation(predicate, object) {
      return (item._relations[predicate] || []).includes(object);
    },
    addRelation(predicate, object) {
      item._addRelationCalls += 1;
      const list = item._relations[predicate] || [];
      if (list.includes(object)) return false;
      item._relations[predicate] = [...list, object];
      item._dirty = true;
      return true;
    },
    removeRelation(predicate, object) {
      item._removeRelationCalls += 1;
      const list = item._relations[predicate] || [];
      if (!list.includes(object)) return false;
      item._relations[predicate] = list.filter((uri) => uri !== object);
      if (!item._relations[predicate].length) delete item._relations[predicate];
      item._dirty = true;
      return true;
    },
    addRelatedItem(other) {
      item._addRelatedCalls += 1;
      if (item._sourceRef) item._sourceRef._addRelatedCalls += 1;
      if (item._isDetached && typeof hooks.onAddRelated === "function") {
        const result = hooks.onAddRelated(item, other, () => baseAddRelated(item, other));
        if (result !== undefined) return result;
      }
      return baseAddRelated(item, other);
    },
    async removeRelatedItem(other) {
      item._removeRelatedCalls += 1;
      if (item._sourceRef) item._sourceRef._removeRelatedCalls += 1;
      if (item._isDetached && typeof hooks.onRemoveRelated === "function") {
        const result = await hooks.onRemoveRelated(item, other, () => baseRemoveRelated(item, other));
        if (result !== undefined) return result;
      }
      return baseRemoveRelated(item, other);
    },
    setField(name, raw) {
      item._setFieldCalls += 1;
      const fieldID = FIELD_IDS[name];
      if (!fieldID) throw new Error("invalid field name");
      if (!(TYPE_FIELDS[item.itemTypeID] || []).includes(fieldID)) throw new Error("invalid field for type");
      if (typeof hooks.onSetField === "function") {
        const result = hooks.onSetField(item, name, raw);
        if (result !== undefined) return result;
      }
      const value = raw === null || raw === undefined || raw === false ? "" : String(raw);
      if (value === "") {
        if (!Object.prototype.hasOwnProperty.call(item._fields, name)) return false;
        delete item._fields[name];
        item._dirty = true;
        return true;
      }
      if (item._fields[name] === value) return false;
      item._fields[name] = value;
      item._dirty = true;
      return true;
    },
    async save() {
      item._saveCalls += 1;
      if (item._sourceRef) item._sourceRef._saveCalls += 1;
      if (item._isDetached && typeof hooks.onWorkSave === "function") {
        const result = await hooks.onWorkSave(item, () => saveImpl(item));
        if (result !== undefined) return result;
      }
      if (item._isDetached && hooks.workSaveThrows) throw new Error("synthetic save failure");
      if (item._isDetached && hooks.workSaveReturnsFalse) return false;
      return saveImpl(item);
    },
    async reload() {
      item._reloadCalls += 1;
      if (hooks.reloadFails) throw new Error("synthetic reload failure");
      const row = dbRows.get(item.id);
      if (!row) throw new Error("row missing");
      applyRow(item, row);
      item._dirty = false;
    },
    async loadAllData() {
      if (typeof hooks.onLoadAllData === "function") await hooks.onLoadAllData(item);
    },
  };
  return item;
}

function baseAddRelated(item, other) {
  if (!other || typeof other !== "object") throw new Error("'item' must be a Zotero.Item");
  if (other === item) return false;
  if (other.libraryID !== item.libraryID) throw new Error("Cannot relate item to an item in a different library");
  return item.addRelation(REL_PRED, itemURI(other));
}
async function baseRemoveRelated(item, other) {
  if (!other || typeof other !== "object") throw new Error("'item' must be a Zotero.Item");
  return item.removeRelation(REL_PRED, itemURI(other));
}

function applyRow(item, row) {
  item.libraryID = row.libraryID;
  item.key = row.key;
  item.itemTypeID = row.itemTypeID;
  item.version = row.version;
  item.dateModified = row.dateModified;
  item.deleted = row.deleted === true;
  item._fields = clone(row.fields);
  item._creators = clone(row.creators);
  item._tags = clone(row.tags || []);
  item._collections = clone(row.collections || []);
  item._notes = clone(row.notes || []);
  item._attachments = clone(row.attachments || []);
  item._relations = clone(row.relations || {});
  item.parentID = row.parentID === undefined ? false : row.parentID;
}

function saveImpl(obj) {
  const row = rowOf(obj);
  row.version = (obj.version || 0) + 1;
  row.dateModified = nextDateModified();
  dbRows.set(obj.id, clone(row));
  obj.version = row.version;
  obj.dateModified = row.dateModified;
  obj._dirty = false;
  return true;
}

function makeDetachedWork(source, id, opts = {}) {
  const row = clone(dbRows.get(id));
  if (!row) return null;
  if (globalReadHooks.workFactory) {
    const custom = globalReadHooks.workFactory(source, row, id);
    if (custom !== undefined) return custom;
  }
  const work = createItem({
    id: row.itemID,
    key: row.key,
    libraryID: row.libraryID,
    itemTypeID: row.itemTypeID,
    version: row.version,
    dateModified: row.dateModified,
    deleted: row.deleted,
    parentID: row.parentID,
    fields: row.fields,
    creators: row.creators,
    tags: row.tags,
    collections: row.collections,
    notes: row.notes,
    attachments: row.attachments,
    relations: row.relations,
    hooks: source._hooks,
    isDetached: true,
    dirty: false,
    sourceRef: source,
  });
  return work;
}

function snapshotDb() {
  return new Map([...dbRows.entries()].map(([id, row]) => [id, clone(row)]));
}
function restoreDb(snapshot) {
  dbRows.clear();
  for (const [id, row] of snapshot) dbRows.set(id, clone(row));
}

function register(options = {}) {
  const item = createItem(options);
  items.set(item.libraryID + ":" + item.key, item);
  itemsById.set(item.id, item);
  registerObject(item);
  dbRows.set(item.id, rowOf(item));
  return item;
}

function resetWorld() {
  prefs.clear();
  items.clear();
  itemsById.clear();
  objectCache.clear();
  dbRows.clear();
  nextId = 100;
  nextKey = 1;
  clock = 1_700_000_000_000;
  nextDateModifiedValue = "2026-01-01 00:00:00";
  freezeDateModified = null;
  txConfig = { rollbackFails: false, count: 0 };
  txDepth = 0;
  lookups = [];
  txHookLog = [];
  globalReadHooks = {};
  for (const [id, lib] of Object.entries(LIBRARIES)) {
    lib.editable = id === "3" ? undefined : id !== "4";
    lib.filesEditable = id === "3" ? undefined : id !== "4";
  }
  setWriteEnabled(true);
  server = newServer();
}

function setWriteEnabled(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}

globalThis.Zotero = {
  Libraries: {
    userLibraryID: 1,
    get: (id) => LIBRARIES[id] || false,
  },
  Prefs: { get: (key) => prefs.get(key) },
  ItemTypes: {
    getName: (id) => TYPE_NAMES[id] || "",
    getID: (name) => {
      const e = Object.entries(TYPE_NAMES).find(([, n]) => n === name);
      return e ? Number(e[0]) : false;
    },
  },
  ItemFields: {
    getID: (name) => FIELD_IDS[name] || false,
    getName: (id) => FIELD_NAMES[id] || false,
    getItemTypeFields: (id) => [...(TYPE_FIELDS[id] || [])],
  },
  CreatorTypes: {
    getName: (id) => (id === 8 ? "author" : "unknown"),
    getID: (name) => (name === "author" ? 8 : false),
  },
  Relations: {
    relatedItemPredicate: REL_PRED,
    async getByPredicateAndObject() { return []; },
  },
  URI: {
    getItemURI: (item) => itemURI(item),
    getURIItemLibraryKey: (uri) => parseItemURI(uri),
  },
  Utilities: {
    Internal: { hyphenateISBN: (v) => String(v) },
  },
  Items: {
    getByLibraryAndKeyAsync: async (libraryID, key) => {
      lookups.push([libraryID, key]);
      if (globalReadHooks.byKey) {
        const custom = globalReadHooks.byKey(libraryID, key);
        if (custom !== undefined) return custom;
      }
      const original = items.get(libraryID + ":" + key);
      if (!original) return false;
      return objectCache.get(original.id) || original;
    },
    getAsync: async (id, options) => {
      if (options && options.noCache) {
        const source = itemsById.get(id);
        if (!source) return null;
        source._noCacheCalls = (source._noCacheCalls || 0) + 1;
        const hooks = source._hooks || {};
        if (typeof hooks.onNoCache === "function") {
          const action = await hooks.onNoCache(source, source._noCacheCalls, id);
          if (action === "fail") return null;
          if (action && typeof action === "object" && action.work) return action.work;
        }
        if (globalReadHooks.onNoCache) {
          const action = await globalReadHooks.onNoCache(source, source._noCacheCalls, id);
          if (action === "fail") return null;
        }
        return makeDetachedWork(source, id);
      }
      return objectCache.get(id) || itemsById.get(id) || false;
    },
    get: (idOrIds) => {
      if (Array.isArray(idOrIds)) {
        return idOrIds.map((id) => objectCache.get(id) || itemsById.get(id)).filter(Boolean);
      }
      return objectCache.get(idOrIds) || itemsById.get(idOrIds) || false;
    },
    unload: (id) => objectCache.delete(id),
    registerObject,
  },
  DB: {
    executeTransaction: async (fn) => {
      txConfig.count += 1;
      const snapshot = snapshotDb();
      txDepth += 1;
      try {
        const result = await fn();
        txDepth -= 1;
        return result;
      } catch (error) {
        txDepth -= 1;
        if (txConfig.rollbackFails) {
          const err = new Error("synthetic rollback failure");
          err.rollbackFailed = true;
          throw err;
        }
        restoreDb(snapshot);
        throw error;
      }
    },
  },
};

const { outputFiles } = await build({
  stdin: {
    contents: 'export { StreamableMCPServer } from "./streamableMCPServer";\n',
    resolveDir: fileURLToPath(new URL("../src/modules/", import.meta.url)),
  },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { StreamableMCPServer } = mod;

let server = newServer();
function newServer() {
  return new StreamableMCPServer({ relatedWrite: { now: () => clock } });
}

async function call(name, args, instance = server) {
  const response = await instance.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}

function setInitialRelation(a, b, aToB, bToA, extraA = {}, extraB = {}) {
  a._relations = { ...extraA };
  b._relations = { ...extraB };
  if (aToB) a._relations[REL_PRED] = [...(a._relations[REL_PRED] || []), itemURI(b)];
  if (bToA) b._relations[REL_PRED] = [...(b._relations[REL_PRED] || []), itemURI(a)];
  if (!a._relations[REL_PRED]) delete a._relations[REL_PRED];
  if (!b._relations[REL_PRED]) delete b._relations[REL_PRED];
  dbRows.set(a.id, rowOf(a));
  dbRows.set(b.id, rowOf(b));
}

function makePair(state = "00", opts = {}) {
  const a = register({
    key: "SRC" + String(nextKey).padStart(5, "0"),
    itemTypeID: opts.aType ?? 21,
    libraryID: opts.libraryID ?? 1,
    deleted: opts.aDeleted ?? false,
    fields: { title: "Synthetic Source", date: "2024", publicationTitle: "Synthetic Journal", url: "https://example.invalid/a" },
    creators: [person(8, "Synthetic", "Author"), org(8, "Synthetic Consortium")],
    tags: [{ tag: "synthetic", type: 0 }],
    collections: [7, 3],
    hooks: opts.aHooks || {},
  });
  nextKey += 1;
  const b = register({
    key: "REL" + String(nextKey).padStart(5, "0"),
    itemTypeID: opts.bType ?? 21,
    libraryID: opts.libraryID ?? 1,
    deleted: opts.bDeleted ?? false,
    fields: { title: "Synthetic Related", date: "2025", publicationTitle: "Other Journal", url: "https://example.invalid/b" },
    creators: [person(8, "Synthetic", "Related")],
    tags: [{ tag: "related-test", type: 0 }],
    collections: [9],
    hooks: opts.bHooks || {},
  });
  nextKey += 1;
  const c = register({
    key: "THR" + String(nextKey).padStart(5, "0"),
    itemTypeID: 21,
    fields: { title: "Synthetic Third" },
    hooks: {},
  });
  nextKey += 1;
  const aToB = state === "10" || state === "11";
  const bToA = state === "01" || state === "11";
  const extraA = opts.thirdParty === false ? {} : {
    "dc:replaces": ["http://example.invalid/other-target"],
    [REL_PRED]: [itemURI(c)],
  };
  const extraB = opts.thirdParty === false ? {} : { "dc:isReplacedBy": ["http://example.invalid/reverse-target"] };
  setInitialRelation(a, b, aToB, bToA, extraA, extraB);
  return { a, b, c };
}

function dbRowRelations(item) {
  return clone(dbRows.get(item.id).relations || {});
}
function hasDir(rowRelations, itemLibId, otherKey, predicate = REL_PRED) {
  const uri = "http://zotero.org/users/local/L" + itemLibId + "/items/" + otherKey;
  return (rowRelations[predicate] || []).includes(uri);
}
function totalSaveCalls(a, b) {
  return a._saveCalls + b._saveCalls;
}

async function previewApproval(a, b, action, extra = {}) {
  const prev = await call("get_item_details", {
    itemKey: a.key,
    libraryID: a.libraryID,
    relatedPreview: { action, relatedItemKey: b.key },
    issueRelatedApproval: true,
    ...extra,
  });
  assert.equal(prev.channel, "ok", JSON.stringify(prev));
  assert.ok(prev.data.relatedPreview, "preview present");
  assert.ok(prev.data.relatedWriteApproval, "approval present: " + JSON.stringify(prev.data.relatedPreview));
  return { data: prev.data };
}

function approvalArgs(a, approval) {
  return { itemKey: a.key, libraryID: a.libraryID, relatedWrite: { action: "execute", approvalToken: approval.approvalToken } };
}

// ---------------------------------------------------------------------------
test("01 preview detects 00/01/10/11 directions, changes and no-ops read-only", async () => {
  requireServerReset();
  for (const state of ["00", "01", "10", "11"]) {
    resetWorld();
    const { a, b } = makePair(state);
    for (const action of ["establish", "remove"]) {
      const beforeRows = snapshotDb();
      const res = await call("get_item_details", {
        itemKey: a.key,
        libraryID: 1,
        relatedPreview: { action, relatedItemKey: b.key },
      });
      assert.equal(res.channel, "ok", JSON.stringify(res));
      const p = res.data.relatedPreview;
      assert.equal(p.version, 1);
      assert.equal(p.readOnly, true);
      assert.equal(p.executed, false);
      assert.equal(p.action, action);
      assert.equal(p.targets.source.itemKey, a.key);
      assert.equal(p.targets.related.itemKey, b.key);
      const expectAtoB = state === "10" || state === "11";
      const expectBtoA = state === "01" || state === "11";
      assert.equal(p.state.aToB, expectAtoB);
      assert.equal(p.state.bToA, expectBtoA);
      const expectClass = state === "11" ? "bidirectional" : state === "10" ? "a_to_b" : state === "01" ? "b_to_a" : "none";
      assert.equal(p.state.classification, expectClass);
      assert.equal(p.state.unidirectional, state === "10" || state === "01");
      const changeA = action === "establish" ? !expectAtoB : expectAtoB;
      const changeB = action === "establish" ? !expectBtoA : expectBtoA;
      assert.equal(p.changes.aToB.changed, changeA, state + " " + action + " A");
      assert.equal(p.changes.bToA.changed, changeB, state + " " + action + " B");
      assert.equal(p.changes.aToB.operation, changeA ? (action === "establish" ? "add" : "remove") : "no_op");
      assert.equal(p.changes.bToA.operation, changeB ? (action === "establish" ? "add" : "remove") : "no_op");
      assert.equal(p.summary.endsChanged, Number(changeA) + Number(changeB));
      assert.equal(p.executable, true);
      assert.equal(p.status, Number(changeA) + Number(changeB) === 0 ? "no_changes" : "planned");
      assert.equal(JSON.stringify(dbRows), JSON.stringify(beforeRows));
      assert.equal(a._saveCalls + b._saveCalls, 0);
      assert.equal(a.version, 5);
      assert.equal(a.dateModified, "2026-01-01 00:00:00");
      assert.equal(b.version, 5);
      assert.equal(b.dateModified, "2026-01-01 00:00:00");
      assert.equal(a._addRelatedCalls + b._addRelatedCalls + a._removeRelatedCalls + b._removeRelatedCalls, 0);
      assert.equal(a._reloadCalls + b._reloadCalls, 0);
    }
  }
});

test("02 preview rejects structural, locator, identity, self, deleted, non-regular and wrong-library cases", async () => {
  requireServerReset();
  resetWorld();
  const { a, b, c } = makePair("00");
  const note = register({ key: "NOTE0001", itemTypeID: 27, fields: {} });
  const deleted = register({ key: "DEL00001", itemTypeID: 21, deleted: true, fields: { title: "Trash" }, hooks: {} });
  const otherLib = register({ key: "OTHERLIB", itemTypeID: 21, libraryID: 2, fields: { title: "Other" }, hooks: {} });
  const snapshot = snapshotDb();

  const cases = [
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish" } }, "missing related target"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "both", relatedItemKey: b.key } }, "invalid action"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key, extra: 1 } }, "unknown property"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: a.key } }, "self key"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemID: a.id } }, "self id"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: a.key, relatedItemID: a.id } }, "self mixed"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key, relatedItemID: c.id } }, "key id mismatch"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemID: 0 } }, "zero id"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemID: -1 } }, "negative id"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemID: 1.5 } }, "float id"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemID: "1" } }, "string id"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: "ZZZZ9999" } }, "missing key"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: "OTHERLIB" } }, "key in other library"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemID: otherLib.id } }, "id in other library"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: note.key } }, "non regular"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: deleted.key } }, "deleted target"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key }, issueRelatedApproval: "yes" }, "non boolean approval"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key }, issueRelatedApproval: true, metadataPreview: { fields: { title: "x" } } }, "mixed metadata preview"],
    [{ itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key }, typeChangePreview: { targetItemType: "book" } }, "mixed type preview"],
    [{ itemKey: a.key, libraryID: 1, issueRelatedApproval: true }, "approval without preview"],
    [{ itemKey: a.key, libraryID: 999, relatedPreview: { action: "establish", relatedItemKey: b.key } }, "unknown library"],
    [{ itemKey: a.key, itemID: b.id, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key } }, "conflicting top locator"],
  ];
  for (const [args, label] of cases) {
    const res = await call("get_item_details", args);
    assert.equal(res.channel, "rpc", label + " should be rpc error but got " + JSON.stringify(res));
    assert.ok(res.error && typeof res.error.message === "string" && res.error.message.length > 0, label);
  }
  assert.equal(JSON.stringify(dbRows), JSON.stringify(snapshot));
  assert.equal(a._saveCalls + b._saveCalls + c._saveCalls, 0);
});

test("03 protected write rejects mixing, misspelling, invalid actions and respects write gate before lookup", async () => {
  requireServerReset();
  resetWorld();
  const { a, b } = makePair("00");
  const { data: prev } = await previewApproval(a, b, "establish");
  const token = prev.relatedWriteApproval.approvalToken;
  const snapshot = snapshotDb();
  lookups = [];

  const beforeLookupRejects = [
    [{ itemKey: a.key, libraryID: 1, fields: { title: "x" }, relatedWrite: { action: "execute", approvalToken: token } }, "fields mixing"],
    [{ itemKey: a.key, libraryID: 1, creators: [{ creatorType: "author", lastName: "X" }], relatedWrite: { action: "execute", approvalToken: token } }, "creators mixing"],
    [{ itemKey: a.key, libraryID: 1, metadataWrite: { action: "execute", approvalToken: token }, relatedWrite: { action: "execute", approvalToken: token } }, "metadataWrite mixing"],
    [{ itemKey: a.key, libraryID: 1, typeChangeWrite: { action: "execute", approvalToken: token }, relatedWrite: { action: "execute", approvalToken: token } }, "typeChangeWrite mixing"],
    [{ itemKey: a.key, libraryID: 1, relatedWriting: { action: "execute", approvalToken: token } }, "misspelled envelope"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: {} }, "missing action"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: { action: "create", approvalToken: token } }, "invalid action"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: { action: "execute" } }, "missing token"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: { action: "execute", approvalToken: token, operationId: "x" } }, "mixed credential fields"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoExecute", approvalToken: token } }, "wrong action field"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: { action: "execute", approvalToken: token, extra: 1 } }, "unknown relatedWrite property"],
    [{ itemKey: a.key, libraryID: 1, relatedWrite: "execute" }, "non object"],
  ];
  for (const [args, label] of beforeLookupRejects) {
    const res = await call("write_metadata", args);
    if (res.channel === "rpc") {
      assert.match(res.error.message, /unsupported properties/, label + " rpc shape");
    } else {
      assert.equal(res.channel, "ok", label + " should return stable write error: " + JSON.stringify(res));
      assert.equal(res.data.success, false, label);
      assert.ok(res.data.error && res.data.error.code, label + " code");
    }
  }
  assert.deepEqual(lookups, [], "all envelope errors must occur before lookup");
  assert.equal(JSON.stringify(dbRows), JSON.stringify(snapshot));
  assert.equal(totalSaveCalls(a, b), 0);

  // Write gate disabled: tool hidden and call rejected before any lookup.
  setWriteEnabled(false);
  lookups = [];
  const toolsList = await server.processRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const names = toolsList.result.tools.map((t) => t.name);
  assert.equal(names.includes("write_metadata"), false);
  const disabled = await call("write_metadata", approvalArgs(a, prev.relatedWriteApproval));
  assert.equal(disabled.channel, "rpc");
  assert.match(disabled.error.message, /Write operations are currently disabled/);
  assert.deepEqual(lookups, []);
  assert.equal(JSON.stringify(dbRows), JSON.stringify(snapshot));

  // Preview remains read-only when writes are disabled, with warning and no approval.
  const previewOnly = await call("get_item_details", {
    itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key },
  });
  assert.equal(previewOnly.channel, "ok");
  assert.equal(previewOnly.data.relatedPreview.readOnly, true);
  assert.equal(previewOnly.data.relatedPreview.executed, false);
  assert.equal(previewOnly.data.relatedPreview.permissions.managerWriteEnabled, false);
  assert.ok(previewOnly.data.relatedPreview.warnings.includes("write_gate_disabled"));
  const approveDisabled = await call("get_item_details", {
    itemKey: a.key, libraryID: 1, relatedPreview: { action: "establish", relatedItemKey: b.key }, issueRelatedApproval: true,
  });
  assert.equal(approveDisabled.channel, "rpc");
  setWriteEnabled(true);
});

test("04 permission unknown/read-only previews warn and refuse approval or execution", async () => {
  requireServerReset();
  for (const libID of [3, 4]) {
    resetWorld();
    const { a, b } = makePair("00", { libraryID: libID });
    const res = await call("get_item_details", {
      itemKey: a.key, libraryID: libID, relatedPreview: { action: "establish", relatedItemKey: b.key },
    });
    assert.equal(res.channel, "ok");
    const p = res.data.relatedPreview;
    assert.equal(p.executable, false);
    assert.ok(p.warnings.includes(libID === 3 ? "library_permission_unknown" : "library_not_editable"));
    const approval = await call("get_item_details", {
      itemKey: a.key, libraryID: libID, relatedPreview: { action: "establish", relatedItemKey: b.key }, issueRelatedApproval: true,
    });
    assert.equal(approval.channel, "rpc");
    assert.equal(a._saveCalls + b._saveCalls, 0);
  }
  // Permission change after approval but before execution rejects and rolls back nothing.
  resetWorld();
  const { a, b } = makePair("00");
  const { data } = await previewApproval(a, b, "establish");
  LIBRARIES[1].editable = false;
  const exec = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
  assert.equal(exec.channel, "ok");
  assert.equal(exec.data.success, false);
  assert.equal(exec.data.executed, false);
  assert.equal(a._saveCalls + b._saveCalls, 0);
  assert.equal(hasDir(dbRowRelations(a), 1, b.key), false);
  assert.equal(hasDir(dbRowRelations(b), 1, a.key), false);
});

test("05 establish 00 writes both ends atomically, preserves unrelated data, refreshes cache, undoes exactly", async () => {
  requireServerReset();
  resetWorld();
  const { a, b, c } = makePair("00", { thirdParty: true });
  const beforeFieldsA = clone(a._fields);
  const beforeFieldsB = clone(b._fields);
  const beforeCreatorsA = clone(a._creators);
  const beforeTagsA = clone(a._tags);
  const beforeCollectionsA = clone(a._collections);
  const thirdA = clone(a._relations["dc:replaces"]);
  const thirdRelC = clone(a._relations[REL_PRED]);

  const { data: previewData } = await previewApproval(a, b, "establish");
  const p = previewData.relatedPreview;
  assert.equal(p.state.classification, "none");
  assert.equal(p.summary.endsChanged, 2);
  assert.equal(p.executable, true);
  const approval = previewData.relatedWriteApproval;
  assert.equal(approval.requiresConfirmation, true);
  assert.equal(approval.sessionBound, true);
  assert.ok(approval.approvalToken && approval.expiresAt);

  const exec = await call("write_metadata", approvalArgs(a, approval));
  assert.equal(exec.channel, "ok", JSON.stringify(exec));
  assert.equal(exec.data.success, true, JSON.stringify(exec.data));
  assert.equal(exec.data.status, "applied");
  assert.equal(exec.data.executed, true);
  assert.equal(exec.data.readBackVerified, true);
  assert.equal(exec.data.data.endsChanged, 2);
  assert.equal(exec.data.data.stateAfter.classification, "bidirectional");
  assert.equal(exec.data.operation.undoAvailable, true);
  assert.ok(exec.data.operation.operationId);
  assert.equal(txConfig.count, 1, "one native transaction");
  assert.equal(a._saveCalls + b._saveCalls, 2, "exactly one save per changed end");
  assert.equal(a._addRelatedCalls, 1);
  assert.equal(b._addRelatedCalls, 1);
  assert.equal(a._reloadCalls + b._reloadCalls, 0);
  const rowA = dbRows.get(a.id);
  const rowB = dbRows.get(b.id);
  assert.equal(hasDir(rowA.relations, 1, b.key), true);
  assert.equal(hasDir(rowB.relations, 1, a.key), true);
  assert.deepEqual(rowA.relations["dc:replaces"], thirdA);
  assert.equal(hasDir(rowA.relations, 1, c.key), true);
  assert.equal(new Set(rowA.relations[REL_PRED]).size, 2);
  assert.equal(hasDir(rowB.relations, 1, a.key), true);
  assert.deepEqual(rowA.fields, beforeFieldsA);
  assert.deepEqual(rowB.fields, beforeFieldsB);
  assert.deepEqual(rowA.creators, beforeCreatorsA);
  assert.deepEqual(rowA.tags, beforeTagsA);
  assert.deepEqual(rowA.collections, beforeCollectionsA);
  assert.ok(rowA.version > 5 && rowB.version > 5);
  assert.ok(rowA.dateModified > "2026-01-01 00:00:00");
  assert.equal(txConfig.count, 1);

  // Native cache refreshed to fresh persisted instances with committed relations.
  const cachedA = await Zotero.Items.getAsync(a.id);
  const cachedB = await Zotero.Items.getAsync(b.id);
  assert.notEqual(cachedA, a);
  assert.notEqual(cachedB, b);
  assert.equal(cachedA.hasChanged(), false);
  assert.equal(cachedB.hasChanged(), false);
  assert.equal(cachedA.getRelationsByPredicate(REL_PRED).includes(itemURI(cachedB)), true);
  assert.equal(cachedB.getRelationsByPredicate(REL_PRED).includes(itemURI(cachedA)), true);
  assert.equal(cachedA.version, rowA.version);

  // Undo preview is read-only and shows inverse plan.
  const undoPrev = await call("write_metadata", {
    itemKey: cachedA.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
  });
  assert.equal(undoPrev.channel, "ok", JSON.stringify(undoPrev));
  assert.equal(undoPrev.data.success, true, JSON.stringify(undoPrev.data));
  assert.equal(undoPrev.data.status, "undo_ready");
  assert.equal(undoPrev.data.executed, false);
  assert.equal(undoPrev.data.readOnly, true);
  assert.ok(undoPrev.data.undoPreview.executable);
  assert.equal(undoPrev.data.undoPreview.changes.aToB.operation, "remove");
  assert.equal(undoPrev.data.undoPreview.changes.bToA.operation, "remove");
  const undoToken = undoPrev.data.undoPreview.undoToken;
  assert.ok(undoToken);
  assert.equal(totalSaveCalls(a, b), 2, "undoPreview performed no save");

  // UndoExecute restores 00, keeps unrelated data, refreshes cache.
  const undoExec = await call("write_metadata", {
    itemKey: cachedA.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken },
  });
  assert.equal(undoExec.channel, "ok", JSON.stringify(undoExec));
  assert.equal(undoExec.data.success, true, JSON.stringify(undoExec.data));
  assert.equal(undoExec.data.status, "restored");
  assert.equal(undoExec.data.executed, true);
  assert.equal(undoExec.data.readBackVerified, true);
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
  assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false);
  assert.deepEqual(dbRows.get(a.id).relations["dc:replaces"], thirdA);
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, c.key), true);
  assert.equal(dbRows.get(a.id).fields.title, "Synthetic Source", "undo only relation deltas");
  assert.equal(txConfig.count, 2);
  assert.equal(a._saveCalls + b._saveCalls, 4, "two saves for undo");
  const cachedA2 = await Zotero.Items.getAsync(a.id);
  const cachedB2 = await Zotero.Items.getAsync(b.id);
  assert.equal(cachedA2.hasChanged(), false);
  assert.equal(cachedA2.getRelationsByPredicate(REL_PRED).includes(itemURI(cachedB2)), false);
  assert.equal(cachedB2.getRelationsByPredicate(REL_PRED).includes(itemURI(cachedA2)), false);

  // Ordinary subsequent save on refreshed cached item keeps restored relations.
  cachedA2.setField("title", "Synthetic Source Edited");
  await cachedA2.save();
  const afterEditRow = dbRows.get(a.id);
  assert.equal(afterEditRow.fields.title, "Synthetic Source Edited");
  assert.equal(hasDir(afterEditRow.relations, 1, b.key), false);
  assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false);
  assert.equal(a._saveCalls + b._saveCalls, 5);

  // Replay and already-undone rejection.
  const replayUndo = await call("write_metadata", {
    itemKey: cachedA2.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken },
  });
  assert.equal(replayUndo.channel, "ok");
  assert.equal(replayUndo.data.success, false);
  assert.ok(["undo_already_used", "undo_unavailable", "undo_conflict"].includes(replayUndo.data.error.code), JSON.stringify(replayUndo.data));
  const replayApproval = await call("write_metadata", approvalArgs(cachedA2, approval));
  assert.equal(replayApproval.channel, "ok");
  assert.equal(replayApproval.data.success, false);
  assert.equal(replayApproval.data.error.code, "approval_already_used");
  const undoAgainPreview = await call("write_metadata", {
    itemKey: cachedA2.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
  });
  assert.equal(undoAgainPreview.channel, "ok");
  assert.equal(undoAgainPreview.data.success, false);
  assert.equal(undoAgainPreview.data.undoStatus, "already_undone");
  assert.equal(a._saveCalls + b._saveCalls, 5);
});

test("06 unidirectional establish changes only missing end and undo restores exact original direction", async () => {
  requireServerReset();
  for (const state of ["10", "01"]) {
    resetWorld();
    const { a, b } = makePair(state);
    const noOpItem = state === "10" ? a : b;
    const changedItem = state === "10" ? b : a;
    const beforeNoOpVersion = noOpItem.version;
    const beforeNoOpDate = noOpItem.dateModified;

    const { data } = await previewApproval(a, b, "establish");
    const p = data.relatedPreview;
    assert.equal(p.state.classification, state === "10" ? "a_to_b" : "b_to_a");
    assert.equal(p.state.unidirectional, true);
    assert.equal(p.summary.endsChanged, 1);
    const exec = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    assert.equal(exec.data.success, true, JSON.stringify(exec.data));
    assert.equal(exec.data.data.endsChanged, 1);
    assert.equal(changedItem._saveCalls, 1);
    assert.equal(noOpItem._saveCalls, 0);
    assert.equal(noOpItem.version, beforeNoOpVersion);
    assert.equal(noOpItem.dateModified, beforeNoOpDate);
    assert.equal(changedItem._addRelatedCalls, 1);
    assert.equal(noOpItem._addRelatedCalls, 0);
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), true);
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), true);

    const undoPrev = await call("write_metadata", {
      itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
    });
    assert.equal(undoPrev.data.success, true);
    const ch = undoPrev.data.undoPreview.changes;
    const expectA = state === "01";
    const expectB = state === "10";
    assert.equal(ch.aToB.changed, expectA);
    assert.equal(ch.bToA.changed, expectB);
    const undoExec = await call("write_metadata", {
      itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: undoPrev.data.undoPreview.undoToken },
    });
    assert.equal(undoExec.data.success, true, JSON.stringify(undoExec.data));
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), state === "10" || state === "11");
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), state === "01" || state === "11");
    assert.equal(noOpItem._saveCalls, 0, "unchanged original end not rewritten");
    assert.equal(changedItem._saveCalls, 2);
    const cachedNoOp = await Zotero.Items.getAsync(noOpItem.id);
    assert.equal(cachedNoOp.version, beforeNoOpVersion);
    assert.equal(cachedNoOp.dateModified, beforeNoOpDate);
  }
});

test("07 remove from 11/10/01 changes only existing ends and undo re-adds exact original directions", async () => {
  requireServerReset();
  for (const state of ["11", "10", "01"]) {
    resetWorld();
    const { a, b } = makePair(state);
    const expectAChanged = state === "10" || state === "11";
    const expectBChanged = state === "01" || state === "11";
    const unchanged = expectAChanged && expectBChanged ? null : expectAChanged ? b : a;
    const beforeVersion = unchanged ? unchanged.version : null;
    const beforeDate = unchanged ? unchanged.dateModified : null;

    const { data } = await previewApproval(a, b, "remove");
    assert.equal(data.relatedPreview.summary.endsChanged, Number(expectAChanged) + Number(expectBChanged));
    assert.equal(data.relatedPreview.changes.aToB.operation, expectAChanged ? "remove" : "no_op");
    assert.equal(data.relatedPreview.changes.bToA.operation, expectBChanged ? "remove" : "no_op");
    const exec = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    assert.equal(exec.data.success, true, JSON.stringify(exec.data));
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false);
    assert.equal(a._saveCalls + b._saveCalls, Number(expectAChanged) + Number(expectBChanged));
    if (unchanged) {
      assert.equal(unchanged._saveCalls, 0);
      assert.equal(unchanged.version, beforeVersion);
      assert.equal(unchanged.dateModified, beforeDate);
    }
    const undoPrev = await call("write_metadata", {
      itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
    });
    assert.equal(undoPrev.data.success, true, JSON.stringify(undoPrev.data));
    assert.equal(undoPrev.data.undoPreview.changes.aToB.operation, expectAChanged ? "add" : "no_op");
    assert.equal(undoPrev.data.undoPreview.changes.bToA.operation, expectBChanged ? "add" : "no_op");
    const undoExec = await call("write_metadata", {
      itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: undoPrev.data.undoPreview.undoToken },
    });
    assert.equal(undoExec.data.success, true, JSON.stringify(undoExec.data));
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), expectAChanged);
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), expectBChanged);
    // third-party preserved
    assert.ok((dbRows.get(a.id).relations["dc:replaces"] || []).length === 1);
  }
});

test("08 repeated establish on 11 and repeated remove on 00 are no-ops with no save or dateModified change", async () => {
  requireServerReset();
  for (const [state, action] of [["11", "establish"], ["00", "remove"]]) {
    resetWorld();
    const { a, b } = makePair(state);
    const snapshot = snapshotDb();
    const { data } = await previewApproval(a, b, action);
    assert.equal(data.relatedPreview.status, "no_changes");
    assert.equal(data.relatedPreview.executable, true);
    assert.equal(data.relatedPreview.summary.endsChanged, 0);
    const exec = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    assert.equal(exec.channel, "ok");
    assert.equal(exec.data.success, true, JSON.stringify(exec.data));
    assert.equal(exec.data.status, "no_changes");
    assert.equal(exec.data.executed, false);
    assert.equal(exec.data.readBackVerified, true);
    assert.equal(exec.data.operation.undoAvailable, false);
    assert.equal(exec.data.operation.operationId, null);
    assert.equal(a._saveCalls + b._saveCalls, 0);
    assert.equal(a.version, 5);
    assert.equal(b.version, 5);
    assert.equal(a.dateModified, "2026-01-01 00:00:00");
    assert.equal(b.dateModified, "2026-01-01 00:00:00");
    assert.equal(JSON.stringify(dbRows), JSON.stringify(snapshot));
    await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    const replay = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    assert.equal(replay.data.success, false);
    assert.equal(replay.data.error.code, "approval_already_used");
    assert.equal(a._saveCalls + b._saveCalls, 0);
  }
});

test("09 conflicts, swapped ends, expiry, replay, restart, cross-credential and manual edits are rejected", async () => {
  requireServerReset();
  resetWorld();
  const { a, b } = makePair("00");
  const { data } = await previewApproval(a, b, "establish");
  const approval = data.relatedWriteApproval;

  // swapped ends
  const swapped = await call("write_metadata", {
    itemKey: b.key, libraryID: 1, relatedWrite: { action: "execute", approvalToken: approval.approvalToken },
  });
  assert.equal(swapped.channel, "ok");
  assert.equal(swapped.data.success, false);
  assert.equal(swapped.data.error.code, "approval_conflict");
  assert.equal(a._saveCalls + b._saveCalls, 0);

  // manual saved metadata edit after preview (same-second dateModified must not hide it)
  freezeDateModified = "2026-01-01 00:00:00";
  a.dateModified = "2026-01-01 00:00:00";
  dbRows.get(a.id).dateModified = "2026-01-01 00:00:00";
  a.setField("title", "Manual External Edit");
  await a.save();
  const manualVersion = a.version;
  const execChanged = await call("write_metadata", approvalArgs(a, approval));
  assert.equal(execChanged.channel, "ok");
  assert.equal(execChanged.data.success, false);
  assert.ok(["item_changed", "approval_conflict"].includes(execChanged.data.error.code), JSON.stringify(execChanged.data));
  assert.equal(a._saveCalls, 1);
  assert.equal(b._saveCalls, 0);
  assert.equal(dbRows.get(a.id).fields.title, "Manual External Edit");
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
  assert.equal(a.version, manualVersion);

  // expiry on a fresh approval
  resetWorld();
  const pair2 = makePair("00");
  const p2 = await previewApproval(pair2.a, pair2.b, "establish");
  clock += 10 * 60 * 1000 + 1;
  const expired = await call("write_metadata", approvalArgs(pair2.a, p2.data.relatedWriteApproval));
  assert.equal(expired.data.success, false);
  assert.equal(expired.data.status, "expired");
  assert.equal(expired.data.error.code, "approval_expired");
  assert.equal(pair2.a._saveCalls + pair2.b._saveCalls, 0);
  const expiredReplay = await call("write_metadata", approvalArgs(pair2.a, p2.data.relatedWriteApproval));
  assert.equal(expiredReplay.data.success, false);
  assert.ok(["approval_expired", "approval_already_used"].includes(expiredReplay.data.error.code));

  // success then replay, restart, cross credential use, manual post-edit conflict
  resetWorld();
  const pair3 = makePair("00");
  const p3 = await previewApproval(pair3.a, pair3.b, "establish");
  const ok = await call("write_metadata", approvalArgs(pair3.a, p3.data.relatedWriteApproval));
  assert.equal(ok.data.success, true, JSON.stringify(ok.data));
  const opId = ok.data.operation.operationId;
  const replay = await call("write_metadata", approvalArgs(pair3.a, p3.data.relatedWriteApproval));
  assert.equal(replay.data.success, false);
  assert.equal(replay.data.error.code, "approval_already_used");

  const restarted = newServer();
  const afterRestart = await call("write_metadata", approvalArgs(pair3.a, p3.data.relatedWriteApproval), restarted);
  assert.equal(afterRestart.data.success, false);
  assert.equal(afterRestart.data.error.code, "unknown_approval");

  const undoPrev = await call("write_metadata", {
    itemKey: pair3.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: opId },
  });
  assert.equal(undoPrev.data.success, true, JSON.stringify(undoPrev.data));
  const undoToken = undoPrev.data.undoPreview.undoToken;

  // cross credential misuse
  const tokenAsApproval = await call("write_metadata", {
    itemKey: pair3.a.key, libraryID: 1, relatedWrite: { action: "execute", approvalToken: undoToken },
  });
  assert.equal(tokenAsApproval.data.success, false);
  assert.equal(tokenAsApproval.data.error.code, "unknown_approval");
  const approvalAsUndo = await call("write_metadata", {
    itemKey: pair3.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: p3.data.relatedWriteApproval.approvalToken },
  });
  assert.equal(approvalAsUndo.data.success, false);
  assert.ok(["unknown_operation", "undo_unavailable", "undo_conflict"].includes(approvalAsUndo.data.error.code));

  const unknownPreview = await call("write_metadata", {
    itemKey: pair3.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: "not-a-real-operation" },
  });
  assert.equal(unknownPreview.data.success, false);
  assert.equal(unknownPreview.data.undoStatus, "undo_unavailable");

  // swapped undo execute
  const swappedUndo = await call("write_metadata", {
    itemKey: pair3.b.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken },
  });
  assert.equal(swappedUndo.data.success, false);
  assert.ok(["undo_conflict", "undo_unavailable"].includes(swappedUndo.data.error.code));

  // manual saved edit after commit makes undo conflict; do not overwrite
  const cachedA = await Zotero.Items.getAsync(pair3.a.id);
  cachedA.setField("title", "Post Commit Manual");
  await cachedA.save();
  const postVersion = cachedA.version;
  const undoConflict = await call("write_metadata", {
    itemKey: pair3.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken },
  });
  assert.equal(undoConflict.data.success, false);
  assert.ok(["undo_conflict", "undo_unavailable"].includes(undoConflict.data.error.code), JSON.stringify(undoConflict.data));
  assert.equal(dbRows.get(pair3.a.id).fields.title, "Post Commit Manual");
  assert.equal(hasDir(dbRows.get(pair3.a.id).relations, 1, pair3.b.key), true);
  assert.equal(cachedA.version, postVersion);
  const undoPrevConflict = await call("write_metadata", {
    itemKey: pair3.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: opId },
  });
  assert.equal(undoPrevConflict.data.success, false);
  assert.equal(undoPrevConflict.data.undoStatus, "undo_conflict");
});

test("10 second-end save failure rolls back first end completely and preserves unrelated data and ordinary save", async () => {
  requireServerReset();
  for (const fault of ["throw", "false"]) {
    resetWorld();
    const pair = makePair("00");
    const { a, b, c } = pair;
    let firstSavedInsideTx = false;
    let observedFirstEndPersisted = false;
    b._hooks = {
      onWorkSave: async (work, doSave) => {
        if (fault === "throw") {
          // Before failing, first end must already have been saved in the open transaction.
          observedFirstEndPersisted = hasDir(dbRows.get(a.id).relations, 1, b.key);
          throw new Error("synthetic second-end save failure");
        }
        if (fault === "false") {
          observedFirstEndPersisted = hasDir(dbRows.get(a.id).relations, 1, b.key);
          return false;
        }
        return undefined;
      },
    };
    const before = snapshotDb();
    const { data } = await previewApproval(a, b, "establish");
    const exec = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    assert.equal(exec.channel, "ok", JSON.stringify(exec));
    assert.equal(exec.data.success, false, JSON.stringify(exec.data));
    assert.equal(exec.data.executed, false);
    assert.ok(["write_failed", "approval_conflict"].includes(exec.data.error.code), JSON.stringify(exec.data));
    assert.equal(observedFirstEndPersisted, true, "first save point really persisted before second failure");
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false, "first end rolled back");
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false);
    assert.deepEqual(dbRows.get(a.id).relations["dc:replaces"], before.get(a.id).relations["dc:replaces"]);
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, c.key), true);
    assert.equal(dbRows.get(a.id).version, 5);
    assert.equal(dbRows.get(b.id).version, 5);
    assert.equal(dbRows.get(a.id).dateModified, "2026-01-01 00:00:00");
    assert.equal(JSON.stringify(dbRows), JSON.stringify(before));
    // Shared cache objects untouched and clean; ordinary external edit/save works.
    assert.equal(a.hasChanged(), false);
    assert.equal(b.hasChanged(), false);
    assert.equal(a.version, 5);
    a._hooks = {};
    b._hooks = {};
    a.setField("title", "External After Failure");
    await a.save();
    assert.equal(dbRows.get(a.id).fields.title, "External After Failure");
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
    // approval replay is rejected after failed execution
    const replay = await call("write_metadata", approvalArgs(a, data.relatedWriteApproval));
    assert.equal(replay.data.success, false);
    assert.ok(["approval_already_used", "approval_conflict"].includes(replay.data.error.code), JSON.stringify(replay.data));
  }
});

test("11 first/second end native mutation failures and rollback failure handling", async () => {
  requireServerReset();
  // addRelatedItem false on second end -> rollback first
  resetWorld();
  const pair = makePair("00");
  const { a, b } = pair;
  b._hooks = { onAddRelated: () => false };
  const p1 = await previewApproval(a, b, "establish");
  const r1 = await call("write_metadata", approvalArgs(a, p1.data.relatedWriteApproval));
  assert.equal(r1.data.success, false);
  assert.equal(r1.data.executed, false);
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
  assert.equal(b._saveCalls, 0);
  assert.equal(a.version, 5);

  // remove async rejection on second end after first saved -> rollback first
  resetWorld();
  const pair2 = makePair("11");
  const a2 = pair2.a, b2 = pair2.b;
  let firstRemoveSavedObserved = false;
  b2._hooks = {
    onRemoveRelated: async () => {
      firstRemoveSavedObserved = hasDir(dbRows.get(a2.id).relations, 1, b2.key) === false;
      throw new Error("async native rejection");
    },
  };
  const p2 = await previewApproval(a2, b2, "remove");
  const r2 = await call("write_metadata", approvalArgs(a2, p2.data.relatedWriteApproval));
  assert.equal(r2.data.success, false, JSON.stringify(r2.data));
  assert.equal(firstRemoveSavedObserved, true);
  assert.equal(hasDir(dbRows.get(a2.id).relations, 1, b2.key), true, "first end restored");
  assert.equal(hasDir(dbRows.get(b2.id).relations, 1, a2.key), true);
  assert.equal(dbRows.get(a2.id).version, 5);
  assert.equal(dbRows.get(b2.id).version, 5);

  // remove returns false on second end -> rollback
  resetWorld();
  const pair3 = makePair("11");
  pair3.b._hooks = { onRemoveRelated: () => false };
  const p3 = await previewApproval(pair3.a, pair3.b, "remove");
  const r3 = await call("write_metadata", approvalArgs(pair3.a, p3.data.relatedWriteApproval));
  assert.equal(r3.data.success, false);
  assert.equal(hasDir(dbRows.get(pair3.a.id).relations, 1, pair3.b.key), true);
  assert.equal(hasDir(dbRows.get(pair3.b.id).relations, 1, pair3.a.key), true);

  // rollback failure: first end saved, second fails, rollback throws -> uncertain, no operation, no auto retry
  resetWorld();
  const pair4 = makePair("00");
  let saveCountBefore = pair4.a._saveCalls + pair4.b._saveCalls;
  pair4.b._hooks = { workSaveThrows: true };
  txConfig.rollbackFails = true;
  const p4 = await previewApproval(pair4.a, pair4.b, "establish");
  const requestsBefore = txConfig.count;
  const r4 = await call("write_metadata", approvalArgs(pair4.a, p4.data.relatedWriteApproval));
  assert.equal(r4.data.success, false, JSON.stringify(r4.data));
  assert.equal(r4.data.executed, null);
  assert.equal(r4.data.status, "uncertain");
  assert.equal(r4.data.error.code, "write_state_uncertain");
  assert.equal(r4.data.operation, null);
  assert.equal(txConfig.count, requestsBefore + 1, "no automatic retry");
  assert.equal(pair4.a._saveCalls + pair4.b._saveCalls, saveCountBefore + 2, "first end saved and second end save attempted once");
  // rollback failure leaves the first saved end persisted and the second unchanged
  assert.equal(hasDir(dbRows.get(pair4.a.id).relations, 1, pair4.b.key), true);
  assert.equal(hasDir(dbRows.get(pair4.b.id).relations, 1, pair4.a.key), false);
  // replay rejected, not retried
  const r4replay = await call("write_metadata", approvalArgs(pair4.a, p4.data.relatedWriteApproval));
  assert.equal(r4replay.data.success, false);
  assert.equal(r4replay.data.error.code, "approval_already_used");
  assert.equal(txConfig.count, requestsBefore + 1);
});

test("12 external unsaved edit during acquisition or after first save aborts and is preserved", async () => {
  requireServerReset();
  // during second work acquisition
  resetWorld();
  let pair = makePair("00");
  let callIndex = 0;
  const originalOnNoCacheB = (source, count) => {
    if (source.id === pair.b.id && count === 1) {
      // external unsaved edit on shared A after A work was acquired, during B acquisition
      pair.a.setField("title", "External Dirty During Acquire");
    }
    return undefined;
  };
  pair.b._hooks.onNoCache = originalOnNoCacheB;
  const before = snapshotDb();
  const p1 = await previewApproval(pair.a, pair.b, "establish");
  const r1 = await call("write_metadata", approvalArgs(pair.a, p1.data.relatedWriteApproval));
  assert.equal(r1.data.success, false, JSON.stringify(r1.data));
  assert.ok(["unsaved_changes", "item_changed", "approval_conflict"].includes(r1.data.error.code), JSON.stringify(r1.data));
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), false);
  assert.equal(pair.a._dirty, true);
  assert.equal(pair.a.getField("title"), "External Dirty During Acquire");
  assert.equal(pair.a._saveCalls, 0);
  assert.equal(pair.a._reloadCalls, 0);
  // ordinary save preserves external edit and relations unchanged
  pair.a._hooks = {};
  pair.b._hooks = {};
  await pair.a.save();
  assert.equal(dbRows.get(pair.a.id).fields.title, "External Dirty During Acquire");
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), false);

  // external dirty edit on shared B during A first save; must roll back A and preserve B dirty
  resetWorld();
  pair = makePair("00");
  const a = pair.a, b = pair.b;
  let armed = false;
  a._hooks = {};
  a._hooks.onWorkSave = async (work, doSave) => {
    const res = doSave();
    if (!armed) {
      armed = true;
      b.setField("title", "External Dirty During First Save");
    }
    return res;
  };
  // hook is on work, which gets hooks from source; A is first save
  const p2 = await previewApproval(a, b, "establish");
  const r2 = await call("write_metadata", approvalArgs(a, p2.data.relatedWriteApproval));
  assert.equal(r2.data.success, false, JSON.stringify(r2.data));
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false, "first save rolled back");
  assert.equal(b._dirty, true);
  assert.equal(b.getField("title"), "External Dirty During First Save");
  assert.equal(b._reloadCalls, 0);
  a._hooks = {};
  await b.save();
  assert.equal(dbRows.get(b.id).fields.title, "External Dirty During First Save");
  assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false);
});

test("13 permission switch, write-gate switch and token expiry after first save roll back the first end", async () => {
  requireServerReset();
  for (const mode of ["permission", "writegate", "expiry"]) {
    resetWorld();
    const { a, b } = makePair("00");
    let armed = false;
    a._hooks = {
      onWorkSave: async (work, doSave) => {
        const res = doSave();
        if (!armed) {
          armed = true;
          if (mode === "permission") LIBRARIES[1].editable = false;
          if (mode === "writegate") setWriteEnabled(false);
          if (mode === "expiry") clock += 10 * 60 * 1000 + 1;
        }
        return res;
      },
    };
    const p = await previewApproval(a, b, "establish");
    const snap = snapshotDb();
    const r = await call("write_metadata", approvalArgs(a, p.data.relatedWriteApproval));
    assert.equal(r.channel, "ok");
    assert.equal(r.data.success, false, mode + " " + JSON.stringify(r.data));
    assert.equal(r.data.executed, false);
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false, mode + " rollback A");
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false, mode + " rollback B");
    assert.equal(dbRows.get(a.id).version, 5);
    assert.equal(dbRows.get(b.id).version, 5);
    a._hooks = {};
    setWriteEnabled(true);
  }
});

test("14 identity switch during async acquisition is rejected without writes", async () => {
  requireServerReset();
  resetWorld();
  const { a, b } = makePair("00");
  const p = await previewApproval(a, b, "establish");
  b._hooks = {
    onNoCache: async (source, count) => {
      if (count === 1) {
        // simulate the cached/resolved related object turning into another identity
        source.key = "SWITCHED";
      }
      return undefined;
    },
  };
  const snap = snapshotDb();
  const r = await call("write_metadata", approvalArgs(a, p.data.relatedWriteApproval));
  assert.equal(r.data.success, false, JSON.stringify(r.data));
  assert.equal(a._saveCalls + b._saveCalls, 0);
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
  assert.deepEqual(dbRows.get(a.id).relations, snap.get(a.id).relations);
  // shared object identity mismatch did not get overwritten
  assert.equal(a._reloadCalls + b._reloadCalls, 0);
});

test("15 readback failure or mismatch after commit returns committed_unverified with no undo", async () => {
  requireServerReset();
  for (const mode of ["throw", "mismatch"]) {
    resetWorld();
    const { a, b } = makePair("00");
    const p = await previewApproval(a, b, "establish");
    b._hooks = {
      onNoCache: async (source, count) => {
        // execution acquire B = 1, readback acquire B = 2
        if (count === 2) {
          if (mode === "throw") return "fail";
          if (mode === "mismatch") {
            globalReadHooks.workFactory = (src, row) => {
              globalReadHooks.workFactory = null;
              const w = makeDetachedWork({ ...src, _hooks: {} }, src.id, { bypass: true });
              if (w) w._relations = { [REL_PRED]: [] };
              return w;
            };
          }
        }
        return undefined;
      },
    };
    const r = await call("write_metadata", approvalArgs(a, p.data.relatedWriteApproval));
    assert.equal(r.channel, "ok", JSON.stringify(r));
    assert.equal(r.data.success, false, JSON.stringify(r.data));
    assert.equal(r.data.status, "committed_unverified");
    assert.equal(r.data.executed, true);
    assert.equal(r.data.readBackVerified, false);
    assert.equal(r.data.operation, null);
    assert.ok(["read_back_mismatch", "write_state_uncertain"].includes(r.data.error.code), JSON.stringify(r.data));
    // DB commit is real; replay rejected; no undo available
    assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), true, mode + " A committed");
    assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), true, mode + " B committed");
    const replay = await call("write_metadata", approvalArgs(a, p.data.relatedWriteApproval));
    assert.equal(replay.data.success, false);
    assert.equal(replay.data.error.code, "approval_already_used");
    globalReadHooks = {};
    b._hooks = {};
  }
});

test("16 independent two-end save-point probe covers both real saves and proves rollback of first", async () => {
  requireServerReset();
  resetWorld();
  const { a, b } = makePair("00");
  const savedIds = [];
  const saveHook = (work, doSave) => {
    const beforeVersion = work.version;
    const res = doSave();
    // record the actual persisted row at each save point while transaction is open
    const row = dbRows.get(work.id);
    savedIds.push({ id: work.id, key: work.key, version: row.version, beforeVersion });
    return res;
  };
  a._hooks = { onWorkSave: saveHook };
  b._hooks = { onWorkSave: saveHook };
  const p = await previewApproval(a, b, "establish");
  const r = await call("write_metadata", approvalArgs(a, p.data.relatedWriteApproval));
  assert.equal(r.data.success, true, JSON.stringify(r.data));
  assert.equal(savedIds.length, 2);
  assert.notEqual(savedIds[0].id, savedIds[1].id);
  assert.deepEqual(savedIds.map((s) => s.key).sort(), [a.key, b.key].sort());
  assert.equal(savedIds.every((s) => s.version === s.beforeVersion + 1), true);
  assert.equal(dbRows.get(a.id).relations[REL_PRED].length, 2);
  assert.equal(dbRows.get(b.id).relations[REL_PRED].length, 1);

  // Undo writes both save points again in one new transaction.
  const undoPrev = await call("write_metadata", {
    itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: r.data.operation.operationId },
  });
  savedIds.length = 0;
  const undo = await call("write_metadata", {
    itemKey: a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: undoPrev.data.undoPreview.undoToken },
  });
  assert.equal(undo.data.success, true, JSON.stringify(undo.data));
  assert.equal(savedIds.length, 2);
  assert.deepEqual(savedIds.map((s) => s.key).sort(), [a.key, b.key].sort());
  assert.equal(hasDir(dbRows.get(a.id).relations, 1, b.key), false);
  assert.equal(hasDir(dbRows.get(b.id).relations, 1, a.key), false);
});


test("17 undo failures roll back, consume the undo token and leave the operation recoverable", async () => {
  requireServerReset();
  // Second-end undo save failure rolls back first end; token failed; fresh preview/execute works.
  resetWorld();
  let pair = makePair("00");
  let p = await previewApproval(pair.a, pair.b, "establish");
  let exec = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(exec.data.success, true, JSON.stringify(exec.data));
  const opId = exec.data.operation.operationId;
  let undoPrev = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: opId },
  });
  assert.equal(undoPrev.data.success, true, JSON.stringify(undoPrev.data));
  let token = undoPrev.data.undoPreview.undoToken;
  let secondSaveAttempted = false;
  pair.b._hooks.onWorkSave = async (work, doSave) => {
    secondSaveAttempted = true;
    throw new Error("synthetic undo second-end save failure");
  };
  const undoFail = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: token },
  });
  assert.equal(undoFail.data.success, false, JSON.stringify(undoFail.data));
  assert.equal(undoFail.data.executed, false);
  assert.equal(secondSaveAttempted, true);
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), true, "undo first save rolled back");
  assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), true);
  assert.equal(txConfig.count, 2);
  const replayToken = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: token },
  });
  assert.equal(replayToken.data.success, false);
  assert.equal(replayToken.data.error.code, "undo_already_used");
  // Operation remains available: intercept no hooks and issue a new undo token.
  pair.b._hooks.onWorkSave = undefined;
  undoPrev = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: opId },
  });
  assert.equal(undoPrev.data.success, true, JSON.stringify(undoPrev.data));
  token = undoPrev.data.undoPreview.undoToken;
  const undoOk = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: token },
  });
  assert.equal(undoOk.data.success, true, JSON.stringify(undoOk.data));
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), false);
  assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), false);

  // Undo permission switch / write-gate switch after first save rolls back and keeps operation recoverable.
  for (const mode of ["permission", "writegate"]) {
    resetWorld();
    pair = makePair("00");
    p = await previewApproval(pair.a, pair.b, "establish");
    exec = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
    assert.equal(exec.data.success, true, JSON.stringify(exec.data));
    undoPrev = await call("write_metadata", {
      itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
    });
    token = undoPrev.data.undoPreview.undoToken;
    let armed = false;
    pair.a._hooks.onWorkSave = (work, doSave) => {
      const res = doSave();
      if (!armed) {
        armed = true;
        if (mode === "permission") LIBRARIES[1].editable = false;
        if (mode === "writegate") setWriteEnabled(false);
      }
      return res;
    };
    const failed = await call("write_metadata", {
      itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: token },
    });
    assert.equal(failed.data.success, false, mode + " " + JSON.stringify(failed.data));
    assert.equal(failed.data.executed, false);
    assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), true, mode + " rollback undo A");
    assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), true, mode + " rollback undo B");
    pair.a._hooks.onWorkSave = undefined;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }

  // Undo token expiry rejects without writing.
  resetWorld();
  pair = makePair("11");
  p = await previewApproval(pair.a, pair.b, "remove");
  exec = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(exec.data.success, true, JSON.stringify(exec.data));
  undoPrev = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
  });
  token = undoPrev.data.undoPreview.undoToken;
  const saveBeforeExpiry = pair.a._saveCalls + pair.b._saveCalls;
  clock += 10 * 60 * 1000 + 1;
  const expiredUndo = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: token },
  });
  assert.equal(expiredUndo.data.success, false);
  assert.equal(expiredUndo.data.status, "expired");
  assert.equal(expiredUndo.data.error.code, "undo_expired");
  assert.equal(pair.a._saveCalls + pair.b._saveCalls, saveBeforeExpiry);
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), false);
  assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), false);

  // Undo readback failure after commit returns committed_unverified; DB is restored but operation is not undoable.
  resetWorld();
  pair = makePair("00");
  p = await previewApproval(pair.a, pair.b, "establish");
  exec = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  undoPrev = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
  });
  token = undoPrev.data.undoPreview.undoToken;
  const baselineNoCache = pair.b._noCacheCalls || 0;
  pair.b._hooks.onNoCache = async (source, count) => {
    // acquisition for undo = baselineNoCache + 1, post-undo readback = baselineNoCache + 2
    if (count === baselineNoCache + 2) return "fail";
    return undefined;
  };
  const undoRb = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoExecute", undoToken: token },
  });
  assert.equal(undoRb.data.success, false, JSON.stringify(undoRb.data));
  assert.equal(undoRb.data.status, "committed_unverified");
  assert.equal(undoRb.data.executed, true);
  assert.equal(undoRb.data.readBackVerified, false);
  assert.equal(undoRb.data.error.code, "read_back_mismatch");
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), false);
  assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), false);
  const afterUndoUnverified = await call("write_metadata", {
    itemKey: pair.a.key, libraryID: 1, relatedWrite: { action: "undoPreview", operationId: exec.data.operation.operationId },
  });
  assert.equal(afterUndoUnverified.data.success, false);
  assert.equal(afterUndoUnverified.data.undoStatus, "undo_unavailable");
});

test("18 external unsaved edit during post-commit readback is preserved and reported as cache conflict", async () => {
  requireServerReset();
  resetWorld();
  const pair = makePair("00");
  const p = await previewApproval(pair.a, pair.b, "establish");
  let armed = false;
  pair.b._hooks.onNoCache = async (source, count) => {
    // execution acquisition B = 1, post-commit readback B = 2
    if (count === 2 && !armed) {
      armed = true;
      pair.b.setField("title", "External Dirty During Readback");
    }
    return undefined;
  };
  const r = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.success, false, JSON.stringify(r.data));
  assert.equal(r.data.status, "committed_unverified");
  assert.equal(r.data.executed, true);
  assert.equal(r.data.readBackVerified, true);
  assert.equal(r.data.error.code, "cache_conflict");
  assert.equal(r.data.operation, null);
  // DB has the committed relations, but the shared cache holding the external edit was not overwritten.
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), true);
  assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), true);
  assert.equal(pair.b._dirty, true);
  assert.equal(pair.b.getField("title"), "External Dirty During Readback");
  assert.equal(pair.b._reloadCalls, 0);
  const cachedB = await Zotero.Items.getAsync(pair.b.id);
  assert.equal(cachedB, pair.b, "cache was not replaced over external edit");
});

test("19 first-end mutation exception and first-end save failure leave database, cache and credentials unchanged", async () => {
  requireServerReset();
  // first-end native exception (add throws on source A)
  resetWorld();
  let pair = makePair("00");
  pair.a._hooks.onAddRelated = () => { throw new Error("synthetic add exception"); };
  let before = snapshotDb();
  let p = await previewApproval(pair.a, pair.b, "establish");
  let r = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(r.data.success, false, JSON.stringify(r.data));
  assert.equal(r.data.executed, false);
  assert.equal(pair.a._saveCalls + pair.b._saveCalls, 0);
  assert.equal(JSON.stringify(dbRows), JSON.stringify(before));
  assert.equal(pair.a._dirty, false);
  assert.equal(pair.b._dirty, false);
  const replay = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(replay.data.success, false);
  assert.equal(replay.data.error.code, "approval_already_used");

  // second-end add throws after first end saved -> rollback first
  resetWorld();
  pair = makePair("00");
  pair.b._hooks.onAddRelated = () => { throw new Error("synthetic second add exception"); };
  p = await previewApproval(pair.a, pair.b, "establish");
  r = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(r.data.success, false, JSON.stringify(r.data));
  assert.equal(r.data.executed, false);
  assert.equal(hasDir(dbRows.get(pair.a.id).relations, 1, pair.b.key), false);
  assert.equal(hasDir(dbRows.get(pair.b.id).relations, 1, pair.a.key), false);
  assert.equal(dbRows.get(pair.a.id).version, 5);
  assert.equal(dbRows.get(pair.b.id).version, 5);
  assert.equal(pair.a._reloadCalls + pair.b._reloadCalls, 0);

  // first-end save failure (native save throws before persisting) -> rollback, no second attempt
  resetWorld();
  pair = makePair("00");
  pair.a._hooks.workSaveThrows = true;
  before = snapshotDb();
  p = await previewApproval(pair.a, pair.b, "establish");
  r = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(r.data.success, false, JSON.stringify(r.data));
  assert.equal(r.data.executed, false);
  assert.equal(r.data.rollbackVerified, true);
  assert.equal(JSON.stringify(dbRows), JSON.stringify(before));
  assert.equal(pair.b._saveCalls, 0);

  // permission unknown after approval -> rejected before any lookup/write
  resetWorld();
  pair = makePair("00");
  p = await previewApproval(pair.a, pair.b, "establish");
  LIBRARIES[1].editable = undefined;
  before = snapshotDb();
  r = await call("write_metadata", approvalArgs(pair.a, p.data.relatedWriteApproval));
  assert.equal(r.data.success, false, JSON.stringify(r.data));
  assert.equal(r.data.executed, false);
  assert.equal(r.data.error.code, "permission_unknown");
  assert.equal(JSON.stringify(dbRows), JSON.stringify(before));
});

function requireServerReset() {
  assert.ok(server);
}
