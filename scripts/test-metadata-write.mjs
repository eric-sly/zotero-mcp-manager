// M03c synthetic tests for protected single-item metadata write, read-back,
// conflict detection and session undo. Run with:
//   node --test scripts/test-metadata-write.mjs
// All objects are in-memory fakes; no real library or database is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const MARKER = "M03c-SYN-" + "9f3a7c";
const logs = { ztoolkit: [], zotero: [] };
const prefs = new Map();
globalThis.ztoolkit = {
  log: (...args) => logs.ztoolkit.push(args.map(String).join(" ")),
  logError: (...args) => logs.ztoolkit.push(args.map(String).join(" ")),
  debug: () => {},
};

const TYPE_NAMES = {
  1: "journalArticle",
  2: "book",
  3: "bookSection",
  4: "thesis",
  5: "attachment",
  6: "note",
};
const FIELD_NAMES = {
  1: "title",
  2: "publicationTitle",
  3: "bookTitle",
  4: "abstractNote",
  5: "DOI",
  6: "url",
  7: "publisher",
  8: "university",
  9: "date",
  10: "proceedingsTitle",
  11: "volume",
  12: "pages",
  13: "ISBN",
  14: "accessDate",
  15: "shortTitle",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_FIELDS = {
  1: [1, 2, 4, 5, 6, 9, 11, 12, 13, 14, 15],
  2: [1, 4, 5, 6, 7, 9, 13, 14, 15],
  3: [1, 3, 4, 5, 6, 7, 9, 10, 14, 15],
  4: [1, 4, 5, 6, 8, 9, 14, 15],
  5: [1],
  6: [],
};
const BASE_OF_TYPE_FIELD = { 3: 2, 10: 2 };
const MULTILINE_FIELDS = new Set([4]);
const DATE_FIELDS = new Set([9]);
const CREATOR_NAMES = { 1: "author", 2: "editor", 3: "translator", 4: "bookAuthor" };
const CREATOR_IDS = Object.fromEntries(
  Object.entries(CREATOR_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_CREATORS = { 1: [1, 2], 2: [1, 2], 3: [1, 2, 4], 4: [1], 5: [], 6: [] };
const LIBRARIES = {
  1: { libraryID: 1, name: "My Library", libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, name: "Read Only", libraryType: "group", editable: false, filesEditable: false },
  3: { libraryID: 3, name: "Unknown", libraryType: "group", editable: undefined, filesEditable: undefined },
};

const items = new Map();
const objectCache = new Map();
const dbRows = new Map();
// Controlled-isolation fixture switch: legacy recovery tests run without the
// native detached-write capability they were written against, while FIX13/FIX14
// isolated-write tests enable it explicitly.
let isolationFixtureEnabled = true;
const lookups = [];
const dbCalls = [];
const txHooks = { failCommit: false, throwBefore: false };
let nextId = 1;
let stageCloneSeq = 0;
let inTx = false;

const clone = (value) => JSON.parse(JSON.stringify(value));
function rowOf(item) {
  return {
    itemID: item.id,
    libraryID: item.libraryID,
    key: item.key,
    itemTypeID: item.itemTypeID,
    version: item.version,
    dateModified: item.dateModified,
    fields: clone(item._fields),
    creators: clone(item._creators),
    tags: clone(item._tags || []),
    collections: clone(item._collections || []),
  };
}
function snapshotDb() {
  return new Map([...dbRows.entries()].map(([id, row]) => [id, clone(row)]));
}
function restoreDb(snapshot) {
  dbRows.clear();
  for (const [id, row] of snapshot) dbRows.set(id, clone(row));
}
function normalizeString(value) {
  return String(value).trim().normalize();
}
function creatorKey(c) {
  const role = typeof c.creatorTypeID === "number" ? c.creatorTypeID : CREATOR_IDS[c.creatorType];
  return [role || 0, c.fieldMode === 1 || c.name !== undefined ? 1 : 0, c.firstName || "", c.lastName || "", c.name || ""].join("\u0000");
}

function register(options = {}) {
  const {
    key = "SYN00001",
    libraryID = 1,
    typeID = 1,
    fields = {},
    creators = [],
    version = 7,
    dateModified = "2026-01-02T03:04:05Z",
    deleted = false,
    regular = true,
    tags = [],
    collections = [],
  } = options;
  const item = {
    id: nextId++,
    key,
    libraryID,
    itemTypeID: typeID,
    version,
    dateModified,
    deleted,
    _regular: regular,
    _fields: {},
    _creators: creators.map((c) => clone(c)),
    _tags: clone(tags),
    _collections: clone(collections),
    _dirty: false,
    _hooks: {},
    _setFieldCalls: 0,
    _setCreatorsCalls: 0,
    _saveCalls: 0,
    _reloadCalls: 0,
    isRegularItem: () => item._regular,
    hasChanged: () => item._dirty,
    _clearChanged: () => {
      item._dirty = false;
    },
    getField(name) {
      if (name === "key") return item.key;
      if (DATE_FIELDS.has(FIELD_IDS[name])) {
        const raw = item._fields[name];
        return raw ? Zotero.Date.multipartToStr(raw) : "";
      }
      return Object.prototype.hasOwnProperty.call(item._fields, name) ? item._fields[name] : "";
    },
    getCreators: () => clone(item._creators),
    getTags: () => clone(item._tags),
    getCollections: () => clone(item._collections),
    getNotes: () => [],
    getAttachments: () => [],
    getFilePath: () => "",
    setField(name, value) {
      item._setFieldCalls += 1;
      if (item._isClone && item._stageSource) {
        const hook = item._stageSource._hooks.onStageSetField;
        if (typeof hook === "function") {
          const hookResult = hook(item, name, value);
          if (hookResult === false) return false;
        }
      }
      if (item._hooks.setFieldFailsAt && item._setFieldCalls >= item._hooks.setFieldFailsAt) {
        throw new Error("native setter failure " + MARKER);
      }
      const fieldID = FIELD_IDS[name];
      if (!fieldID) throw new Error("unknown field for fake native setter");
      if (!(TYPE_FIELDS[item.itemTypeID] || []).includes(fieldID)) {
        throw new Error("invalid field for type");
      }
      let next = value === null || value === undefined || value === false ? "" : String(value);
      next = normalizeString(next);
      if (!MULTILINE_FIELDS.has(fieldID)) next = next.replace(/[\r\n]+/g, " ");
      if (DATE_FIELDS.has(fieldID)) {
        next = next ? Zotero.Date.strToMultipart(next) : "";
      }
      if (next === "") {
        if (!Object.prototype.hasOwnProperty.call(item._fields, name)) return false;
        delete item._fields[name];
        item._dirty = true;
        return true;
      }
      if (item._fields[name] === next) return false;
      item._fields[name] = next;
      item._dirty = true;
      return true;
    },
    setCreators(data) {
      item._setCreatorsCalls += 1;
      if (item._isClone && item._stageSource) {
        const hook = item._stageSource._hooks.onStageSetCreators;
        if (typeof hook === "function") {
          const hookResult = hook(item, data);
          if (hookResult === false) return false;
        }
      }
      if (item._hooks.setCreatorsFails) throw new Error("native creator failure " + MARKER);
      if (!Array.isArray(data)) throw new Error("creators must be an array");
      const next = [];
      for (const entry of data) {
        const roleID =
          typeof entry.creatorTypeID === "number"
            ? entry.creatorTypeID
            : CREATOR_IDS[entry.creatorType];
        if (!roleID || !(TYPE_CREATORS[item.itemTypeID] || []).includes(roleID)) {
          throw new Error("invalid creator role for type");
        }
        if (entry.name !== undefined && (entry.firstName !== undefined || entry.lastName !== undefined)) {
          throw new Error("creator name conflict");
        }
        if (entry.name !== undefined) {
          const name = normalizeString(entry.name);
          if (!name) throw new Error("empty organization name");
          next.push({ creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: name });
        } else {
          const firstName = normalizeString(entry.firstName || "");
          const lastName = normalizeString(entry.lastName || "");
          if (!lastName) throw new Error("empty last name");
          next.push({ creatorTypeID: roleID, fieldMode: 0, firstName, lastName });
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(item._creators)) {
        item._creators = next;
        item._dirty = true;
        return true;
      }
      return false;
    },
    async save() {
      item._saveCalls += 1;
      if (item._hooks.saveFails) throw new Error("native save failure " + MARKER);
      await Promise.resolve();
      const row = rowOf(item);
      dbRows.set(item.id, row);
      item.dateModified = new Date().toISOString();
      item._dirty = false;
      if (item._hooks.corruptOnSave) item._hooks.corruptOnSave(item, dbRows.get(item.id));
      if (item._hooks.afterSave) await item._hooks.afterSave(item);
      return true;
    },
    async saveTx(options) {
      return item.save(options);
    },
    async reload() {
      item._reloadCalls += 1;
      if (item._hooks.reloadFails) throw new Error("native reload failure " + MARKER);
      if (item._hooks.reloadFailsAfterSave && item._saveCalls > 0) {
        throw new Error("native reload failure after save " + MARKER);
      }
      const row = dbRows.get(item.id);
      if (!row) return;
      item._fields = {};
      for (const [name, value] of Object.entries(row.fields)) item._fields[name] = value;
      item._creators = clone(row.creators);
      item._tags = clone(row.tags);
      item._collections = clone(row.collections);
      item.itemTypeID = row.itemTypeID;
      item.version = row.version;
      item.dateModified = row.dateModified;
      item._dirty = false;
    },
  };
  for (const [name, value] of Object.entries(fields)) {
    if (value !== "" && value !== undefined && value !== null) {
      item._fields[name] = DATE_FIELDS.has(FIELD_IDS[name]) ? Zotero.Date.strToMultipart(String(value)) : String(value);
    }
  }
  item._defaultSetField = item.setField;
  item._defaultSetCreators = item.setCreators;
  let backingFields = item._fields;
  let backingCreators = item._creators;
  let backingDirty = item._dirty;
  Object.defineProperty(item, "_fields", {
    configurable: true,
    enumerable: true,
    get() { return item._activeWork ? item._activeWork._fields : backingFields; },
    set(v) { if (item._activeWork) item._activeWork._fields = v; else backingFields = v; },
  });
  Object.defineProperty(item, "_creators", {
    configurable: true,
    enumerable: true,
    get() { return item._activeWork ? item._activeWork._creators : backingCreators; },
    set(v) { if (item._activeWork) item._activeWork._creators = v; else backingCreators = v; },
  });
  Object.defineProperty(item, "_dirty", {
    configurable: true,
    enumerable: true,
    get() { return item._activeWork ? item._activeWork._dirty : backingDirty; },
    set(v) { if (item._activeWork) item._activeWork._dirty = v; else backingDirty = v; },
  });
  if (isolationFixtureEnabled) {
    item.clone = function () {
      const copy = register({
        key: "STG" + String(++stageCloneSeq).padStart(5, "0"),
        libraryID: item.libraryID,
        typeID: item.itemTypeID,
        version: item.version,
        dateModified: item.dateModified,
        deleted: item.deleted,
        regular: item._regular,
      });
      items.delete(copy.libraryID + ":" + copy.key);
      objectCache.delete(copy.id);
      dbRows.delete(copy.id);
      copy.id = 0;
      copy.key = "";
      copy._fields = clone(item._fields);
      copy._creators = clone(item._creators);
      copy._tags = clone(item._tags);
      copy._collections = clone(item._collections);
      copy._dirty = false;
      copy._stageSource = item;
      copy._isClone = true;
      return copy;
    };
  }
  items.set(item.libraryID + ":" + item.key, item);
  objectCache.set(item.id, item);
  dbRows.set(item.id, rowOf(item));
  return item;
}

// Native-style independent instance of the same persisted row: same identity,
// its own field/creator/tag/collection data and change tracking, not registered
// in the object cache. Mutating calls are reported to the source item's test
// instrumentation so existing fault hooks and counters keep observing the
// actual native write point.
function makeWorkItem(source) {
  const w = {
    id: source.id,
    key: source.key,
    libraryID: source.libraryID,
    itemTypeID: source.itemTypeID,
    version: source.version,
    dateModified: source.dateModified,
    deleted: source.deleted,
    _regular: source._regular,
    _fields: clone(source._fields),
    _creators: clone(source._creators),
    _tags: clone(source._tags),
    _collections: clone(source._collections),
    _dirty: false,
    _isWork: true,
    _workSource: source,
    isRegularItem: () => w._regular,
    hasChanged: () => w._dirty,
    _clearChanged: () => {
      w._dirty = false;
    },
    async loadAllData() {
      // Fixture rows are loaded in full when the work object is created.
    },
    getField(name) {
      if (name === "key") return w.key;
      if (DATE_FIELDS.has(FIELD_IDS[name])) {
        const raw = w._fields[name];
        return raw ? Zotero.Date.multipartToStr(raw) : "";
      }
      return Object.prototype.hasOwnProperty.call(w._fields, name) ? w._fields[name] : "";
    },
    getCreators: () => clone(w._creators),
    getTags: () => clone(w._tags),
    getCollections: () => clone(w._collections),
    getNotes: () => [],
    getAttachments: () => [],
    getFilePath: () => "",
    setField(name, value) {
      if (!source._noLegacyRoute && source.setField !== source._defaultSetField && source.setField !== undefined) {
        const prev = source._activeWork;
        source._activeWork = w;
        try {
          return source.setField.call(source, name, value);
        } finally {
          source._activeWork = prev;
        }
      }
      source._setFieldCalls += 1;
      if (typeof source._hooks.onWorkSetField === "function") {
        const hookResult = source._hooks.onWorkSetField(source, w, name, value);
        if (hookResult === false) return false;
      }
      if (source._hooks.setFieldFailsAt && source._setFieldCalls >= source._hooks.setFieldFailsAt) {
        throw new Error("native setter failure " + MARKER);
      }
      const fieldID = FIELD_IDS[name];
      if (!fieldID) throw new Error("unknown field for fake native setter");
      if (!(TYPE_FIELDS[w.itemTypeID] || []).includes(fieldID)) {
        throw new Error("invalid field for type");
      }
      let next = value === null || value === undefined || value === false ? "" : String(value);
      next = normalizeString(next);
      if (!MULTILINE_FIELDS.has(fieldID)) next = next.replace(/[\r\n]+/g, " ");
      if (DATE_FIELDS.has(fieldID)) {
        next = next ? Zotero.Date.strToMultipart(next) : "";
      }
      if (next === "") {
        if (!Object.prototype.hasOwnProperty.call(w._fields, name)) return false;
        delete w._fields[name];
        w._dirty = true;
        return true;
      }
      if (w._fields[name] === next) return false;
      w._fields[name] = next;
      w._dirty = true;
      return true;
    },
    setCreators(data) {
      if (!source._noLegacyRoute && source.setCreators !== source._defaultSetCreators && source.setCreators !== undefined) {
        const prev = source._activeWork;
        source._activeWork = w;
        try {
          return source.setCreators.call(source, data);
        } finally {
          source._activeWork = prev;
        }
      }
      source._setCreatorsCalls += 1;
      if (typeof source._hooks.onWorkSetCreators === "function") {
        const hookResult = source._hooks.onWorkSetCreators(source, w, data);
        if (hookResult === false) return false;
      }
      if (source._hooks.setCreatorsFails) throw new Error("native creator failure " + MARKER);
      if (!Array.isArray(data)) throw new Error("creators must be an array");
      const next = [];
      for (const entry of data) {
        const roleID =
          typeof entry.creatorTypeID === "number"
            ? entry.creatorTypeID
            : CREATOR_IDS[entry.creatorType];
        if (!roleID || !(TYPE_CREATORS[w.itemTypeID] || []).includes(roleID)) {
          throw new Error("invalid creator role for type");
        }
        if (entry.name !== undefined && (entry.firstName !== undefined || entry.lastName !== undefined)) {
          throw new Error("creator name conflict");
        }
        if (entry.name !== undefined) {
          const name = normalizeString(entry.name);
          if (!name) throw new Error("empty organization name");
          next.push({ creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: name });
        } else {
          const firstName = normalizeString(entry.firstName || "");
          const lastName = normalizeString(entry.lastName || "");
          if (!lastName) throw new Error("empty last name");
          next.push({ creatorTypeID: roleID, fieldMode: 0, firstName, lastName });
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(w._creators)) {
        w._creators = next;
        w._dirty = true;
        return true;
      }
      return false;
    },
    async save() {
      source._saveCalls += 1;
      if (source._hooks.saveFails) throw new Error("native save failure " + MARKER);
      await Promise.resolve();
      const row = rowOf(w);
      dbRows.set(w.id, row);
      w.dateModified = new Date().toISOString();
      w._dirty = false;
      if (source._hooks.corruptOnSave) source._hooks.corruptOnSave(w, dbRows.get(w.id));
      if (source._hooks.afterSave) await source._hooks.afterSave(source, dbRows.get(source.id));
      return true;
    },
    async saveTx(options) {
      return w.save(options);
    },
    async reload() {
      source._reloadCalls += 1;
      if (source._hooks.reloadFails) throw new Error("native reload failure " + MARKER);
      const row = dbRows.get(w.id);
      if (!row) return;
      w._fields = {};
      for (const [name, value] of Object.entries(row.fields)) w._fields[name] = value;
      w._creators = clone(row.creators);
      w._tags = clone(row.tags);
      w._collections = clone(row.collections);
      w.itemTypeID = row.itemTypeID;
      w.version = row.version;
      w.dateModified = row.dateModified;
      w._dirty = false;
    },
  };
  return w;
}

function manualDbEdit(item, fieldName, value) {
  const row = dbRows.get(item.id);
  if (value === "") delete row.fields[fieldName];
  else row.fields[fieldName] = value;
  // Deliberately do NOT touch version/dateModified: same-second external edit.
}

globalThis.Zotero = {
  logError(error) {
    logs.zotero.push(String(error));
  },
  Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
  Libraries: {
    userLibraryID: 1,
    get: (id) => LIBRARIES[id] || false,
  },
  Items: {
    getByLibraryAndKeyAsync: async (libraryID, key) => {
      lookups.push(["getByLibraryAndKey", libraryID, key]);
      return objectCache.get(items.get(libraryID + ":" + key)?.id) || items.get(libraryID + ":" + key) || false;
    },
    getAsync: async (id, options) => {
      lookups.push(["getAsync", id]);
      if (objectCache.has(id)) return objectCache.get(id);
      if (options && options.noCache) {
        for (const item of items.values()) if (item.id === id) return makeWorkItem(item);
        return false;
      }
      for (const item of items.values()) if (item.id === id) return item;
      return false;
    },
    get: () => [],
    unload: (id) => {
      objectCache.delete(id);
    },
    registerObject: (obj) => {
      objectCache.set(obj.id, obj);
    },
  },
  ItemTypes: {
    getName: (id) => TYPE_NAMES[id] || "",
    getID: (name) => {
      const entry = Object.entries(TYPE_NAMES).find(([, n]) => n === name);
      return entry ? Number(entry[0]) : false;
    },
  },
  ItemFields: {
    getID: (name) => FIELD_IDS[name] || false,
    getName: (id) => FIELD_NAMES[id] || false,
    getItemTypeFields: (id) => [...(TYPE_FIELDS[id] || [])],
    isMultiline: (id) => MULTILINE_FIELDS.has(id),
    isDate: (id) => DATE_FIELDS.has(id),
    isValidForType: (fieldID, typeID) => (TYPE_FIELDS[typeID] || []).includes(fieldID),
    getFieldIDFromTypeAndBase: (typeID, baseFieldID) => {
      for (const fieldID of TYPE_FIELDS[typeID] || []) {
        if (BASE_OF_TYPE_FIELD[fieldID] === baseFieldID) return fieldID;
      }
      return false;
    },
    getBaseIDFromTypeAndField: (typeID, fieldID) =>
      (TYPE_FIELDS[typeID] || []).includes(fieldID) ? BASE_OF_TYPE_FIELD[fieldID] || false : false,
  },
  CreatorTypes: {
    getID: (name) => CREATOR_IDS[name] || false,
    getName: (id) => CREATOR_NAMES[id] || false,
    getTypesForItemType: (id) =>
      (TYPE_CREATORS[id] || []).map((creatorID) => ({ id: creatorID, name: CREATOR_NAMES[creatorID] })),
    isValidForItemType: (creatorID, typeID) => (TYPE_CREATORS[typeID] || []).includes(creatorID),
  },
  Date: {
    isMultipart: (value) => typeof value === "string" && value.startsWith("2000-01-01 "),
    strToMultipart: (value) => "2000-01-01 " + String(value),
    multipartToStr: (value) => (typeof value === "string" && value.startsWith("2000-01-01 ") ? value.slice(11) : String(value || "")),
    isISODate: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value),
    isSQLDate: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value),
    isSQLDateTime: (value) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value),
    isoToDate: (value) => new Date(value + "T00:00:00Z"),
    dateToSQL: (date) => date.toISOString().slice(0, 19).replace("T", " "),
  },
  DB: {
    inTransaction: () => inTx,
    executeTransaction: async (fn) => {
      dbCalls.push(["executeTransaction"]);
      if (txHooks.throwBefore) throw new Error("transaction begin failure " + MARKER);
      const snapshot = snapshotDb();
      inTx = true;
      try {
        const result = await fn();
        inTx = false;
        if (txHooks.failCommit) {
          restoreDb(snapshot);
          throw new Error("transaction commit failure " + MARKER);
        }
        return result;
      } catch (error) {
        inTx = false;
        restoreDb(snapshot);
        throw error;
      }
    },
  },
};

const { outputFiles } = await build({
  stdin: {
    contents:
      'export { StreamableMCPServer } from "./streamableMCPServer";\nexport { reconcileCreatorResidue } from "./metadataWrite";\n',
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
const { StreamableMCPServer, reconcileCreatorResidue } = mod;

let clock = 1_700_000_000_000;
function newServer() {
  return new StreamableMCPServer({ metadataWrite: { now: () => clock } });
}
let server = newServer();
function setWriteEnabled(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}
setWriteEnabled(true);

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

function creator(typeName, personal = {}, extra = {}) {
  return { creatorType: typeName, ...personal, ...extra };
}
function fieldState(item) {
  const names = (TYPE_FIELDS[item.itemTypeID] || []).map((id) => FIELD_NAMES[id]);
  const obj = {};
  for (const name of names) obj[name] = item.getField(name);
  return obj;
}
function prepareArgs(item, request, extra = {}) {
  return {
    itemKey: item.key,
    mode: "minimal",
    metadataPreview: { ...request, issueWriteApproval: true },
    ...extra,
  };
}
async function prepare(item, request, extra = {}) {
  const result = await call("get_item_details", prepareArgs(item, request, extra));
  assert.equal(result.channel, "ok", JSON.stringify(result.error));
  assert.ok(result.data.metadataWriteApproval, "expected metadataWriteApproval");
  return {
    preview: result.data.metadataPreview,
    approval: result.data.metadataWriteApproval,
    data: result.data,
  };
}
async function execute(item, approval, extra = {}) {
  return call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
    ...extra,
  });
}
function okData(result, label = "call") {
  assert.equal(result.channel, "ok", label + " rpc error " + JSON.stringify(result.error));
  return result.data;
}

test("prepare issues a bound approval and keeps the legacy preview object stable", async () => {
  const item = register({ key: "MW000001", fields: { title: "Synthetic" } });
  const legacy = await call("get_item_details", {
    itemKey: item.key,
    mode: "minimal",
    metadataPreview: { fields: { title: "Synthetic Renamed" } },
  });
  const legacyData = okData(legacy);
  assert.equal("metadataWriteApproval" in legacyData, false);
  const { preview, approval } = await prepare(item, { fields: { title: "Synthetic Renamed" } });
  assert.deepEqual(preview, legacyData.metadataPreview);
  assert.equal(approval.version, 1);
  assert.equal(approval.mode, "protected_metadata_write");
  assert.equal(approval.action, "execute");
  assert.equal(typeof approval.approvalToken, "string");
  assert.ok(approval.approvalToken.length >= 32);
  assert.equal(approval.target.itemKey, item.key);
  assert.equal(approval.target.libraryID, 1);
  assert.equal(approval.target.itemID, item.id);
  assert.equal(approval.target.itemType, "journalArticle");
  assert.deepEqual(approval.changedFields, ["title"]);
  assert.equal(approval.creatorsChanged, false);
  assert.equal(approval.requiresConfirmation, true);
  assert.equal(typeof approval.targetStateDigest, "string");
  assert.equal(typeof approval.planDigest, "string");
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);
});

test("protected write requires explicit structure and never falls back to legacy direct write", async () => {
  const item = register({ key: "MW000002", fields: { title: "Before" } });
  const before = fieldState(item);
  const cases = [
    [{ itemKey: item.key, metadataWrite: "execute" }, /invalid/i],
    [{ itemKey: item.key, metadataWrite: { action: "execute" } }, /approval/i],
    [{ itemKey: item.key, metadataWrite: { action: "execute", approvalToken: 123 } }, /approval/i],
    [{ itemKey: item.key, metadataWrite: { action: "execute", approvalToken: "x", extra: true } }, /unsupported|property/i],
    [{ itemKey: item.key, metadataWrite: { action: "nope", approvalToken: "x" } }, /action/i],
    [{ itemKey: item.key, fields: { title: "Legacy" }, metadataWrite: { action: "execute", approvalToken: "x" } }, /legacy|fields|creators|mix/i],
    [{ itemKey: item.key, creators: [], metadataWrite: { action: "execute", approvalToken: "x" } }, /legacy|fields|creators|mix/i],
    [{ itemKey: item.key, itemType: "book", metadataWrite: { action: "execute", approvalToken: "x" } }, /unsupported|property/i],
    [{ itemKey: item.key, metadataWrite: { action: "execute", approvalToken: "x", fields: { title: "x" } } }, /unsupported|property/i],
  ];
  for (const [args, pattern] of cases) {
    const result = await call("write_metadata", args);
    assert.equal(result.channel, "ok", JSON.stringify(result.error));
    assert.equal(result.data.success, false);
    assert.equal(result.data.executed, false);
    assert.match(String(result.data.error && result.data.error.code), /./);
    assert.doesNotMatch(JSON.stringify(result.data), new RegExp(MARKER));
    assert.match(JSON.stringify(result.data.error), pattern);
  }
  assert.deepEqual(fieldState(item), before);
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);
});

test("write gate rejects before token lookup, target lookup or native setters", async () => {
  const item = register({ key: "MW000003", fields: { title: "Before" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  setWriteEnabled(false);
  try {
    const lookupsBefore = lookups.length;
    const result = await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
    });
    assert.equal(result.channel, "rpc");
    assert.match(result.error.message, /Write operations are currently disabled/);
    assert.equal(lookups.length, lookupsBefore);
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
  } finally {
    setWriteEnabled(true);
  }
});

test("permission, target identity and liveness rejections happen before any write", async () => {
  const readonly = register({ key: "MW000004", libraryID: 2, fields: { title: "RO" } });
  const roApproval = await prepare(readonly, { fields: { title: "RO2" } }, { libraryID: 2 });
  let result = await execute(readonly, roApproval.approval, { libraryID: 2 });
  assert.equal(okData(result).success, false);
  assert.equal(result.data.status, "conflict");

  const unknownLib = register({ key: "MW000005", libraryID: 3, fields: { title: "UL" } });
  const ulApproval = await prepare(unknownLib, { fields: { title: "UL2" } }, { libraryID: 3 });
  result = await execute(unknownLib, ulApproval.approval, { libraryID: 3 });
  assert.equal(okData(result).success, false);
  assert.equal(result.data.status, "conflict");

  const item = register({ key: "MW000006", fields: { title: "Base" } });
  const { approval } = await prepare(item, { fields: { title: "Next" } });
  // wrong key target
  result = await call("write_metadata", {
    itemKey: "MW000007",
    metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
  });
  assert.equal(okData(result).success, false);
  assert.equal(result.data.status, "conflict");
  // trashed target after prepare
  item.deleted = true;
  result = await execute(item, approval);
  assert.equal(okData(result).success, false);
  assert.equal(result.data.status, "conflict");
  item.deleted = false;
  // wrong explicit itemID
  result = await call("write_metadata", {
    itemKey: item.key,
    itemID: item.id + 999,
    metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
  });
  if (result.channel === "ok") {
    assert.equal(result.data.success, false);
  } else {
    assert.match(result.error.message, /Protected metadata write/);
  }
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);
  assert.equal(item.getField("title"), "Base");
});

test("successful field write applies only change items, verifies read-back and returns no raw values", async () => {
  const item = register({
    key: "MW000008",
    fields: { title: "Old Title", abstractNote: "Keep or replace", DOI: "10.0/old", volume: "" },
  });
  const { preview, approval } = await prepare(item, {
    fields: {
      title: "New Safe Title",
      abstractNote: "Abstract " + MARKER,
      DOI: null,
      volume: "0",
      pages: "1-9",
    },
    protectedFields: ["DOI"],
  });
  assert.equal(preview.counts.actions.protected, 1);
  const result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.equal(result.action, "metadata_write_execute");
  assert.equal(result.status, "applied");
  assert.equal(result.executed, true);
  assert.equal(result.readBackVerified, true);
  assert.deepEqual(result.data.appliedFields, ["title", "abstractNote", "volume", "pages"]);
  assert.equal(result.data.appliedCreators, false);
  assert.equal(result.data.itemKey, item.key);
  assert.equal(result.data.libraryID, 1);
  assert.equal(typeof result.data.beforeStateDigest, "string");
  assert.equal(typeof result.data.afterStateDigest, "string");
  assert.notEqual(result.data.afterStateDigest, result.data.beforeStateDigest);
  assert.equal(result.operation.undoAvailable, true);
  assert.equal(typeof result.operation.operationId, "string");
  assert.equal(result.operation.sessionBound, true);
  assert.equal(item.getField("title"), "New Safe Title");
  assert.equal(item.getField("abstractNote"), "Abstract " + MARKER);
  assert.equal(item.getField("DOI"), "10.0/old"); // protected: not written
  assert.equal(item.getField("volume"), "0");
  assert.equal(item.getField("pages"), "1-9");
  assert.equal(item._setFieldCalls, 4);
  assert.equal(item._saveCalls, 1);
  assert.ok(item._reloadCalls >= 2, "must reload for pre-check and post read-back");
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(MARKER), false, "write response must not echo raw values");
  assert.equal(serialized.includes("New Safe Title"), false);
  assert.equal(serialized.includes("10.0/old"), false);
});

