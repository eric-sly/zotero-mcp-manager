// M03c2 synthetic tests for protected lossless single-item type conversion
// and same-session undo. Run with:
//   node --test scripts/test-type-change-write.mjs
// All objects are in-memory fakes; no real library or database is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const logs = { ztoolkit: [] };
const prefs = new Map();
globalThis.ztoolkit = {
  log: (...args) => logs.ztoolkit.push(args.map(String).join(" ")),
  logError: (...args) => logs.ztoolkit.push(args.map(String).join(" ")),
  debug: () => {},
};

const TYPE_NAMES = {
  11: "conferencePaper",
  21: "journalArticle",
  23: "magazineArticle",
  3: "attachment",
  27: "note",
};
const FIELD_NAMES = {
  1: "title",
  2: "abstractNote",
  6: "date",
  7: "language",
  8: "shortTitle",
  9: "archive",
  10: "archiveLocation",
  11: "libraryCatalog",
  12: "callNumber",
  13: "url",
  14: "accessDate",
  15: "rights",
  16: "extra",
  18: "seriesTitle",
  19: "volume",
  20: "numberOfVolumes",
  21: "place",
  23: "publisher",
  25: "ISBN",
  30: "section",
  32: "pages",
  37: "publicationTitle",
  40: "series",
  41: "seriesNumber",
  56: "proceedingsTitle",
  57: "conferenceName",
  58: "DOI",
  70: "issue",
  71: "seriesText",
  72: "journalAbbreviation",
  73: "ISSN",
  92: "citationKey",
  114: "eventPlace",
  118: "partNumber",
  119: "partTitle",
  120: "PMID",
  121: "PMCID",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_FIELDS = {
  11: [1, 2, 56, 57, 23, 21, 6, 114, 19, 70, 20, 32, 40, 41, 58, 25, 92, 13, 14, 73, 9, 10, 8, 7, 11, 12, 15, 16],
  21: [1, 2, 37, 23, 21, 6, 19, 70, 30, 118, 119, 32, 40, 18, 71, 72, 58, 92, 13, 14, 120, 121, 73, 9, 10, 8, 7, 11, 12, 15, 16],
  23: [1, 2, 37, 23, 21, 6, 19, 70, 32, 73, 58, 92, 13, 14, 9, 10, 8, 7, 11, 12, 15, 16],
  3: [1],
  27: [],
};
const BASE_FIELDS = new Set([1, 6, 19, 21, 23, 32, 37]);
const BASE_OF_TYPE_FIELD = {
  11: { 56: 37 },
  21: {},
  23: {},
  3: {},
  27: {},
};
const MULTILINE_FIELDS = new Set([2, 16]);
const DATE_FIELDS = new Set([6]);
const CREATOR_NAMES = {
  2: "contributor",
  8: "author",
  10: "editor",
  11: "translator",
  12: "seriesEditor",
  16: "reviewedAuthor",
};
const TYPE_CREATORS = {
  11: [8, 2, 10, 11, 12],
  21: [8, 2, 10, 11, 16],
  23: [8, 2, 11, 16],
  3: [],
  27: [],
};
const PRIMARY_CREATOR = { 11: 8, 21: 8, 23: 8 };
const LIBRARIES = {
  1: { libraryID: 1, name: "My Library", libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, name: "Read Only", libraryType: "group", editable: false, filesEditable: false },
  3: { libraryID: 3, name: "Unknown", libraryType: "group", editable: undefined, filesEditable: undefined },
};
const clone = (value) => JSON.parse(JSON.stringify(value));

const items = new Map();
const itemsById = new Map();
const objectCache = new Map();
const dbRows = new Map();
const lookups = [];
let nextId = 100;
let inTx = false;
let reverseBroken = false;
let workFactoryOverride = null;

function registerObject(obj) {
  if (obj && typeof obj === "object" && obj.id) objectCache.set(obj.id, obj);
}

function makeNativeTypeError(message) {
  return new Error(message);
}

function isValidForType(fieldID, typeID) {
  return (TYPE_FIELDS[typeID] || []).includes(fieldID);
}

function getBaseIDFromTypeAndField(typeID, fieldID) {
  if (reverseBroken && typeID === 11 && fieldID === 56) return false;
  const map = BASE_OF_TYPE_FIELD[typeID] || {};
  for (const [field, base] of Object.entries(map)) {
    if (Number(field) === fieldID) return base;
  }
  if (BASE_FIELDS.has(fieldID)) return isValidForType(fieldID, typeID) ? fieldID : false;
  return false;
}

function getFieldIDFromTypeAndBase(typeID, baseFieldID) {
  if (!BASE_FIELDS.has(baseFieldID)) {
    return isValidForType(baseFieldID, typeID) ? baseFieldID : false;
  }
  const map = BASE_OF_TYPE_FIELD[typeID] || {};
  for (const [field, base] of Object.entries(map)) {
    if (Number(base) === baseFieldID) return Number(field);
  }
  return isValidForType(baseFieldID, typeID) ? baseFieldID : false;
}

function normalizeField(value, fieldID) {
  let next = String(value).trim().normalize();
  if (!MULTILINE_FIELDS.has(fieldID)) next = next.replace(/[\r\n]+/g, " ");
  return next;
}

function rowOf(item) {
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
    relations: item._relations || {},
    parentID: item.parentID === undefined ? false : item.parentID,
  });
}

function baseSetType(obj, targetID) {
  if (targetID === obj.itemTypeID) return true;
  const oldID = obj.itemTypeID;
  const oldName = TYPE_NAMES[oldID];
  const newName = TYPE_NAMES[targetID];
  if (!oldName || !newName) throw makeNativeTypeError("unknown item type");
  const special = (name) => name === "attachment" || name === "note" || name === "annotation";
  if (special(oldName) || special(newName)) {
    throw makeNativeTypeError("Cannot change special item type");
  }
  const sourceFields = TYPE_FIELDS[oldID] || [];
  const targetFields = TYPE_FIELDS[targetID] || [];
  const obsolete = sourceFields.filter(
    (id) => obj._fields[FIELD_NAMES[id]] && !targetFields.includes(id),
  );
  const copied = [];
  for (const oldFieldID of obsolete) {
    const baseID = getBaseIDFromTypeAndField(oldID, oldFieldID);
    if (baseID) {
      const newFieldID = getFieldIDFromTypeAndBase(targetID, baseID);
      if (newFieldID) {
        copied.push([newFieldID, obj.getField(FIELD_NAMES[oldFieldID])]);
      }
    }
  }
  for (const fieldID of sourceFields) {
    const name = FIELD_NAMES[fieldID];
    const value = obj._fields[name];
    if (value && !obsolete.includes(fieldID)) copied.push([fieldID, value]);
  }
  const creators = obj.getCreators();
  for (let i = 0; i < creators.length; i += 1) {
    const creator = creators[i];
    if (!(TYPE_CREATORS[targetID] || []).includes(creator.creatorTypeID)) {
      const oldPrimary = PRIMARY_CREATOR[oldID];
      let newPrimary = false;
      if (oldPrimary === creator.creatorTypeID) newPrimary = PRIMARY_CREATOR[targetID] || false;
      obj._creators[i] = { ...creator, creatorTypeID: newPrimary ? newPrimary : 2 };
    }
  }
  obj.itemTypeID = targetID;
  obj._fields = {};
  for (const [fieldID, value] of copied) {
    const name = FIELD_NAMES[fieldID];
    if (name) obj.setField(name, value);
  }
  obj._dirty = true;
  if (obj._isClone || obj._isDetached) {
    obj._workSetTypeCalls = (obj._workSetTypeCalls || 0) + 1;
  } else {
    obj._sharedSetTypeCalls = (obj._sharedSetTypeCalls || 0) + 1;
  }
  return true;
}