test("clearing, unchanged, onlyFillEmpty skips and all-skip do not save or change modification time", async () => {
  const item = register({
    key: "MW000009",
    fields: { title: "Keep", abstractNote: "", volume: "1", pages: "2" },
  });
  const beforeModified = item.dateModified;
  // onlyFillEmpty: title/volume/pages skipped; abstractNote filled
  let { approval } = await prepare(item, {
    fields: { title: "Nope", abstractNote: "Filled", volume: "9" },
    onlyFillEmpty: true,
  });
  let result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.deepEqual(result.data.appliedFields, ["abstractNote"]);
  assert.equal(item.getField("title"), "Keep");
  assert.equal(item.getField("abstractNote"), "Filled");
  assert.equal(item.getField("volume"), "1");

  // all skipped: no save call, dateModified unchanged, reload may occur for readback
  const savesBefore = item._saveCalls;
  const setBefore = item._setFieldCalls;
  ({ approval } = await prepare(item, {
    fields: { title: "Nope", volume: "8" },
    onlyFillEmpty: true,
  }));
  result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.equal(result.status, "no_changes");
  assert.equal(result.executed, false);
  assert.equal(result.readBackVerified, true);
  assert.deepEqual(result.data.appliedFields, []);
  assert.equal(item._saveCalls, savesBefore);
  assert.equal(item._setFieldCalls, setBefore);
  assert.equal(item.dateModified, beforeModified);
  assert.equal(item.getField("title"), "Keep");

  // explicit clear
  const cleared = register({ key: "MW000010", fields: { title: "To clear", DOI: "10.1/x" } });
  ({ approval } = await prepare(cleared, { fields: { title: null, DOI: "" } }));
  result = okData(await execute(cleared, approval));
  assert.equal(result.success, true);
  assert.deepEqual(result.data.appliedFields, ["title", "DOI"]);
  assert.equal(cleared.getField("title"), "");
  assert.equal(cleared.getField("DOI"), "");
});

test("unsupported or unstable values are rejected before any setter", async () => {
  const fields = { title: "Base", abstractNote: "Abs", date: "2024-05-03", accessDate: "2024-05-03", ISBN: "9780306406157" };
  for (const [name, value, pattern] of [
    ["title", "   ", /whitespace|unstable/i],
    ["title", " padded ", /stable/i],
    ["title", "line1\nline2", /stable/i],
    ["title", "e\u0301", /stable/i],
    ["accessDate", "2024-05-03T12:00:00Z", /stable|date/i],
    ["accessDate", "CURRENT_TIMESTAMP", /stable|date/i],
    ["accessDate", "not-a-date", /stable|date/i],
  ]) {
    const item = register({ key: "MWU" + String(nextId).padStart(5, "0"), fields: { ...fields } });
    const { approval } = await prepare(item, { fields: { [name]: value } });
    const before = fieldState(item);
    const result = okData(await execute(item, approval));
    assert.equal(result.success, false, name + "=" + value);
    assert.equal(result.executed, false);
    assert.equal(result.status, "rejected");
    assert.match(result.error.code + " " + result.error.message, pattern);
    assert.deepEqual(fieldState(item), before);
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
  }
  // supported date and canonical accessDate round-trip
  const item = register({ key: "MW000011", fields: { title: "Base", date: "", accessDate: "" } });
  const { approval } = await prepare(item, { fields: { date: "2024-05-03", accessDate: "2024-05-04 10:20:30" } });
  const result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.equal(item.getField("date"), "2024-05-03");
  assert.equal(item.getField("accessDate"), "2024-05-04 10:20:30");
});

test("ordered creators, organizations, duplicate names and roles are written and read back exactly", async () => {
  const item = register({
    key: "MW000012",
    fields: { title: "Creators" },
    creators: [
      { creatorTypeID: 1, firstName: "Old", lastName: "Author", fieldMode: 0 },
      { creatorTypeID: 2, firstName: "", lastName: "Old Org", fieldMode: 1 },
    ],
  });
  const requested = [
    creator("author", { firstName: "Same", lastName: "Name" }),
    creator("editor", {}, { name: "Org " + MARKER }),
    creator("author", { firstName: "Same", lastName: "Name" }),
    creator("editor", { firstName: "Second", lastName: "Person" }),
  ];
  const { preview, approval } = await prepare(item, { creators: requested });
  assert.equal(preview.creators.action, "change");
  const result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.equal(result.data.appliedCreators, true);
  assert.deepEqual(result.data.appliedFields, []);
  const after = item.getCreators();
  assert.equal(after.length, 4);
  assert.deepEqual(after.map((c) => [c.creatorTypeID, c.fieldMode, c.firstName, c.lastName]), [
    [1, 0, "Same", "Name"],
    [2, 1, "", "Org " + MARKER],
    [1, 0, "Same", "Name"],
    [2, 0, "Second", "Person"],
  ]);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
  assert.equal(JSON.stringify(result).includes("Same"), false);

  // protectedCreators / onlyFillEmpty / unchanged never write creators
  const beforeCount = item._setCreatorsCalls;
  let prep = await prepare(item, { creators: [creator("author", { firstName: "X", lastName: "Y" })], protectedCreators: true });
  let res = okData(await execute(item, prep.approval));
  assert.equal(res.status, "no_changes");
  assert.equal(item._setCreatorsCalls, beforeCount);
  assert.equal(item.getCreators()[0].lastName, "Name");
});

test("creator name instability is rejected before setter", async () => {
  const item = register({ key: "MW000013", fields: { title: "C" } });
  const { approval } = await prepare(item, {
    creators: [creator("author", { firstName: " Padded ", lastName: "Name" })],
  });
  const result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "rejected");
  assert.match(result.error.code, /stable/i);
  assert.equal(item._setCreatorsCalls, 0);
  assert.equal(item._saveCalls, 0);
});

test("same-second external edit, null version, unsaved cache edits and stale approval all conflict without writes", async () => {
  const item = register({ key: "MW000014", fields: { title: "Before", abstractNote: "A" }, version: null });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  manualDbEdit(item, "title", "Manual Same Second");
  let result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "conflict");
  assert.equal(result.executed, false);
  assert.equal(result.error.code, "item_changed");
  assert.equal(item.getField("title"), "Manual Same Second"); // refreshed from DB during conflict check
  assert.equal(dbRows.get(item.id).fields.title, "Manual Same Second");
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);

  // token replay after a conflict is still consumed
  const replay = okData(await execute(item, approval));
  assert.equal(replay.success, false);
  assert.equal(replay.status, "rejected");
  assert.match(replay.error.code, /already_used|consumed/i);
  assert.equal(item._setFieldCalls, 0);

  // unsaved in-memory edits block execution and are not saved
  const dirty = register({ key: "MW000015", fields: { title: "Saved" } });
  const prep = await prepare(dirty, { fields: { title: "New" } });
  dirty.setField("title", "Unsaved Local");
  const savesBefore = dirty._saveCalls;
  result = okData(await execute(dirty, prep.approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "conflict");
  assert.match(result.error.code, /unsaved/i);
  assert.equal(dirty._saveCalls, savesBefore);
  assert.equal(dbRows.get(dirty.id).fields.title, "Saved");

  // expired approval
  const exp = register({ key: "MW000016", fields: { title: "Exp" } });
  const prepExp = await prepare(exp, { fields: { title: "Next" } });
  clock += 11 * 60 * 1000;
  result = okData(await execute(exp, prepExp.approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "expired");
  assert.equal(exp._setFieldCalls, 0);
  assert.equal(exp._saveCalls, 0);
  clock += 11 * 60 * 1000;
});

test("duplicate submission after success is rejected and never writes twice", async () => {
  const item = register({ key: "MW000017", fields: { title: "First" } });
  const { approval } = await prepare(item, { fields: { title: "Second" } });
  const first = okData(await execute(item, approval));
  assert.equal(first.success, true);
  const setCalls = item._setFieldCalls;
  const saveCalls = item._saveCalls;
  const second = okData(await execute(item, approval));
  assert.equal(second.success, false);
  assert.equal(second.status, "rejected");
  assert.match(second.error.code, /already_used|consumed/i);
  assert.equal(item._setFieldCalls, setCalls);
  assert.equal(item._saveCalls, saveCalls);
  assert.equal(item.getField("title"), "Second");
});

test("setter failure mid-way rolls back transaction and leaves no partial cache pollution", async () => {
  const item = register({ key: "MW000018", fields: { title: "Before", abstractNote: "OldAbs", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "Next", abstractNote: "NewAbs", volume: "2" } });
  item._hooks.setFieldFailsAt = 2;
  const before = fieldState(item);
  const result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "failed");
  assert.equal(result.executed, false);
  assert.equal(result.error.code, "write_failed");
  assert.deepEqual(fieldState(item), before, "cache must be restored after rollback");
  assert.equal(item.hasChanged(), false);
  assert.equal(item._saveCalls, 0);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("save and transaction commit failures roll back and report not executed", async () => {
  for (const [mode, key] of [["save", "MW000019"], ["commit", "MW000020"], ["begin", "MW000021"]]) {
    const item = register({ key, fields: { title: "Before" } });
    const { approval } = await prepare(item, { fields: { title: "After" } });
    if (mode === "save") item._hooks.saveFails = true;
    if (mode === "commit") txHooks.failCommit = true;
    if (mode === "begin") txHooks.throwBefore = true;
    try {
      const result = okData(await execute(item, approval));
      assert.equal(result.success, false, mode);
      assert.equal(result.executed, false, mode);
      assert.notEqual(result.status, "applied", mode);
      assert.equal(item.getField("title"), "Before", mode);
      assert.equal(item.hasChanged(), false, mode);
      assert.equal(dbRows.get(item.id).fields.title, "Before", mode);
      assert.equal(JSON.stringify(result).includes(MARKER), false);
    } finally {
      txHooks.failCommit = false;
      txHooks.throwBefore = false;
    }
  }
  // distinct item for 'save' mode key collision guard
});

test("committed write with failed or mismatched read-back is not reported as success", async () => {
  const item = register({ key: "MW000022", fields: { title: "Before" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  item._hooks.reloadFailsAfterSave = true;
  const result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.executed, true);
  assert.equal(result.status, "committed_unverified");
  assert.equal(result.readBackVerified, false);
  assert.equal(dbRows.get(item.id).fields.title, "After");
  // token is consumed, no blind retry
  const retry = okData(await execute(item, approval));
  assert.equal(retry.success, false);
  assert.match(retry.error.code, /already_used|consumed/i);

  const item2 = register({ key: "MW000023", fields: { title: "Before" } });
  const prep2 = await prepare(item2, { fields: { title: "After" } });
  item2._hooks.corruptOnSave = (it, row) => {
    row.fields.title = "Silently Normalized";
  };
  const result2 = okData(await execute(item2, prep2.approval));
  assert.equal(result2.success, false);
  assert.equal(result2.executed, true);
  assert.equal(result2.status, "committed_unverified");
  assert.equal(result2.readBackVerified, false);
});

test("undo preview/execute restores only changed values, verifies read-back, and rejects later manual edits", async () => {
  const item = register({
    key: "MW000024",
    fields: { title: "Before", abstractNote: "AbsBefore", DOI: "10.0/keep" },
    creators: [{ creatorTypeID: 1, firstName: "Old", lastName: "Name", fieldMode: 0 }],
  });
  const originalFields = fieldState(item);
  const originalCreators = item.getCreators();
  const { approval } = await prepare(item, {
    fields: { title: "After", abstractNote: null },
    creators: [
      creator("author", { firstName: "New", lastName: "Person" }),
      creator("editor", {}, { name: "New Org" }),
    ],
  });
  const written = okData(await execute(item, approval));
  assert.equal(written.success, true);
  const opId = written.operation.operationId;

  const previewRes = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: opId },
  }));
  assert.equal(previewRes.success, true);
  assert.equal(previewRes.action, "metadata_undo_preview");
  assert.equal(previewRes.executed, false);
  assert.equal(previewRes.undoPreview.status, "undo_ready");
  assert.equal(previewRes.undoPreview.executable, true);
  assert.deepEqual(previewRes.undoPreview.restoreFields, ["title", "abstractNote"]);
  assert.equal(previewRes.undoPreview.restoreCreators, true);
  assert.equal(typeof previewRes.undoPreview.undoToken, "string");

  const undone = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoExecute", undoToken: previewRes.undoPreview.undoToken },
  }));
  assert.equal(undone.success, true);
  assert.equal(undone.action, "metadata_undo_execute");
  assert.equal(undone.status, "restored");
  assert.equal(undone.executed, true);
  assert.equal(undone.readBackVerified, true);
  assert.deepEqual(fieldState(item), originalFields);
  assert.deepEqual(item.getCreators(), originalCreators);
  assert.equal(item.getField("DOI"), "10.0/keep");

  // operation is single-use; duplicate undo preview/execute rejected
  const again = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: opId },
  }));
  assert.equal(again.success, false);
  assert.equal(again.undoPreview.status, "already_undone");
  const dupExec = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoExecute", undoToken: previewRes.undoPreview.undoToken },
  }));
  assert.equal(dupExec.success, false);
  assert.equal(dupExec.executed, false);

  // later manual edit blocks undo and causes conflict
  const item2 = register({ key: "MW000025", fields: { title: "A", abstractNote: "B" } });
  const p2 = await prepare(item2, { fields: { title: "C" } });
  const w2 = okData(await execute(item2, p2.approval));
  assert.equal(w2.success, true);
  const preview2 = okData(await call("write_metadata", {
    itemKey: item2.key,
    metadataWrite: { action: "undoPreview", operationId: w2.operation.operationId },
  }));
  assert.equal(preview2.success, true);
  assert.equal(typeof preview2.undoPreview.undoToken, "string");
  manualDbEdit(item2, "abstractNote", "Later Manual Edit");
  const undoAfterEdit = okData(await call("write_metadata", {
    itemKey: item2.key,
    metadataWrite: { action: "undoPreview", operationId: w2.operation.operationId },
  }));
  assert.equal(undoAfterEdit.success, false);
  assert.equal(undoAfterEdit.undoPreview.status, "undo_conflict");
  assert.equal(undoAfterEdit.undoPreview.executable, false);
  assert.equal(typeof undoAfterEdit.undoPreview.undoToken, "undefined");
  const execConf = okData(await call("write_metadata", {
    itemKey: item2.key,
    metadataWrite: { action: "undoExecute", undoToken: preview2.undoPreview.undoToken },
  }));
  assert.equal(execConf.success, false);
  assert.equal(execConf.status, "conflict");
  assert.equal(item2.getField("title"), "C");
  assert.equal(dbRows.get(item2.id).fields.title, "C");
  assert.equal(dbRows.get(item2.id).fields.abstractNote, "Later Manual Edit");
});

test("undo preview/execute reject expired, unknown, wrong-target and session-lost records", async () => {
  const item = register({ key: "MW000026", fields: { title: "A" } });
  const p = await prepare(item, { fields: { title: "B" } });
  const w = okData(await execute(item, p.approval));
  const opId = w.operation.operationId;

  // wrong target locator
  let result = okData(await call("write_metadata", {
    itemKey: "WRONGKEY",
    metadataWrite: { action: "undoPreview", operationId: opId },
  }));
  assert.equal(result.success, false);
  assert.equal(result.status, "rejected");

  // expired operation
  clock += 31 * 60 * 1000;
  result = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: opId },
  }));
  assert.equal(result.success, false);
  assert.equal(result.undoPreview.status, "undo_expired");
  clock += 31 * 60 * 1000;

  // unknown operation and unknown token
  result = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: "unknown-op" },
  }));
  assert.equal(result.success, false);
  result = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoExecute", undoToken: "unknown-token" },
  }));
  assert.equal(result.success, false);

  // restart: a fresh server has an empty registry and rejects existing tokens safely
  const fresh = newServer();
  result = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "execute", approvalToken: p.approval.approvalToken },
  }, fresh));
  assert.equal(result.success, false);
  assert.equal(result.status, "rejected");
  assert.match(result.error.code, /unknown/i);

  // new server loses operation records too
  const item2 = register({ key: "MW000027", fields: { title: "A" } });
  const p2 = await prepare(item2, { fields: { title: "B" } });
  const w2 = okData(await execute(item2, p2.approval));
  const fresh2 = newServer();
  result = okData(await call("write_metadata", {
    itemKey: item2.key,
    metadataWrite: { action: "undoPreview", operationId: w2.operation.operationId },
  }, fresh2));
  assert.equal(result.success, false);
  assert.equal(result.status, "rejected");
  assert.match(result.error.code, /unknown/i);
});

test("undo write failure rolls back atomically and does not corrupt state", async () => {
  const item = register({ key: "MW000028", fields: { title: "Before", abstractNote: "A" } });
  const before = fieldState(item);
  const p = await prepare(item, { fields: { title: "After" } });
  const w = okData(await execute(item, p.approval));
  const preview = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: w.operation.operationId },
  }));
  assert.equal(preview.success, true);
  item._hooks.saveFails = true;
  const result = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoExecute", undoToken: preview.undoPreview.undoToken },
  }));
  assert.equal(result.success, false);
  assert.equal(result.status, "failed");
  assert.equal(result.executed, false);
  assert.notDeepEqual(fieldState(item), before);
  assert.equal(item.getField("title"), "After");
  assert.equal(item.hasChanged(), false);
  assert.equal(dbRows.get(item.id).fields.title, "After");
});

test("protected responses, errors and logs never echo dynamic request markers", async () => {
  logs.ztoolkit.length = 0;
  logs.zotero.length = 0;
  const item = register({ key: "MW000029", fields: { title: "Base" } });
  // marker in unknown field name: prepare must reject with sanitized error
  let res = await call("get_item_details", {
    itemKey: item.key,
    mode: "minimal",
    metadataPreview: { fields: { [MARKER]: "value" }, issueWriteApproval: true },
  });
  assert.equal(res.channel, "rpc");
  assert.equal(JSON.stringify(res).includes(MARKER), false, "prepare error echoed marker");
  // marker in approvalToken / extra property: execute rejects safely
  res = await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "execute", approvalToken: MARKER },
  });
  assert.equal(res.channel, "ok");
  assert.equal(res.data.success, false);
  assert.equal(JSON.stringify(res.data).includes(MARKER), false, "execute error echoed marker");
  // marker in creator name and field value: successful write response must not echo
  const p = await prepare(item, {
    fields: { title: "Value " + MARKER },
    creators: [creator("author", { firstName: MARKER, lastName: "Family" })],
  });
  const w = okData(await execute(item, p.approval));
  assert.equal(w.success, true);
  assert.equal(JSON.stringify(w).includes(MARKER), false, "write response echoed marker");
  const allLogs = logs.ztoolkit.concat(logs.zotero).join("\n");
  assert.equal(allLogs.includes(MARKER), false, "logs echoed marker");
  assert.equal(item.getField("title"), "Value " + MARKER);
});


test("pure creator reorder and role change are written in order and restored by undo", async () => {
  const item = register({
    key: "MW000030",
    fields: { title: "Order" },
    creators: [
      { creatorTypeID: 1, firstName: "First", lastName: "Author", fieldMode: 0 },
      { creatorTypeID: 1, firstName: "Second", lastName: "Author", fieldMode: 0 },
      { creatorTypeID: 2, firstName: "", lastName: "Org", fieldMode: 1 },
    ],
  });
  const original = item.getCreators();
  const p = await prepare(item, {
    creators: [
      creator("editor", { firstName: "First", lastName: "Author" }),
      creator("author", {}, { name: "Org" }),
      creator("author", { firstName: "Second", lastName: "Author" }),
    ],
  });
  assert.equal(p.preview.creators.orderChanged, true);
  assert.equal(p.preview.creators.roleChanged, true);
  const w = okData(await execute(item, p.approval));
  assert.equal(w.success, true);
  assert.equal(w.readBackVerified, true);
  assert.deepEqual(
    item.getCreators().map((c) => [c.creatorTypeID, c.fieldMode, c.firstName, c.lastName]),
    [
      [2, 0, "First", "Author"],
      [1, 1, "", "Org"],
      [1, 0, "Second", "Author"],
    ],
  );
  const preview = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: w.operation.operationId },
  }));
  assert.equal(preview.success, true);
  const undone = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoExecute", undoToken: preview.undoPreview.undoToken },
  }));
  assert.equal(undone.success, true);
  assert.deepEqual(item.getCreators(), original);
  assert.equal(item.getField("title"), "Order");
});

test("field aliases resolve to the type-specific field and protected aliases are skipped", async () => {
  const item = register({
    key: "MW000031",
    typeID: 3,
    fields: { title: "Chapter", bookTitle: "Old Book" },
  });
  const { preview, approval } = await prepare(item, {
    fields: { publicationTitle: "New Book", title: "New Chapter" },
    protectedFields: ["bookTitle"],
  });
  assert.equal(preview.fields.find((f) => f.requestedName === "publicationTitle").action, "protected");
  assert.equal(preview.fields.find((f) => f.field === "title").action, "change");
  const result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.deepEqual(result.data.appliedFields, ["title"]);
  assert.equal(item.getField("title"), "New Chapter");
  assert.equal(item.getField("bookTitle"), "Old Book");
});

test("creator setter failure rolls back fields already applied in the same transaction", async () => {
  const item = register({
    key: "MW000032",
    fields: { title: "Before" },
    creators: [{ creatorTypeID: 1, firstName: "Old", lastName: "Name", fieldMode: 0 }],
  });
  const { approval } = await prepare(item, {
    fields: { title: "After" },
    creators: [creator("author", { firstName: "New", lastName: "Person" })],
  });
  item._hooks.setCreatorsFails = true;
  const before = fieldState(item);
  const beforeCreators = item.getCreators();
  const beforeLogCount = logs.ztoolkit.length + logs.zotero.length;
  const result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "failed");
  assert.equal(result.executed, false);
  assert.deepEqual(fieldState(item), before);
  assert.deepEqual(item.getCreators(), beforeCreators);
  assert.equal(item.hasChanged(), false);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(JSON.stringify(result).includes(MARKER), false);
  const newLogs = logs.ztoolkit.concat(logs.zotero).slice(beforeLogCount).join("\n");
  assert.equal(newLogs.includes(MARKER), false);
});

test("target type or library change after approval is rejected without writes", async () => {
  const item = register({ key: "MW000033", fields: { title: "Base" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  // explicit wrong library selector
  let result = okData(await call("write_metadata", {
    itemKey: item.key,
    libraryID: 2,
    metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
  }));
  assert.equal(result.success, false);
  assert.equal(result.status, "conflict");
  // target type changed in DB after preview (same key, same library)
  manualDbEdit(item, "title", "Base");
  const row = dbRows.get(item.id);
  row.itemTypeID = 2;
  result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.status, "conflict");
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);
  assert.equal(dbRows.get(item.id).fields.title, "Base");
});

test("legacy write_metadata fields/creators keep working when metadataWrite is absent", async () => {
  const item = register({ key: "MW000034", fields: { title: "Legacy" } });
  const result = await call("write_metadata", {
    itemKey: item.key,
    fields: { title: "Legacy Updated" },
  });
  const data = okData(result);
  assert.equal(data.success, true);
  assert.equal(data.data.itemKey, item.key);
  assert.equal(item.getField("title"), "Legacy Updated");
  assert.equal(item._setFieldCalls, 1);
});

test("preview with issueWriteApproval stays read-only and refuses a dirty item at approval time", async () => {
  const item = register({ key: "MW000035", fields: { title: "Clean" } });
  const { preview } = await prepare(item, { fields: { title: "Next" } });
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);
  item.setField("title", "Dirty");
  const result = await call("get_item_details", prepareArgs(item, { fields: { title: "Next" } }));
  assert.equal(result.channel, "rpc");
  assert.match(result.error.message, /Protected metadata write preview failed/);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

// --- M03c-FIX independent regression tests (A-E) ---

function duringTransaction(fn) {
  const original = Zotero.DB.executeTransaction;
  Zotero.DB.executeTransaction = async (cb) =>
    original(async () => {
      fn();
      return cb();
    });
  return () => {
    Zotero.DB.executeTransaction = original;
  };
}

async function protectedUndoSetup(key) {
  const item = register({ key, fields: { title: "Before", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  const written = okData(await execute(item, approval));
  assert.equal(written.success, true);
  const preview = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
  }));
  assert.equal(preview.success, true);
  return { item, undoToken: preview.undoPreview.undoToken };
}

test("FIX-A execute re-checks gate, library permission and approval expiry inside the transaction", async () => {
  const savedClock = clock;
  try {
    for (const [name, fault] of [
      ["gate", () => setWriteEnabled(false)],
      ["permission", () => { LIBRARIES[1].editable = false; }],
      ["expire", () => { clock += 11 * 60 * 1000; }],
    ]) {
      LIBRARIES[1].editable = true;
      setWriteEnabled(true);
      clock = savedClock;
      const item = register({ key: "MWF-A" + name.slice(0, 4).toUpperCase(), fields: { title: "Base" } });
      const { approval } = await prepare(item, { fields: { title: "Changed" } });
      const restore = duringTransaction(fault);
      const result = okData(await execute(item, approval));
      restore();
      assert.equal(result.success, false, name);
      assert.equal(result.executed, false, name);
      assert.equal(item._setFieldCalls, 0, name);
      assert.equal(item._saveCalls, 0, name);
      assert.equal(dbRows.get(item.id).fields.title, "Base", name);
      assert.equal(item.getField("title"), "Base", name);
    }
  } finally {
    LIBRARIES[1].editable = true;
    setWriteEnabled(true);
    clock = savedClock;
  }
});

test("FIX-A undoExecute re-checks gate, library permission and token/operation expiry inside the transaction", async () => {
  const savedClock = clock;
  try {
    for (const [name, fault] of [
      ["gate", () => setWriteEnabled(false)],
      ["permission", () => { LIBRARIES[1].editable = false; }],
      ["expire", () => { clock += 11 * 60 * 1000; }],
    ]) {
      LIBRARIES[1].editable = true;
      setWriteEnabled(true);
      clock = savedClock;
      const { item, undoToken } = await protectedUndoSetup("MWF-U" + name.slice(0, 4).toUpperCase());
      const setsBefore = item._setFieldCalls;
      const savesBefore = item._saveCalls;
      const restore = duringTransaction(fault);
      const result = okData(await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoExecute", undoToken },
      }));
      restore();
      assert.equal(result.success, false, name);
      assert.equal(result.executed, false, name);
      assert.equal(item._setFieldCalls, setsBefore, name);
      assert.equal(item._saveCalls, savesBefore, name);
      assert.equal(dbRows.get(item.id).fields.title, "After", name);
    }
  } finally {
    LIBRARIES[1].editable = true;
    setWriteEnabled(true);
    clock = savedClock;
  }
});

test("FIX-B unsaved edits appearing during the transaction are preserved and block execute/undo", async () => {
  // execute: dirty edit injected during transaction
  {
    const item = register({ key: "MWF-BDEXEC", fields: { title: "Base" } });
    const { approval } = await prepare(item, { fields: { title: "After" } });
    const restore = duringTransaction(() => {
      item._fields.title = "Unsaved";
      item._dirty = true;
    });
    const result = okData(await execute(item, approval));
    restore();
    assert.equal(result.success, false);
    assert.match(result.error.code, /unsaved/i);
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
    assert.equal(item._fields.title, "Unsaved");
    assert.equal(item._dirty, true);
    assert.equal(dbRows.get(item.id).fields.title, "Base");
  }
  // execute: hasChanged throws -> unknown is never treated as clean, cache preserved
  {
    const item = register({ key: "MWF-BDUNK", fields: { title: "Base" } });
    const { approval } = await prepare(item, { fields: { title: "After" } });
    item._fields.title = "Unsaved";
    item._dirty = true;
    const original = item.hasChanged;
    item.hasChanged = () => { throw new Error("dirty unknown " + MARKER); };
    try {
      const result = okData(await execute(item, approval));
      assert.equal(result.success, false);
      assert.match(result.error.code, /unsaved/i);
      assert.equal(item._setFieldCalls, 0);
      assert.equal(item._saveCalls, 0);
      assert.equal(item._fields.title, "Unsaved");
      assert.equal(item._dirty, true);
      assert.equal(JSON.stringify(result).includes(MARKER), false);
    } finally {
      item.hasChanged = original;
    }
  }
  // undoExecute: dirty edit injected during transaction
  {
    const { item, undoToken } = await protectedUndoSetup("MWF-BDUNDO");
    const setsBefore = item._setFieldCalls;
    const savesBefore = item._saveCalls;
    const restore = duringTransaction(() => {
      item._fields.title = "Unsaved";
      item._dirty = true;
    });
    const result = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoExecute", undoToken },
    }));
    restore();
    assert.equal(result.success, false);
    assert.match(result.error.code, /unsaved/i);
    assert.equal(item._setFieldCalls, setsBefore);
    assert.equal(item._saveCalls, savesBefore);
    assert.equal(item._fields.title, "Unsaved");
    assert.equal(item._dirty, true);
    assert.equal(dbRows.get(item.id).fields.title, "After");
  }
});

test("FIX-C misspelled protected envelope never falls back to legacy direct write", async () => {
  const item = register({ key: "MWF-CMISS", fields: { title: "Base" } });
  const before = fieldState(item);
  for (const args of [
    { itemKey: item.key, fields: { title: "Updated" }, metadataWrit: { action: "execute" } },
    { itemKey: item.key, fields: { title: "Updated" }, metaDataWrite: { action: "execute" } },
    { itemKey: item.key, creators: [], metadataWrit: { action: "execute" } },
    { itemKey: item.key, fields: { title: "Updated" }, extraTopLevel: true },
  ]) {
    const result = await call("write_metadata", args);
    const rejected = result.channel === "rpc" || result.data?.success === false;
    assert.equal(rejected, true, JSON.stringify(args));
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
    assert.deepEqual(fieldState(item), before);
    assert.equal(dbRows.get(item.id).fields.title, "Base");
  }
  // legal legacy call with explicit matching itemID still works
  const legacy = okData(await call("write_metadata", {
    itemKey: item.key,
    itemID: item.id,
    fields: { title: "Legacy Explicit" },
  }));
  assert.equal(legacy.success, true);
  assert.equal(item.getField("title"), "Legacy Explicit");
});

test("FIX-C protected explicit itemID must match the native resolved item for execute and undo", async () => {
  const item = register({ key: "MWF-CID", fields: { title: "Base" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  const originalLookup = Zotero.Items.getAsync;
  Zotero.Items.getAsync = async () => item;
  try {
    const mismatch = await call("write_metadata", {
      itemKey: item.key,
      itemID: item.id + 999,
      metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
    });
    assert.equal(mismatch.channel, "rpc");
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
    assert.equal(dbRows.get(item.id).fields.title, "Base");
  } finally {
    Zotero.Items.getAsync = originalLookup;
  }
  const matched = okData(await call("write_metadata", {
    itemKey: item.key,
    itemID: item.id,
    metadataWrite: { action: "execute", approvalToken: approval.approvalToken },
  }));
  assert.equal(matched.success, true);
  assert.equal(item.getField("title"), "After");
  const preview = okData(await call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoPreview", operationId: matched.operation.operationId },
  }));
  Zotero.Items.getAsync = async () => item;
  try {
    const undoMismatch = await call("write_metadata", {
      itemKey: item.key,
      itemID: item.id + 999,
      metadataWrite: { action: "undoExecute", undoToken: preview.undoPreview.undoToken },
    });
    assert.equal(undoMismatch.channel, "rpc");
    assert.equal(dbRows.get(item.id).fields.title, "After");
    assert.equal(item.getField("title"), "After");
  } finally {
    Zotero.Items.getAsync = originalLookup;
  }
});

test("FIX-D silently rejected setter rolls back all fields before commit", async () => {
  const item = register({ key: "MWF-DSIL", fields: { title: "Base", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "New", volume: "2" } });
  const originalSet = item.setField;
  item.setField = (name, value) => (name === "volume" ? false : originalSet(name, value));
  try {
    const result = okData(await execute(item, approval));
    assert.equal(result.success, false);
    assert.equal(result.status, "failed");
    assert.equal(result.executed, false);
    assert.equal(item._saveCalls, 0);
    assert.equal(dbRows.get(item.id).fields.title, "Base");
    assert.equal(dbRows.get(item.id).fields.volume, "1");
    assert.equal(item.getField("title"), "Base");
    assert.equal(item.getField("volume"), "1");
    assert.equal(item.hasChanged(), false);
  } finally {
    item.setField = originalSet;
  }
});

test("FIX-D unrestorable pre-write accessDate is rejected before any setter", async () => {
  const item = register({ key: "MWF-DIRR", fields: { title: "Base", accessDate: "legacy raw value" } });
  const { approval } = await prepare(item, { fields: { accessDate: "2024-01-01" } });
  const before = fieldState(item);
  const result = okData(await execute(item, approval));
  assert.equal(result.success, false);
  assert.equal(result.executed, false);
  assert.match(result.error.code, /stable|date/i);
  assert.equal(item._setFieldCalls, 0);
  assert.equal(item._saveCalls, 0);
  assert.deepEqual(fieldState(item), before);
  assert.equal(dbRows.get(item.id).fields.accessDate, before.accessDate || undefined);
});

test("FIX-D undo commit-then-throw is never reported as cleanly unexecuted", async () => {
  const { item, undoToken } = await protectedUndoSetup("MWF-DUNDO");
  const original = Zotero.DB.executeTransaction;
  Zotero.DB.executeTransaction = async (cb) => {
    await original(cb);
    throw new Error("after undo commit " + MARKER);
  };
  let result;
  try {
    result = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoExecute", undoToken },
    }));
  } finally {
    Zotero.DB.executeTransaction = original;
  }
  assert.equal(result.success, false);
  assert.equal(result.executed === false, false);
  assert.ok(["uncertain", "committed_unverified"].includes(result.status), result.status);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX-E unreadable tags or collections are rejected as protected state", async () => {
  const item = register({ key: "MWF-ETAG", fields: { title: "Base" } });
  const originalTags = item.getTags;
  item.getTags = () => { throw new Error("tags native failure " + MARKER); };
  try {
    const result = await call("get_item_details", prepareArgs(item, { fields: { title: "After" } }));
    assert.equal(result.channel, "rpc");
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    assert.equal(logs.ztoolkit.concat(logs.zotero).join("\n").includes(MARKER), false);
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
    assert.equal(dbRows.get(item.id).fields.title, "Base");
  } finally {
    item.getTags = originalTags;
  }
  const item2 = register({ key: "MWF-ECOL", fields: { title: "Base" } });
  const { approval } = await prepare(item2, { fields: { title: "After" } });
  const originalCols = item2.getCollections;
  item2.getCollections = () => { throw new Error("collections native failure " + MARKER); };
  try {
    const result = okData(await execute(item2, approval));
    assert.equal(result.success, false);
    assert.equal(item2._setFieldCalls, 0);
    assert.equal(item2._saveCalls, 0);
    assert.equal(dbRows.get(item2.id).fields.title, "Base");
    assert.equal(JSON.stringify(result).includes(MARKER), false);
  } finally {
    item2.getCollections = originalCols;
  }
});

test("FIX-E protected preparation redacts nested detail errors and logs in complete mode", async () => {
  const item = register({ key: "MWF-EPREP", fields: { title: "Base" } });
  const logsBefore = logs.ztoolkit.length + logs.zotero.length;
  const originalTags = item.getTags;
  item.getTags = () => { throw new Error("nested tags failure " + MARKER); };
  try {
    const result = await call("get_item_details", prepareArgs(item, { fields: { title: "After" } }, { mode: "complete" }));
    assert.equal(result.channel, "rpc");
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    assert.equal(logs.ztoolkit.concat(logs.zotero).join("\n").includes(MARKER), false);
    assert.equal(item._setFieldCalls, 0);
    assert.equal(item._saveCalls, 0);
  } finally {
    item.getTags = originalTags;
  }
  // detail formatting itself (notes/attachments) with issueWriteApproval succeeds safely
  const item2 = register({ key: "MWF-EPREP2", fields: { title: "Base" } });
  const originalNotes = item2.getNotes;
  item2.getNotes = () => { throw new Error("nested notes failure " + MARKER); };
  try {
    const result = await call("get_item_details", prepareArgs(item2, { fields: { title: "After" } }, { mode: "complete" }));
    assert.equal(result.channel, "ok", JSON.stringify(result.error));
    assert.ok(result.data.metadataWriteApproval, "approval expected when core state is readable");
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    assert.equal(logs.ztoolkit.concat(logs.zotero).slice(logsBefore).join("\n").includes(MARKER), false);
    assert.equal(item2._setFieldCalls, 0);
    assert.equal(item2._saveCalls, 0);
  } finally {
    item2.getNotes = originalNotes;
  }
});

// --- M03c-FIX2 independent regression tests (A1/A2 async re-authorization, B post-commit edit protection) ---

function wrapFirstReload(item, after) {
  const original = item.reload.bind(item);
  let hits = 0;
  item.reload = async (...args) => {
    const result = await original(...args);
    if (hits === 0) {
      hits += 1;
      after();
    }
    return result;
  };
  return {
    hits: () => hits,
    restore: () => {
      item.reload = original;
    },
  };
}

function afterTransactionCommit(fn) {
  const original = Zotero.DB.executeTransaction;
  Zotero.DB.executeTransaction = async (cb) => {
    const result = await original(cb);
    fn();
    return result;
  };
  return () => {
    Zotero.DB.executeTransaction = original;
  };
}

test("FIX2-A1 execute re-checks approval expiry after the transaction reload await", async () => {
  const savedClock = clock;
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  try {
    const item = register({ key: "MWF2-ETTL", fields: { title: "Base" } });
    const { approval } = await prepare(item, { fields: { title: "After" } });
    const wrap = wrapFirstReload(item, () => {
      clock += 11 * 60 * 1000;
    });
    try {
      const result = okData(await execute(item, approval));
      assert.equal(wrap.hits(), 1);
      assert.equal(result.success, false);
      assert.equal(result.executed, false);
      assert.match(result.error.code, /expired/);
      assert.equal(item._setFieldCalls, 0);
      assert.equal(item._saveCalls, 0);
      assert.equal(dbRows.get(item.id).fields.title, "Base");
      assert.equal(item.getField("title"), "Base");
      const replay = okData(await execute(item, approval));
      assert.equal(replay.success, false);
      assert.equal(replay.executed, false);
      assert.equal(item._setFieldCalls, 0);
      assert.equal(item._saveCalls, 0);
      assert.equal(dbRows.get(item.id).fields.title, "Base");
    } finally {
      wrap.restore();
    }
  } finally {
    clock = savedClock;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }
});

test("FIX2-A1 undo re-checks undo token expiry after the transaction reload await", async () => {
  const savedClock = clock;
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  try {
    const { item, undoToken } = await protectedUndoSetup("MWF2-UTTL");
    const wrap = wrapFirstReload(item, () => {
      clock += 11 * 60 * 1000;
    });
    try {
      const result = okData(await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoExecute", undoToken },
      }));
      assert.equal(wrap.hits(), 1);
      assert.equal(result.success, false);
      assert.equal(result.executed, false);
      assert.match(result.error.code, /expired/);
      assert.equal(item._setFieldCalls, 1);
      assert.equal(item._saveCalls, 1);
      assert.equal(dbRows.get(item.id).fields.title, "After");
      const replay = okData(await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoExecute", undoToken },
      }));
      assert.equal(replay.success, false);
      assert.equal(replay.executed, false);
      assert.equal(dbRows.get(item.id).fields.title, "After");
      assert.equal(item._setFieldCalls, 1);
      assert.equal(item._saveCalls, 1);
    } finally {
      wrap.restore();
    }
  } finally {
    clock = savedClock;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }
});

test("FIX2-A1 undo rejects when operation window expires before the undo token during reload", async () => {
  const savedClock = clock;
  const savedServer = server;
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  try {
    server = new StreamableMCPServer({
      metadataWrite: { now: () => clock, undoTtlMs: 2 * 60 * 1000, undoTokenTtlMs: 10 * 60 * 1000 },
    });
    const { item, undoToken } = await protectedUndoSetup("MWF2-UOPW");
    const wrap = wrapFirstReload(item, () => {
      clock += 3 * 60 * 1000;
    });
    try {
      const result = okData(await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoExecute", undoToken },
      }));
      assert.equal(wrap.hits(), 1);
      assert.equal(result.success, false);
      assert.equal(result.executed, false);
      assert.match(result.error.code, /expired/);
      assert.equal(item._setFieldCalls, 1);
      assert.equal(item._saveCalls, 1);
      assert.equal(dbRows.get(item.id).fields.title, "After");
    } finally {
      wrap.restore();
    }
  } finally {
    server = savedServer;
    clock = savedClock;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }
});

test("FIX2-A2 execute re-checks gate and library permission after the transaction reload await", async () => {
  const savedClock = clock;
  try {
    for (const [name, mutate] of [
      ["GATE", () => setWriteEnabled(false)],
      ["PERM", () => { LIBRARIES[1].editable = false; }],
      ["UNKN", () => { LIBRARIES[1].editable = undefined; }],
    ]) {
      setWriteEnabled(true);
      LIBRARIES[1].editable = true;
      clock = savedClock;
      const item = register({ key: "MWF2-E" + name, fields: { title: "Base" } });
      const { approval } = await prepare(item, { fields: { title: "After" } });
      const wrap = wrapFirstReload(item, mutate);
      try {
        const result = okData(await execute(item, approval));
        assert.equal(wrap.hits(), 1, name);
        assert.equal(result.success, false, name);
        assert.equal(result.executed, false, name);
        assert.equal(item._setFieldCalls, 0, name);
        assert.equal(item._saveCalls, 0, name);
        assert.equal(dbRows.get(item.id).fields.title, "Base", name);
        assert.equal(item.hasChanged(), false, name);
      } finally {
        wrap.restore();
        setWriteEnabled(true);
        LIBRARIES[1].editable = true;
      }
    }
  } finally {
    clock = savedClock;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }
});

test("FIX2-A2 undo re-checks gate and library permission after the transaction reload await", async () => {
  const savedClock = clock;
  try {
    for (const [name, mutate] of [
      ["GATE", () => setWriteEnabled(false)],
      ["PERM", () => { LIBRARIES[1].editable = false; }],
      ["UNKN", () => { LIBRARIES[1].editable = undefined; }],
    ]) {
      setWriteEnabled(true);
      LIBRARIES[1].editable = true;
      clock = savedClock;
      const { item, undoToken } = await protectedUndoSetup("MWF2-U" + name);
      const wrap = wrapFirstReload(item, mutate);
      try {
        const result = okData(await call("write_metadata", {
          itemKey: item.key,
          metadataWrite: { action: "undoExecute", undoToken },
        }));
        assert.equal(wrap.hits(), 1, name);
        assert.equal(result.success, false, name);
        assert.equal(result.executed, false, name);
        assert.equal(item._setFieldCalls, 1, name);
        assert.equal(item._saveCalls, 1, name);
        assert.equal(dbRows.get(item.id).fields.title, "After", name);
        assert.equal(item.hasChanged(), false, name);
      } finally {
        wrap.restore();
        setWriteEnabled(true);
        LIBRARIES[1].editable = true;
      }
    }
  } finally {
    clock = savedClock;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }
});

test("FIX2-B execute preserves an external unsaved edit added after commit", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF2-BEXE", fields: { title: "Base", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  const restoreTx = afterTransactionCommit(() => {
    item._fields.volume = "unsaved-edit";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    restoreTx();
  }
  assert.equal(result.success, false);
  assert.equal(result.executed === false, false);
  assert.equal(result.status, "committed_unverified");
  assert.equal(result.readBackVerified, false);
  assert.equal(result.operation, null);
  assert.equal(dbRows.get(item.id).fields.title, "After");
  assert.equal(item.getField("title"), "Base");
  assert.equal(item.getField("volume"), "unsaved-edit");
  assert.equal(item.hasChanged(), true);
  assert.equal(item._saveCalls, 1);
});

test("FIX2-B execute preserves an edit when unsaved state becomes unknown after commit", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF2-BUNK", fields: { title: "Base", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  const originalHasChanged = item.hasChanged;
  const restoreTx = afterTransactionCommit(() => {
    item._fields.volume = "unsaved-edit";
    item._dirty = true;
    item.hasChanged = () => {
      throw new Error("synthetic changed failure " + MARKER);
    };
  });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    restoreTx();
    item.hasChanged = originalHasChanged;
  }
  assert.equal(result.success, false);
  assert.equal(result.executed === false, false);
  assert.equal(result.status, "committed_unverified");
  assert.equal(result.readBackVerified, false);
  assert.equal(dbRows.get(item.id).fields.title, "After");
  assert.equal(item.getField("volume"), "unsaved-edit");
  assert.equal(item._dirty, true);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX2-B undo preserves an external unsaved edit added after commit", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const { item, undoToken } = await protectedUndoSetup("MWF2-BUND");
  const restoreTx = afterTransactionCommit(() => {
    item._fields.volume = "unsaved-edit";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoExecute", undoToken },
    }));
  } finally {
    restoreTx();
  }
  assert.equal(result.success, false);
  assert.equal(result.executed === false, false);
  assert.equal(result.status, "committed_unverified");
  assert.equal(result.readBackVerified, false);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(item.getField("title"), "After");
  assert.equal(item.getField("volume"), "unsaved-edit");
  assert.equal(item.hasChanged(), true);
});

test("FIX2-B undo preserves an edit when unsaved state becomes unknown after commit", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const { item, undoToken } = await protectedUndoSetup("MWF2-BUNK2");
  const originalHasChanged = item.hasChanged;
  const restoreTx = afterTransactionCommit(() => {
    item._fields.volume = "unsaved-edit";
    item._dirty = true;
    item.hasChanged = () => {
      throw new Error("synthetic changed failure " + MARKER);
    };
  });
  let result;
  try {
    result = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoExecute", undoToken },
    }));
  } finally {
    restoreTx();
    item.hasChanged = originalHasChanged;
  }
  assert.equal(result.success, false);
  assert.equal(result.executed === false, false);
  assert.equal(result.status, "committed_unverified");
  assert.equal(result.readBackVerified, false);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(item.getField("volume"), "unsaved-edit");
  assert.equal(item._dirty, true);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX2-B normal post-commit read-back still verifies when the shared cache is clean", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF2-BOK", fields: { title: "Base", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "After" } });
  const result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.equal(result.status, "applied");
  assert.equal(result.readBackVerified, true);
  assert.equal(result.executed, true);
  assert.equal(dbRows.get(item.id).fields.title, "After");
  assert.equal(item.getField("title"), "After");
  assert.equal(item.getField("volume"), "1");
  assert.equal(item.hasChanged(), false);
});

// --- M03c-FIX3 independent regression tests: post-mutation failure recovery ---

function afterTransactionFailure(mode, inject) {
  const original = Zotero.DB.executeTransaction;
  if (mode === "commit-throw") {
    Zotero.DB.executeTransaction = async (cb) => {
      await original(cb);
      inject();
      throw new Error("synthetic late exception " + MARKER);
    };
  } else {
    Zotero.DB.executeTransaction = async (cb) => {
      try {
        await original(async () => {
          await cb();
          throw new Error("synthetic rollback " + MARKER);
        });
      } catch (error) {
        inject();
        throw error;
      }
    };
  }
  return () => {
    Zotero.DB.executeTransaction = original;
  };
}