function createItem(options = {}) {
  const hooks = options.hooks || {};
  const item = {
    id: options.id ?? nextId++,
    key: options.key || "TYP00001",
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
    _isClone: options.isClone === true,
    _isDetached: options.isDetached === true,
    _setFieldCalls: 0,
    _setCreatorsCalls: 0,
    _saveCalls: 0,
    _reloadCalls: 0,
    _sharedSetTypeCalls: 0,
    _workSetTypeCalls: 0,
    isRegularItem: () => item.itemTypeID !== 3 && item.itemTypeID !== 27,
    hasChanged: () => item._dirty === true,
    _clearChanged: () => {
      item._dirty = false;
    },
    getField(name) {
      if (name === "key") return item.key;
      const fieldID = FIELD_IDS[name];
      if (!fieldID) return "";
      if (!isValidForType(fieldID, item.itemTypeID)) return "";
      const value = item._fields[name];
      return typeof value === "string" ? value : "";
    },
    getCreators: () => clone(item._creators),
    getTags: () => clone(item._tags),
    getCollections: () => clone(item._collections),
    getNotes: () => clone(item._notes),
    getAttachments: () => clone(item._attachments),
    getRelations: () => clone(item._relations),
    getUsedFields(asNames) {
      const out = [];
      for (const [name, value] of Object.entries(item._fields)) {
        if (value === null || value === undefined || value === false || value === "") continue;
        const id = FIELD_IDS[name];
        if (!id || !isValidForType(id, item.itemTypeID)) continue;
        out.push(asNames ? name : id);
      }
      return out;
    },
    setField(name, raw) {
      item._setFieldCalls += 1;
      const fieldID = FIELD_IDS[name];
      if (!fieldID) throw makeNativeTypeError("invalid field name");
      if (!isValidForType(fieldID, item.itemTypeID)) {
        throw makeNativeTypeError("invalid field for type");
      }
      let value = raw === false || raw === null || raw === undefined ? "" : String(raw);
      value = normalizeField(value, fieldID);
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
    setCreators(data) {
      item._setCreatorsCalls += 1;
      item._creators = clone(data);
      item._dirty = true;
      return true;
    },
    setType(targetID) {
      if (item._isDetached && typeof hooks.onWorkSetType === "function") {
        const result = hooks.onWorkSetType(item, targetID, () => baseSetType(item, targetID));
        if (result !== undefined) return result;
      }
      if (item._isClone && typeof hooks.onCloneSetType === "function") {
        const result = hooks.onCloneSetType(item, targetID, () => baseSetType(item, targetID));
        if (result !== undefined) return result;
      }
      return baseSetType(item, targetID);
    },
    clone() {
      if (typeof hooks.onClone === "function") {
        const result = hooks.onClone(item);
        if (result !== undefined) return result;
      }
      const copy = createItem({
        id: 0,
        key: item.key,
        libraryID: item.libraryID,
        itemTypeID: item.itemTypeID,
        version: item.version,
        dateModified: item.dateModified,
        deleted: item.deleted,
        parentID: item.parentID,
        fields: item._fields,
        creators: item._creators,
        tags: item._tags,
        collections: item._collections,
        notes: item._notes,
        attachments: item._attachments,
        relations: item._relations,
        hooks,
        isClone: true,
        dirty: item._dirty,
      });
      copy._fields = clone(item._fields);
      copy._creators = clone(item._creators);
      copy._dirty = item._dirty;
      return copy;
    },
    async save() {
      item._saveCalls += 1;
      if (item._isDetached && hooks.workSaveThrows) {
        throw makeNativeTypeError("synthetic work save failure");
      }
      if (item._isDetached && hooks.workSaveReturnsFalse) return false;
      if (item._isDetached && typeof hooks.onWorkSave === "function") {
        const result = await hooks.onWorkSave(item, () => saveImpl(item));
        if (result !== undefined) return result;
      }
      return saveImpl(item);
    },
    async reload() {
      item._reloadCalls += 1;
      if (hooks.reloadFailsAt && item._reloadCalls === hooks.reloadFailsAt) {
        throw makeNativeTypeError("synthetic reload failure");
      }
      const row = dbRows.get(item.id);
      if (!row) throw makeNativeTypeError("row missing");
      item.itemTypeID = row.itemTypeID;
      item._fields = clone(row.fields);
      item._creators = clone(row.creators);
      item._tags = clone(row.tags || []);
      item._collections = clone(row.collections || []);
      item._notes = clone(row.notes || []);
      item._attachments = clone(row.attachments || []);
      item._relations = clone(row.relations || {});
      item.parentID = row.parentID === undefined ? false : row.parentID;
      item.deleted = row.deleted === true;
      item.version = row.version;
      item.dateModified = row.dateModified;
      item._dirty = false;
      if (hooks.reloadCorruptAt && item._reloadCalls === hooks.reloadCorruptAt) {
        if (typeof hooks.reloadCorrupt === "function") hooks.reloadCorrupt(item);
      }
    },
    async loadAllData() {},
  };
  return item;
}

function saveImpl(obj) {
  const row = rowOf(obj);
  row.version = (obj.version || 0) + 1;
  row.dateModified = "2026-01-02 00:00:0" + String(row.version);
  dbRows.set(obj.id, clone(row));
  obj.version = row.version;
  obj.dateModified = row.dateModified;
  obj._dirty = false;
  return true;
}

function makeDetachedWork(source) {
  if (workFactoryOverride) return workFactoryOverride(source);
  const row = dbRows.get(source.id);
  if (!row) return null;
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
  });
  return work;
}

function register(options = {}) {
  const item = createItem(options);
  items.set(item.libraryID + ":" + item.key, item);
  itemsById.set(item.id, item);
  registerObject(item);
  dbRows.set(item.id, rowOf(item));
  return item;
}

function snapshotDb() {
  return new Map([...dbRows.entries()].map(([id, row]) => [id, clone(row)]));
}
function restoreDb(snapshot) {
  dbRows.clear();
  for (const [id, row] of snapshot) dbRows.set(id, clone(row));
}