async function undoRequest(item, undoToken) {
  return call("write_metadata", {
    itemKey: item.key,
    metadataWrite: { action: "undoExecute", undoToken },
  });
}

test("FIX3-1 execute rollback with external edit preserves the edit and reverts its own field", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF3EXR1", fields: { title: "Initial", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "Updated" } });
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const savesBefore = item._saveCalls;
  const restore = afterTransactionFailure("rollback", () => {
    item._fields.volume = "synthetic-unsaved";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.ok(result.status === "failed" || result.status === "uncertain");
  assert.ok(result.executed === false || result.executed === null);
  assert.equal(item._saveCalls - savesBefore, 1);
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow);
  assert.equal(item.getField("title"), "Initial");
  assert.equal(item.getField("volume"), "synthetic-unsaved");
  assert.equal(item.hasChanged(), true);
  assert.deepEqual(item._fields, { ...dbRows.get(item.id).fields, volume: "synthetic-unsaved" });
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-2 undo rollback with external edit preserves the edit and reverts its own field", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const { item, undoToken } = await protectedUndoSetup("MWF3UNR1");
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const savesBefore = item._saveCalls;
  const restore = afterTransactionFailure("rollback", () => {
    item._fields.volume = "synthetic-unsaved";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await undoRequest(item, undoToken));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.ok(result.status === "failed" || result.status === "uncertain");
  assert.ok(result.executed === false || result.executed === null);
  assert.equal(item._saveCalls - savesBefore, 1);
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow);
  assert.equal(item.getField("title"), "After");
  assert.equal(item.getField("volume"), "synthetic-unsaved");
  assert.equal(item.hasChanged(), true);
  assert.deepEqual(item._fields, { ...dbRows.get(item.id).fields, volume: "synthetic-unsaved" });
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-3 execute commit-then-throw preserves a non-target external edit and reports committed_unverified", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF3EXC1", fields: { title: "Initial", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "Updated" } });
  const restore = afterTransactionFailure("commit-throw", () => {
    item._fields.volume = "synthetic-unsaved";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.ok(["committed_unverified", "uncertain"].includes(result.status));
  assert.notEqual(result.executed, false);
  assert.notEqual(result.readBackVerified, true);
  assert.ok(result.operation == null);
  assert.equal(dbRows.get(item.id).fields.title, "Updated");
  assert.equal(item.getField("title"), "Initial");
  assert.equal(item.getField("volume"), "synthetic-unsaved");
  assert.equal(item.hasChanged(), true);
  assert.equal(item._fields.title, "Initial");
  assert.equal(item._fields.volume, "synthetic-unsaved");
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-4 undo commit-then-throw preserves a non-target external edit and reports committed_unverified", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const { item, undoToken } = await protectedUndoSetup("MWF3UNC1");
  const restore = afterTransactionFailure("commit-throw", () => {
    item._fields.volume = "synthetic-unsaved";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await undoRequest(item, undoToken));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.ok(["committed_unverified", "uncertain"].includes(result.status));
  assert.notEqual(result.executed, false);
  assert.notEqual(result.readBackVerified, true);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(item.getField("title"), "After");
  assert.equal(item.getField("volume"), "synthetic-unsaved");
  assert.equal(item.hasChanged(), true);
  assert.equal(item._fields.title, "After");
  assert.equal(item._fields.volume, "synthetic-unsaved");
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-5 execute commit-then-throw preserves a same-field external edit", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF3EXS1", fields: { title: "Initial", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "Updated" } });
  const restore = afterTransactionFailure("commit-throw", () => {
    item._fields.title = "synthetic-unsaved";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.ok(["committed_unverified", "uncertain"].includes(result.status));
  assert.notEqual(result.executed, false);
  assert.notEqual(result.readBackVerified, true);
  assert.equal(dbRows.get(item.id).fields.title, "Updated");
  assert.equal(item.getField("title"), "synthetic-unsaved");
  assert.equal(item.hasChanged(), true);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-6 undo commit-then-throw preserves a same-field external edit", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const { item, undoToken } = await protectedUndoSetup("MWF3UNS1");
  const restore = afterTransactionFailure("commit-throw", () => {
    item._fields.title = "synthetic-unsaved";
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await undoRequest(item, undoToken));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.ok(["committed_unverified", "uncertain"].includes(result.status));
  assert.notEqual(result.executed, false);
  assert.notEqual(result.readBackVerified, true);
  assert.equal(dbRows.get(item.id).fields.title, "Before");
  assert.equal(item.getField("title"), "synthetic-unsaved");
  assert.equal(item.hasChanged(), true);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-7 execute rollback plus reload failure is never left falsely clean; follow-ups stay blocked", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({ key: "MWF3EXL1", fields: { title: "Initial", volume: "1" } });
  const { approval } = await prepare(item, { fields: { title: "Updated" } });
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const restore = afterTransactionFailure("rollback", () => {
    item._hooks.reloadFails = true;
  });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.equal(result.status, "uncertain");
  assert.notEqual(result.executed, false);
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow);
  assert.equal(item._fields.title, "Initial");
  assert.equal(item._dirty, false);
  assert.equal(item.hasChanged(), false);
  // Reload failure must not be masked by a forced clean flag.
  assert.equal(JSON.stringify(item._fields), JSON.stringify(dbRows.get(item.id).fields));
  const setsBefore = item._setFieldCalls;
  const savesBefore = item._saveCalls;
  // Follow-up read remains readable from cache without writing.
  const read = okData(await call("get_item_details", { itemKey: item.key, mode: "minimal" }));
  assert.ok(read);
  assert.equal(item._saveCalls, savesBefore);
  // Re-preparing a protected write is blocked by the untrusted dirty cache.
  const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "Again" } }));
  assert.equal(reprepare.channel, "ok");
  assert.equal(item._setFieldCalls, setsBefore);
  assert.equal(item._saveCalls, savesBefore);
  // Repeating the consumed approval is rejected without any write.
  const retry = okData(await execute(item, approval));
  assert.equal(retry.success, false);
  assert.equal(item._setFieldCalls, setsBefore);
  assert.equal(item._saveCalls, savesBefore);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-8 undo rollback plus reload failure is never left falsely clean; follow-ups stay blocked", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const { item, undoToken } = await protectedUndoSetup("MWF3UNL1");
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const restore = afterTransactionFailure("rollback", () => {
    item._hooks.reloadFails = true;
  });
  let result;
  try {
    result = okData(await undoRequest(item, undoToken));
  } finally {
    restore();
  }
  assert.equal(result.success, false);
  assert.equal(result.status, "uncertain");
  assert.notEqual(result.executed, false);
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow);
  assert.equal(item._fields.title, "After");
  assert.equal(item._dirty, false);
  assert.equal(JSON.stringify(item._fields), JSON.stringify(dbRows.get(item.id).fields));
  const setsBefore = item._setFieldCalls;
  const savesBefore = item._saveCalls;
  const read = okData(await call("get_item_details", { itemKey: item.key, mode: "minimal" }));
  assert.ok(read);
  const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "Again" } }));
  assert.equal(reprepare.channel, "ok");
  const retry = okData(await undoRequest(item, undoToken));
  assert.equal(retry.success, false);
  assert.equal(item._setFieldCalls, setsBefore);
  assert.equal(item._saveCalls, savesBefore);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
});

test("FIX3-9 exception after commit with unknown dirty state leaves the cache untouched for execute and undo", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  for (const action of ["execute", "undo"]) {
    let item;
    let undoToken = null;
    let approval;
    if (action === "execute") {
      item = register({ key: "MWF3EXU1", fields: { title: "Initial", volume: "1" } });
      approval = (await prepare(item, { fields: { title: "Updated" } })).approval;
    } else {
      const setup = await protectedUndoSetup("MWF3UNU1");
      item = setup.item;
      undoToken = setup.undoToken;
    }
    const originalHasChanged = item.hasChanged;
    const reloadsBefore = item._reloadCalls;
    const restore = afterTransactionFailure("commit-throw", () => {
      item._fields.volume = "synthetic-unsaved";
      item._dirty = true;
      item.hasChanged = () => {
        throw new Error("dirty unknown " + MARKER);
      };
    });
    let result;
    try {
      result = okData(action === "execute" ? await execute(item, approval) : await undoRequest(item, undoToken));
    } finally {
      restore();
      item.hasChanged = originalHasChanged;
    }
    assert.equal(result.success, false, action);
    assert.equal(result.status, "uncertain", action);
    assert.notEqual(result.executed, false, action);
    assert.equal(item.getField("volume"), "synthetic-unsaved", action);
    assert.equal(item._dirty, true, action);
    assert.equal(item._reloadCalls - reloadsBefore, 1, action + " must not reload again over unknown dirty cache");
    assert.equal(JSON.stringify(result).includes(MARKER), false, action);
  }
});

// --- M03c-FIX4 independent regression tests: partial setter failure and post-commit tag/collection edits ---

function injectAfterTransactionFailure(inject) {
  const original = Zotero.DB.executeTransaction;
  Zotero.DB.executeTransaction = async (cb) => {
    try {
      await original(cb);
    } catch (error) {
      await Promise.resolve();
      inject();
      throw error;
    }
  };
  return () => {
    Zotero.DB.executeTransaction = original;
  };
}

function failSecondSetter(item) {
  const original = item.setField.bind(item);
  let calls = 0;
  item.setField = (name, value) => {
    calls += 1;
    if (calls === 2) throw new Error("synthetic partial setter failure " + MARKER);
    return original(name, value);
  };
  return {
    restore: () => {
      item.setField = original;
    },
  };
}

function injectCacheEdit(item, kind) {
  if (kind === "same") item.setField("title", "external title");
  else if (kind === "other") item.setField("pages", "external pages");
  else if (kind === "creator") {
    item.setCreators([{ creatorTypeID: 1, fieldMode: 0, firstName: "External", lastName: "Author" }]);
  } else if (kind === "tag" || kind === "tag+") {
    item._tags = [...item._tags, { tag: "external", type: 0 }];
    item._dirty = true;
  } else if (kind === "tag-") {
    item._tags = [];
    item._dirty = true;
  } else if (kind === "collection" || kind === "collection+") {
    item._collections = [...item._collections, 52];
    item._dirty = true;
  } else if (kind === "collection-") {
    item._collections = [];
    item._dirty = true;
  }
}

test("FIX4-1 execute partial setter failure preserves same-field, other-field, creator and tag/collection edits", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  for (const kind of ["same", "other", "creator", "tag", "collection"]) {
    const item = register({
      key: "MWF4EX" + kind.slice(0, 4).toUpperCase(),
      fields: { title: "Initial", volume: "1", pages: "5" },
      creators: [{ creatorTypeID: 1, fieldMode: 0, firstName: "Old", lastName: "Name" }],
    });
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const baselineRow = JSON.stringify(dbRows.get(item.id));
    const savesBefore = item._saveCalls;
    const setter = failSecondSetter(item);
    const restore = injectAfterTransactionFailure(() => injectCacheEdit(item, kind));
    let result;
    try {
      result = okData(await execute(item, approval));
    } finally {
      restore();
      setter.restore();
    }
    assert.equal(result.success, false, kind);
    assert.ok(result.status === "failed" || result.status === "uncertain", kind);
    assert.ok(result.executed === false || result.executed === null, kind);
    assert.equal(item._saveCalls - savesBefore, 0, kind + " must not save after setter failure");
    assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow, kind);
    assert.equal(item.getField("title"), kind === "same" ? "external title" : "Initial", kind);
    assert.equal(item.getField("volume"), "1", kind);
    if (kind === "other") assert.equal(item.getField("pages"), "external pages");
    if (kind === "creator") {
      assert.equal(item.getCreators()[0].lastName, "Author", kind);
    }
    if (kind === "tag") assert.deepEqual(item.getTags(), [{ tag: "external", type: 0 }]);
    if (kind === "collection") assert.deepEqual(item.getCollections(), [52]);
    assert.equal(item.hasChanged(), true, kind + " must stay dirty");
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    // A later protected preparation is blocked by the preserved dirty state.
    const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "Again" } }));
    assert.equal(reprepare.channel, "rpc", kind);
    // A later normal native save persists the external edit, not a stale reverse value.
    await item.save();
    const row = dbRows.get(item.id);
    assert.equal(row.fields.title, kind === "same" ? "external title" : "Initial", kind);
    assert.equal(row.fields.volume, "1", kind);
    if (kind === "other") assert.equal(row.fields.pages, "external pages");
    if (kind === "tag") assert.deepEqual(row.tags, [{ tag: "external", type: 0 }]);
    if (kind === "collection") assert.deepEqual(row.collections, [52]);
  }
});

test("FIX4-2 undo partial setter failure preserves external edits and restores only its applied field", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  for (const kind of ["same", "other", "creator", "tag", "collection"]) {
    const item = register({
      key: "MWF4UN" + kind.slice(0, 4).toUpperCase(),
      fields: { title: "Initial", volume: "1", pages: "5" },
      creators: [{ creatorTypeID: 1, fieldMode: 0, firstName: "Old", lastName: "Name" }],
    });
    const first = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const written = okData(await execute(item, first.approval));
    assert.equal(written.success, true, kind);
    const preview = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
    }));
    const undoToken = preview.undoPreview.undoToken;
    const baselineRow = JSON.stringify(dbRows.get(item.id));
    const savesBefore = item._saveCalls;
    const setter = failSecondSetter(item);
    const restore = injectAfterTransactionFailure(() => injectCacheEdit(item, kind));
    let result;
    try {
      result = okData(await undoRequest(item, undoToken));
    } finally {
      restore();
      setter.restore();
    }
    assert.equal(result.success, false, kind);
    assert.ok(result.status === "failed" || result.status === "uncertain", kind);
    assert.ok(result.executed === false || result.executed === null, kind);
    assert.equal(item._saveCalls - savesBefore, 0, kind);
    assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow, kind);
    assert.equal(item.getField("title"), kind === "same" ? "external title" : "Updated", kind);
    assert.equal(item.getField("volume"), "2", kind);
    if (kind === "other") assert.equal(item.getField("pages"), "external pages");
    if (kind === "creator") assert.equal(item.getCreators()[0].lastName, "Author", kind);
    if (kind === "tag") assert.deepEqual(item.getTags(), [{ tag: "external", type: 0 }]);
    if (kind === "collection") assert.deepEqual(item.getCollections(), [52]);
    assert.equal(item.hasChanged(), true, kind);
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    await item.save();
    const row = dbRows.get(item.id);
    assert.equal(row.fields.title, kind === "same" ? "external title" : "Updated", kind);
    assert.equal(row.fields.volume, "2", kind);
    if (kind === "other") assert.equal(row.fields.pages, "external pages");
    if (kind === "tag") assert.deepEqual(row.tags, [{ tag: "external", type: 0 }]);
    if (kind === "collection") assert.deepEqual(row.collections, [52]);
  }
});

test("FIX4-3 execute commit-then-throw preserves tag/collection adds and removals without reverting committed fields", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const cases = [
    { kind: "tag+", tags: [], collections: [], expectedTags: [{ tag: "external", type: 0 }], expectedCollections: [] },
    { kind: "tag-", tags: [{ tag: "base", type: 0 }], collections: [], expectedTags: [], expectedCollections: [] },
    { kind: "collection+", tags: [], collections: [], expectedTags: [], expectedCollections: [52] },
    { kind: "collection-", tags: [], collections: [9], expectedTags: [], expectedCollections: [] },
  ];
  for (const c of cases) {
    const item = register({
      key: "MWF4CT" + c.kind.replace(/[^a-z]/g, "").toUpperCase(),
      fields: { title: "Initial", volume: "1" },
      tags: c.tags,
      collections: c.collections,
    });
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const savesBefore = item._saveCalls;
    const restore = afterTransactionFailure("commit-throw", () => injectCacheEdit(item, c.kind));
    let result;
    try {
      result = okData(await execute(item, approval));
    } finally {
      restore();
    }
    assert.equal(result.success, false, c.kind);
    assert.ok(["committed_unverified", "uncertain"].includes(result.status), c.kind);
    assert.notEqual(result.executed, false, c.kind);
    assert.notEqual(result.readBackVerified, true, c.kind);
    assert.ok(result.operation == null, c.kind);
    assert.equal(item._saveCalls - savesBefore, 1, c.kind);
    const row = dbRows.get(item.id);
    assert.equal(row.fields.title, "Updated", c.kind);
    assert.equal(row.fields.volume, "2", c.kind);
    assert.equal(item.getField("title"), "Initial", c.kind);
    assert.equal(item.getField("volume"), "1", c.kind);
    assert.deepEqual(item.getTags(), c.expectedTags, c.kind);
    assert.deepEqual(item.getCollections(), c.expectedCollections, c.kind);
    assert.equal(item.hasChanged(), true, c.kind);
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    // Approval is consumed and cannot replay or overwrite the preserved edit.
    const replay = okData(await execute(item, approval));
    assert.equal(replay.success, false, c.kind);
    assert.equal(item._saveCalls - savesBefore, 1, c.kind);
    // A later normal save preserves the cache baseline and external tag/collection edit.
    await item.save();
    const saved = dbRows.get(item.id);
    assert.equal(saved.fields.title, "Initial", c.kind);
    assert.equal(saved.fields.volume, "1", c.kind);
    assert.deepEqual(saved.tags, c.expectedTags, c.kind);
    assert.deepEqual(saved.collections, c.expectedCollections, c.kind);
  }
});

test("FIX4-4 undo commit-then-throw preserves tag/collection adds and removals without reverting restored fields", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const cases = [
    { kind: "tag+", tags: [], collections: [], expectedTags: [{ tag: "external", type: 0 }], expectedCollections: [] },
    { kind: "tag-", tags: [{ tag: "base", type: 0 }], collections: [], expectedTags: [], expectedCollections: [] },
    { kind: "collection+", tags: [], collections: [], expectedTags: [], expectedCollections: [52] },
    { kind: "collection-", tags: [], collections: [9], expectedTags: [], expectedCollections: [] },
  ];
  for (const c of cases) {
    const item = register({
      key: "MWF4UC" + c.kind.replace(/[^a-z]/g, "").toUpperCase(),
      fields: { title: "Initial", volume: "1" },
      tags: c.tags,
      collections: c.collections,
    });
    const first = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const written = okData(await execute(item, first.approval));
    assert.equal(written.success, true, c.kind);
    const preview = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
    }));
    const undoToken = preview.undoPreview.undoToken;
    const savesBefore = item._saveCalls;
    const restore = afterTransactionFailure("commit-throw", () => injectCacheEdit(item, c.kind));
    let result;
    try {
      result = okData(await undoRequest(item, undoToken));
    } finally {
      restore();
    }
    assert.equal(result.success, false, c.kind);
    assert.ok(["committed_unverified", "uncertain"].includes(result.status), c.kind);
    assert.notEqual(result.executed, false, c.kind);
    assert.notEqual(result.readBackVerified, true, c.kind);
    assert.equal(item._saveCalls - savesBefore, 1, c.kind);
    const row = dbRows.get(item.id);
    assert.equal(row.fields.title, "Initial", c.kind);
    assert.equal(row.fields.volume, "1", c.kind);
    assert.equal(item.getField("title"), "Updated", c.kind);
    assert.equal(item.getField("volume"), "2", c.kind);
    assert.deepEqual(item.getTags(), c.expectedTags, c.kind);
    assert.deepEqual(item.getCollections(), c.expectedCollections, c.kind);
    assert.equal(item.hasChanged(), true, c.kind);
    assert.equal(JSON.stringify(result).includes(MARKER), false);
    // Undo token was consumed and cannot replay.
    const replay = okData(await undoRequest(item, undoToken));
    assert.equal(replay.success, false, c.kind);
    assert.equal(item._saveCalls - savesBefore, 1, c.kind);
    await item.save();
    const saved = dbRows.get(item.id);
    assert.equal(saved.fields.title, "Updated", c.kind);
    assert.equal(saved.fields.volume, "2", c.kind);
    assert.deepEqual(saved.tags, c.expectedTags, c.kind);
    assert.deepEqual(saved.collections, c.expectedCollections, c.kind);
  }
});

// --- M03c-FIX5 independent regression tests: partial creator setter failure recovery ---

// Mirrors Zotero 10.0.10 item.js setCreators: shorten the tail first, then assign
// each slot in order. The first call applies only the requested prefix of steps
// and then throws; later calls (including recovery) use the authoritative setter.
function installPartialCreatorSetter(item, plan) {
  const original = item.setCreators.bind(item);
  let faulted = false;
  let recoveryCalls = 0;
  const toInternal = (entry) => {
    const roleID =
      typeof entry.creatorTypeID === "number" ? entry.creatorTypeID : CREATOR_IDS[entry.creatorType];
    if (entry.name !== undefined) {
      return { creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: normalizeString(entry.name) };
    }
    return {
      creatorTypeID: roleID,
      fieldMode: 0,
      firstName: normalizeString(entry.firstName || ""),
      lastName: normalizeString(entry.lastName || ""),
    };
  };
  item.setCreators = (data) => {
    if (faulted) {
      recoveryCalls += 1;
      if (plan.restoreFails === true) throw new Error("synthetic creator recovery failure " + MARKER);
      if (typeof plan.restoreFails === "number" && recoveryCalls <= plan.restoreFails) {
        throw new Error("synthetic transient recovery failure " + MARKER);
      }
      return original(data);
    }
    faulted = true;
    const next = data.map(toInternal);
    if (plan.mode === "shorten" && next.length < item._creators.length) {
      item._creators.splice(next.length);
      item._dirty = true;
    }
    if (plan.mode === "prefix" || plan.mode === "mixed") {
      const count = Math.min(plan.count || 1, next.length, item._creators.length);
      for (let i = 0; i < count; i += 1) {
        if (JSON.stringify(item._creators[i]) !== JSON.stringify(next[i])) {
          item._creators[i] = next[i];
          item._dirty = true;
        }
      }
    }
    throw new Error("synthetic partial creator failure " + MARKER);
  };
  return {
    restore: () => { item.setCreators = original; },
    recoveryCalls: () => recoveryCalls,
  };
}

const internalCreators = (list) =>
  list.map((entry) =>
    entry.name !== undefined
      ? { creatorTypeID: entry.creatorTypeID, fieldMode: 1, firstName: "", lastName: normalizeString(entry.name) }
      : {
          creatorTypeID: entry.creatorTypeID,
          fieldMode: entry.fieldMode === undefined ? 0 : entry.fieldMode,
          firstName: normalizeString(entry.firstName || ""),
          lastName: normalizeString(entry.lastName || ""),
        },
  );
const apiToInternalCreators = (list) =>
  list.map((entry) => {
    const roleID = typeof entry.creatorTypeID === "number" ? entry.creatorTypeID : CREATOR_IDS[entry.creatorType];
    if (entry.name !== undefined) {
      return { creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: normalizeString(entry.name) };
    }
    return { creatorTypeID: roleID, fieldMode: 0, firstName: normalizeString(entry.firstName || ""), lastName: normalizeString(entry.lastName || "") };
  });
const nativePerson = (roleID, first, last) => ({ creatorTypeID: roleID, fieldMode: 0, firstName: first, lastName: last });
const nativeOrg = (roleID, name) => ({ creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: name });

async function runCreatorFailureCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(c.before),
  });
  let undoToken = null;
  let written = null;
  if (c.action === "undo") {
    const first = await prepare(item, { fields: { title: "AfterUndoSetup" }, creators: c.afterNative });
    written = okData(await execute(item, first.approval));
    assert.equal(written.success, true, c.key + " setup");
    const preview = okData(await call("write_metadata", {
      itemKey: item.key,
      metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
    }));
    undoToken = preview.undoPreview.undoToken;
  }
  const request = c.action === "undo"
    ? { fields: { title: "BeforeUndo" } }
    : { fields: { title: "Updated" }, creators: c.afterRequest };
  const prep = await prepare(item, request);
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const baselineCreators = internalCreators(c.before);
  const expectedTitle = c.action === "undo" ? "AfterUndoSetup" : "Initial";
  const savesBefore = item._saveCalls;
  const setter = installPartialCreatorSetter(item, c.plan);
  const restoreTx = c.external ? afterTransactionFailure("rollback", () => c.external(item)) : null;
  let result;
  try {
    result = okData(c.action === "undo" ? await undoRequest(item, undoToken) : await execute(item, prep.approval));
  } finally {
    if (restoreTx) restoreTx();
    setter.restore();
  }
  assert.equal(result.success, false, c.key);
  assert.ok(result.executed === false || result.executed === null, c.key);
  assert.equal(item._saveCalls - savesBefore, 0, c.key + " must not save");
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow, c.key + " database row unchanged");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key);
  const expectedCreators = c.expectedCreators || (c.action === "undo" ? apiToInternalCreators(c.afterNative) : baselineCreators);
  assert.deepEqual(item.getCreators(), expectedCreators, c.key + " creators");
  assert.equal(item._fields.title, expectedTitle, c.key + " title");
  if (c.externalVolume) {
    assert.equal(item._fields.volume, "external-volume", c.key + " external volume");
  } else {
    assert.equal(item._fields.volume, "1", c.key + " volume");
  }
  if (c.expectDirty) assert.equal(item.hasChanged(), true, c.key + " dirty");
  if (c.expectedStatus) assert.equal(result.status, c.expectedStatus, c.key + " status");
  // A later ordinary save must never carry any residue of the failed creator write.
  item.setField("pages", "7");
  await item.save();
  const saved = dbRows.get(item.id);
  assert.deepEqual(
    saved.creators,
    expectedCreators.map((x) => ({
      creatorTypeID: x.creatorTypeID,
      fieldMode: x.fieldMode === undefined ? 0 : x.fieldMode,
      firstName: x.firstName || "",
      lastName: x.lastName,
    })),
    c.key + " later save creators",
  );
  assert.equal(saved.fields.title, expectedTitle, c.key + " later save title");
  assert.equal(saved.fields.volume, c.externalVolume ? "external-volume" : "1", c.key + " later save volume");
  assert.equal(saved.fields.pages, "7", c.key + " later save pages");
  if (c.startsUndo) assert.ok(written, c.key);
}

test("FIX5-1 execute partial creator setter failure removes own slot and truncation residue", async () => {
  const beforeAB = [nativePerson(1, "", "A"), nativePerson(1, "", "B")];
  const beforeABC = [...beforeAB, nativePerson(1, "", "C")];
  const afterDE = [nativePerson(1, "", "D"), nativePerson(1, "", "E")];
  const cases = [
    { key: "MWF5A1", action: "execute", before: beforeAB, afterNative: afterDE, afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })], plan: { mode: "prefix", count: 1 } },
    { key: "MWF5A2", action: "execute", before: beforeABC, afterNative: afterDE, afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })], plan: { mode: "shorten" } },
    { key: "MWF5A3", action: "execute", before: beforeAB, afterNative: afterDE, afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })], plan: { mode: "none" } },
  ];
  for (const c of cases) await runCreatorFailureCase(c);
});

test("FIX5-2 partial creator failure restores mixed roles, duplicate names and organizations", async () => {
  const before = [
    nativePerson(1, "Old", "First"),
    nativeOrg(2, "Old Org"),
    nativePerson(1, "Same", "Name"),
    nativePerson(1, "Same", "Name"),
  ];
  const after = [
    nativeOrg(2, "New Org"),
    nativePerson(1, "Same", "Name"),
    nativePerson(1, "New", "Last"),
    nativePerson(1, "Same", "Name"),
  ];
  await runCreatorFailureCase({
    key: "MWF5B1",
    action: "execute",
    before,
    afterNative: after,
    afterRequest: [
      creator("editor", {}, { name: "New Org" }),
      creator("author", { firstName: "Same", lastName: "Name" }),
      creator("author", { firstName: "New", lastName: "Last" }),
      creator("author", { firstName: "Same", lastName: "Name" }),
    ],
    plan: { mode: "mixed", count: 2 },
  });
});

test("FIX5-3 partial creator failure with external field edit restores own field and creators but keeps external edit", async () => {
  const before = [nativePerson(1, "", "A"), nativePerson(1, "", "B")];
  const after = [nativePerson(1, "", "D"), nativePerson(1, "", "E")];
  await runCreatorFailureCase({
    key: "MWF5C1",
    action: "execute",
    before,
    afterNative: after,
    afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "prefix", count: 1 },
    external: (item) => { item._fields.volume = "external-volume"; item._dirty = true; },
    externalVolume: true,
    expectDirty: true,
  });
});

test("FIX5-4 partial creator failure keeps a distinct external creator edit and drops only owned residue", async () => {
  const before = [nativePerson(1, "", "A"), nativePerson(1, "", "B")];
  const after = [nativePerson(1, "", "D"), nativePerson(1, "", "E")];
  await runCreatorFailureCase({
    key: "MWF5D1",
    action: "execute",
    before,
    afterNative: after,
    afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "prefix", count: 1 },
    external: (item) => { item._creators[1] = nativePerson(1, "", "External"); item._dirty = true; },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "External")],
    expectDirty: true,
  });
  // External overwrite of the very slot the setter had modified.
  await runCreatorFailureCase({
    key: "MWF5D2",
    action: "execute",
    before,
    afterNative: after,
    afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "prefix", count: 1 },
    external: (item) => { item._creators[0] = nativePerson(1, "", "External"); item._dirty = true; },
    expectedCreators: [nativePerson(1, "", "External"), nativePerson(1, "", "B")],
    expectDirty: true,
  });
  // FIX10 semantic correction: the truncated baseline [A,B,C] is restored
  // before the transaction unwinds, so an external push in the rollback window
  // appends to the complete baseline instead of filling the shortened tail.
  await runCreatorFailureCase({
    key: "MWF5D3",
    action: "execute",
    before: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "C")],
    afterNative: after,
    afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "shorten" },
    external: (item) => { item._creators.push(nativePerson(1, "", "External")); item._dirty = true; },
    expectedCreators: [
      nativePerson(1, "", "A"),
      nativePerson(1, "", "B"),
      nativePerson(1, "", "C"),
      nativePerson(1, "", "External"),
    ],
    expectDirty: true,
  });
  // Explicit replacement of the third slot after rollback overwrites C in
  // place, preserving the original length and slot position (A/B/External).
  await runCreatorFailureCase({
    key: "MWF5D4",
    action: "execute",
    before: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "C")],
    afterNative: after,
    afterRequest: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "shorten" },
    external: (item) => { item._creators[2] = nativePerson(1, "", "External"); item._dirty = true; },
    expectedCreators: [
      nativePerson(1, "", "A"),
      nativePerson(1, "", "B"),
      nativePerson(1, "", "External"),
    ],
    expectDirty: true,
  });
});

test("FIX5-5 undo partial creator failure restores shortened and reordered lists on both directions", async () => {
  const before = [nativePerson(1, "", "A"), nativePerson(1, "", "B")];
  // Undo prefix: current after creators [D,E], undo restores [A,B], fails after slot 0.
  await runCreatorFailureCase({
    key: "MWF5E1",
    action: "undo",
    before,
    afterNative: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "prefix", count: 1 },
    expectDirty: false,
  });
  // Undo shorten: current after creators [D,E,F], undo restores [A,B], truncates first.
  await runCreatorFailureCase({
    key: "MWF5E2",
    action: "undo",
    before,
    afterNative: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" }), creator("author", { lastName: "F" })],
    plan: { mode: "shorten" },
    expectDirty: false,
  });
  // Undo with an external field edit in the exception window.
  await runCreatorFailureCase({
    key: "MWF5E3",
    action: "undo",
    before,
    afterNative: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
    plan: { mode: "prefix", count: 1 },
    external: (item) => { item._fields.volume = "external-volume"; item._dirty = true; },
    externalVolume: true,
    expectDirty: true,
  });
  // Undo reorder: current after [A,B], undo restores [B,A], fails after slot 0.
  await runCreatorFailureCase({
    key: "MWF5E4",
    action: "undo",
    before: [nativePerson(1, "", "B"), nativePerson(1, "", "A")],
    afterNative: [creator("author", { lastName: "A" }), creator("author", { lastName: "B" })],
    plan: { mode: "prefix", count: 1 },
    expectDirty: false,
  });
});

test("FIX5-6 creator residue is rejected; FIX6 authoritative reload verifies clean cache, safe later save and replay rejection", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({
    key: "MWF5F1",
    fields: { title: "Initial", volume: "1" },
    creators: internalCreators([nativePerson(1, "", "A"), nativePerson(1, "", "B")]),
  });
  const { approval } = await prepare(item, {
    creators: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
  });
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const savesBefore = item._saveCalls;
  const setter = installPartialCreatorSetter(item, { mode: "prefix", count: 1, restoreFails: true });
  let result;
  try {
    result = okData(await execute(item, approval));
  } finally {
    setter.restore();
  }
  assert.equal(result.success, false);
  assert.ok(result.status === "failed" || result.status === "uncertain");
  assert.notEqual(result.executed, true);
  assert.equal(item._saveCalls - savesBefore, 0);
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
  // FIX6: the recovery setter failed too, so the authoritative persisted row
  // was reloaded. The cache is now exactly the verified baseline, not dirty.
  assert.equal(item.hasChanged(), false);
  assert.deepEqual(item.getCreators(), apiToInternalCreators([creator("author", { lastName: "A" }), creator("author", { lastName: "B" })]));
  assert.equal(item._fields.title, "Initial");
  assert.equal(JSON.stringify(item._fields), JSON.stringify(JSON.parse(baselineRow).fields));
  const replay = okData(await execute(item, approval));
  assert.equal(replay.success, false);
  assert.equal(item._saveCalls - savesBefore, 0);
  // A clean recovered cache may be prepared again, but an ordinary save must
  // only carry the user's later edit.
  const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "Again" } }));
  assert.equal(reprepare.channel, "ok");
  item.setField("pages", "7");
  await item.save();
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, apiToInternalCreators([creator("author", { lastName: "A" }), creator("author", { lastName: "B" })]));
  assert.equal(saved.fields.title, "Initial");
  assert.equal(saved.fields.pages, "7");
  assert.equal(item._saveCalls - savesBefore, 1);
});

// --- M03c-FIX6 independent regression tests: exact failure ownership and recovery failure ---

async function runFix6Case(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const before = c.before || [nativePerson(1, "", "A"), nativePerson(1, "", "B")];
  const afterNative =
    c.afterNative || [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })];
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(before),
  });
  let undoToken = null;
  if (c.action === "undo") {
    const first = await prepare(item, { fields: { title: "AfterUndoSetup" }, creators: afterNative });
    const written = okData(await execute(item, first.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
  }
  const request =
    c.action === "undo"
      ? { fields: { title: "BeforeUndo" }, ...(c.mixed ? { creators: afterNative } : {}) }
      : {
          ...(c.mixed ? { fields: { title: "Updated" } } : {}),
          creators: c.afterRequest || afterNative,
        };
  const prep = c.action === "undo" ? null : await prepare(item, request);
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const baselineTitle = item._fields.title;
  const baselineCreators = item.getCreators();
  const savesBefore = item._saveCalls;
  const setter = installPartialCreatorSetter(item, c.plan);
  const restoreTx = c.external ? afterTransactionFailure("rollback", () => c.external(item)) : null;
  let result;
  try {
    result = okData(
      c.action === "undo" ? await undoRequest(item, undoToken) : await execute(item, prep.approval),
    );
  } finally {
    if (restoreTx) restoreTx();
    setter.restore();
  }
  assert.equal(result.success, false, c.key + " must reject");
  assert.ok(result.executed === false || result.executed === null, c.key + " not executed");
  assert.ok(["failed", "uncertain"].includes(result.status), c.key + " status");
  assert.equal(item._saveCalls - savesBefore, 0, c.key + " must not save");
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow, c.key + " db unchanged");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  if (c.recoveryCalls !== undefined) {
    assert.equal(setter.recoveryCalls(), 0, c.key + " no shared recovery call");
  }
  const expectedCreators = c.expectedCreators || baselineCreators;
  assert.deepEqual(item.getCreators(), expectedCreators, c.key + " cache creators");
  const expectedTitle = c.expectedTitle || baselineTitle;
  assert.equal(item._fields.title, expectedTitle, c.key + " cache title");
  const expectedVolume = c.expectedVolume || "1";
  assert.equal(item._fields.volume, expectedVolume, c.key + " cache volume");
  if (c.expectDirty !== undefined) assert.equal(item.hasChanged(), c.expectDirty, c.key + " dirty");
  if (c.cacheEqualsDb) {
    assert.equal(JSON.stringify(item._fields), JSON.stringify(JSON.parse(baselineRow).fields), c.key + " fields match db");
    assert.deepEqual(item.getCreators(), baselineCreators, c.key + " creators match db");
  }
  // Every scenario ends with a plain user/save round trip that must not carry
  // any failed residue while keeping preserved external edits.
  const pages = c.action === "undo" ? "8" : "7";
  item.setField("pages", pages);
  await item.save();
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, expectedCreators, c.key + " later save creators");
  assert.equal(saved.fields.title, expectedTitle, c.key + " later save title");
  assert.equal(saved.fields.volume, expectedVolume, c.key + " later save volume");
  assert.equal(saved.fields.pages, pages, c.key + " later save pages");
  if (c.checkReplay) {
    const replay =
      c.action === "undo"
        ? okData(await undoRequest(item, undoToken))
        : okData(await execute(item, prep.approval));
    assert.equal(replay.success, false, c.key + " replay rejected");
    assert.equal(dbRows.get(item.id).fields.pages, pages, c.key + " replay no save");
  }
  if (c.checkRecoveredProtectedWrite) {
    const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "AfterRecovery" } }));
    assert.equal(reprepare.channel, "ok", c.key + " recovered cache prepare");
  }
}

test("FIX6-1 equal target external edit on an untouched slot is preserved (execute/undo/mixed)", async () => {
  await runFix6Case({
    key: "MWF6A1",
    action: "execute",
    plan: { mode: "prefix", count: 1 },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "E");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "E")],
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF6A2",
    action: "execute",
    mixed: true,
    plan: { mode: "prefix", count: 1 },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "E");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "E")],
    expectedTitle: "Initial",
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF6A3",
    action: "execute",
    plan: { mode: "prefix", count: 1 },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "External");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "External")],
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF6A4",
    action: "undo",
    mixed: true,
    plan: { mode: "prefix", count: 1 },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "B");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "D"), nativePerson(1, "", "B")],
    expectedTitle: "AfterUndoSetup",
    expectDirty: true,
  });
});

test("FIX6-2 setter failure before any slot write keeps an equal-value external edit and reverts own title", async () => {
  await runFix6Case({
    key: "MWF6B1",
    action: "execute",
    mixed: true,
    plan: { mode: "none" },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "E");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "E")],
    expectedTitle: "Initial",
    expectDirty: true,
  });
});

test("FIX6-3 recovery setter fails again: authoritative reload restores creators and fields cleanly", async () => {
  await runFix6Case({
    key: "MWF6C1",
    action: "execute",
    plan: { mode: "prefix", count: 1, restoreFails: true },
    recoveryCalls: 2,
    expectDirty: false,
    cacheEqualsDb: true,
    checkReplay: true,
    checkRecoveredProtectedWrite: true,
  });
  await runFix6Case({
    key: "MWF6C2",
    action: "execute",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    recoveryCalls: 2,
    expectedTitle: "Initial",
    expectDirty: false,
    cacheEqualsDb: true,
    checkReplay: true,
  });
  await runFix6Case({
    key: "MWF6C3",
    action: "execute",
    before: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "C")],
    plan: { mode: "shorten", restoreFails: true },
    recoveryCalls: 2,
    expectDirty: false,
    cacheEqualsDb: true,
  });
  await runFix6Case({
    key: "MWF6C4",
    action: "undo",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    recoveryCalls: 2,
    expectedTitle: "AfterUndoSetup",
    expectDirty: false,
    cacheEqualsDb: true,
    checkReplay: true,
  });
});

test("FIX6-4 recovery setter fails again with an external field edit: reload keeps the external edit", async () => {
  await runFix6Case({
    key: "MWF6D1",
    action: "execute",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    recoveryCalls: 2,
    external: (item) => {
      item._fields.volume = "external-volume";
      item._dirty = true;
    },
    expectedVolume: "external-volume",
    expectedTitle: "Initial",
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF6D2",
    action: "undo",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    recoveryCalls: 2,
    external: (item) => {
      item._fields.volume = "external-volume";
      item._dirty = true;
    },
    expectedVolume: "external-volume",
    expectedTitle: "AfterUndoSetup",
    expectDirty: true,
  });
});

test("FIX6-5 recovery failure once then success keeps an equal-value external creator edit", async () => {
  await runFix6Case({
    key: "MWF6E1",
    action: "execute",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: 1 },
    recoveryCalls: 2,
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "E");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "E")],
    expectedTitle: "Initial",
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF6E2",
    action: "undo",
    plan: { mode: "prefix", count: 1, restoreFails: 1 },
    recoveryCalls: 2,
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "B");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "D"), nativePerson(1, "", "B")],
    expectDirty: true,
  });
});

test("FIX6-6 truncation failure keeps an external append on the complete restored baseline", async () => {
  // FIX10 semantic correction: the full [A,B,C] baseline is restored before
  // the rollback window, so pushing the requested-name creator appends at the
  // end (A/B/C/E) rather than filling the truncated third slot.
  await runFix6Case({
    key: "MWF6F1",
    action: "execute",
    before: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "C")],
    plan: { mode: "shorten" },
    external: (item) => {
      item._creators.push(nativePerson(1, "", "E"));
      item._dirty = true;
    },
    expectedCreators: [
      nativePerson(1, "", "A"),
      nativePerson(1, "", "B"),
      nativePerson(1, "", "C"),
      nativePerson(1, "", "E"),
    ],
    expectDirty: true,
  });
  // Explicit replacement of the third position overwrites C in place (A/B/E).
  await runFix6Case({
    key: "MWF6F2",
    action: "execute",
    before: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "C")],
    plan: { mode: "shorten" },
    external: (item) => {
      item._creators[2] = nativePerson(1, "", "E");
      item._dirty = true;
    },
    expectedCreators: [
      nativePerson(1, "", "A"),
      nativePerson(1, "", "B"),
      nativePerson(1, "", "E"),
    ],
    expectDirty: true,
  });
});

test("FIX6-7 normal execute and undo controls still commit, verify and reject replay", async () => {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({
    key: "MWF6G1",
    fields: { title: "Initial", volume: "1" },
    creators: internalCreators([nativePerson(1, "", "A"), nativePerson(1, "", "B")]),
  });
  const { approval } = await prepare(item, {
    fields: { title: "Updated" },
    creators: [creator("author", { lastName: "D" }), creator("author", { lastName: "E" })],
  });
  const result = okData(await execute(item, approval));
  assert.equal(result.success, true);
  assert.equal(result.readBackVerified, true);
  assert.equal(item._saveCalls, 1);
  assert.equal(dbRows.get(item.id).fields.title, "Updated");
  assert.deepEqual(dbRows.get(item.id).creators, internalCreators([nativePerson(1, "", "D"), nativePerson(1, "", "E")]));
  const replay = okData(await execute(item, approval));
  assert.equal(replay.success, false);
  assert.equal(item._saveCalls, 1);
});

// --- M03c-FIX7 independent regression tests: persistent creator recovery failure with external edits ---

test("FIX7-1 persistent creator recovery failure preserves equal or distinct external creator edits (execute/undo)", async () => {
  const equalCreators = [nativePerson(1, "", "A"), nativePerson(1, "", "E")];
  const otherCreators = [nativePerson(1, "", "A"), nativePerson(1, "", "External")];
  await runFix6Case({
    key: "MWF7A1",
    action: "execute",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "E");
      item._dirty = true;
    },
    expectedCreators: equalCreators,
    expectedTitle: "Initial",
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF7A2",
    action: "execute",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "External");
      item._dirty = true;
    },
    expectedCreators: otherCreators,
    expectedTitle: "Initial",
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF7A3",
    action: "undo",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "B");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "D"), nativePerson(1, "", "B")],
    expectedTitle: "AfterUndoSetup",
    expectDirty: true,
  });
  await runFix6Case({
    key: "MWF7A4",
    action: "undo",
    mixed: true,
    plan: { mode: "prefix", count: 1, restoreFails: true },
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "External");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "D"), nativePerson(1, "", "External")],
    expectedTitle: "AfterUndoSetup",
    expectDirty: true,
  });
});

test("FIX7-2 persistent creator recovery failure keeps mixed roles and organizations with an equal external edit", async () => {
  const before = [nativeOrg(2, "Old Editor Org"), nativePerson(1, "Old", "Author")];
  const afterNative = [creator("editor", {}, { name: "New Editor Org" }), creator("author", { firstName: "New", lastName: "Author" })];
  const expected = [nativeOrg(2, "Old Editor Org"), nativeOrg(2, "New Editor Org")];
  await runFix6Case({
    key: "MWF7B1",
    action: "execute",
    before,
    afterNative,
    afterRequest: [creator("editor", {}, { name: "New Editor Org" }), creator("author", { firstName: "New", lastName: "Author" })],
    plan: { mode: "prefix", count: 1, restoreFails: true },
    external: (item) => {
      item._creators[1] = nativeOrg(2, "New Editor Org");
      item._dirty = true;
    },
    expectedCreators: expected,
    expectDirty: true,
  });
});

// --- M03c-FIX8 independent regression tests: length-changing creator failure with persistent recovery failure ---

// Mirrors Zotero 10.0.10 setCreators truncating the tail first or appending a
// new slot, then throwing. Later calls either fail persistently or fail only
// once (control) before delegating to the authoritative setter.
function installLengthFaultSetter(item, shape, recovery) {
  const original = item.setCreators.bind(item);
  let calls = 0;
  item.setCreators = (list) => {
    calls += 1;
    if (calls === 1) {
      if (shape === "shorten") {
        item._creators.splice(list.length);
        item._dirty = true;
      } else {
        item._creators.push(nativePerson(1, "", list[2].lastName));
        item._dirty = true;
      }
      throw new Error("synthetic length creator failure " + MARKER);
    }
    if (recovery === "persistent" || calls === 2) {
      throw new Error("synthetic length recovery failure " + MARKER);
    }
    return original(list);
  };
  return {
    restore: () => { item.setCreators = original; },
    calls: () => calls,
  };
}

async function runFix8LengthCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const toNative = (names) => names.map((name) => ({ creatorType: "author", lastName: name }));
  const mk = (name) => nativePerson(1, "", name);
  const initial = (c.action === "undo" ? c.goal : c.prior).map(mk);
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(initial),
  });
  let undoToken = null;
  if (c.action === "undo") {
    const setup = await prepare(item, { fields: { title: "Updated" }, creators: toNative(c.prior) });
    const written = okData(await execute(item, setup.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
  }
  const prep =
    c.action === "undo"
      ? null
      : await prepare(item, { fields: { title: "Updated" }, creators: toNative(c.goal) });
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const baselineTitle = item._fields.title;
  const baselineCreators = item.getCreators();
  const savesBefore = item._saveCalls;
  const setter = installLengthFaultSetter(item, c.shape, c.recovery);
  const restoreTx = afterTransactionFailure("rollback", () => c.external(item));
  let result;
  try {
    result = okData(c.action === "undo" ? await undoRequest(item, undoToken) : await execute(item, prep.approval));
  } finally {
    restoreTx();
    setter.restore();
  }
  assert.equal(result.success, false, c.key + " rejects");
  assert.ok(result.executed === false || result.executed === null, c.key + " not executed");
  assert.ok(result.status === "failed" || result.status === "uncertain", c.key + " classified failed");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  assert.equal(item._saveCalls - savesBefore, 0, c.key + " no save");
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow, c.key + " db unchanged");
  const expected = c.expectedCreators || baselineCreators;
  assert.deepEqual(item.getCreators(), expected, c.key + " creators");
  assert.equal(item._fields.title, baselineTitle, c.key + " title reverted");
  assert.equal(item._fields.volume, c.expectedVolume || "1", c.key + " volume");
  assert.equal(item.hasChanged(), true, c.key + " dirty preserved");
  // Ordinary later save must carry the external edit and no failed residue.
  item.setField("pages", "7");
  await item.save();
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, expected, c.key + " later save creators");
  assert.equal(saved.fields.title, baselineTitle, c.key + " later save title");
  assert.equal(saved.fields.volume, c.expectedVolume || "1", c.key + " later save volume");
  assert.equal(saved.fields.pages, "7", c.key + " later save pages");
  const pages = saved.fields.pages;
  const replay =
    c.action === "undo" ? okData(await undoRequest(item, undoToken)) : okData(await execute(item, prep.approval));
  assert.equal(replay.success, false, c.key + " replay rejected");
  assert.equal(dbRows.get(item.id).fields.pages, pages, c.key + " replay no save");
  const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "AfterRecovery" } }));
  assert.equal(reprepare.channel, "ok", c.key + " recovered cache trusted");
}

test("FIX8-1 persistent length-change creator recovery failure keeps an external edit on a remaining author", async () => {
  const shapes = [
    { shape: "shorten", prior: ["A", "B", "C"], goal: ["D", "E"] },
    { shape: "append", prior: ["A", "B"], goal: ["A", "B", "C", "D"] },
  ];
  let seq = 0;
  for (const entry of shapes) {
    for (const action of ["execute", "undo"]) {
      const expected = entry.prior.map((name, index) =>
        nativePerson(1, "", index === 1 ? "External" : name),
      );
      await runFix8LengthCase({
        key: "MWF8A" + (++seq),
        action,
        shape: entry.shape,
        recovery: "persistent",
        prior: entry.prior,
        goal: entry.goal,
        external: (item) => {
          item._creators[1] = nativePerson(1, "", "External");
          item._dirty = true;
        },
        expectedCreators: expected,
      });
    }
  }
});

test("FIX8-2 persistent length-change failure preserves mixed roles, organizations, duplicates and an equal target edit", async () => {
  const before = [
    nativeOrg(2, "Old Editor Org"),
    nativePerson(1, "Same", "Name"),
    nativeOrg(2, "Duplicate Org"),
  ];
  const goalApi = [
    creator("editor", {}, { name: "New Editor Org" }),
    creator("author", { firstName: "New", lastName: "Last" }),
  ];
  const goalNative = [
    nativeOrg(2, "New Editor Org"),
    nativePerson(1, "New", "Last"),
  ];
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const item = register({
    key: "MWF8B1",
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(before),
  });
  const prep = await prepare(item, { fields: { title: "Updated" }, creators: goalApi });
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const savesBefore = item._saveCalls;
  const original = item.setCreators.bind(item);
  let calls = 0;
  item.setCreators = (list) => {
    calls += 1;
    if (calls === 1) {
      item._creators.splice(list.length);
      item._dirty = true;
      throw new Error("synthetic length creator failure " + MARKER);
    }
    throw new Error("synthetic length recovery failure " + MARKER);
  };
  const restoreTx = afterTransactionFailure("rollback", () => {
    item._creators[1] = nativeOrg(2, "New Editor Org");
    item._dirty = true;
  });
  let result;
  try {
    result = okData(await execute(item, prep.approval));
  } finally {
    restoreTx();
    item.setCreators = original;
  }
  const expected = [nativeOrg(2, "Old Editor Org"), nativeOrg(2, "New Editor Org"), nativeOrg(2, "Duplicate Org")];
  assert.equal(result.success, false);
  assert.ok(result.status === "failed" || result.status === "uncertain");
  assert.equal(item._saveCalls - savesBefore, 0);
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow);
  assert.equal(calls >= 1, true);
  assert.equal(JSON.stringify(result).includes(MARKER), false);
  assert.deepEqual(item.getCreators(), expected);
  assert.equal(item._fields.title, "Initial");
  assert.equal(item.hasChanged(), true);
  item.setField("pages", "7");
  await item.save();
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, expected);
  assert.equal(saved.fields.title, "Initial");
  assert.equal(saved.fields.pages, "7");
});