globalThis.Zotero = {
  Libraries: {
    userLibraryID: 1,
    get: (id) => LIBRARIES[id] || false,
  },
  Prefs: {
    get: (key) => prefs.get(key),
  },
  ItemTypes: {
    getTypes: () => Object.entries(TYPE_NAMES).map(([id, name]) => ({ id: Number(id), name })),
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
    isValidForType,
    getFieldIDFromTypeAndBase,
    getBaseIDFromTypeAndField,
  },
  CreatorTypes: {
    getID: (name) => {
      const entry = Object.entries(CREATOR_NAMES).find(([, n]) => n === name);
      return entry ? Number(entry[0]) : false;
    },
    getName: (id) => CREATOR_NAMES[id] || false,
    getTypesForItemType: (id) =>
      (TYPE_CREATORS[id] || []).map((creatorID) => ({ id: creatorID, name: CREATOR_NAMES[creatorID] })),
    isValidForItemType: (creatorID, typeID) => (TYPE_CREATORS[typeID] || []).includes(creatorID),
    getPrimaryIDForType: (typeID) => PRIMARY_CREATOR[typeID] || false,
    itemTypeHasCreators: (typeID) => (TYPE_CREATORS[typeID] || []).length > 0,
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
  Utilities: { Internal: { hyphenateISBN: (value) => String(value) } },
  Items: {
    getByLibraryAndKeyAsync: async (libraryID, key) => {
      lookups.push([libraryID, key]);
      const original = items.get(libraryID + ":" + key);
      if (!original) return false;
      return objectCache.get(original.id) || original;
    },
    getAsync: async (id, options) => {
      if (options && options.noCache) {
        const source = itemsById.get(id);
        if (!source) return null;
        const hooks = source._hooks || {};
        hooks.noCacheCalls = (hooks.noCacheCalls || 0) + 1;
        if (hooks.freshReadFailsAt && hooks.noCacheCalls === hooks.freshReadFailsAt) return null;
        const work = makeDetachedWork(source);
        if (work && hooks.freshReadCorruptAt && hooks.noCacheCalls === hooks.freshReadCorruptAt && typeof hooks.freshReadCorrupt === "function") {
          hooks.freshReadCorrupt(work);
        }
        return work;
      }
      return objectCache.get(id) || itemsById.get(id) || false;
    },
    unload: (id) => {
      objectCache.delete(id);
    },
    registerObject,
  },
  DB: {
    executeTransaction: async (fn) => {
      const snapshot = snapshotDb();
      inTx = true;
      try {
        const result = await fn();
        inTx = false;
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
    contents: 'export { StreamableMCPServer } from "./streamableMCPServer";\n',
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

let clock = 1_700_000_000_000;
function newServer() {
  return new StreamableMCPServer({
    metadataWrite: { now: () => clock },
    typeChangeWrite: { now: () => clock },
  });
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

function person(role, firstName, lastName) {
  return { creatorTypeID: role, firstName, lastName, fieldMode: 0 };
}
function org(role, name) {
  return { creatorTypeID: role, firstName: "", lastName: name, fieldMode: 1 };
}

const BASE_CREATORS = [
  person(8, "Synthetic", "Alpha"),
  org(8, "Synthetic Research Consortium"),
  person(10, "Synthetic", "Beta"),
  person(11, "Synthetic", "Gamma"),
];
const BASE_FIELDS_VALUE = {
  title: "Synthetic Conference Paper Title",
  abstractNote: "Synthetic abstract line one\nline two",
  publicationTitle: "Synthetic Journal Name",
  publisher: "Synthetic Publisher",
  place: "Synthetic Place",
  date: "2025-03-14",
  volume: "12",
  issue: "3",
  pages: "101-120",
  series: "Synthetic Series",
  DOI: "10.1234/m03c2.synthetic",
  citationKey: "syntheticKey2025",
  url: "https://example.invalid/synthetic",
  ISSN: "1234-5678",
  archive: "Synthetic Archive",
  archiveLocation: "Box 1",
  shortTitle: "Synthetic Short",
  language: "en",
  libraryCatalog: "Synthetic Catalog",
  callNumber: "QA1",
  rights: "CC-BY",
  extra: "Synthetic extra",
};
function registerBase(key = "TC000001", extra = {}) {
  return register({
    key,
    itemTypeID: 21,
    fields: extra.fields || BASE_FIELDS_VALUE,
    creators: extra.creators || BASE_CREATORS,
    tags: extra.tags || [{ tag: "synthetic-tag", type: 0 }],
    collections: extra.collections || [7, 3],
    notes: extra.notes || [501],
    attachments: extra.attachments || [601],
    relations: extra.relations || { "dc:replaces": "synthetic-relation" },
    parentID: null,
    version: 5,
    dateModified: "2026-01-01 00:00:00",
    hooks: extra.hooks || {},
  });
}
function prepareArgs(item, target, extra = {}) {
  return {
    itemKey: item.key,
    libraryID: item.libraryID,
    mode: "minimal",
    typeChangePreview: { targetItemType: target },
    issueTypeChangeApproval: true,
    ...extra,
  };
}
async function prepareTypeChange(item, target, extra = {}) {
  const result = await call("get_item_details", prepareArgs(item, target, extra));
  assert.equal(result.channel, "ok", JSON.stringify(result.error));
  assert.ok(result.data.typeChangeWriteApproval, "expected typeChangeWriteApproval");
  return result.data;
}
async function prepareError(item, target, extra = {}) {
  const result = await call("get_item_details", prepareArgs(item, target, extra));
  assert.equal(result.channel, "rpc", "expected rpc error");
  assert.equal(result.error.code, -32603);
  return result.error.message;
}
function executeChange(item, approval, extra = {}) {
  return call("write_metadata", {
    itemKey: item.key,
    libraryID: item.libraryID,
    typeChangeWrite: { action: "execute", approvalToken: approval.approvalToken },
    ...extra,
  });
}
function undoPreviewChange(item, operationId, extra = {}) {
  return call("write_metadata", {
    itemKey: item.key,
    libraryID: item.libraryID,
    typeChangeWrite: { action: "undoPreview", operationId },
    ...extra,
  });
}
function undoExecuteChange(item, undoToken, extra = {}) {
  return call("write_metadata", {
    itemKey: item.key,
    libraryID: item.libraryID,
    typeChangeWrite: { action: "undoExecute", undoToken },
    ...extra,
  });
}
function okData(result, label = "call") {
  assert.equal(result.channel, "ok", label + " rpc error " + JSON.stringify(result.error));
  return result.data;
}
function currentRow(item) {
  return clone(dbRows.get(item.id));
}
function cachedItem(item) {
  return objectCache.get(item.id);
}
function live(item) {
  return objectCache.get(item.id) || item;
}

test("prepare keeps the read-only preview stable and issues a bound lossless approval", async () => {
  const item = registerBase("TC000001");
  const legacy = okData(await call("get_item_details", {
    itemKey: item.key,
    libraryID: 1,
    mode: "minimal",
    typeChangePreview: { targetItemType: "conferencePaper" },
  }));
  assert.equal("typeChangeWriteApproval" in legacy, false);
  assert.equal(legacy.typeChangePreview.readOnly, true);
  assert.equal(legacy.typeChangePreview.executed, false);
  assert.equal(legacy.typeChangePreview.executionAvailable, false);
  const data = await prepareTypeChange(item, "conferencePaper");
  assert.deepEqual(data.typeChangePreview, legacy.typeChangePreview);
  const approval = data.typeChangeWriteApproval;
  assert.equal(approval.version, 1);
  assert.equal(approval.mode, "protected_type_change");
  assert.equal(approval.action, "execute");
  assert.equal(typeof approval.approvalToken, "string");
  assert.ok(approval.approvalToken.length >= 32);
  assert.equal(approval.target.itemKey, item.key);
  assert.equal(approval.target.itemID, item.id);
  assert.equal(approval.target.libraryID, 1);
  assert.equal(approval.target.itemType, "journalArticle");
  assert.equal(approval.target.itemTypeID, 21);
  assert.equal(approval.target.targetItemType, "conferencePaper");
  assert.equal(approval.target.targetItemTypeID, 11);
  assert.equal(approval.lossless, true);
  assert.equal(approval.reversible, true);
  assert.equal(approval.sameItemType, false);
  assert.equal(approval.requiresConfirmation, true);
  assert.equal(approval.sessionBound, true);
  assert.equal(approval.expected.fieldsLost, undefined);
  assert.ok(approval.expected.mappings.some((m) => m.sourceField === "publicationTitle" && m.targetField === "proceedingsTitle"));
  assert.equal(approval.expected.creatorsCount, 4);
  assert.equal(approval.expected.creatorsPreserved, 4);
  const approvalText = JSON.stringify(approval);
  assert.equal(approvalText.includes("Synthetic Journal Name"), false);
  assert.equal(approvalText.includes("Synthetic Conference Paper Title"), false);
  assert.equal(approvalText.includes("Consortium"), false);
  assert.equal(approvalText.includes("Alpha"), false);
  assert.equal(item._sharedSetTypeCalls, 0);
  assert.equal(item._saveCalls, 0);
});

test("same-type prepare and execute never save or change dateModified", async () => {
  const item = registerBase("TC000002");
  const beforeRow = currentRow(item);
  const data = await prepareTypeChange(item, "journalArticle");
  const approval = data.typeChangeWriteApproval;
  assert.equal(approval.sameItemType, true);
  assert.equal(approval.lossless, true);
  const executed = okData(await executeChange(item, approval));
  assert.equal(executed.success, true);
  assert.equal(executed.status, "no_changes");
  assert.equal(executed.executed, false);
  assert.equal(executed.readBackVerified, true);
  assert.equal(executed.data.typeChanged, false);
  assert.equal(executed.operation.undoAvailable, false);
  assert.equal(item._saveCalls, 0);
  assert.equal(item._sharedSetTypeCalls, 0);
  assert.deepEqual(currentRow(item), beforeRow);
  assert.equal(live(item).itemTypeID, 21);
  assert.equal(live(item).dateModified, beforeRow.dateModified);
  const dup = okData(await executeChange(item, approval));
  assert.equal(dup.success, false);
  assert.equal(dup.error.code, "approval_already_used");
  assert.equal(item._saveCalls, 0);
});

test("execute persists the lossless conversion on the same Key and ID, then same-session undo restores everything", async () => {
  const item = registerBase("TC000003");
  const originalRow = currentRow(item);
  const data = await prepareTypeChange(item, "conferencePaper");
  const approval = data.typeChangeWriteApproval;
  const executed = okData(await executeChange(item, approval));
  assert.equal(executed.success, true, JSON.stringify(executed));
  assert.equal(executed.action, "type_change_execute");
  assert.equal(executed.status, "applied");
  assert.equal(executed.executed, true);
  assert.equal(executed.readBackVerified, true);
  assert.equal(executed.data.itemKey, item.key);
  assert.equal(executed.data.itemID, item.id);
  assert.equal(executed.data.itemType, "conferencePaper");
  assert.equal(executed.data.itemTypeID, 11);
  assert.equal(executed.data.previousItemType, "journalArticle");
  assert.equal(executed.data.typeChanged, true);
  assert.equal(executed.data.creatorsPreserved, true);
  assert.equal(executed.data.appliedCreators, false);
  assert.ok(executed.data.mappedFields.some((m) => m.sourceField === "publicationTitle" && m.targetField === "proceedingsTitle"));
  assert.equal(typeof executed.operation.operationId, "string");
  assert.equal(executed.operation.undoAvailable, true);
  assert.equal(JSON.stringify(executed).includes(approval.approvalToken), false);
  const afterRow = currentRow(item);
  assert.equal(afterRow.itemID, originalRow.itemID);
  assert.equal(afterRow.key, originalRow.key);
  assert.equal(afterRow.libraryID, 1);
  assert.equal(afterRow.itemTypeID, 11);
  assert.equal(afterRow.fields.proceedingsTitle, BASE_FIELDS_VALUE.publicationTitle);
  assert.equal("publicationTitle" in afterRow.fields, false);
  for (const [name, value] of Object.entries(BASE_FIELDS_VALUE)) {
    if (name === "publicationTitle") continue;
    assert.equal(afterRow.fields[name], value, "field " + name);
  }
  assert.deepEqual(afterRow.creators, BASE_CREATORS);
  assert.deepEqual(afterRow.tags, originalRow.tags);
  assert.deepEqual(afterRow.collections, originalRow.collections);
  assert.deepEqual(afterRow.notes, originalRow.notes);
  assert.deepEqual(afterRow.attachments, originalRow.attachments);
  assert.deepEqual(afterRow.relations, originalRow.relations);
  assert.equal(afterRow.parentID, originalRow.parentID);
  assert.equal(afterRow.version, originalRow.version + 1);
  assert.equal(cachedItem(item).id, item.id);
  assert.equal(cachedItem(item).itemTypeID, 11);
  assert.equal(cachedItem(item).getField("proceedingsTitle"), BASE_FIELDS_VALUE.publicationTitle);
  assert.equal(cachedItem(item).getField("publicationTitle"), "");
  assert.deepEqual(cachedItem(item).getCreators(), BASE_CREATORS);
  assert.equal(item._sharedSetTypeCalls, 0);

  const undoPreview = okData(await undoPreviewChange(item, executed.operation.operationId));
  assert.equal(undoPreview.success, true);
  assert.equal(undoPreview.action, "type_change_undo_preview");
  assert.equal(undoPreview.readOnly, true);
  assert.equal(undoPreview.executed, false);
  assert.equal(undoPreview.undoPreview.status, "undo_ready");
  assert.equal(undoPreview.undoPreview.executable, true);
  assert.equal(undoPreview.undoPreview.restoreItemType, "journalArticle");
  assert.equal(undoPreview.undoPreview.restoreItemTypeID, 21);
  assert.equal(undoPreview.undoPreview.target.currentItemType, "conferencePaper");
  assert.ok(undoPreview.undoPreview.restoreFields.includes("publicationTitle"));
  assert.ok(undoPreview.undoPreview.restoreFields.includes("title"));
  assert.ok(undoPreview.undoPreview.clearFields.includes("proceedingsTitle"));
  assert.equal(undoPreview.undoPreview.creatorsUnchanged, true);
  assert.equal(undoPreview.undoPreview.creatorCount, 4);
  const undoToken = undoPreview.undoPreview.undoToken;
  assert.equal(typeof undoToken, "string");
  assert.equal(JSON.stringify(currentRow(item)).includes(undoToken), false);

  const undone = okData(await undoExecuteChange(item, undoToken));
  assert.equal(undone.success, true, JSON.stringify(undone));
  assert.equal(undone.action, "type_change_undo_execute");
  assert.equal(undone.status, "restored");
  assert.equal(undone.executed, true);
  assert.equal(undone.readBackVerified, true);
  assert.equal(undone.data.itemKey, item.key);
  assert.equal(undone.data.itemID, item.id);
  assert.equal(undone.data.itemType, "journalArticle");
  assert.equal(undone.data.itemTypeID, 21);
  assert.equal(undone.data.restoredFromItemType, "conferencePaper");
  assert.equal(undone.data.creatorsVerifiedUnchanged, true);
  assert.equal(JSON.stringify(undone).includes(undoToken), false);
  const restoredRow = currentRow(item);
  assert.equal(restoredRow.itemID, originalRow.itemID);
  assert.equal(restoredRow.key, originalRow.key);
  assert.equal(restoredRow.itemTypeID, 21);
  assert.deepEqual(restoredRow.fields, originalRow.fields);
  assert.deepEqual(restoredRow.creators, originalRow.creators);
  assert.deepEqual(restoredRow.tags, originalRow.tags);
  assert.deepEqual(restoredRow.collections, originalRow.collections);
  assert.deepEqual(restoredRow.notes, originalRow.notes);
  assert.deepEqual(restoredRow.attachments, originalRow.attachments);
  assert.deepEqual(restoredRow.relations, originalRow.relations);
  assert.equal(restoredRow.parentID, originalRow.parentID);
  assert.equal(cachedItem(item).id, item.id);
  assert.equal(cachedItem(item).itemTypeID, 21);
  assert.equal(cachedItem(item).getField("publicationTitle"), BASE_FIELDS_VALUE.publicationTitle);
  assert.equal(cachedItem(item).getField("proceedingsTitle"), "");
  assert.deepEqual(cachedItem(item).getCreators(), BASE_CREATORS);

  const dupPreview = okData(await undoPreviewChange(item, executed.operation.operationId));
  assert.equal(dupPreview.success, false);
  assert.equal(dupPreview.undoPreview.status, "already_undone");
  const dupUndo = okData(await undoExecuteChange(item, undoToken));
  assert.equal(dupUndo.success, false);
  assert.equal(dupUndo.executed, false);
  assert.deepEqual(currentRow(item), restoredRow);
});

test("invalid opt-in values and extra request properties are rejected before lookup", async () => {
  const item = registerBase("TC000004");
  const before = lookups.length;
  for (const [label, raw] of [
    ["previewFlag", { targetItemType: "conferencePaper", issueConversionApproval: true }],
    ["previewExtra", { targetItemType: "conferencePaper", extra: true }],
  ]) {
    const result = await call("get_item_details", {
      itemKey: item.key,
      mode: "minimal",
      typeChangePreview: raw,
    });
    assert.equal(result.channel, "rpc", label);
    assert.equal(result.error.code, -32603, label);
  }
  for (const [label, extra] of [
    ["stringFlag", { issueTypeChangeApproval: "yes" }],
    ["numberFlag", { issueTypeChangeApproval: 1 }],
    ["flagWithoutPreview", { issueTypeChangeApproval: true }],
  ]) {
    const args = {
      itemKey: item.key,
      mode: "minimal",
      typeChangePreview: { targetItemType: "conferencePaper" },
      ...extra,
    };
    if (label === "flagWithoutPreview") delete args.typeChangePreview;
    const result = await call("get_item_details", args);
    assert.equal(result.channel, "rpc", label);
    assert.equal(result.error.code, -32603, label);
  }
  assert.equal(lookups.length, before);
  const off = okData(await call("get_item_details", {
    itemKey: item.key,
    mode: "minimal",
    typeChangePreview: { targetItemType: "conferencePaper" },
    issueTypeChangeApproval: false,
  }));
  assert.equal("typeChangeWriteApproval" in off, false);
});

test("lossy journalArticle conversions are refused with structured errors and no side effects", async () => {
  const markers = ["PMID", "PMCID", "section", "partNumber", "partTitle", "seriesTitle", "seriesText", "journalAbbreviation"];
  for (let i = 0; i < markers.length; i += 1) {
    const name = markers[i];
    const fields = { ...BASE_FIELDS_VALUE, [name]: "Synthetic lossy value" };
    const item = registerBase("TL" + String(i).padStart(6, "0"), { fields });
    const rowBefore = currentRow(item);
    const message = await prepareError(item, "conferencePaper");
    assert.match(message, /not provably lossless/);
    assert.equal(message.includes("Synthetic lossy value"), false);
    assert.deepEqual(currentRow(item), rowBefore);
    assert.equal(item._sharedSetTypeCalls, 0);
    assert.equal(item._saveCalls, 0);
  }
});

test("lossy conferencePaper conversions and implicit role reassignment are refused", async () => {
  const targetFields = ["conferenceName", "eventPlace", "numberOfVolumes", "seriesNumber", "ISBN"];
  for (let i = 0; i < targetFields.length; i += 1) {
    const name = targetFields[i];
    const fields = {
      title: "Synthetic Conference",
      proceedingsTitle: "Synthetic Proceedings",
      [name]: "Synthetic lossy target value",
    };
    const item = register({
      key: "TC" + String(100 + i).padStart(6, "0"),
      itemTypeID: 11,
      fields,
      creators: [person(8, "Synthetic", "Author")],
    });
    const message = await prepareError(item, "journalArticle");
    assert.match(message, /not provably lossless/);
    assert.equal(item._sharedSetTypeCalls, 0);
  }
  const roleItem = register({
    key: "TC000200",
    itemTypeID: 21,
    fields: { title: "Synthetic Role", publicationTitle: "Synthetic Journal" },
    creators: [person(16, "Synthetic", "Reviewer")],
  });
  assert.match(await prepareError(roleItem, "conferencePaper"), /not provably lossless/);
  const seriesEditorItem = register({
    key: "TC000201",
    itemTypeID: 11,
    fields: { title: "Synthetic Role", proceedingsTitle: "Synthetic Proceedings" },
    creators: [person(12, "Synthetic", "SeriesEditor")],
  });
  assert.match(await prepareError(seriesEditorItem, "journalArticle"), /not provably lossless/);
});

test("unsupported type pairs, conflicts, merges and reverse inconsistencies are refused even when fields are empty", async () => {
  const minimal = register({ key: "TC000300", itemTypeID: 21, fields: { title: "Synthetic Minimal" }, creators: [person(8, "Synthetic", "Author")] });
  assert.match(await prepareError(minimal, "magazineArticle"), /not supported for lossless conversion/);
  assert.equal(minimal._sharedSetTypeCalls, 0);

  const conflictFields = { title: "Synthetic Conflict", publicationTitle: "Synthetic Journal A", section: "Synthetic Section B" };
  const conflict = register({ key: "TC000301", itemTypeID: 21, fields: conflictFields, creators: [person(8, "Synthetic", "Author")] });
  BASE_OF_TYPE_FIELD[21] = { 30: 37 };
  try {
    assert.match(await prepareError(conflict, "conferencePaper"), /not provably lossless/);
    const merged = register({
      key: "TC000302",
      itemTypeID: 21,
      fields: { title: "Synthetic Merge", publicationTitle: "Synthetic Same", section: "Synthetic Same" },
      creators: [person(8, "Synthetic", "Author")],
    });
    assert.match(await prepareError(merged, "conferencePaper"), /not provably lossless/);
  } finally {
    BASE_OF_TYPE_FIELD[21] = {};
  }

  const reverseItem = registerBase("TC000303");
  reverseBroken = true;
  try {
    assert.match(await prepareError(reverseItem, "conferencePaper"), /not provably reversible/);
  } finally {
    reverseBroken = false;
  }
  assert.equal(reverseItem._saveCalls, 0);
});

test("whitespace-only values and unverifiable schema rules are refused without leaking native text", async () => {
  const item = registerBase("TC000400");
  item._fields.section = "   ";
  assert.match(await prepareError(item, "conferencePaper"), /not provably lossless/);

  const item2 = registerBase("TC000401");
  const originalValid = Zotero.ItemFields.isValidForType;
  const marker = "NATIVE_RULE_MARKER_9001";
  Zotero.ItemFields.isValidForType = () => {
    throw new Error(marker);
  };
  try {
    const result = await call("get_item_details", prepareArgs(item2, "conferencePaper"));
    assert.equal(result.channel, "rpc");
    assert.equal(JSON.stringify(result).includes(marker), false);
  } finally {
    Zotero.ItemFields.isValidForType = originalValid;
  }
});

test("dirty, changed, wrong-locator, expired and gated approvals are rejected before any write", async () => {
  const dirtyItem = registerBase("TC000500");
  dirtyItem.setField("title", "Synthetic Dirty Local");
  assert.match(await prepareError(dirtyItem, "conferencePaper"), /unsaved changes/);
  assert.equal(dirtyItem._sharedSetTypeCalls, 0);
  assert.equal(dirtyItem._saveCalls, 0);

  const item = registerBase("TC000501");
  const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  const rowBefore = currentRow(item);
  const wrongKey = okData(await executeChange(item, approval, { itemKey: "WRONGKEY" }));
  assert.equal(wrongKey.success, false);
  assert.equal(wrongKey.status, "conflict");
  const wrongId = await executeChange(item, approval, { itemID: item.id + 1 });
  assert.equal(
    wrongId.channel === "rpc" || (wrongId.channel === "ok" && wrongId.data.success === false),
    true,
  );
  const wrongLibrary = okData(await executeChange(item, approval, { libraryID: 2 }));
  assert.equal(wrongLibrary.success, false);
  assert.equal(wrongLibrary.status, "conflict");
  assert.deepEqual(currentRow(item), rowBefore);
  assert.equal(item._sharedSetTypeCalls, 0);

  const dirtyLater = registerBase("TC000502");
  const dirtyApproval = (await prepareTypeChange(dirtyLater, "conferencePaper")).typeChangeWriteApproval;
  dirtyLater.setField("title", "Synthetic Later Dirty");
  const dirtyExec = okData(await executeChange(dirtyLater, dirtyApproval));
  assert.equal(dirtyExec.success, false);
  assert.equal(dirtyExec.status, "conflict");
  assert.equal(dirtyExec.executed, false);
  assert.equal(dirtyLater._sharedSetTypeCalls, 0);
  assert.equal(dirtyLater._saveCalls, 0);

  const changed = registerBase("TC000503");
  const changedApproval = (await prepareTypeChange(changed, "conferencePaper")).typeChangeWriteApproval;
  changed._fields.title = "Synthetic Persisted Change";
  dbRows.set(changed.id, rowOf(changed));
  changed._dirty = false;
  const changedExec = okData(await executeChange(changed, changedApproval));
  assert.equal(changedExec.success, false);
  assert.equal(changedExec.status, "conflict");
  assert.equal(changedExec.error.code, "item_changed");
  assert.equal(changed._sharedSetTypeCalls, 0);

  const expired = registerBase("TC000504");
  const expiredApproval = (await prepareTypeChange(expired, "conferencePaper")).typeChangeWriteApproval;
  clock += 11 * 60 * 1000;
  const expRes = okData(await executeChange(expired, expiredApproval));
  assert.equal(expRes.success, false);
  assert.equal(expRes.status, "expired");
  assert.equal(expRes.error.code, "approval_expired");
  assert.equal(expired._sharedSetTypeCalls, 0);
  clock -= 11 * 60 * 1000;

  const gated = registerBase("TC000505");
  const gatedApproval = (await prepareTypeChange(gated, "conferencePaper")).typeChangeWriteApproval;
  setWriteEnabled(false);
  try {
    const before = lookups.length;
    const gateRes = await executeChange(gated, gatedApproval);
    assert.equal(gateRes.channel, "rpc");
    assert.match(gateRes.error.message, /Write operations are currently disabled/);
    assert.equal(lookups.length, before);
    assert.equal(gated._sharedSetTypeCalls, 0);
    const preview = okData(await call("get_item_details", {
      itemKey: gated.key,
      mode: "minimal",
      typeChangePreview: { targetItemType: "conferencePaper" },
    }));
    assert.equal(preview.typeChangePreview.readOnly, true);
  } finally {
    setWriteEnabled(true);
  }

  const permission = registerBase("TC000506");
  const permApproval = (await prepareTypeChange(permission, "conferencePaper")).typeChangeWriteApproval;
  LIBRARIES[1].editable = false;
  try {
    const permRes = okData(await executeChange(permission, permApproval));
    assert.equal(permRes.success, false);
    assert.equal(permRes.status, "conflict");
    assert.equal(permission._sharedSetTypeCalls, 0);
  } finally {
    LIBRARIES[1].editable = true;
  }
});

test("inside-transaction expiry and permission revocation are re-checked", async () => {
  for (const fault of ["expire", "gate", "permission"]) {
    const item = registerBase("TC0006" + fault.slice(0, 2));
    const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
    const original = Zotero.DB.executeTransaction;
    let fired = 0;
    Zotero.DB.executeTransaction = async (fn) => {
      if (fired === 0) {
        fired += 1;
        if (fault === "expire") clock += 11 * 60 * 1000;
        if (fault === "gate") setWriteEnabled(false);
        if (fault === "permission") LIBRARIES[1].editable = false;
      }
      return original(fn);
    };
    try {
      const res = okData(await executeChange(item, approval));
      assert.equal(res.success, false, fault);
      assert.equal(res.executed, false, fault);
      assert.equal(item._sharedSetTypeCalls, 0, fault);
      assert.equal(currentRow(item).itemTypeID, 21, fault);
    } finally {
      Zotero.DB.executeTransaction = original;
      setWriteEnabled(true);
      LIBRARIES[1].editable = true;
      if (fault === "expire") clock -= 11 * 60 * 1000;
    }
  }
});

async function runAsyncWindowCase(action, fault, timing, key) {
  server = newServer();
  const initialClock = clock;
  const item = registerBase(key);
  let originalRow = null;
  const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  let token;
  if (action === "undo") {
    originalRow = currentRow(item);
    const executed = okData(await executeChange(item, approval));
    assert.equal(executed.success, true, key + " setup execute");
    if (fault === "operationExpiry") clock += 29 * 60 * 1000;
    const preview = okData(await undoPreviewChange(item, executed.operation.operationId));
    assert.equal(preview.success, true, key + " setup preview");
    token = preview.undoPreview.undoToken;
    assert.ok(token, key + " setup token");
  }
  const rowBefore = currentRow(item);
  const shared = cachedItem(item);
  assert.ok(shared, key + " shared cache");
  let fired = 0;
  let workSets = 0;
  let workSaves = 0;
  let faultApplied = false;
  let reloadsAtFault = -1;
  const originalGetAsync = Zotero.Items.getAsync;
  Zotero.Items.getAsync = async (id, opts) => {
    const work = await originalGetAsync(id, opts);
    if (inTx && opts && opts.noCache && work && id === item.id && fired === 0) {
      fired += 1;
      const originalSave = work.save.bind(work);
      const originalSetType = work.setType.bind(work);
      work.save = (...args) => {
        workSaves += 1;
        return originalSave(...args);
      };
      work.setType = (...args) => {
        workSets += 1;
        return originalSetType(...args);
      };
      const applyFault = async () => {
        await Promise.resolve();
        reloadsAtFault = shared._reloadCalls;
        faultApplied = true;
        if (fault === "gate") setWriteEnabled(false);
        else if (fault === "permission") LIBRARIES[1].editable = false;
        else if (fault === "expiry") clock += 11 * 60 * 1000;
        else if (fault === "operationExpiry") clock += 2 * 60 * 1000;
        else if (fault === "dirty") shared.setField("title", "Synthetic Independent Window Edit");
      };
      if (timing === "loadAllData") {
        const originalLoad = work.loadAllData.bind(work);
        work.loadAllData = async () => {
          await originalLoad();
          await applyFault();
        };
      } else {
        await applyFault();
      }
    }
    return work;
  };
  try {
    const response =
      action === "undo"
        ? await undoExecuteChange(item, token)
        : await executeChange(item, approval);
    return {
      result: okData(response, key),
      item,
      shared,
      rowBefore,
      originalRow,
      initialClock,
      fired,
      workSets,
      workSaves,
      faultApplied,
      reloadsAtFault,
    };
  } finally {
    Zotero.Items.getAsync = originalGetAsync;
    clock = initialClock;
    setWriteEnabled(true);
    LIBRARIES[1].editable = true;
  }
}

function expectedWindowRejection(action, fault) {
  if (fault === "expiry") {
    return action === "undo" ? ["expired", "undo_expired"] : ["expired", "approval_expired"];
  }
  if (fault === "operationExpiry") return ["expired", "undo_expired"];
  if (fault === "dirty") return ["conflict", "unsaved_changes"];
  return action === "undo" ? ["conflict", "undo_conflict"] : ["conflict", "approval_conflict"];
}

function assertWindowRejection(outcome, action, fault, label) {
  const expected = expectedWindowRejection(action, fault);
  assert.equal(outcome.fired, 1, label + " final acquisition observed");
  assert.equal(outcome.faultApplied, true, label + " late fault applied");
  assert.equal(outcome.result.success, false, label + " rejected");
  assert.equal(outcome.result.executed, false, label + " not executed");
  assert.equal(outcome.workSets, 0, label + " work setType calls");
  assert.equal(outcome.workSaves, 0, label + " work save calls");
  assert.deepEqual(currentRow(outcome.item), outcome.rowBefore, label + " persisted row unchanged");
  assert.equal(cachedItem(outcome.item), outcome.shared, label + " shared cache preserved");
  assert.equal(outcome.shared._reloadCalls, outcome.reloadsAtFault, label + " no reload after late fault");
  assert.equal(clock, outcome.initialClock, label + " clock restored");
  assert.equal(outcome.result.status, expected[0], label + " status");
  assert.equal(outcome.result.error && outcome.result.error.code, expected[1], label + " error code");
  if (fault === "dirty") {
    assert.equal(outcome.shared.getField("title"), "Synthetic Independent Window Edit", label + " external edit preserved");
    assert.equal(outcome.shared.hasChanged(), true, label + " external dirty state preserved");
  } else {
    assert.equal(outcome.shared.hasChanged(), false, label + " shared cache remains clean");
  }
}

async function assertOrdinaryExternalSave(outcome, label) {
  await Zotero.DB.executeTransaction(async () => {
    await outcome.shared.save();
  });
  const saved = currentRow(outcome.item);
  assert.equal(saved.itemTypeID, outcome.rowBefore.itemTypeID, label + " type unchanged");
  assert.equal(saved.fields.title, "Synthetic Independent Window Edit", label + " external edit persisted");
  assert.deepEqual(saved.creators, BASE_CREATORS, label + " creators preserved");
}

test("final async acquisition revalidates gate, permission, expiry and shared dirty state for execute and undo", async () => {
  let n = 0;
  for (const action of ["execute", "undo"]) {
    const faults = action === "undo"
      ? ["gate", "permission", "expiry", "operationExpiry", "dirty"]
      : ["gate", "permission", "expiry", "dirty"];
    for (const fault of faults) {
      const key = "AW" + String(++n).padStart(6, "0");
      const outcome = await runAsyncWindowCase(action, fault, "getAsync", key);
      const label = action + "/" + fault + "/getAsync";
      assertWindowRejection(outcome, action, fault, label);
      if (fault === "dirty") await assertOrdinaryExternalSave(outcome, label);
    }
  }
});

test("conditions switched when the final loadAllData returns are rejected before any write", async () => {
  let n = 0;
  for (const action of ["execute", "undo"]) {
    const faults = action === "undo"
      ? ["gate", "permission", "expiry", "operationExpiry", "dirty"]
      : ["gate", "permission", "expiry", "dirty"];
    for (const fault of faults) {
      const key = "AL" + String(++n).padStart(6, "0");
      const outcome = await runAsyncWindowCase(action, fault, "loadAllData", key);
      const label = action + "/" + fault + "/loadAllData";
      assertWindowRejection(outcome, action, fault, label);
      if (fault === "dirty") await assertOrdinaryExternalSave(outcome, label);
    }
  }
});

test("same-window controls still persist losslessly and remain undoable", async () => {
  for (const timing of ["getAsync", "loadAllData"]) {
    const suffix = timing === "getAsync" ? "01" : "02";
    const execControl = await runAsyncWindowCase("execute", "control", timing, "AC" + suffix + "0001");
    assert.equal(execControl.fired, 1, timing + " execute control fired");
    assert.equal(execControl.result.success, true, timing + " execute control success");
    assert.equal(execControl.result.status, "applied", timing + " execute control status");
    assert.equal(execControl.result.executed, true, timing + " execute control executed");
    assert.equal(execControl.workSets, 1, timing + " execute control setType");
    assert.equal(execControl.workSaves, 1, timing + " execute control save");
    assert.equal(currentRow(execControl.item).itemTypeID, 11, timing + " execute control persisted type");
    const opId = execControl.result.operation.operationId;
    const preview = okData(await undoPreviewChange(execControl.item, opId), timing + " control undo preview");
    assert.equal(preview.success, true, timing + " control undo preview success");
    const undone = okData(
      await undoExecuteChange(execControl.item, preview.undoPreview.undoToken),
      timing + " control undo execute",
    );
    assert.equal(undone.success, true, timing + " control undo success");
    assert.equal(undone.status, "restored", timing + " control undo status");
    const restored = currentRow(execControl.item);
    assert.equal(restored.itemTypeID, 21, timing + " control restored type");
    assert.deepEqual(restored.fields, execControl.rowBefore.fields, timing + " control restored fields");
    assert.deepEqual(restored.creators, execControl.rowBefore.creators, timing + " control restored creators");

    const undoControl = await runAsyncWindowCase("undo", "control", timing, "AC" + suffix + "0002");
    assert.equal(undoControl.fired, 1, timing + " undo control fired");
    assert.equal(undoControl.result.success, true, timing + " undo control success");
    assert.equal(undoControl.result.status, "restored", timing + " undo control status");
    assert.equal(undoControl.result.executed, true, timing + " undo control executed");
    assert.equal(undoControl.workSets, 1, timing + " undo control setType");
    assert.equal(undoControl.workSaves, 1, timing + " undo control save");
    const restoredUndo = currentRow(undoControl.item);
    assert.equal(restoredUndo.itemTypeID, 21, timing + " undo control restored type");
    assert.deepEqual(restoredUndo.fields, undoControl.originalRow.fields, timing + " undo control restored fields");
    assert.deepEqual(restoredUndo.creators, undoControl.originalRow.creators, timing + " undo control restored creators");
  }
});

test("missing isolated native write capability refuses before shared mutation or save", async () => {
  const variants = ["noClone", "sameClone", "noUnload", "noRegister", "noGetAsync", "noWorkSetType"];
  for (const variant of variants) {
    const item = registerBase("TM" + String(variants.indexOf(variant)).padStart(6, "0"));
    const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
    const rowBefore = currentRow(item);
    const saves = item._saveCalls;
    const reloads = item._reloadCalls;
    const originalClone = item.clone;
    const originalUnload = Zotero.Items.unload;
    const originalRegister = Zotero.Items.registerObject;
    const originalGetAsync = Zotero.Items.getAsync;
    if (variant === "noClone") delete item.clone;
    if (variant === "sameClone") item.clone = () => item;
    if (variant === "noUnload") delete Zotero.Items.unload;
    if (variant === "noRegister") delete Zotero.Items.registerObject;
    if (variant === "noGetAsync") delete Zotero.Items.getAsync;
    if (variant === "noWorkSetType") {
      workFactoryOverride = (source) => {
        const row = dbRows.get(source.id);
        const work = createItem({
          id: row.itemID,
          key: row.key,
          libraryID: row.libraryID,
          itemTypeID: row.itemTypeID,
          version: row.version,
          dateModified: row.dateModified,
          fields: row.fields,
          creators: row.creators,
          tags: row.tags,
          collections: row.collections,
          notes: row.notes,
          attachments: row.attachments,
          relations: row.relations,
          parentID: row.parentID,
          hooks: source._hooks,
          isDetached: true,
        });
        delete work.setType;
        return work;
      };
    }
    try {
      const res = okData(await executeChange(item, approval));
      assert.equal(res.success, false, variant);
      assert.equal(res.status, "failed", variant);
      assert.equal(res.executed, false, variant);
      assert.equal(res.error.code, "write_failed", variant);
      assert.equal(res.error.message.includes("Synthetic"), false, variant);
      assert.deepEqual(currentRow(item), rowBefore, variant);
      assert.equal(item._sharedSetTypeCalls, 0, variant);
      assert.equal(item._saveCalls, saves, variant);
      assert.equal(item._reloadCalls, reloads, variant);
      assert.equal(cachedItem(item), item, variant);
    } finally {
      item.clone = originalClone;
      Zotero.Items.unload = originalUnload;
      Zotero.Items.registerObject = originalRegister;
      Zotero.Items.getAsync = originalGetAsync;
      workFactoryOverride = null;
    }
  }
});

test("working-object setType faults and mismatches roll back and allow a later ordinary save", async () => {
  const faults = ["throws", "false", "mutateThenThrows", "corruptField", "corruptCreator", "corruptNonTarget"];
  for (let i = 0; i < faults.length; i += 1) {
    const fault = faults[i];
    const item = registerBase("TW" + String(i).padStart(6, "0"));
    item._hooks.onWorkSetType = (work, targetID, run) => {
      if (fault === "throws") throw new Error("synthetic work setType throw marker");
      if (fault === "false") return false;
      const result = run();
      if (fault === "mutateThenThrows") {
        work._fields.title = "CORRUPTED WORK";
        throw new Error("synthetic work setType after mutation marker");
      }
      if (fault === "corruptField") work._fields.title = "CORRUPTED WORK";
      if (fault === "corruptCreator") work._creators.reverse();
      if (fault === "corruptNonTarget") work._tags.push({ tag: "corrupt-tag", type: 0 });
      return result;
    };
    const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
    const rowBefore = currentRow(item);
    const res = okData(await executeChange(item, approval));
    assert.equal(res.success, false, fault);
    assert.equal(res.status, "failed", fault);
    assert.equal(res.executed, false, fault);
    assert.equal(res.error.code, "write_failed", fault);
    assert.equal(res.error.message.includes("marker"), false, fault);
    assert.deepEqual(currentRow(item), rowBefore, fault);
    assert.equal(cachedItem(item), item, fault);
    assert.equal(item.itemTypeID, 21, fault);
    assert.deepEqual(item.getCreators(), BASE_CREATORS, fault);
    delete item._hooks.onWorkSetType;
    assert.equal(item._reloadCalls > 0, true, fault);
    item.setField("title", "Synthetic Ordinary Save " + fault);
    await Zotero.DB.executeTransaction(async () => {
      await item.save();
    });
    const saved = currentRow(item);
    assert.equal(saved.itemTypeID, 21, fault);
    assert.equal(saved.fields.title, "Synthetic Ordinary Save " + fault, fault);
    assert.equal(saved.fields.publicationTitle, BASE_FIELDS_VALUE.publicationTitle, fault);
    assert.deepEqual(saved.creators, BASE_CREATORS, fault);
  }
});

test("working-object save faults roll back, preserve external edits and keep the cache usable", async () => {
  for (const fault of ["saveThrows", "saveFalse", "saveAfterWriteThrows", "externalEditThenWorkFault"]) {
    const item = registerBase("TS" + String(["saveThrows", "saveFalse", "saveAfterWriteThrows", "externalEditThenWorkFault"].indexOf(fault)).padStart(6, "0"));
    const rowBefore = currentRow(item);
    if (fault === "saveThrows") item._hooks.workSaveThrows = true;
    if (fault === "saveFalse") item._hooks.workSaveReturnsFalse = true;
    if (fault === "saveAfterWriteThrows") {
      item._hooks.onWorkSave = async (work, run) => {
        run();
        throw new Error("synthetic save failure after write marker");
      };
    }
    if (fault === "externalEditThenWorkFault") {
      item._hooks.onWorkSetType = (work, targetID, run) => {
        item._fields.abstractNote = "Synthetic External Abstract Edit";
        item._dirty = true;
        throw new Error("synthetic work fault with external edit marker");
      };
    }
    const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
    const res = okData(await executeChange(item, approval));
    assert.equal(res.success, false, fault);
    assert.equal(res.executed === false || res.executed === null, true, fault);
    assert.equal(JSON.stringify(res).includes("marker"), false, fault);
    if (fault === "externalEditThenWorkFault") {
      assert.equal(res.status, "uncertain", fault);
      assert.equal(res.error.code, "write_state_uncertain", fault);
      assert.equal(item.getField("abstractNote"), "Synthetic External Abstract Edit", fault);
      assert.equal(item.hasChanged(), true, fault);
      assert.equal(cachedItem(item), item, fault);
      assert.deepEqual(currentRow(item), rowBefore, fault);
      await Zotero.DB.executeTransaction(async () => {
        await item.save();
      });
      const saved = currentRow(item);
      assert.equal(saved.fields.abstractNote, "Synthetic External Abstract Edit", fault);
      assert.equal(saved.fields.title, BASE_FIELDS_VALUE.title, fault);
      assert.equal(saved.itemTypeID, 21, fault);
    } else {
      assert.equal(res.status, "failed", fault);
      assert.equal(res.error.code, "write_failed", fault);
      assert.deepEqual(currentRow(item), rowBefore, fault);
      assert.equal(cachedItem(item), item, fault);
      assert.equal(item.itemTypeID, 21, fault);
      delete item._hooks.workSaveThrows;
      delete item._hooks.workSaveReturnsFalse;
      delete item._hooks.onWorkSave;
      item.setField("title", "Synthetic Post-Rollback Save " + fault);
      await Zotero.DB.executeTransaction(async () => {
        await item.save();
      });
      const saved = currentRow(item);
      assert.equal(saved.fields.title, "Synthetic Post-Rollback Save " + fault, fault);
      assert.equal(saved.fields.publicationTitle, BASE_FIELDS_VALUE.publicationTitle, fault);
      assert.equal(saved.itemTypeID, 21, fault);
      assert.deepEqual(saved.creators, BASE_CREATORS, fault);
    }
  }
});

test("execute read-back failures report honest committed_unverified without a reusable operation", async () => {
  const item = registerBase("TR000001");
  const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  item._hooks.freshReadFailsAt = (item._hooks.noCacheCalls || 0) + 3;
  const res = okData(await executeChange(item, approval));
  assert.equal(res.success, false);
  assert.equal(res.status, "committed_unverified");
  assert.equal(res.executed, true);
  assert.equal(res.readBackVerified, false);
  assert.equal(res.error.code, "read_back_mismatch");
  assert.equal(res.operation, null);
  assert.equal(currentRow(item).itemTypeID, 11);
  const retry = okData(await executeChange(item, approval));
  assert.equal(retry.success, false);
  assert.equal(retry.executed, false);
  assert.equal(retry.error.code, "approval_already_used");

  const item2 = registerBase("TR000002");
  const approval2 = (await prepareTypeChange(item2, "conferencePaper")).typeChangeWriteApproval;
  item2._hooks.freshReadCorruptAt = (item2._hooks.noCacheCalls || 0) + 3;
  item2._hooks.freshReadCorrupt = (fresh) => {
    fresh._fields.title = "CORRUPT READBACK";
  };
  const res2 = okData(await executeChange(item2, approval2));
  assert.equal(res2.success, false);
  assert.equal(res2.status, "committed_unverified");
  assert.equal(res2.executed, true);
  assert.equal(res2.readBackVerified, false);
  assert.equal(res2.error.code, "read_back_mismatch");
  assert.equal(res2.operation, null);
  assert.equal(currentRow(item2).itemTypeID, 11);
});

test("later edits, non-target changes, wrong locators, replay and restart invalidate undo", async () => {
  const item = registerBase("TU000001");
  const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  const executed = okData(await executeChange(item, approval));
  const opId = executed.operation.operationId;
  const preview = okData(await undoPreviewChange(item, opId));
  const token = preview.undoPreview.undoToken;

  const live1 = live(item);
  live1.setField("title", "Synthetic Later Edit");
  await Zotero.DB.executeTransaction(async () => {
    await live1.save();
  });
  const conflictPreview = okData(await undoPreviewChange(item, opId));
  assert.equal(conflictPreview.success, false);
  assert.equal(conflictPreview.undoPreview.status, "undo_conflict");
  assert.equal(conflictPreview.undoPreview.executable, false);
  assert.equal("undoToken" in conflictPreview.undoPreview, false);
  const conflictExec = okData(await undoExecuteChange(item, token));
  assert.equal(conflictExec.success, false);
  assert.equal(conflictExec.status, "conflict");
  assert.equal(conflictExec.error.code, "undo_conflict");
  assert.equal(currentRow(item).fields.title, "Synthetic Later Edit");
  assert.equal(currentRow(item).itemTypeID, 11);

  const item2 = registerBase("TU000002");
  const approval2 = (await prepareTypeChange(item2, "conferencePaper")).typeChangeWriteApproval;
  const executed2 = okData(await executeChange(item2, approval2));
  const preview2 = okData(await undoPreviewChange(item2, executed2.operation.operationId));
  const token2 = preview2.undoPreview.undoToken;
  const live2 = live(item2);
  live2._tags = [...live2._tags, { tag: "later-tag", type: 0 }];
  live2._dirty = true;
  await Zotero.DB.executeTransaction(async () => {
    await live2.save();
  });
  const conflict2 = okData(await undoPreviewChange(item2, executed2.operation.operationId));
  assert.equal(conflict2.success, false);
  assert.equal(conflict2.undoPreview.status, "undo_conflict");
  const conflictExec2 = okData(await undoExecuteChange(item2, token2));
  assert.equal(conflictExec2.success, false);
  assert.equal(currentRow(item2).itemTypeID, 11);

  const item3 = registerBase("TU000003");
  const approval3 = (await prepareTypeChange(item3, "conferencePaper")).typeChangeWriteApproval;
  const executed3 = okData(await executeChange(item3, approval3));
  const preview3 = okData(await undoPreviewChange(item3, executed3.operation.operationId));
  const token3 = preview3.undoPreview.undoToken;
  const wrongKey = okData(await undoExecuteChange(item3, token3, { itemKey: "WRONGKEY" }));
  assert.equal(wrongKey.success, false);
  assert.equal(currentRow(item3).itemTypeID, 11);

  const fresh = newServer();
  const oldPreview = await call("write_metadata", {
    itemKey: item3.key,
    libraryID: 1,
    typeChangeWrite: { action: "undoPreview", operationId: executed3.operation.operationId },
  }, fresh);
  assert.equal(okData(oldPreview).success, false);
  assert.equal(okData(oldPreview).undoPreview.status, "undo_unavailable");
  const oldUndo = await call("write_metadata", {
    itemKey: item3.key,
    libraryID: 1,
    typeChangeWrite: { action: "undoExecute", undoToken: token3 },
  }, fresh);
  assert.equal(okData(oldUndo).success, false);
  const oldApprovalExec = await call("write_metadata", {
    itemKey: item3.key,
    libraryID: 1,
    typeChangeWrite: { action: "execute", approvalToken: approval3.approvalToken },
  }, fresh);
  assert.equal(okData(oldApprovalExec).success, false);
  assert.equal(okData(oldApprovalExec).error.code, "unknown_approval");
});

test("undo preview and execute reject tampered state even with an unchanged timestamp and respect expiry", async () => {
  const item = registerBase("TU000010");
  const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  const executed = okData(await executeChange(item, approval));
  const opId = executed.operation.operationId;
  const preview = okData(await undoPreviewChange(item, opId));
  const token = preview.undoPreview.undoToken;
  const row = currentRow(item);
  row.fields.title = "Synthetic Same-Second Edit";
  dbRows.set(item.id, row);
  const liveTamper = live(item);
  liveTamper._fields.title = "Synthetic Same-Second Edit";
  liveTamper._dirty = false;
  const conflict = okData(await undoPreviewChange(item, opId));
  assert.equal(conflict.success, false);
  assert.equal(conflict.undoPreview.status, "undo_conflict");
  const conflictExec = okData(await undoExecuteChange(item, token));
  assert.equal(conflictExec.success, false);
  assert.equal(conflictExec.status, "conflict");
  assert.equal(currentRow(item).fields.title, "Synthetic Same-Second Edit");

  const item2 = registerBase("TU000011");
  const approval2 = (await prepareTypeChange(item2, "conferencePaper")).typeChangeWriteApproval;
  const executed2 = okData(await executeChange(item2, approval2));
  const preview2 = okData(await undoPreviewChange(item2, executed2.operation.operationId));
  const token2 = preview2.undoPreview.undoToken;
  clock += 11 * 60 * 1000;
  const expiredToken = okData(await undoExecuteChange(item2, token2));
  assert.equal(expiredToken.success, false);
  assert.equal(expiredToken.status, "expired");
  assert.equal(expiredToken.error.code, "undo_expired");
  assert.equal(currentRow(item2).itemTypeID, 11);

  const item3 = registerBase("TU000012");
  const approval3 = (await prepareTypeChange(item3, "conferencePaper")).typeChangeWriteApproval;
  const executed3 = okData(await executeChange(item3, approval3));
  clock += 31 * 60 * 1000;
  const expiredWindow = okData(await undoPreviewChange(item3, executed3.operation.operationId));
  assert.equal(expiredWindow.success, false);
  assert.equal(expiredWindow.status, "expired");
  assert.equal(expiredWindow.error.code, "undo_expired");
  clock -= 42 * 60 * 1000;
});

test("undo capability loss, work faults, save faults and read-back faults leave safe recoverable states", async () => {
  const item = registerBase("TU000020");
  const approval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  const executed = okData(await executeChange(item, approval));
  const preview = okData(await undoPreviewChange(item, executed.operation.operationId));
  const token = preview.undoPreview.undoToken;
  const liveCur = live(item);
  const originalClone = liveCur.clone;
  delete liveCur.clone;
  try {
    const res = okData(await undoExecuteChange(item, token));
    assert.equal(res.success, false);
    assert.equal(res.status, "failed");
    assert.equal(res.error.code, "write_failed");
    assert.equal(currentRow(item).itemTypeID, 11);
    assert.equal(item._sharedSetTypeCalls, 0);
  } finally {
    liveCur.clone = originalClone;
  }
  const previewAgain = okData(await undoPreviewChange(item, executed.operation.operationId));
  assert.equal(previewAgain.success, true);
  const tokenAgain = previewAgain.undoPreview.undoToken;
  item._hooks.onWorkSetType = (work, targetID, run) => {
    run();
    work._fields.title = "CORRUPTED UNDO WORK";
    throw new Error("synthetic undo work fault marker");
  };
  const workFault = okData(await undoExecuteChange(item, tokenAgain));
  assert.equal(workFault.success, false);
  assert.equal(workFault.status, "failed");
  assert.equal(workFault.error.code, "write_failed");
  assert.equal(JSON.stringify(workFault).includes("marker"), false);
  assert.equal(currentRow(item).itemTypeID, 11);
  delete item._hooks.onWorkSetType;

  const preview3 = okData(await undoPreviewChange(item, executed.operation.operationId));
  assert.equal(preview3.success, true);
  const token3 = preview3.undoPreview.undoToken;
  item._hooks.workSaveThrows = true;
  const saveFault = okData(await undoExecuteChange(item, token3));
  assert.equal(saveFault.success, false);
  assert.equal(saveFault.status, "failed");
  assert.equal(saveFault.error.code, "write_failed");
  assert.equal(currentRow(item).itemTypeID, 11);
  delete item._hooks.workSaveThrows;

  const preview4 = okData(await undoPreviewChange(item, executed.operation.operationId));
  assert.equal(preview4.success, true);
  const token4 = preview4.undoPreview.undoToken;
  item._hooks.freshReadFailsAt = (item._hooks.noCacheCalls || 0) + 3;
  const readFault = okData(await undoExecuteChange(item, token4));
  assert.equal(readFault.success, false);
  assert.equal(readFault.status, "committed_unverified");
  assert.equal(readFault.executed, true);
  assert.equal(readFault.readBackVerified, false);
  assert.equal(readFault.error.code, "read_back_mismatch");
  assert.equal(currentRow(item).itemTypeID, 21);
  delete item._hooks.freshReadFailsAt;
  const afterUnverified = okData(await undoPreviewChange(item, executed.operation.operationId));
  assert.equal(afterUnverified.success, false);
  assert.equal(afterUnverified.undoPreview.status, "undo_conflict");
});

test("protected type change envelope rejects mixing, unknown properties and cross-use credentials", async () => {
  const item = registerBase("TE000001");
  const typeApproval = (await prepareTypeChange(item, "conferencePaper")).typeChangeWriteApproval;
  const metaPrepare = okData(await call("get_item_details", {
    itemKey: item.key,
    libraryID: 1,
    mode: "minimal",
    metadataPreview: { fields: { title: "Synthetic Metadata Title" }, issueWriteApproval: true },
  }));
  const metaApproval = metaPrepare.metadataWriteApproval;
  assert.ok(metaApproval);
  const rowBefore = currentRow(item);
  const cases = [
    [{ itemKey: item.key, typeChangeWrite: { action: "execute", approvalToken: "x".repeat(32) } }, "unknown_approval"],
    [{ itemKey: item.key, typeChangeWrite: { action: "execute", approvalToken: metaApproval.approvalToken } }, "unknown_approval"],
    [{ itemKey: item.key, metadataWrite: { action: "execute", approvalToken: typeApproval.approvalToken } }, "unknown_approval"],
    [{ itemKey: item.key, typeChangeWrite: "execute" }, "invalid_request"],
    [{ itemKey: item.key, typeChangeWrite: { action: "execute" } }, "invalid_request"],
    [{ itemKey: item.key, typeChangeWrite: { action: "execute", approvalToken: typeApproval.approvalToken, extra: true } }, "invalid_request"],
    [{ itemKey: item.key, typeChangeWrite: { action: "nope", approvalToken: typeApproval.approvalToken } }, "invalid_request"],
    [{ itemKey: item.key, typeChangeWrite: { action: "undoPreview", approvalToken: typeApproval.approvalToken } }, "invalid_request"],
    [{ itemKey: item.key, fields: { title: "Legacy" }, typeChangeWrite: { action: "execute", approvalToken: typeApproval.approvalToken } }, "legacy_fields_not_allowed"],
    [{ itemKey: item.key, creators: [], typeChangeWrite: { action: "execute", approvalToken: typeApproval.approvalToken } }, "legacy_fields_not_allowed"],
    [{ itemKey: item.key, typeChangeWrite: { action: "execute", approvalToken: typeApproval.approvalToken }, metadataWrite: { action: "execute", approvalToken: metaApproval.approvalToken } }, "invalid_request"],
    [{ itemKey: item.key, itemType: "book", typeChangeWrite: { action: "execute", approvalToken: typeApproval.approvalToken } }, "invalid_request"],
    [{ itemKey: item.key, typeChangeWrite: { action: "execute", approvalToken: typeApproval.approvalToken }, extraTop: 1 }, "invalid_request"],
  ];
  for (const [args, code] of cases) {
    const res = await call("write_metadata", args);
    if (res.channel === "rpc") {
      assert.equal(code, "invalid_request");
      continue;
    }
    assert.equal(res.data.success, false, JSON.stringify(args));
    assert.equal(res.data.executed, false);
    assert.equal(res.data.error.code, code, JSON.stringify(args));
  }
  assert.deepEqual(currentRow(item), rowBefore);
  assert.equal(item._sharedSetTypeCalls, 0);
  const success = okData(await executeChange(item, typeApproval));
  assert.equal(success.success, true);
  const undoPrev = okData(await undoPreviewChange(item, success.operation.operationId));
  const typeUndoToken = undoPrev.undoPreview.undoToken;
  const metaUndo = okData(await call("write_metadata", {
    itemKey: item.key,
    libraryID: 1,
    metadataWrite: { action: "undoExecute", undoToken: typeUndoToken },
  }));
  assert.equal(metaUndo.success, false);
  assert.equal(metaUndo.error.code, "unknown_approval");
});

test("explicit itemID locator works in strict mode and raw values never leak into protected responses or logs", async () => {
  const item = registerBase("TE000010");
  const marker = "PRIVATE_MARKER_M03C2_7711";
  item._fields.title = "Synthetic " + marker;
  dbRows.set(item.id, rowOf(item));
  const prepared = await prepareTypeChange(item, "conferencePaper", { itemID: item.id });
  const approval = prepared.typeChangeWriteApproval;
  assert.equal(JSON.stringify(approval).includes(marker), false);
  const before = logs.ztoolkit.length;
  const executed = okData(await executeChange(item, approval, { itemID: item.id }));
  assert.equal(executed.success, true, JSON.stringify(executed));
  assert.equal(JSON.stringify(executed).includes(marker), false);
  assert.equal(logs.ztoolkit.slice(before).join("\n").includes(marker), false);
  const undoPrev = okData(await undoPreviewChange(item, executed.operation.operationId, { itemID: item.id }));
  const undone = okData(await undoExecuteChange(item, undoPrev.undoPreview.undoToken, { itemID: item.id }));
  assert.equal(undone.success, true);
  assert.equal(JSON.stringify(undone).includes(marker), false);
  assert.equal(currentRow(item).fields.title, "Synthetic " + marker);
});