test("FIX8-3 persistent append failure keeps both external creator and field edits with dirty state", async () => {
  const expected = [nativePerson(1, "", "A"), nativeOrg(2, "External Org")];
  await runFix8LengthCase({
    key: "MWF8C1",
    action: "execute",
    shape: "append",
    recovery: "persistent",
    prior: ["A", "B"],
    goal: ["A", "B", "C", "D"],
    external: (item) => {
      item._creators[1] = nativeOrg(2, "External Org");
      item._fields.volume = "external-volume";
      item._dirty = true;
    },
    expectedCreators: expected,
    expectedVolume: "external-volume",
  });
  await runFix8LengthCase({
    key: "MWF8C2",
    action: "undo",
    shape: "shorten",
    recovery: "persistent",
    prior: ["A", "B", "C"],
    goal: ["D", "E"],
    external: (item) => {
      item._creators[1] = nativeOrg(2, "External Org");
      item._fields.volume = "external-volume";
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativeOrg(2, "External Org"), nativePerson(1, "", "C")],
    expectedVolume: "external-volume",
  });
});

test("FIX8-4 transient length recovery failure still keeps external edits on both shapes", async () => {
  const shapes = [
    { shape: "shorten", prior: ["A", "B", "C"], goal: ["D", "E"] },
    { shape: "append", prior: ["A", "B"], goal: ["A", "B", "C", "D"] },
  ];
  let seq = 0;
  for (const entry of shapes) {
    for (const action of ["execute", "undo"]) {
      const expected = entry.prior.map((name, index) =>
        nativePerson(1, "", index === 1 ? "External" : name),
      );
      await runFix8LengthCase({
        key: "MWF8D" + (++seq),
        action,
        shape: entry.shape,
        recovery: "once",
        prior: entry.prior,
        goal: entry.goal,
        external: (item) => {
          item._creators[1] = nativePerson(1, "", "External");
          item._dirty = true;
        },
        expectedCreators: expected,
      });
    }
  }
});

// --- M03c-FIX9 independent regression tests: a same-list no-op cannot prove recovery ---

// Mirrors Zotero 10.0.10 setCreators: the first call applies a partial length
// change and throws. Later calls accept only the identical list as a
// successful no-op and persistently refuse any different list. A successful
// unchanged-list probe must never be treated as evidence that a real restore
// to the baseline can succeed.
function installNoopOnlyLengthSetter(item, shape) {
  const original = item.setCreators.bind(item);
  let calls = 0;
  item.setCreators = (list) => {
    calls += 1;
    if (calls === 1) {
      if (shape === "shorten") {
        item._creators.splice(list.length);
        item._dirty = true;
      } else {
        item._creators.push(nativePerson(1, "", list[2].lastName));
        item._dirty = true;
      }
      throw new Error("synthetic partial length failure " + MARKER);
    }
    const requested = apiToInternalCreators(list);
    if (JSON.stringify(item._creators) === JSON.stringify(requested)) return undefined;
    throw new Error("synthetic non-identical change refused " + MARKER);
  };
  return { restore: () => { item.setCreators = original; }, calls: () => calls };
}

async function runFix9NoopOnlyCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const toNative = (names) => names.map((name) => ({ creatorType: "author", lastName: name }));
  const mk = (name) => nativePerson(1, "", name);
  const initial = (c.action === "undo" ? c.goal : c.prior).map(mk);
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(initial),
  });
  let undoToken = null;
  if (c.action === "undo") {
    const setup = await prepare(item, { fields: { title: "Updated" }, creators: toNative(c.prior) });
    const written = okData(await execute(item, setup.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
  }
  const prep =
    c.action === "undo"
      ? null
      : await prepare(item, { fields: { title: "Updated" }, creators: toNative(c.goal) });
  const baselineRow = JSON.stringify(dbRows.get(item.id));
  const baselineCreators = item.getCreators();
  const baselineTitle = item._fields.title;
  const savesBefore = item._saveCalls;
  const expected = baselineCreators.map((creator, index) =>
    index === 1 ? nativePerson(1, "", "Independent") : creator,
  );
  const setter = installNoopOnlyLengthSetter(item, c.shape);
  const restoreTx = afterTransactionFailure("rollback", () => {
    item._creators[1] = nativePerson(1, "", "Independent");
    item._dirty = true;
  });
  let result;
  try {
    result = okData(
      c.action === "undo" ? await undoRequest(item, undoToken) : await execute(item, prep.approval),
    );
  } finally {
    restoreTx();
    setter.restore();
  }
  assert.equal(result.success, false, c.key + " rejects");
  assert.ok(result.executed === false || result.executed === null, c.key + " not executed");
  assert.ok(result.status === "failed" || result.status === "uncertain", c.key + " classified failed, not uncertain");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  assert.equal(item._saveCalls - savesBefore, 0, c.key + " no save");
  assert.equal(JSON.stringify(dbRows.get(item.id)), baselineRow, c.key + " db unchanged");
  assert.deepEqual(item.getCreators(), expected, c.key + " external edit kept on restored baseline");
  assert.equal(item._fields.title, baselineTitle, c.key + " title reverted");
  assert.equal(item._fields.volume, "1", c.key + " volume unchanged");
  assert.equal(item.hasChanged(), true, c.key + " dirty preserved");
  item.setField("pages", "7");
  await item.save();
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, expected, c.key + " later save creators");
  assert.equal(saved.fields.title, baselineTitle, c.key + " later save title");
  assert.equal(saved.fields.volume, "1", c.key + " later save volume");
  assert.equal(saved.fields.pages, "7", c.key + " later save pages");
  const replay =
    c.action === "undo" ? okData(await undoRequest(item, undoToken)) : okData(await execute(item, prep.approval));
  assert.equal(replay.success, false, c.key + " replay rejected");
  assert.equal(dbRows.get(item.id).fields.pages, "7", c.key + " replay no save");
}

test("FIX9-1 execute shorten: same-list no-op success does not hide a refused baseline restore", async () => {
  await runFix9NoopOnlyCase({
    key: "MWF9A1",
    action: "execute",
    shape: "shorten",
    prior: ["A", "B", "C"],
    goal: ["D", "E"],
  });
});

test("FIX9-2 execute append: same-list no-op success does not hide a refused baseline restore", async () => {
  await runFix9NoopOnlyCase({
    key: "MWF9A2",
    action: "execute",
    shape: "append",
    prior: ["A", "B"],
    goal: ["A", "B", "C", "D"],
  });
});

test("FIX9-3 undo shorten: same-list no-op success does not hide a refused baseline restore", async () => {
  await runFix9NoopOnlyCase({
    key: "MWF9A3",
    action: "undo",
    shape: "shorten",
    prior: ["A", "B", "C"],
    goal: ["D", "E"],
  });
});

test("FIX9-4 undo append: same-list no-op success does not hide a refused baseline restore", async () => {
  await runFix9NoopOnlyCase({
    key: "MWF9A4",
    action: "undo",
    shape: "append",
    prior: ["A", "B"],
    goal: ["A", "B", "C", "D"],
  });
});

// --- M03c-FIX10 independent regression tests: failed state is never written back ---

// Literal NormalizedCreator fixtures for pure reconciliation checks.
const normPerson = (last, roleID = 1) => ({
  creatorType: roleID === 1 ? "author" : "editor",
  creatorTypeID: roleID,
  kind: "person",
  firstName: "",
  lastName: last,
  name: "",
});
const normOrg = (name, roleID = 2) => ({
  creatorType: roleID === 1 ? "author" : "editor",
  creatorTypeID: roleID,
  kind: "organization",
  firstName: "",
  lastName: "",
  name,
});

// Mirrors the controller interleave probe: one creator setter fault, then an
// independent ordinary page save either after rollback (before the product
// recovery and MCP response) or after the MCP response. The external save
// must never carry our failed creator residue.
async function runFix10InterleaveCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const mk = (name) => nativePerson(1, "", name);
  const toApi = (names) => names.map((name) => creator("author", { lastName: name }));
  const prior = c.prior;
  const goal = c.goal;
  const isUndo = c.action === "undo";
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators((isUndo ? goal : prior).map(mk)),
  });
  const prepared = await prepare(item, { creators: toApi(isUndo ? prior : goal) });
  let undoToken = null;
  if (isUndo) {
    const written = okData(await execute(item, prepared.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
    assert.equal(typeof undoToken, "string", c.key + " undo token");
  }
  const baselineRow = clone(dbRows.get(item.id));
  const baselineCreators = clone(item.getCreators());
  assert.deepEqual(baselineCreators, prior.map(mk), c.key + " baseline creators are prior");
  const savesBefore = item._saveCalls;
  const originalSetter = item.setCreators.bind(item);
  let fault = 0;
  item.setCreators = (list) => {
    if (fault === 0) {
      fault += 1;
      if (c.shape === "shorten") item._creators.splice(list.length);
      else if (c.shape === "append") item._creators.push(mk(list[2].lastName));
      else item._creators[0] = mk(list[0].lastName);
      item._dirty = true;
      throw new Error("synthetic interleaved creator failure " + MARKER);
    }
    return originalSetter(list);
  };
  const stats = { externalSaves: 0, priorIntact: false, cleanAtSave: false };
  const originalTx = Zotero.DB.executeTransaction;
  const ordinarySave = async () => {
    assert.equal(Zotero.DB.inTransaction(), false, c.key + " ordinary save outside transaction");
    stats.priorIntact = JSON.stringify(dbRows.get(item.id)) === JSON.stringify(baselineRow);
    stats.cleanAtSave = JSON.stringify(item.getCreators()) === JSON.stringify(baselineCreators);
    item.setField("pages", "7");
    await originalTx(async () => {
      await item.save();
    });
    stats.externalSaves += 1;
  };
  let result;
  try {
    if (c.timing === "afterRollback") {
      Zotero.DB.executeTransaction = async (cb) => {
        try {
          return await originalTx(cb);
        } catch (error) {
          await Promise.resolve();
          await ordinarySave();
          throw error;
        }
      };
    }
    result = okData(isUndo ? await undoRequest(item, undoToken) : await execute(item, prepared.approval));
  } finally {
    Zotero.DB.executeTransaction = originalTx;
    item.setCreators = originalSetter;
  }
  if (c.timing === "afterResponse") await ordinarySave();
  assert.equal(fault, 1, c.key + " injected exactly once");
  assert.equal(result.success, false, c.key + " rejected");
  assert.ok(result.executed === false || result.executed === null, c.key + " not executed");
  assert.ok(result.status === "failed" || result.status === "uncertain", c.key + " failed after verified rollback");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  assert.equal(stats.externalSaves, 1, c.key + " ordinary save once");
  assert.equal(item._saveCalls - savesBefore, 1, c.key + " exactly one ordinary save");
  assert.equal(stats.priorIntact, true, c.key + " committed row intact at save time");
  assert.equal(stats.cleanAtSave, true, c.key + " restored baseline visible before the ordinary save");
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, baselineCreators, c.key + " saved creators are the baseline");
  assert.equal(saved.fields.pages, "7", c.key + " ordinary field saved");
  assert.equal(saved.fields.title, "Initial", c.key + " failed title not saved");
  assert.equal(saved.fields.volume, "1", c.key + " volume unchanged");
  assert.deepEqual(item.getCreators(), baselineCreators, c.key + " cache creators restored");
  assert.equal(item._fields.pages, "7", c.key + " cache page edit kept");
  if (c.timing === "afterRollback") {
    // Recovery after the pre-response external save must preserve its dirty marker.
    assert.equal(item.hasChanged(), false, c.key + " shared cache unaffected by failed write");
  }
  // A later ordinary save also carries no failed creator residue.
  item.setField("volume", "8");
  await item.save();
  const later = dbRows.get(item.id);
  assert.deepEqual(later.creators, baselineCreators, c.key + " later save creators baseline");
  assert.equal(later.fields.pages, "7", c.key + " later save keeps pages");
  assert.equal(later.fields.volume, "8", c.key + " later save keeps volume");
}

test("FIX10-1 ordinary save between rollback and recovery never persists creator residue (execute/undo, equal/shorten/append)", async () => {
  const shapes = [
    { shape: "equal", prior: ["A", "B"], goal: ["D", "E"] },
    { shape: "shorten", prior: ["A", "B", "C"], goal: ["D", "E"] },
    { shape: "append", prior: ["A", "B"], goal: ["A", "B", "C", "D"] },
  ];
  let seq = 0;
  for (const entry of shapes) {
    for (const action of ["execute", "undo"]) {
      await runFix10InterleaveCase({
        key: "MWF10A" + ++seq,
        action,
        shape: entry.shape,
        timing: "afterRollback",
        prior: entry.prior,
        goal: entry.goal,
      });
    }
  }
});

test("FIX10-2 ordinary save after the MCP response sees the restored baseline (execute/undo, equal/shorten/append)", async () => {
  const shapes = [
    { shape: "equal", prior: ["A", "B"], goal: ["D", "E"] },
    { shape: "shorten", prior: ["A", "B", "C"], goal: ["D", "E"] },
    { shape: "append", prior: ["A", "B"], goal: ["A", "B", "C", "D"] },
  ];
  let seq = 0;
  for (const entry of shapes) {
    for (const action of ["execute", "undo"]) {
      await runFix10InterleaveCase({
        key: "MWF10B" + ++seq,
        action,
        shape: entry.shape,
        timing: "afterResponse",
        prior: entry.prior,
        goal: entry.goal,
      });
    }
  }
});

test("FIX10-3 reconcileCreatorResidue keeps the independent gap-fill merge as a pure function", () => {
  const before = [normPerson("A"), normPerson("B"), normPerson("C")];
  const truncatedFailure = [normPerson("A"), normPerson("B")];
  // Different-value external entry filling the truncated tail slot stays at
  // index 2, preserving order and count (A/B/External).
  let plan = reconcileCreatorResidue([normPerson("A"), normPerson("B"), normPerson("External")], before, truncatedFailure);
  assert.equal(plan.ambiguous, false);
  assert.equal(plan.ownResidue, true);
  assert.equal(plan.changed, false);
  assert.deepEqual(plan.merged, [normPerson("A"), normPerson("B"), normPerson("External")]);
  assert.equal(plan.merged.length, 3);
  // Same-value external re-add of the truncated slot keeps exactly one entry.
  plan = reconcileCreatorResidue([normPerson("A"), normPerson("B"), normPerson("C")], before, truncatedFailure);
  assert.equal(plan.ambiguous, false);
  assert.equal(plan.ownResidue, true);
  assert.equal(plan.changed, false);
  assert.deepEqual(plan.merged, [normPerson("A"), normPerson("B"), normPerson("C")]);
  assert.equal(plan.merged.length, 3);
  // No external entry yet: the owned truncation is restored from the baseline.
  plan = reconcileCreatorResidue([normPerson("A"), normPerson("B")], before, truncatedFailure);
  assert.equal(plan.ambiguous, false);
  assert.equal(plan.ownResidue, true);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.merged, [normPerson("A"), normPerson("B"), normPerson("C")]);
  // Mixed roles and organizations keep their positions and count when a gap
  // is externally filled while the truncated tail is restored.
  const mixedBefore = [normPerson("A"), normOrg("Old Editor", 2), normPerson("C")];
  plan = reconcileCreatorResidue([normPerson("A"), normOrg("External Editor", 2)], mixedBefore, [normPerson("A")]);
  assert.equal(plan.ownResidue, true);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.merged, [normPerson("A"), normOrg("External Editor", 2), normPerson("C")]);
  assert.equal(plan.merged.length, 3);
  // Append residue: our appended slot is dropped when it is still our value...
  const appendedBefore = [normPerson("A"), normPerson("B")];
  const appendedFailure = [normPerson("A"), normPerson("B"), normPerson("C")];
  plan = reconcileCreatorResidue([normPerson("A"), normPerson("B"), normPerson("C")], appendedBefore, appendedFailure);
  assert.equal(plan.ownResidue, true);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.merged, [normPerson("A"), normPerson("B")]);
  // ...while a later external entry in that appended slot is preserved.
  plan = reconcileCreatorResidue([normPerson("A"), normPerson("B"), normPerson("External")], appendedBefore, appendedFailure);
  assert.equal(plan.ownResidue, false);
  assert.equal(plan.changed, false);
  assert.deepEqual(plan.merged, [normPerson("A"), normPerson("B"), normPerson("External")]);
});

test("FIX10-4 complete baseline append and explicit slot replacement stay distinct (execute/undo)", async () => {
  const beforeABC = [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "C")];
  // Execute shorten: normal push appends after the restored A/B/C baseline.
  await runFix8LengthCase({
    key: "MWF10C1",
    action: "execute",
    shape: "shorten",
    recovery: "once",
    prior: ["A", "B", "C"],
    goal: ["D", "E"],
    external: (item) => {
      item._creators.push(nativePerson(1, "", "External"));
      item._dirty = true;
    },
    expectedCreators: [...beforeABC, nativePerson(1, "", "External")],
  });
  // Explicit replacement of the third slot overwrites C in place (A/B/External).
  await runFix8LengthCase({
    key: "MWF10C2",
    action: "execute",
    shape: "shorten",
    recovery: "once",
    prior: ["A", "B", "C"],
    goal: ["D", "E"],
    external: (item) => {
      item._creators[2] = nativePerson(1, "", "External");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "External")],
  });
  // Same-value push keeps the duplicate entry and the original order/count.
  await runFix8LengthCase({
    key: "MWF10C3",
    action: "execute",
    shape: "shorten",
    recovery: "once",
    prior: ["A", "B", "C"],
    goal: ["D", "E"],
    external: (item) => {
      item._creators.push(nativePerson(1, "", "C"));
      item._dirty = true;
    },
    expectedCreators: [...beforeABC, nativePerson(1, "", "C")],
  });
  // Undo shorten: the committed baseline is prior [A,B,C] (the setup wrote
  // prior and undo attempts to restore the longer goal [D,E,F,G]); rollback
  // restores prior before the push/replace lands on it.
  await runFix8LengthCase({
    key: "MWF10C4",
    action: "undo",
    shape: "shorten",
    recovery: "once",
    prior: ["A", "B", "C"],
    goal: ["D", "E", "F", "G"],
    external: (item) => {
      item._creators.push(nativePerson(1, "", "External"));
      item._dirty = true;
    },
    expectedCreators: [...beforeABC, nativePerson(1, "", "External")],
  });
  await runFix8LengthCase({
    key: "MWF10C5",
    action: "undo",
    shape: "shorten",
    recovery: "once",
    prior: ["A", "B", "C"],
    goal: ["D", "E", "F", "G"],
    external: (item) => {
      item._creators[2] = nativePerson(1, "", "External");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "External")],
  });
  // Execute append failure: restored baseline [A,B] plus external push/replace.
  await runFix8LengthCase({
    key: "MWF10C6",
    action: "execute",
    shape: "append",
    recovery: "once",
    prior: ["A", "B"],
    goal: ["A", "B", "C", "D"],
    external: (item) => {
      item._creators.push(nativePerson(1, "", "External"));
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "External")],
  });
  await runFix8LengthCase({
    key: "MWF10C7",
    action: "execute",
    shape: "append",
    recovery: "once",
    prior: ["A", "B"],
    goal: ["A", "B", "C", "D"],
    external: (item) => {
      item._creators[1] = nativePerson(1, "", "External");
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "External")],
  });
  // Undo append failure: restored baseline [A,B] plus external push.
  await runFix8LengthCase({
    key: "MWF10C8",
    action: "undo",
    shape: "append",
    recovery: "once",
    prior: ["A", "B"],
    goal: ["A", "B", "C", "D"],
    external: (item) => {
      item._creators.push(nativePerson(1, "", "External"));
      item._dirty = true;
    },
    expectedCreators: [nativePerson(1, "", "A"), nativePerson(1, "", "B"), nativePerson(1, "", "External")],
  });
});

// --- M03c-FIX11 independent regression tests: restore ordinary fields before unwind ---

// Mirrors the controller fields probe. The first field is applied, then the
// second field setter (fields shape) or the creator setter (mixed shapes)
// fails once. An independent ordinary save changes only pages either just
// after rollback (before product recovery and the MCP response) or after the
// response. The failed operation's ordinary fields must be restored before the
// transaction returns control so the ordinary save cannot persist them.
async function runFix11OrdinaryFieldInterleaveCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const mk = (name) => nativePerson(1, "", name);
  const toApi = (names) => names.map((name) => creator("author", { lastName: name }));
  const isUndo = c.action === "undo";
  const prior = c.prior;
  const goal = c.goal;
  const original = isUndo ? goal : prior;
  const desired = isUndo ? prior : goal;
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(original.map(mk)),
  });
  const request = { fields: { title: "Updated", volume: "2" } };
  if (c.shape !== "fields") request.creators = toApi(desired);
  const prepared = await prepare(item, request);
  let undoToken = null;
  if (isUndo) {
    const written = okData(await execute(item, prepared.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
    assert.equal(typeof undoToken, "string", c.key + " undo token");
  }
  const baselineRow = clone(dbRows.get(item.id));
  const baselineCreators = clone(item.getCreators());
  const baselineTitle = item.getField("title");
  const baselineVolume = item.getField("volume");
  const savesBefore = item._saveCalls;
  const originalSetCreators = item.setCreators.bind(item);
  const originalSetField = item.setField.bind(item);
  let fault = 0;
  if (c.shape === "fields") {
    item.setField = (name, value) => {
      if (fault === 0 && name === "volume") {
        fault += 1;
        throw new Error("synthetic second field failure " + MARKER);
      }
      return originalSetField(name, value);
    };
  } else {
    item.setCreators = (list) => {
      if (fault === 0) {
        fault += 1;
        if (c.shape === "shorten") item._creators.splice(list.length);
        else if (c.shape === "append") item._creators.push(mk(list[2].lastName));
        else item._creators[0] = mk(list[0].lastName);
        item._dirty = true;
        throw new Error("synthetic partial creator failure " + MARKER);
      }
      return originalSetCreators(list);
    };
  }
  const stats = { externalSaves: 0, priorIntact: false, cleanAtSave: false };
  const originalTx = Zotero.DB.executeTransaction;
  const ordinarySave = async () => {
    assert.equal(Zotero.DB.inTransaction(), false, c.key + " ordinary save outside transaction");
    stats.priorIntact = JSON.stringify(dbRows.get(item.id)) === JSON.stringify(baselineRow);
    stats.cleanAtSave =
      item.getField("title") === baselineTitle &&
      item.getField("volume") === baselineVolume &&
      JSON.stringify(item.getCreators()) === JSON.stringify(baselineCreators);
    item.setField("pages", "7");
    await originalTx(async () => {
      await item.save();
    });
    stats.externalSaves += 1;
  };
  let result;
  try {
    if (c.timing === "afterRollback") {
      Zotero.DB.executeTransaction = async (cb) => {
        try {
          return await originalTx(cb);
        } catch (error) {
          await Promise.resolve();
          await ordinarySave();
          throw error;
        }
      };
    }
    result = okData(
      isUndo ? await undoRequest(item, undoToken) : await execute(item, prepared.approval),
    );
  } finally {
    Zotero.DB.executeTransaction = originalTx;
    item.setCreators = originalSetCreators;
    item.setField = originalSetField;
  }
  if (c.timing === "afterResponse") await ordinarySave();
  assert.equal(fault, 1, c.key + " injected exactly once");
  assert.equal(result.success, false, c.key + " rejected");
  assert.ok(result.executed === false || result.executed === null, c.key + " not executed");
  assert.ok(result.status === "failed" || result.status === "uncertain", c.key + " failed after verified rollback");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  assert.equal(stats.externalSaves, 1, c.key + " ordinary save once");
  assert.equal(item._saveCalls - savesBefore, 1, c.key + " exactly one ordinary save");
  assert.equal(stats.priorIntact, true, c.key + " committed row intact at save time");
  assert.equal(stats.cleanAtSave, true, c.key + " ordinary fields restored before ordinary save");
  const saved = dbRows.get(item.id);
  assert.deepEqual(saved.creators, baselineCreators, c.key + " saved creators are baseline");
  assert.equal(saved.fields.title, baselineTitle, c.key + " saved title is baseline");
  assert.equal(saved.fields.volume, baselineVolume, c.key + " saved volume is baseline");
  assert.equal(saved.fields.pages, "7", c.key + " ordinary field saved");
  assert.equal(item.getField("title"), baselineTitle, c.key + " cache title baseline");
  assert.equal(item.getField("volume"), baselineVolume, c.key + " cache volume baseline");
  assert.deepEqual(item.getCreators(), baselineCreators, c.key + " cache creators baseline");
  assert.equal(item._fields.pages, "7", c.key + " cache page edit kept");
  if (c.timing === "afterRollback" && c.shape !== "fields") {
    assert.equal(item.hasChanged(), false, c.key + " shared cache unaffected by failed write");
  }
  item.setField("volume", "8");
  await item.save();
  const later = dbRows.get(item.id);
  assert.deepEqual(later.creators, baselineCreators, c.key + " later save creators baseline");
  assert.equal(later.fields.title, baselineTitle, c.key + " later save title baseline");
  assert.equal(later.fields.volume, "8", c.key + " later save volume update");
  assert.equal(later.fields.pages, "7", c.key + " later save keeps pages");
}

test("FIX11-1 ordinary field failure is restored before the rollback window (execute/undo, fields/equal/shorten/append)", async () => {
  const shapes = [
    { shape: "fields", prior: ["A", "B"], goal: ["A", "B"] },
    { shape: "equal", prior: ["A", "B"], goal: ["D", "E"] },
    { shape: "shorten", prior: ["A", "B", "C"], goal: ["D", "E"] },
    { shape: "append", prior: ["A", "B"], goal: ["A", "B", "C", "D"] },
  ];
  let seq = 0;
  for (const entry of shapes) {
    for (const action of ["execute", "undo"]) {
      await runFix11OrdinaryFieldInterleaveCase({
        key: "MWF11A" + ++seq,
        action,
        shape: entry.shape,
        timing: "afterRollback",
        prior: entry.prior,
        goal: entry.goal,
      });
    }
  }
});

test("FIX11-2 ordinary field failure stays restored after the MCP response (execute/undo, fields/equal/shorten/append)", async () => {
  const shapes = [
    { shape: "fields", prior: ["A", "B"], goal: ["A", "B"] },
    { shape: "equal", prior: ["A", "B"], goal: ["D", "E"] },
    { shape: "shorten", prior: ["A", "B", "C"], goal: ["D", "E"] },
    { shape: "append", prior: ["A", "B"], goal: ["A", "B", "C", "D"] },
  ];
  let seq = 0;
  for (const entry of shapes) {
    for (const action of ["execute", "undo"]) {
      await runFix11OrdinaryFieldInterleaveCase({
        key: "MWF11B" + ++seq,
        action,
        shape: entry.shape,
        timing: "afterResponse",
        prior: entry.prior,
        goal: entry.goal,
      });
    }
  }
});

// When the ordinary field revert setter fails too, save was never attempted.
// Without any independent cache edit the persisted baseline is reliable and is
// reloaded and verified before unwind; with an independent edit present the
// baseline must not overwrite it and the outcome is reported uncertain while
// the cache stays isolated.
async function runFix11RevertFallbackCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const mk = (name) => nativePerson(1, "", name);
  const isUndo = c.action === "undo";
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(["A", "B"].map(mk)),
  });
  const prepared = await prepare(item, { fields: { title: "Updated", volume: "2" } });
  let undoToken = null;
  if (isUndo) {
    const written = okData(await execute(item, prepared.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
    assert.equal(typeof undoToken, "string", c.key + " undo token");
  }
  const baselineRow = clone(dbRows.get(item.id));
  const baselineTitle = item.getField("title");
  const baselineVolume = item.getField("volume");
  const savesBefore = item._saveCalls;
  const originalSetField = item.setField.bind(item);
  let fault = 0;
  let revertFaults = 0;
  item._hooks.onWorkSetField = (source, work, name, value) => {
    if (fault === 0 && name === "volume") {
      fault += 1;
      if (c.mode === "uncertain") {
        item._fields.abstractNote = "external abstract edit";
        item._dirty = true;
      }
      throw new Error("synthetic second field failure " + MARKER);
    }
    if (fault === 1 && name === "title") {
      revertFaults += 1;
      throw new Error("synthetic revert setter failure " + MARKER);
    }
    return undefined;
  };
  const originalTx = Zotero.DB.executeTransaction;
  let cleanAtSave = null;
  const uncertainAtSave = {
    priorIntact: null,
    cleanFields: null,
    externalAtSave: null,
    dirtyAtSave: null,
  };
  let uncertainOrdinarySave = null;
  if (c.mode === "reload") {
    const ordinarySave = async () => {
      assert.equal(Zotero.DB.inTransaction(), false, c.key + " ordinary save outside transaction");
      cleanAtSave =
        item.getField("title") === baselineTitle &&
        item.getField("volume") === baselineVolume;
      item.setField("pages", "7");
      await originalTx(async () => {
        await item.save();
      });
    };
    if (c.timing === "afterRollback") {
      Zotero.DB.executeTransaction = async (cb) => {
        try {
          return await originalTx(cb);
        } catch (error) {
          await Promise.resolve();
          await ordinarySave();
          throw error;
        }
      };
    }
  }
  if (c.mode === "uncertain") {
    uncertainOrdinarySave = async () => {
      assert.equal(Zotero.DB.inTransaction(), false, c.key + " ordinary save outside transaction");
      uncertainAtSave.priorIntact =
        JSON.stringify(dbRows.get(item.id)) === JSON.stringify(baselineRow);
      uncertainAtSave.cleanFields =
        item.getField("title") === baselineTitle &&
        item.getField("volume") === baselineVolume;
      uncertainAtSave.externalAtSave = item.getField("abstractNote") === "external abstract edit";
      uncertainAtSave.dirtyAtSave = item.hasChanged();
      assert.equal(item._saveCalls, savesBefore, c.key + " failed write attempted no save");
      const reprepare = await call("get_item_details", prepareArgs(item, { fields: { title: "Again" } }));
      assert.equal(reprepare.channel, "rpc", c.key + " untrusted cache blocks preview");
      item.setField("pages", "7");
      await originalTx(async () => {
        await item.save();
      });
    };
    if (c.timing === "afterRollback") {
      Zotero.DB.executeTransaction = async (cb) => {
        try {
          return await originalTx(cb);
        } catch (error) {
          await Promise.resolve();
          await uncertainOrdinarySave();
          throw error;
        }
      };
    }
  }
  let result;
  try {
    result = okData(
      isUndo ? await undoRequest(item, undoToken) : await execute(item, prepared.approval),
    );
  } finally {
    Zotero.DB.executeTransaction = originalTx;
    item._hooks.onWorkSetField = undefined;
    item.setField = originalSetField;
  }
  if (c.mode === "reload" && c.timing === "afterResponse") {
    // Ordinary save after the response uses the verified baseline cache.
    assert.equal(item.getField("title"), baselineTitle, c.key + " response title baseline");
    assert.equal(item.getField("volume"), baselineVolume, c.key + " response volume baseline");
    item.setField("pages", "7");
    await item.save();
  }
  if (c.mode === "uncertain" && c.timing === "afterResponse") {
    await uncertainOrdinarySave();
  }
  assert.equal(fault, 1, c.key + " injected exactly once");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  assert.equal(result.success, false, c.key + " rejected");
  if (c.mode === "reload") {
    assert.equal(revertFaults, 0, c.key + " no shared revert setter call after isolated failure");
    assert.ok(result.status === "failed" || result.status === "uncertain", c.key + " authoritative baseline restored");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify({ ...baselineRow, fields: { ...baselineRow.fields, pages: "7" } }), c.key + " row baseline plus pages");
    assert.equal(item.getField("title"), baselineTitle, c.key + " cache title baseline");
    assert.equal(item.getField("volume"), baselineVolume, c.key + " cache volume baseline");
    assert.equal(item._fields.pages, "7", c.key + " cache pages saved");
    if (cleanAtSave !== null) assert.equal(cleanAtSave, true, c.key + " clean before ordinary save");
    assert.equal(item._saveCalls - savesBefore, 1, c.key + " one ordinary save only");
  } else {
    assert.equal(result.status, "uncertain", c.key + " reports uncertain state");
    assert.equal(uncertainAtSave.priorIntact, true, c.key + " baseline intact before ordinary save");
    assert.equal(uncertainAtSave.cleanFields, true, c.key + " target fields baseline before ordinary save");
    assert.equal(uncertainAtSave.externalAtSave, true, c.key + " external edit present before ordinary save");
    assert.equal(uncertainAtSave.dirtyAtSave, true, c.key + " external edit marked dirty before ordinary save");
    const expectedRow = {
      ...baselineRow,
      fields: { ...baselineRow.fields, abstractNote: "external abstract edit", pages: "7" },
    };
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(expectedRow), c.key + " row baseline plus external edit and pages");
    assert.equal(item.getField("title"), baselineTitle, c.key + " cache title baseline");
    assert.equal(item.getField("volume"), baselineVolume, c.key + " cache volume baseline");
    assert.equal(JSON.stringify(item._creators), JSON.stringify(baselineRow.creators), c.key + " creators intact");
    assert.equal(item.getField("abstractNote"), "external abstract edit", c.key + " external edit preserved");
    assert.equal(item.getField("pages"), "7", c.key + " pages saved");
    assert.equal(item._saveCalls - savesBefore, 1, c.key + " one ordinary save only");
    const setsBefore = item._setFieldCalls;
    const replay = okData(
      isUndo ? await undoRequest(item, undoToken) : await execute(item, prepared.approval),
    );
    assert.equal(replay.success, false, c.key + " replay rejected");
    assert.equal(item._saveCalls - savesBefore, 1, c.key + " blocked follow-up makes no save");
    assert.equal(item._setFieldCalls, setsBefore, c.key + " blocked follow-up makes no field writes");
  }
}

test("FIX11-3 failed field revert falls back to the verified persisted baseline before unwind (execute/undo)", async () => {
  for (const action of ["execute", "undo"]) {
    for (const timing of ["afterRollback", "afterResponse"]) {
      await runFix11RevertFallbackCase({
        key: "MWF11C" + (action === "execute" ? "E" : "U") + (timing === "afterRollback" ? "R" : "S"),
        action,
        mode: "reload",
        timing,
      });
    }
  }
});

test("FIX11-4 failed field revert with an independent cache edit reports uncertain and isolates the cache (execute/undo)", async () => {
  for (const action of ["execute", "undo"]) {
    await runFix11RevertFallbackCase({
      key: "MWF11D" + (action === "execute" ? "E" : "U"),
      action,
      mode: "uncertain",
      timing: "afterRollback",
    });
  }
});

test("FIX12-1 uncertain failed field revert keeps external edit through ordinary save after response (execute/undo)", async () => {
  for (const action of ["execute", "undo"]) {
    await runFix11RevertFallbackCase({
      key: "MWF12D" + (action === "execute" ? "E" : "U") + "S",
      action,
      mode: "uncertain",
      timing: "afterResponse",
    });
  }
});

async function runFix13StagingFailureCase(c) {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const mk = (name) => nativePerson(1, "", name);
  const isUndo = c.action === "undo";
  const item = register({
    key: c.key,
    fields: { title: "Initial", volume: "1", pages: "5" },
    creators: internalCreators(["A", "B"].map(mk)),
  });
  const prepared = await prepare(item, { fields: { title: "Updated", volume: "2" } });
  let undoToken = null;
  if (isUndo) {
    const written = okData(await execute(item, prepared.approval));
    assert.equal(written.success, true, c.key + " undo setup");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    undoToken = preview.undoPreview.undoToken;
    assert.equal(typeof undoToken, "string", c.key + " undo token");
  }
  const baselineRow = clone(dbRows.get(item.id));
  const baselineTitle = item.getField("title");
  const baselineVolume = item.getField("volume");
  const baselineCreators = clone(item.getCreators());
  const savesBefore = item._saveCalls;
  let stageFaults = 0;
  let injectedExternal = false;
  let stagingIsolated = false;
  const cloneFieldsSeen = [];
  const injectExternal = () => {
    if (!injectedExternal) {
      item._fields.abstractNote = "external abstract edit";
      item._dirty = true;
      injectedExternal = true;
    }
  };
  item._hooks.onStageSetField = (clone, name, value) => {
    if (clone === item) throw new Error("shared instance used for staging " + MARKER);
    stagingIsolated = true;
    cloneFieldsSeen.push(name);
    if (c.mode === "title_throws" && name === "title" && stageFaults === 0) {
      stageFaults += 1;
      injectExternal();
      throw new Error("synthetic working-copy setter failure " + MARKER);
    }
    if (c.mode === "volume_throws" && name === "volume" && stageFaults === 0) {
      stageFaults += 1;
      injectExternal();
      throw new Error("synthetic working-copy setter failure " + MARKER);
    }
    if (c.mode === "volume_refuses" && name === "volume" && stageFaults === 0) {
      stageFaults += 1;
      injectExternal();
      return false;
    }
    return undefined;
  };
  const originalTx = Zotero.DB.executeTransaction;
  const stats = {
    externalSaves: 0,
    priorIntact: null,
    cleanFields: null,
    externalAtSave: null,
    dirtyAtSave: null,
    previewBlocked: null,
  };
  const ordinarySave = async () => {
    assert.equal(Zotero.DB.inTransaction(), false, c.key + " ordinary save outside transaction");
    stats.priorIntact = JSON.stringify(dbRows.get(item.id)) === JSON.stringify(baselineRow);
    stats.cleanFields =
      item.getField("title") === baselineTitle &&
      item.getField("volume") === baselineVolume &&
      JSON.stringify(item.getCreators()) === JSON.stringify(baselineCreators);
    stats.externalAtSave = item.getField("abstractNote") === "external abstract edit";
    stats.dirtyAtSave = item.hasChanged();
    const blocked = await call("get_item_details", prepareArgs(item, { fields: { pages: "6" } }));
    stats.previewBlocked = blocked.channel === "rpc";
    item.setField("pages", "7");
    await originalTx(async () => {
      await item.save();
    });
    stats.externalSaves += 1;
  };
  if (c.timing === "afterRollback") {
    Zotero.DB.executeTransaction = async (cb) => {
      try {
        return await originalTx(cb);
      } catch (error) {
        await Promise.resolve();
        await ordinarySave();
        throw error;
      }
    };
  }
  let result;
  try {
    result = okData(isUndo ? await undoRequest(item, undoToken) : await execute(item, prepared.approval));
  } finally {
    Zotero.DB.executeTransaction = originalTx;
    item._hooks.onStageSetField = undefined;
  }
  if (c.timing === "afterResponse") await ordinarySave();
  assert.equal(stagingIsolated, true, c.key + " staging ran on a detached working object");
  assert.equal(cloneFieldsSeen[0], "title", c.key + " staging requested title");
  if (c.mode !== "title_throws") {
    assert.equal(cloneFieldsSeen[1], "volume", c.key + " staging requested volume");
  }
  assert.equal(stageFaults, 1, c.key + " staging failure triggered once");
  assert.equal(injectedExternal, true, c.key + " external edit injected");
  assert.equal(result.success, false, c.key + " write rejected");
  assert.equal(result.executed, null, c.key + " outcome not asserted");
  assert.equal(result.status, "uncertain", c.key + " uncertain classification");
  assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
  assert.equal(stats.externalSaves, 1, c.key + " ordinary save exactly once");
  assert.equal(item._saveCalls - savesBefore, 1, c.key + " failed write attempted no save");
  assert.equal(stats.priorIntact, true, c.key + " committed row intact before ordinary save");
  assert.equal(stats.cleanFields, true, c.key + " shared cache fields baseline before ordinary save");
  assert.equal(stats.externalAtSave, true, c.key + " external edit present before ordinary save");
  assert.equal(stats.dirtyAtSave, true, c.key + " external edit dirty marker preserved");
  assert.equal(stats.previewBlocked, true, c.key + " protected preview blocked by external dirty edit");
  const expectedRow = {
    ...baselineRow,
    fields: { ...baselineRow.fields, abstractNote: "external abstract edit", pages: "7" },
  };
  assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(expectedRow), c.key + " row baseline plus external edit and pages");
  assert.equal(item.getField("title"), baselineTitle, c.key + " cache title baseline");
  assert.equal(item.getField("volume"), baselineVolume, c.key + " cache volume baseline");
  assert.deepEqual(item.getCreators(), baselineCreators, c.key + " cache creators baseline");
  assert.equal(item.getField("abstractNote"), "external abstract edit", c.key + " external edit preserved");
  assert.equal(item.getField("pages"), "7", c.key + " pages saved");
  const replay = okData(isUndo ? await undoRequest(item, undoToken) : await execute(item, prepared.approval));
  assert.equal(replay.success, false, c.key + " replay rejected");
  assert.equal(item._saveCalls - savesBefore, 1, c.key + " rejected replay makes no save");
}

test("FIX13-1 execute staging failure on a detached working object preserves external edit and ordinary save", async () => {
  isolationFixtureEnabled = true;
  try {
    const modes = ["title_throws", "volume_throws", "volume_refuses"];
    let seq = 0;
    for (const mode of modes) {
      for (const timing of ["afterRollback", "afterResponse"]) {
        await runFix13StagingFailureCase({
          key: "MWF13E" + ++seq,
          action: "execute",
          mode,
          timing,
        });
      }
    }
  } finally {
    isolationFixtureEnabled = true;
  }
});

test("FIX13-2 undo staging failure on a detached working object preserves external edit and ordinary save", async () => {
  isolationFixtureEnabled = true;
  try {
    const modes = ["title_throws", "volume_throws", "volume_refuses"];
    let seq = 0;
    for (const mode of modes) {
      for (const timing of ["afterRollback", "afterResponse"]) {
        await runFix13StagingFailureCase({
          key: "MWF13U" + ++seq,
          action: "undo",
          mode,
          timing,
        });
      }
    }
  } finally {
    isolationFixtureEnabled = true;
  }
});

test("FIX13-3 ordinary field and creator writes survive detached staging and commit", async () => {
  isolationFixtureEnabled = true;
  try {
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const mk = (name) => nativePerson(1, "", name);
  const item = register({
    key: "MWF13S1",
    fields: { title: "Initial", volume: "1" },
    creators: internalCreators(["A", "B"].map(mk)),
  });
  const prepared = await prepare(item, {
    fields: { title: "Updated", volume: "2" },
    creators: [
      { creatorType: "author", lastName: "C" },
      { creatorType: "author", lastName: "D" },
    ],
  });
  let stagedOnClone = false;
  item._hooks.onStageSetCreators = (clone) => {
    if (clone !== item) stagedOnClone = true;
    return undefined;
  };
  const savesBefore = item._saveCalls;
  const written = okData(await execute(item, prepared.approval));
  item._hooks.onStageSetCreators = undefined;
  assert.equal(stagedOnClone, true, "creator change staged on detached working object");
  assert.equal(written.success, true, "write succeeds");
  assert.equal(item._saveCalls - savesBefore, 1, "one write save");
  const saved = dbRows.get(item.id);
  assert.equal(saved.fields.title, "Updated");
  assert.equal(saved.fields.volume, "2");
  assert.deepEqual(saved.creators, internalCreators([mk("C"), mk("D")]));
  } finally {
    isolationFixtureEnabled = true;
  }
});

// --- M03c-FIX14 independent regressions: actual write isolation ---
// The approved plan is applied and saved on an independent native instance of
// the same persisted row. The shared cached object is never written by the
// operation, so a failure at the real write point (setter/save on the working
// object) leaves the shared cache at its baseline plus any external edit that
// arrived meanwhile; no reload or replay is required.

async function runFix14IsolatedWriteFailureCase(c) {
  isolationFixtureEnabled = true;
  let restoreSetField = null;
  try {
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
    const mk = (name) => nativePerson(1, "", name);
    const isUndo = c.action === "undo";
    const item = register({
      key: c.key,
      fields: { title: "Initial", volume: "1", pages: "5" },
      creators: internalCreators(["A", "B"].map(mk)),
    });
    item._noLegacyRoute = true;
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    let undoToken = null;
    if (isUndo) {
      const written = okData(await execute(item, approval));
      assert.equal(written.success, true, c.key + " undo setup");
      const preview = okData(
        await call("write_metadata", {
          itemKey: item.key,
          metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
        }),
      );
      undoToken = preview.undoPreview.undoToken;
      assert.equal(typeof undoToken, "string", c.key + " undo token");
    }
    const baselineRow = clone(dbRows.get(item.id));
    const baselineTitle = item.getField("title");
    const baselineVolume = item.getField("volume");
    const baselineCreators = clone(item.getCreators());
    const savesBefore = item._saveCalls;
    let armed = false;
    let stagedClones = 0;
    let stagedFields = 0;
    let stageSucceeded = false;
    let actualFaults = 0;
    let replayCalls = 0;
    let sharedSetterCalls = 0;
    const originalSharedSetField = item.setField.bind(item);
    const originalClone = typeof item.clone === "function" ? item.clone.bind(item) : null;
    assert.equal(typeof originalClone, "function", c.key + " isolation fixture clone available");
    item.clone = (...args) => {
      const w = originalClone(...args);
      assert.notEqual(w, item, c.key + " clone is independent");
      stagedClones += 1;
      const set = w.setField.bind(w);
      w.setField = (name, value) => {
        const changed = set(name, value);
        stagedFields += 1;
        stageSucceeded = stagedFields === 2 && w.getField(name) === value;
        return changed;
      };
      return w;
    };
    item.setField = (name, value) => {
      if (armed) {
        sharedSetterCalls += 1;
        if (name === "abstractNote") {
          replayCalls += 1;
          if (c.replay === "throws") throw new Error("synthetic replay failure " + MARKER);
          if (c.replay === "refused") return false;
        }
      }
      return originalSharedSetField(name, value);
    };
    restoreSetField = () => {
      item.setField = originalSharedSetField;
    };
    item._hooks.onWorkSetField = (source, work, name, value) => {
      if (name === "volume" && actualFaults === 0) {
        actualFaults += 1;
        // A concurrent independent edit lands in the shared cache while the
        // actual write-point setter on the working object fails.
        item._fields.abstractNote = "external abstract edit";
        item._dirty = true;
        throw new Error("synthetic actual write failure " + MARKER);
      }
      return undefined;
    };
    const ordinaryStats = {};
    const ordinary = async () => {
      assert.equal(Zotero.DB.inTransaction(), false, c.key + " ordinary save outside transaction");
      ordinaryStats.priorIntact =
        JSON.stringify(dbRows.get(item.id)) === JSON.stringify(baselineRow);
      ordinaryStats.cleanFields =
        item.getField("title") === baselineTitle && item.getField("volume") === baselineVolume;
      ordinaryStats.externalAtSave = item.getField("abstractNote") === "external abstract edit";
      ordinaryStats.dirtyAtSave = item.hasChanged();
      ordinaryStats.writeSaves = item._saveCalls - savesBefore;
      item.setField("pages", "7");
      await Zotero.DB.executeTransaction(async () => {
        await item.save();
      });
      ordinaryStats.externalSaved =
        dbRows.get(item.id).fields.abstractNote === "external abstract edit";
      ordinaryStats.pageSaved = dbRows.get(item.id).fields.pages === "7";
    };
    const originalTx = Zotero.DB.executeTransaction;
    if (c.timing === "afterRollback") {
      Zotero.DB.executeTransaction = async (cb) => {
        try {
          return await originalTx(cb);
        } catch (error) {
          await Promise.resolve();
          armed = false;
          await ordinary();
          throw error;
        }
      };
    }
    let result;
    try {
      armed = true;
      result = okData(isUndo ? await undoRequest(item, undoToken) : await execute(item, approval));
      if (c.timing === "afterResponse") {
        armed = false;
        await ordinary();
      }
    } finally {
      armed = false;
      Zotero.DB.executeTransaction = originalTx;
      item._hooks.onWorkSetField = undefined;
      if (restoreSetField) restoreSetField();
    }
    assert.equal(stagedClones, 2, c.key + " capability preflight clone plus isolated staging clone");
    assert.equal(stagedFields, 2, c.key + " clone rehearsal applied two fields");
    assert.equal(stageSucceeded, true, c.key + " clone rehearsal succeeded");
    assert.equal(actualFaults, 1, c.key + " actual write-point failure injected once");
    assert.equal(sharedSetterCalls, 0, c.key + " shared setter never called by the operation");
    assert.equal(replayCalls, 0, c.key + " no external replay needed");
    assert.equal(result.success, false, c.key + " rejected");
    assert.equal(result.status, "uncertain", c.key + " cache with independent edit is uncertain");
    assert.equal(JSON.stringify(result).includes(MARKER), false, c.key + " no leak");
    assert.equal(item._saveCalls - savesBefore, 1, c.key + " exactly one ordinary save");
    assert.equal(ordinaryStats.writeSaves, 0, c.key + " failed write attempted no save");
    assert.equal(ordinaryStats.priorIntact, true, c.key + " committed row intact before ordinary save");
    assert.equal(ordinaryStats.cleanFields, true, c.key + " target fields baseline in shared cache");
    assert.equal(ordinaryStats.externalAtSave, true, c.key + " external edit present before ordinary save");
    assert.equal(ordinaryStats.dirtyAtSave, true, c.key + " external edit keeps dirty marker");
    assert.equal(ordinaryStats.externalSaved, true, c.key + " external edit saved by ordinary save");
    assert.equal(ordinaryStats.pageSaved, true, c.key + " ordinary page save applied");
    const expectedRow = {
      ...baselineRow,
      fields: { ...baselineRow.fields, abstractNote: "external abstract edit", pages: "7" },
    };
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(expectedRow), c.key + " row baseline plus external edit and pages");
    assert.equal(item.getField("title"), baselineTitle, c.key + " shared title baseline");
    assert.equal(item.getField("volume"), baselineVolume, c.key + " shared volume baseline");
    assert.deepEqual(item.getCreators(), baselineCreators, c.key + " ordered creators intact");
    assert.equal(item.getField("abstractNote"), "external abstract edit", c.key + " shared external edit preserved");
    assert.equal(item.getField("pages"), "7", c.key + " shared pages saved");
    const setsBeforeReplay = item._setFieldCalls;
    const savesBeforeReplay = item._saveCalls;
    const replay = okData(
      isUndo ? await undoRequest(item, undoToken) : await execute(item, approval),
    );
    assert.equal(replay.success, false, c.key + " replay rejected");
    assert.equal(item._saveCalls, savesBeforeReplay, c.key + " replay makes no save");
    assert.equal(item._setFieldCalls, setsBeforeReplay, c.key + " replay makes no field writes");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(expectedRow), c.key + " replay leaves persisted row unchanged");
  } finally {
    isolationFixtureEnabled = true;
  }
}

test("FIX14-1 isolated actual write failure keeps shared cache and external edit through ordinary save (execute/undo x rollback/response x replay ok/throws/refused)", async () => {
  let seq = 0;
  for (const action of ["execute", "undo"]) {
    for (const timing of ["afterRollback", "afterResponse"]) {
      for (const replay of ["ok", "throws", "refused"]) {
        await runFix14IsolatedWriteFailureCase({
          key: "MWF14A" + ++seq,
          action,
          timing,
          replay,
        });
      }
    }
  }
});

test("FIX14-2 isolated success updates the original row identity and never calls shared setters (execute/undo with creators)", async () => {
  isolationFixtureEnabled = true;
  try {
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
    const mkPerson = (first, last) => ({ creatorTypeID: 1, fieldMode: 0, firstName: first, lastName: last });
    const mkOrg = (name, roleID) => ({ creatorTypeID: roleID, fieldMode: 1, firstName: "", lastName: name });
    const item = register({
      key: "MWF14S1",
      fields: { title: "Initial", volume: "1", pages: "5" },
      creators: internalCreators([mkPerson("A", "One"), mkOrg("Org", 2)]),
    });
    item._noLegacyRoute = true;
    const originalId = item.id;
    const originalKey = item.key;
    const originalLibraryID = item.libraryID;
    const itemsBefore = items.size;
    const dbRowsBefore = dbRows.size;
    const keysBefore = [...items.keys()].sort();
    const dbKeysBefore = [...dbRows.keys()].sort();
    const baselineRow = clone(dbRows.get(item.id));
    const baselineCreators = clone(item.getCreators());
    const { approval } = await prepare(item, {
      fields: { title: "Updated", volume: "2" },
      creators: [
        { creatorType: "author", firstName: "C", lastName: "Three" },
        { creatorType: "editor", name: "Edited Org" },
      ],
    });
    let sharedSetterCalls = 0;
    const originalSharedSetField = item.setField.bind(item);
    item.setField = (name, value) => {
      sharedSetterCalls += 1;
      throw new Error("shared setter must not be called " + MARKER);
    };
    const savesBefore = item._saveCalls;
    let written;
    try {
      written = okData(await execute(item, approval));
    } finally {
      item.setField = originalSharedSetField;
    }
    assert.equal(written.success, true, "isolated write succeeds");
    assert.equal(written.executed, true, "isolated write executed");
    assert.equal(written.readBackVerified, true, "independent read-back verified");
    assert.equal(sharedSetterCalls, 0, "shared setter never called during isolated write");
    assert.equal(item._saveCalls - savesBefore, 1, "exactly one write save");
    assert.equal(items.size, itemsBefore, "no new item object registered");
    assert.equal(dbRows.size, dbRowsBefore, "no new database row created");
    assert.deepEqual([...items.keys()].sort(), keysBefore, "registered item keys unchanged");
    assert.deepEqual([...dbRows.keys()].sort(), dbKeysBefore, "database item IDs unchanged");
    assert.equal(item.id, originalId, "original item ID preserved");
    assert.equal(item.key, originalKey, "original item key preserved");
    assert.equal(item.libraryID, originalLibraryID, "original library preserved");
    assert.equal(item.hasChanged(), false, "shared cache clean after verified read-back");
    const committed = dbRows.get(item.id);
    assert.equal(committed.key, originalKey, "row key preserved");
    assert.equal(committed.fields.title, "Updated", "row title updated");
    assert.equal(committed.fields.volume, "2", "row volume updated");
    assert.deepEqual(
      committed.creators,
      internalCreators([mkPerson("C", "Three"), mkOrg("Edited Org", 2)]),
      "row creators updated in order with roles",
    );
    assert.equal(item.getField("title"), "Updated", "shared cache reflects committed title");
    assert.equal(item.getField("volume"), "2", "shared cache reflects committed volume");
    assert.deepEqual(item.getCreators(), committed.creators, "shared cache reflects committed creators");
    assert.equal(items.get(originalLibraryID + ":" + originalKey), item, "original registered item identity preserved");
    const preview = okData(
      await call("write_metadata", {
        itemKey: item.key,
        metadataWrite: { action: "undoPreview", operationId: written.operation.operationId },
      }),
    );
    const undoToken = preview.undoPreview.undoToken;
    const restore = okData(await undoRequest(item, undoToken));
    assert.equal(restore.success, true, "isolated undo succeeds");
    assert.equal(restore.executed, true, "isolated undo executed");
    assert.equal(restore.readBackVerified, true, "undo read-back verified");
    assert.equal(items.size, itemsBefore, "undo creates no item");
    assert.equal(dbRows.size, dbRowsBefore, "undo creates no row");
    assert.equal(item.id, originalId, "undo preserves item ID");
    assert.equal(item.key, originalKey, "undo preserves item key");
    const restored = dbRows.get(item.id);
    assert.equal(restored.fields.title, "Initial", "undo restores title");
    assert.equal(restored.fields.volume, "1", "undo restores volume");
    assert.deepEqual(restored.creators, baselineRow.creators, "undo restores ordered creators");
    assert.equal(restored.fields.pages, "5", "undo leaves unrelated field untouched");
    assert.equal(item.hasChanged(), false, "shared cache clean after undo read-back");
    assert.equal(JSON.stringify(restore).includes(MARKER), false, "no marker leak");
  } finally {
    isolationFixtureEnabled = true;
  }
});

test("FIX14-3 isolated actual save failure preserves shared cache and external edit (execute/undo, creators)", async () => {
  isolationFixtureEnabled = true;
  try {
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
    const mk = (name) => nativePerson(1, "", name);
    for (const action of ["execute", "undo"]) {
      const key = action === "execute" ? "MWF14B1" : "MWF14B2";
      const item = register({
        key,
        fields: { title: "Initial", volume: "1", pages: "5" },
        creators: internalCreators([mk("A"), mk("B")]),
      });
      const { approval } = await prepare(item, {
        fields: { title: "Updated" },
        creators: [{ creatorType: "author", lastName: "C" }],
      });
      let undoToken = null;
      if (action === "undo") {
        const setup = okData(await execute(item, approval));
        assert.equal(setup.success, true, key + " undo setup");
        const preview = okData(
          await call("write_metadata", {
            itemKey: item.key,
            metadataWrite: { action: "undoPreview", operationId: setup.operation.operationId },
          }),
        );
        undoToken = preview.undoPreview.undoToken;
      }
      const baselineRow = clone(dbRows.get(item.id));
      const baselineTitle = item.getField("title");
      const baselineVolume = item.getField("volume");
      const baselineCreators = clone(item.getCreators());
      const savesBefore = item._saveCalls;
      item._hooks.saveFails = true;
      item._hooks.afterSave = undefined;
      const originalTx = Zotero.DB.executeTransaction;
      // External edit lands in shared cache after the save failure rolls back.
      Zotero.DB.executeTransaction = async (cb) => {
        try {
          return await originalTx(cb);
        } catch (error) {
          item._fields.abstractNote = "external abstract edit";
          item._dirty = true;
          throw error;
        }
      };
      let result;
      try {
        result = okData(action === "undo" ? await undoRequest(item, undoToken) : await execute(item, approval));
      } finally {
        Zotero.DB.executeTransaction = originalTx;
        item._hooks.saveFails = false;
      }
      assert.equal(result.success, false, key + " save failure rejected");
      assert.equal(result.status, "uncertain", key + " dirty external cache uncertain");
      assert.equal(item._saveCalls - savesBefore, 1, key + " failed save attempted once");
      assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(baselineRow), key + " row unchanged after failed save");
      assert.equal(item.getField("title"), baselineTitle, key + " shared title untouched");
      assert.equal(item.getField("volume"), baselineVolume, key + " shared volume untouched");
      assert.deepEqual(item.getCreators(), baselineCreators, key + " shared creators untouched");
      assert.equal(item.getField("abstractNote"), "external abstract edit", key + " external edit preserved");
      assert.equal(item.hasChanged(), true, key + " external edit dirty");
      item.setField("pages", "7");
      await item.save();
      const saved = dbRows.get(item.id);
      assert.equal(saved.fields.title, baselineTitle, key + " ordinary save keeps baseline title");
      assert.equal(saved.fields.volume, baselineVolume, key + " ordinary save keeps baseline volume");
      assert.equal(saved.fields.abstractNote, "external abstract edit", key + " ordinary save persists external edit");
      assert.equal(saved.fields.pages, "7", key + " ordinary save persists pages");
      assert.deepEqual(saved.creators, baselineRow.creators, key + " ordinary save keeps creators");
    }
  } finally {
    isolationFixtureEnabled = true;
  }
});

test("FIX14-4 detached-write acquisition failure is refused before shared mutation with zero side effects", async () => {
  isolationFixtureEnabled = true;
  const originalRegisterObject = Zotero.Items.registerObject;
  let restoreSharedSetter = null;
  let restoreCache = null;
  try {
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
    const item = register({ key: "MWF14C1", fields: { title: "Initial", volume: "1" } });
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const baselineRow = clone(dbRows.get(item.id));
    const savesBefore = item._saveCalls;
    let stagedClones = 0;
    const originalClone = item.clone.bind(item);
    item.clone = (...args) => {
      stagedClones += 1;
      return originalClone(...args);
    };
    let sharedSetterCalls = 0;
    const originalSetField = item.setField.bind(item);
    item.setField = (name, value) => {
      sharedSetterCalls += 1;
      return originalSetField(name, value);
    };
    restoreSharedSetter = () => {
      item.setField = originalSetField;
    };
    Zotero.Items.registerObject = () => {
      throw new Error("synthetic cache restore failure " + MARKER);
    };
    restoreCache = () => {
      Zotero.Items.registerObject(item);
    };
    const result = okData(await execute(item, approval));
    assert.equal(result.success, false, "capability refusal rejected");
    assert.equal(result.executed, false, "capability refusal not executed");
    assert.equal(result.status, "failed", "capability refusal classified failed");
    assert.equal(stagedClones, 1, "clone rehearsal ran before capability check");
    assert.equal(sharedSetterCalls, 0, "shared setter never called");
    assert.equal(item._saveCalls, savesBefore, "no save attempted");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(baselineRow), "persisted row unchanged");
    assert.equal(item.getField("title"), "Initial", "shared title unchanged");
    assert.equal(item.getField("volume"), "1", "shared volume unchanged");
    assert.equal(item.hasChanged(), false, "shared cache clean");
    const replay = okData(await execute(item, approval));
    assert.equal(replay.success, false, "replay rejected after consumed approval");
    assert.equal(item._saveCalls, savesBefore, "replay makes no save");
    assert.equal(sharedSetterCalls, 0, "replay calls no shared setter");
  } finally {
    Zotero.Items.registerObject = originalRegisterObject;
    if (restoreCache) restoreCache();
    if (restoreSharedSetter) restoreSharedSetter();
    isolationFixtureEnabled = true;
  }
});

test("FIX14-5 clone returning the same cached instance is rejected before shared mutation", async () => {
  isolationFixtureEnabled = true;
  let restoreSharedSetter = null;
  try {
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
    const item = register({ key: "MWF14D1", fields: { title: "Initial", volume: "1" } });
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const baselineRow = clone(dbRows.get(item.id));
    const savesBefore = item._saveCalls;
    item.clone = () => item;
    let sharedSetterCalls = 0;
    const originalSetField = item.setField.bind(item);
    item.setField = (name, value) => {
      sharedSetterCalls += 1;
      return originalSetField(name, value);
    };
    restoreSharedSetter = () => {
      item.setField = originalSetField;
    };
    const result = okData(await execute(item, approval));
    assert.equal(result.success, false, "same-instance clone rejected");
    assert.equal(result.executed, false, "same-instance clone not executed");
    assert.equal(result.status, "failed", "same-instance clone classified failed");
    assert.equal(sharedSetterCalls, 0, "shared setter never called");
    assert.equal(item._saveCalls, savesBefore, "no save attempted");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(baselineRow), "persisted row unchanged");
    assert.equal(item.hasChanged(), false, "shared cache clean");
  } finally {
    if (restoreSharedSetter) restoreSharedSetter();
    isolationFixtureEnabled = true;
  }
});


// --- M03c-FIX15: missing isolated-write capability must be refused before shared mutation ---

function cutCapability(item, kind) {
  const originalClone = item.clone;
  const originalUnload = Zotero.Items.unload;
  const originalRegister = Zotero.Items.registerObject;
  const originalGetAsync = Zotero.Items.getAsync;
  const originalLoadAll = undefined;
  let restore = () => {};
  if (kind === "no-clone") {
    item.clone = undefined;
    restore = () => { item.clone = originalClone; };
  } else if (kind === "clone-same") {
    item.clone = () => item;
    restore = () => { item.clone = originalClone; };
  } else if (kind === "clone-empty") {
    item.clone = () => ({});
    restore = () => { item.clone = originalClone; };
  } else if (kind === "clone-throws") {
    item.clone = () => { throw new Error("clone unavailable " + MARKER); };
    restore = () => { item.clone = originalClone; };
  } else if (kind === "no-unload") {
    Zotero.Items.unload = undefined;
    restore = () => { Zotero.Items.unload = originalUnload; };
  } else if (kind === "no-register") {
    Zotero.Items.registerObject = undefined;
    restore = () => { Zotero.Items.registerObject = originalRegister; };
  } else if (kind === "no-getAsync") {
    Zotero.Items.getAsync = undefined;
    Zotero.Items.unload = originalUnload;
    restore = () => { Zotero.Items.getAsync = originalGetAsync; };
  } else if (kind === "unload-throws") {
    Zotero.Items.unload = () => { throw new Error("unload unavailable " + MARKER); };
    restore = () => { Zotero.Items.unload = originalUnload; };
  } else if (kind === "register-throws") {
    Zotero.Items.registerObject = () => { throw new Error("register unavailable " + MARKER); };
    restore = () => { Zotero.Items.registerObject = originalRegister; };
  } else if (kind === "load-throws") {
    Zotero.Items.getAsync = async (id, opts) => {
      if (opts && opts.noCache) {
        const w = makeWorkItem(item);
        w.id = item.id;
        w.key = item.key;
        w.loadAllData = async () => { throw new Error("load failed " + MARKER); };
        return w;
      }
      return originalGetAsync.call(Zotero.Items, id, opts);
    };
    restore = () => { Zotero.Items.getAsync = originalGetAsync; };
  } else if (kind === "same-instance") {
    Zotero.Items.getAsync = async (id, opts) => {
      if (opts && opts.noCache) return item;
      return originalGetAsync.call(Zotero.Items, id, opts);
    };
    restore = () => { Zotero.Items.getAsync = originalGetAsync; };
  } else if (kind === "missing-work") {
    Zotero.Items.getAsync = async (id, opts) => {
      if (opts && opts.noCache) return false;
      return originalGetAsync.call(Zotero.Items, id, opts);
    };
    restore = () => { Zotero.Items.getAsync = originalGetAsync; };
  } else if (kind === "work-key-mismatch") {
    Zotero.Items.getAsync = async (id, opts) => {
      if (opts && opts.noCache) {
        const w = makeWorkItem(item);
        w.id = item.id;
        w.key = "DIFFERENT";
        return w;
      }
      return originalGetAsync.call(Zotero.Items, id, opts);
    };
    restore = () => { Zotero.Items.getAsync = originalGetAsync; };
  }
  return () => restore();
}

test("FIX15-1 missing or invalid isolated-write capability is refused after approval/undo token with zero shared mutation", async () => {
  const kinds = ["no-clone", "clone-same", "clone-empty", "clone-throws", "no-unload", "no-register", "no-getAsync", "unload-throws", "register-throws", "load-throws", "same-instance", "missing-work", "work-key-mismatch"];
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  let seq = 0;
  for (const kind of kinds) {
    // Clean cache: capability rejection, not an unsaved-changes shortcut.
    const item = register({ key: "MWF15C" + ++seq, fields: { title: "Initial", volume: "1", pages: "5" } });
    item._noLegacyRoute = true;
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const baselineRow = clone(dbRows.get(item.id));
    const before = { f: item._setFieldCalls, c: item._setCreatorsCalls, s: item._saveCalls, r: item._reloadCalls };
    const restore = cutCapability(item, kind);
    let result;
    try {
      result = okData(await execute(item, approval));
    } finally {
      restore();
    }
    assert.equal(result.success, false, kind + " rejected");
    assert.equal(result.executed, false, kind + " not executed");
    assert.equal(result.status, "failed", kind + " failed");
    assert.equal(result.error && result.error.code, "write_failed", kind + " write_failed");
    assert.equal(item._setFieldCalls - before.f, 0, kind + " zero shared setter");
    assert.equal(item._setCreatorsCalls - before.c, 0, kind + " zero shared creator setter");
    assert.equal(item._saveCalls - before.s, 0, kind + " zero save");
    assert.equal(item._reloadCalls - before.r, 0, kind + " zero shared reload");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(baselineRow), kind + " row unchanged");
    assert.equal(item.getField("title"), "Initial", kind + " cache title unchanged");
    assert.equal(item.getField("volume"), "1", kind + " cache volume unchanged");
    assert.equal(item.hasChanged(), false, kind + " cache stays clean");
    const replay = okData(await execute(item, approval));
    assert.equal(replay.success, false, kind + " replay rejected");
    assert.equal(item._setFieldCalls - before.f, 0, kind + " replay no setter");
    assert.equal(item._saveCalls - before.s, 0, kind + " replay no save");
  }

  // Dirty cache with an independent edit: refusal preserves value and dirty marker,
  // and an ordinary pages-only save persists the external edit.
  for (const kind of ["no-clone", "no-unload", "same-instance", "load-throws"]) {
    const item = register({ key: "MWF15D" + ++seq, fields: { title: "Initial", volume: "1", pages: "5" } });
    item._noLegacyRoute = true;
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const baselineRow = clone(dbRows.get(item.id));
    item._fields.abstractNote = "external abstract edit";
    item._dirty = true;
    const before = { f: item._setFieldCalls, c: item._setCreatorsCalls, s: item._saveCalls, r: item._reloadCalls };
    const restore = cutCapability(item, kind);
    let result;
    try {
      result = okData(await execute(item, approval));
    } finally {
      restore();
    }
    assert.equal(result.success, false, kind + " dirty rejected");
    assert.equal(result.executed, false, kind + " dirty not executed");
    assert.equal(result.error && result.error.code, "unsaved_changes", kind + " unsaved category");
    assert.equal(item._setFieldCalls - before.f, 0, kind + " dirty zero setter");
    assert.equal(item._saveCalls - before.s, 0, kind + " dirty zero save");
    assert.equal(item._reloadCalls - before.r, 0, kind + " dirty zero reload");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(baselineRow), kind + " dirty row unchanged");
    assert.equal(item.getField("abstractNote"), "external abstract edit", kind + " dirty external preserved");
    assert.equal(item.getField("title"), "Initial", kind + " dirty title unchanged");
    assert.equal(item.hasChanged(), true, kind + " dirty marker preserved");
    item.setField("pages", "7");
    await item.save();
    const saved = dbRows.get(item.id);
    assert.equal(saved.fields.abstractNote, "external abstract edit", kind + " ordinary save keeps external edit");
    assert.equal(saved.fields.pages, "7", kind + " ordinary save writes pages");
    assert.equal(saved.fields.title, "Initial", kind + " ordinary save does not write failed title");
    assert.equal(saved.fields.volume, "1", kind + " ordinary save does not write failed volume");
  }

  // Undo token capability cut after a successful isolated write.
  for (const kind of ["no-clone", "no-unload", "register-throws", "missing-work"]) {
    const item = register({ key: "MWF15U" + ++seq, fields: { title: "Initial", volume: "1", pages: "5" } });
    item._noLegacyRoute = true;
    const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
    const written = okData(await execute(item, approval));
    assert.equal(written.success, true, kind + " undo setup");
    const preview = okData(await call("write_metadata", { itemKey: item.key, metadataWrite: { action: "undoPreview", operationId: written.operation.operationId } }));
    const undoToken = preview.undoPreview.undoToken;
    const baselineRow = clone(dbRows.get(item.id));
    const before = { f: item._setFieldCalls, c: item._setCreatorsCalls, s: item._saveCalls, r: item._reloadCalls };
    const restore = cutCapability(item, kind);
    let result;
    try {
      result = okData(await undoRequest(item, undoToken));
    } finally {
      restore();
    }
    assert.equal(result.success, false, kind + " undo rejected");
    assert.equal(result.executed, false, kind + " undo not executed");
    assert.equal(result.status, "failed", kind + " undo failed");
    assert.equal(result.error && result.error.code, "write_failed", kind + " undo write_failed");
    assert.equal(item._setFieldCalls - before.f, 0, kind + " undo zero setter");
    assert.equal(item._saveCalls - before.s, 0, kind + " undo zero save");
    assert.equal(item._reloadCalls - before.r, 0, kind + " undo zero reload");
    assert.equal(JSON.stringify(dbRows.get(item.id)), JSON.stringify(baselineRow), kind + " undo row unchanged");
    assert.equal(item.getField("title"), "Updated", kind + " undo shared cache unchanged");
    assert.equal(item.hasChanged(), false, kind + " undo cache clean");
    const replay = okData(await undoRequest(item, undoToken));
    assert.equal(replay.success, false, kind + " undo replay rejected");
  }
});

test("FIX15-2 complete native capability triggers second new-value failure on the independent work object across 12 combinations", async () => {
  isolationFixtureEnabled = true;
  setWriteEnabled(true);
  LIBRARIES[1].editable = true;
  const mk = (n) => nativePerson(1, "", n);
  let seq = 0;
  for (const action of ["execute", "undo"]) {
    for (const timing of ["afterRollback", "afterResponse"]) {
      for (const replayMode of ["ok", "throws", "refused"]) {
        const key = "MWF15N" + ++seq;
        const item = register({ key, fields: { title: "Initial", volume: "1", pages: "5" }, creators: internalCreators([mk("A"), mk("B")]) });
        item._noLegacyRoute = true;
        const { approval } = await prepare(item, { fields: { title: "Updated", volume: "2" } });
        let undoToken = null;
        if (action === "undo") {
          const first = okData(await execute(item, approval));
          assert.equal(first.success, true, key + " setup");
          const preview = okData(await call("write_metadata", { itemKey: item.key, metadataWrite: { action: "undoPreview", operationId: first.operation.operationId } }));
          undoToken = preview.undoPreview.undoToken;
        }
        const baselineRow = clone(dbRows.get(item.id));
        const baselineTitle = item.getField("title");
        const baselineVolume = item.getField("volume");
        const baselineCreators = clone(item.getCreators());
        const savesBefore = item._saveCalls;
        let fault = 0;
        let workChanges = 0;
        let sharedSetterCalls = 0;
        let replayCalls = 0;
        const originalSharedSet = item.setField.bind(item);
        let armed = true;
        item.setField = (name, value) => {
          if (armed) {
            sharedSetterCalls += 1;
            if (name === "abstractNote") {
              replayCalls += 1;
              if (replayMode === "throws") throw new Error("replay throws " + MARKER);
              if (replayMode === "refused") return false;
            }
          }
          return originalSharedSet(name, value);
        };
        item._hooks.onWorkSetField = (source, work, name, value) => {
          if (name === "volume") {
            workChanges += 1;
            assert.equal(work.getField("title"), action === "undo" ? "Initial" : "Updated", key + " first planned applied on work");
            fault += 1;
            item._fields.abstractNote = "external abstract edit";
            item._dirty = true;
            throw new Error("work second value failure " + MARKER);
          }
          return undefined;
        };
        const ordinaryStats = {};
        const ordinary = async () => {
          ordinaryStats.priorIntact = JSON.stringify(dbRows.get(item.id)) === JSON.stringify(baselineRow);
          ordinaryStats.cleanFields = item.getField("title") === baselineTitle && item.getField("volume") === baselineVolume;
          ordinaryStats.createdIntact = JSON.stringify(item.getCreators()) === JSON.stringify(baselineCreators);
          ordinaryStats.externalAtSave = item.getField("abstractNote") === "external abstract edit";
          ordinaryStats.dirtyAtSave = item.hasChanged();
          item.setField("pages", "7");
          await Zotero.DB.executeTransaction(async () => { await item.save(); });
        };
        const originalTx = Zotero.DB.executeTransaction;
        if (timing === "afterRollback") {
          Zotero.DB.executeTransaction = async (cb) => {
            try { return await originalTx(cb); } catch (e) { await Promise.resolve(); armed = false; await ordinary(); throw e; }
          };
        }
        let result;
        try {
          result = okData(action === "undo" ? await undoRequest(item, undoToken) : await execute(item, approval));
          if (timing === "afterResponse") { armed = false; await ordinary(); }
        } finally {
          armed = false;
          Zotero.DB.executeTransaction = originalTx;
          item._hooks.onWorkSetField = undefined;
          item.setField = originalSharedSet;
        }
        assert.equal(fault, 1, key + " work fail once");
        assert.equal(workChanges, 1, key + " second new value on work");
        assert.equal(sharedSetterCalls, 0, key + " shared setter zero");
        assert.equal(replayCalls, 0, key + " no replay");
        assert.equal(result.success, false, key + " rejected");
        assert.equal(result.status, "uncertain", key + " dirty external uncertain");
        assert.equal(item._saveCalls - savesBefore, 1, key + " ordinary save only");
        assert.equal(ordinaryStats.priorIntact, true, key + " row intact");
        assert.equal(ordinaryStats.cleanFields, true, key + " fields baseline");
        assert.equal(ordinaryStats.createdIntact, true, key + " authors intact");
        assert.equal(ordinaryStats.externalAtSave, true, key + " external at save");
        assert.equal(ordinaryStats.dirtyAtSave, true, key + " dirty at save");
        const row = dbRows.get(item.id);
        assert.equal(row.fields.abstractNote, "external abstract edit", key + " external saved");
        assert.equal(row.fields.pages, "7", key + " pages saved");
        assert.equal(row.fields.title, baselineTitle, key + " title baseline saved");
        assert.equal(row.fields.volume, baselineVolume, key + " volume baseline saved");
        assert.deepEqual(row.creators, baselineRow.creators, key + " creators baseline saved");
        const replayCheck = okData(action === "undo" ? await undoRequest(item, undoToken) : await execute(item, approval));
        assert.equal(replayCheck.success, false, key + " replay rejected");
      }
    }
  }
});
