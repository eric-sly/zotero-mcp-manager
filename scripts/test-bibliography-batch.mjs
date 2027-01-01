// M04d synthetic tests for protected small-batch bibliography import,
// per-item transactions/read-back, retry, abort, duplicate protection and
// per-item recoverable undo. In-memory Zotero fakes only.
// Run: node --test scripts/test-bibliography-batch.mjs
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
  7: "attachment",
  8: "note",
  9: "annotation",
  4: "conferencePaper",
  41: "case",
  42: "statute",
};
const TYPE_IDS = Object.fromEntries(
  Object.entries(TYPE_NAMES).map(([id, name]) => [name, Number(id)]),
);
const FIELD_NAMES = {
  1: "title",
  2: "publicationTitle",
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
  21: "caseName",
  22: "dateDecided",
  23: "nameOfAct",
  24: "dateEnacted",
  28: "edition",
  29: "place",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_FIELDS = {
  1: [1, 2, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15],
  2: [1, 5, 7, 10, 11, 12, 16, 18, 19],
  4: [1, 4, 5, 6, 10, 11, 12, 15, 25],
  7: [1],
  8: [],
  9: [],
  41: [21, 22, 5],
  42: [23, 24],
};
const BASE_OF_TYPE_FIELD = { 3: 2, 4: 2, 21: 1, 22: 11, 23: 1, 24: 11 };
const CREATOR_NAMES = { 1: "author", 2: "editor", 3: "translator" };
const CREATOR_IDS = Object.fromEntries(
  Object.entries(CREATOR_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_CREATORS = {
  1: [1, 2],
  2: [1, 2, 3],
  7: [],
  8: [],
  9: [],
  41: [1, 2],
  42: [1, 2],
};
const NON_REGULAR = new Set([7, 8, 9]);

const clone = (v) => JSON.parse(JSON.stringify(v));
let hooks = {};
let counters = {};
let libs = {};
let store;
let cache;
let prefWriteEnabled = false;
let nextId = 100;
let nextKey = 1;
let clock = 1_700_000_000_000;
let tokenSeq = 0;
let txDepth = 0;
let dateTick = 0;
let frozenDateModified = null;

function defaultLibraries() {
  return {
    1: { libraryID: 1, libraryType: "user", editable: true, filesEditable: true, deleted: false, hasTrash: true, name: "My Library" },
    2: { libraryID: 2, libraryType: "group", editable: false, filesEditable: false, deleted: false, hasTrash: true, name: "Read Only" },
    3: { libraryID: 3, libraryType: "group", editable: undefined, filesEditable: undefined, deleted: false, hasTrash: true, name: "Unknown" },
    4: { libraryID: 4, libraryType: "group", editable: true, filesEditable: true, deleted: false, hasTrash: true, name: "Group" },
    5: { libraryID: 5, libraryType: "user", editable: true, filesEditable: true, deleted: true, hasTrash: true, name: "Deleted" },
    6: { libraryID: 6, libraryType: "feed", editable: true, filesEditable: true, deleted: false, hasTrash: false, name: "Feed" },
    7: { libraryID: 7, libraryType: "group", editable: true, filesEditable: true, deleted: false, hasTrash: false, name: "No Trash" },
  };
}

function reset() {
  hooks = {};
  counters = {
    itemConstruct: 0,
    saves: 0,
    transactions: 0,
    txRollbacks: 0,
    trashCalls: 0,
    eraseCalls: 0,
    searchCalls: 0,
    itemLoads: 0,
    noCacheReads: 0,
    keyLookups: 0,
    collectionLookups: 0,
    collectionGets: 0,
    libraryLookups: 0,
    networkCalls: 0,
    fileCalls: 0,
    rowsCreated: 0,
    legacySaveTx: 0,
  };
  libs = defaultLibraries();
  store = {
    items: new Map(),
    keys: new Map(),
    collections: new Map(),
    collectionsById: new Map(),
    nextId: 100,
    nextKey: 1,
    nextCollectionKey: 1,
  };
  cache = new Map();
  nextId = 100;
  nextKey = 1;
  clock = 1_700_000_000_000;
  tokenSeq = 0;
  txDepth = 0;
  dateTick = 0;
  frozenDateModified = null;
  logs.length = 0;
  setPref(false);
}

function setPref(value) {
  prefWriteEnabled = value === true;
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}

function nextToken() {
  tokenSeq += 1;
  return "approval-token-" + String(tokenSeq).padStart(12, "0");
}

function nextDate() {
  if (frozenDateModified) return frozenDateModified;
  dateTick += 1;
  return "2026-01-01 00:00:" + String(dateTick).padStart(2, "0");
}

function makeCollection(libraryID, key, deleted = false) {
  const collection = {
    id: store.nextId++,
    libraryID,
    key,
    deleted,
    name: "Collection " + key,
  };
  store.collections.set(libraryID + ":" + key, collection);
  store.collectionsById.set(collection.id, collection);
  return collection;
}

function advanceIds() {
  // keep snapshot/rollback consistent across creation of items and keys
  store.nextId = nextId;
  store.nextKey = nextKey;
}

function parseFakeDate(str) {
  const s = String(str).trim();
  let m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(s);
  if (m) return { year: m[1], month: m[2] || "", day: m[3] || "" };
  return { year: "", month: "", day: "" };
}

function snapshotStore() {
  return {
    items: new Map([...store.items.entries()].map(([id, row]) => [id, clone(row)])),
    keys: new Map(store.keys.entries()),
    collections: new Map(
      [...store.collections.entries()].map(([k, c]) => [k, clone(c)]),
    ),
    collectionsById: new Map(
      [...store.collectionsById.entries()].map(([id, c]) => [id, clone(c)]),
    ),
    nextId: store.nextId,
    nextKey: store.nextKey,
    nextCollectionKey: store.nextCollectionKey,
  };
}

function restoreStore(snap) {
  store.items = snap.items;
  store.keys = snap.keys;
  store.collections = snap.collections;
  store.collectionsById = snap.collectionsById;
  store.nextId = snap.nextId;
  store.nextKey = snap.nextKey;
  store.nextCollectionKey = snap.nextCollectionKey;
  nextId = store.nextId;
  nextKey = store.nextKey;
  // Sync cached shared objects with restored rows; drop newly created ones.
  for (const [id, obj] of [...cache.entries()]) {
    const row = store.items.get(id);
    if (!row) {
      cache.delete(id);
      continue;
    }
    // DB rollback must not erase independent unsaved edits in this fixture.
    if (!obj.hasChanged()) applyRow(obj, row);
  }
}

function rowOf(item) {
  return clone({
    id: item.id,
    key: item.key,
    libraryID: item.libraryID,
    itemTypeID: item.itemTypeID,
    deleted: item.deleted === true,
    version: item.version,
    dateAdded: item.dateAdded,
    dateModified: item.dateModified,
    fields: item._fields,
    creators: item._creators,
    tags: item._tags,
    collections: item._collections,
    notes: item._notes,
    attachments: item._attachments,
    relations: item._relations,
  });
}

function applyRow(item, row) {
  item.id = row.id;
  item.key = row.key;
  item.libraryID = row.libraryID;
  item.itemTypeID = row.itemTypeID;
  item.deleted = row.deleted === true;
  item.version = row.version;
  item.dateAdded = row.dateAdded;
  item.dateModified = row.dateModified;
  item._fields = clone(row.fields);
  item._creators = clone(row.creators);
  item._tags = clone(row.tags);
  item._collections = clone(row.collections);
  item._notes = clone(row.notes);
  item._attachments = clone(row.attachments);
  item._relations = clone(row.relations);
  item._dirty = false;
}

function mappedFieldName(itemTypeID, name) {
  const baseId = FIELD_IDS[name];
  if (!baseId) return name;
  const typeFields = TYPE_FIELDS[itemTypeID] || [];
  let mappedId = null;
  for (const fieldId of typeFields) {
    if (BASE_OF_TYPE_FIELD[fieldId] === baseId) {
      mappedId = fieldId;
      break;
    }
  }
  if (mappedId === null && typeFields.includes(baseId)) mappedId = baseId;
  return mappedId === null ? name : FIELD_NAMES[mappedId];
}

function makeInstance(row, isNew = false) {
  const item = {
    id: row.id,
    key: row.key,
    libraryID: row.libraryID,
    itemTypeID: row.itemTypeID,
    deleted: row.deleted === true,
    version: row.version,
    dateAdded: row.dateAdded,
    dateModified: row.dateModified,
    _fields: clone(row.fields || {}),
    _creators: clone(row.creators || []),
    _tags: clone(row.tags || []),
    _collections: clone(row.collections || []),
    _notes: clone(row.notes || []),
    _attachments: clone(row.attachments || []),
    _relations: clone(row.relations || {}),
    _dirty: isNew,
  };
  item.getField = (name, unformatted, includeBaseMapped) => {
    const requested = includeBaseMapped
      ? mappedFieldName(item.itemTypeID, name)
      : name;
    item._lastFieldRequests = item._lastFieldRequests || [];
    item._lastFieldRequests.push(requested);
    if (hooks.fieldError && hooks.fieldError(item, requested)) {
      throw new Error("SYNTHETIC_FIELD_READ_SECRET");
    }
    const value = item._fields[requested];
    return typeof value === "string" ? value : "";
  };
  item.getCreators = () => {
    if (hooks.creatorsError && hooks.creatorsError(item)) {
      throw new Error("SYNTHETIC_CREATOR_READ_SECRET");
    }
    return clone(item._creators);
  };
  item.isRegularItem = () => !NON_REGULAR.has(item.itemTypeID);
  item.hasChanged = () => item._dirty === true;
  item.getTags = () => clone(item._tags);
  item.getCollections = (includeTrashed) => {
    const out = [];
    for (const id of item._collections) {
      const col = store.collectionsById.get(id);
      if (!col) throw new Error("collection missing");
      if (!includeTrashed && col.deleted) continue;
      out.push(id);
    }
    return out;
  };
  item.getNotes = () => clone(item._notes);
  item.getAttachments = () => clone(item._attachments);
  item.getRelations = () => clone(item._relations);
  item.setField = (name, value) => {
    const fieldID = FIELD_IDS[name];
    if (!fieldID) throw new Error("invalid field name");
    if (!(TYPE_FIELDS[item.itemTypeID] || []).includes(fieldID)) {
      throw new Error("invalid field for type");
    }
    if (typeof value !== "string") throw new Error("field value must be string");
    if (hooks.setFieldThrows && hooks.setFieldThrows(item, name, value)) {
      throw new Error("SYNTHETIC_SET_FIELD_FAILURE");
    }
    if (item._fields[name] === value) return false;
    item._fields[name] = value;
    item._dirty = true;
    return true;
  };
  item.setCreators = (data, options = {}) => {
    if (!Array.isArray(data)) throw new Error("creators must be array");
    const allowed = TYPE_CREATORS[item.itemTypeID] || [];
    const next = [];
    for (const entry of data) {
      const roleID = CREATOR_IDS[entry.creatorType];
      if (!roleID || !allowed.includes(roleID)) {
        if (options.strict) throw new Error("invalid creator type");
        throw new Error("invalid creator type");
      }
      if (typeof entry.name === "string") {
        next.push({ creatorTypeID: roleID, firstName: "", lastName: entry.name, fieldMode: 1 });
      } else {
        next.push({
          creatorTypeID: roleID,
          firstName: String(entry.firstName || ""),
          lastName: String(entry.lastName || ""),
          fieldMode: 0,
        });
      }
    }
    item._creators = next;
    item._dirty = true;
    return true;
  };
  item.addTag = (tag, type) => {
    if (typeof tag !== "string") throw new Error("tag must be string");
    item._tags.push({ tag, type: type || 0 });
    item._dirty = true;
    return true;
  };
  item.setCollections = (ids) => {
    if (!Array.isArray(ids)) throw new Error("collections must be array");
    const out = [];
    for (const id of ids) {
      const col = store.collectionsById.get(id);
      if (!col) throw new Error("unknown collection");
      if (col.libraryID !== item.libraryID) throw new Error("cross-library collection");
      if (!out.includes(id)) out.push(id);
    }
    item._collections = out;
    item._dirty = true;
    return true;
  };
  item.save = async () => {
    counters.saves += 1;
    await Promise.resolve();
    if (hooks.beforeSave) await hooks.beforeSave(item);
    if (hooks.saveThrows && hooks.saveThrows(item)) {
      throw new Error("SYNTHETIC_SAVE_FAILURE");
    }
    if (hooks.saveReturnsFalse && hooks.saveReturnsFalse(item)) return false;
    if (!item.libraryID) item.libraryID = 1;
    if (!NON_REGULAR.has(item.itemTypeID)) {
      // OK
    } else {
      throw new Error("non-regular item construction");
    }
    const wasNew = item.id === 0 || item.id === undefined || item.id === null;
    if (wasNew) {
      item.id = store.nextId++;
      nextId = store.nextId;
      item.key = "N" + String(store.nextKey++).padStart(7, "0");
      nextKey = store.nextKey;
      item.version = 0;
      item.dateAdded = nextDate();
    } else {
      item.version = (item.version || 0) + 1;
    }
    item.dateModified = nextDate();
    item._dirty = false;
    const row = rowOf(item);
    store.items.set(item.id, row);
    store.keys.set(item.libraryID + ":" + item.key, item.id);
    cache.set(item.id, item);
    counters.rowsCreated += 1;
    if (hooks.saveThrowAfterPersist && hooks.saveThrowAfterPersist(item)) {
      throw new Error("SYNTHETIC_SAVE_POST_PERSIST_FAILURE");
    }
    return true;
  };
  item.saveTx = async () => {
    counters.legacySaveTx += 1;
    return await Zotero.DB.executeTransaction(async () => item.save());
  };
  item.loadAllData = async () => {
    await Promise.resolve();
    if (hooks.loadAllDataThrows) throw new Error("SYNTHETIC_LOAD_ALL_DATA_FAILURE");
  };
  item.erase = async () => {
    counters.eraseCalls += 1;
    throw new Error("erase must never be called by the product");
  };
  item.eraseTx = async () => {
    counters.eraseCalls += 1;
    throw new Error("erase must never be called by the product");
  };
  item.reload = async () => {
    const row = store.items.get(item.id);
    if (!row) throw new Error("row missing");
    applyRow(item, row);
  };
  return item;
}

function createStoredItem(options = {}) {
  const itemTypeID = options.itemTypeID ?? 1;
  const id = store.nextId++;
  nextId = store.nextId;
  const key = options.key || "S" + String(store.nextKey++).padStart(7, "0");
  nextKey = store.nextKey;
  const row = {
    id,
    key,
    libraryID: options.libraryID ?? 1,
    itemTypeID,
    deleted: options.deleted ?? false,
    version: options.version ?? 1,
    dateAdded: options.dateAdded ?? "2026-01-01 00:00:00",
    dateModified: options.dateModified ?? "2026-01-01 00:00:00",
    fields: clone(options.fields || {}),
    creators: clone(options.creators || []),
    tags: clone(options.tags || []),
    collections: clone(options.collections || []),
    notes: clone(options.notes || []),
    attachments: clone(options.attachments || []),
    relations: clone(options.relations || {}),
  };
  store.items.set(id, row);
  store.keys.set(row.libraryID + ":" + key, id);
  return row;
}

function getSharedItem(id) {
  const row = store.items.get(id);
  if (!row) return false;
  let item = cache.get(id);
  if (!item) {
    item = makeInstance(row, false);
    cache.set(id, item);
  }
  return item;
}

function resolveItemByKey(libraryID, key) {
  counters.keyLookups += 1;
  const id = store.keys.get(libraryID + ":" + key);
  if (!id) return false;
  return getSharedItem(id);
}

function installZotero() {
  globalThis.Zotero = {
    debug() {},
    log() {},
    logError() {},
    Prefs: {
      get: (key, fallback) =>
        key === PREF_KEY
          ? prefWriteEnabled
          : prefs.has(key)
            ? prefs.get(key)
            : fallback,
    },
    Libraries: {
      userLibraryID: 1,
      get: (id) => {
        counters.libraryLookups += 1;
        if (hooks.libraryGetThrows) throw new Error("SYNTHETIC_LIBRARY_SECRET");
        return libs[id] || false;
      },
      getAll: () => Object.values(libs),
    },
    Items: {
      getAsync: async (ids, options = {}) => {
        counters.itemLoads += 1;
        await Promise.resolve();
        if (hooks.itemsGetThrows) throw new Error("SYNTHETIC_ITEMS_SECRET");
        if (Array.isArray(ids)) {
          const out = [];
          for (const id of ids) {
            if (hooks.itemsGetOmitIds && hooks.itemsGetOmitIds.has(id)) continue;
            const item = getSharedItem(id);
            if (item) out.push(item);
          }
          return out;
        }
        if (options.noCache === true) {
          counters.noCacheReads += 1;
          await Promise.resolve();
          if (hooks.noCacheThrows) throw new Error("SYNTHETIC_NOCACHE_FAILURE");
          if (hooks.noCacheReturnNull) return false;
          if (hooks.onNoCacheRead) hooks.onNoCacheRead(ids);
          const row = store.items.get(ids);
          if (!row) return false;
          const work = makeInstance(row, false);
          if (hooks.tamperReadback && hooks.tamperReadback(work, ids, row)) {
            // hook may mutate work
          }
          return work;
        }
        const item = getSharedItem(ids);
        return item || false;
      },
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        await Promise.resolve();
        if (hooks.keyLookupThrows) throw new Error("SYNTHETIC_KEY_LOOKUP_SECRET");
        const result = resolveItemByKey(libraryID, key);
        if (hooks.keyLookupHijack && hooks.keyLookupHijack(libraryID, key)) {
          return hooks.keyLookupHijack(libraryID, key);
        }
        return result;
      },
      unload: (id) => {
        cache.delete(id);
      },
      registerObject: (obj) => {
        if (obj && typeof obj === "object" && obj.id) {
          cache.set(obj.id, obj);
        }
      },
      trash: async (ids) => {
        counters.trashCalls += 1;
        if (txDepth <= 0) throw new Error("trash requires transaction");
        if (hooks.trashThrows) throw new Error("SYNTHETIC_TRASH_FAILURE");
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const item = cache.get(id) || getSharedItem(id);
          if (!item) continue;
          item.deleted = true;
          item.dateModified = nextDate();
          const row = store.items.get(id);
          if (!row) throw new Error("row missing");
          row.deleted = true;
          row.dateModified = item.dateModified;
          if (hooks.trashMutatesContent) {
            item._fields.title = "tampered";
            row.fields.title = "tampered";
          }
        }
        if (hooks.trashThrowAfterMark) throw new Error("SYNTHETIC_TRASH_POST_FAILURE");
      },
    },
    Item: function (itemTypeName) {
      counters.itemConstruct += 1;
      if (hooks.itemConstructThrows) throw new Error("SYNTHETIC_CONSTRUCT_FAILURE");
      const itemTypeID = TYPE_IDS[itemTypeName];
      if (!itemTypeID) throw new Error("invalid item type");
      return makeInstance(
        {
          id: 0,
          key: undefined,
          libraryID: null,
          itemTypeID,
          deleted: false,
          version: 0,
          dateAdded: "",
          dateModified: "",
          fields: {},
          creators: [],
          tags: [],
          collections: [],
          notes: [],
          attachments: [],
          relations: {},
        },
        true,
      );
    },
    Collections: {
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        counters.collectionLookups += 1;
        await Promise.resolve();
        if (hooks.collectionLookupThrows) throw new Error("SYNTHETIC_COLLECTION_SECRET");
        if (hooks.collectionLookupAdvanceClock) hooks.collectionLookupAdvanceClock();
        if (hooks.collectionLookupFlipPermission) {
          libs[1].editable = false;
        }
        if (hooks.onCollectionLookup) hooks.onCollectionLookup(libraryID, key);
        const col = store.collections.get(libraryID + ":" + key);
        return col ? clone(col) : false;
      },
      get: (id) => {
        counters.collectionGets += 1;
        return store.collectionsById.get(id) || false;
      },
    },
    Search: class FakeSearch {
      constructor() {
        this.libraryID = 0;
        this.conditions = [];
      }
      addCondition(name, operator, value) {
        this.conditions.push([name, operator, value]);
      }
      async search() {
        counters.searchCalls += 1;
        await Promise.resolve();
        if (hooks.searchThrows) throw new Error("SYNTHETIC_SEARCH_SECRET");
        if (hooks.onSearch) await hooks.onSearch();
        if (hooks.searchAdvanceClock) hooks.searchAdvanceClock();
        if (hooks.searchFlipPermission) libs[1].editable = false;
        if (hooks.searchReturnInvalid) return { invalid: true };
        const includeDeleted = this.conditions.some(
          (c) => c[0] === "includeDeleted" && c[1] === "true",
        );
        const excluded = new Set(
          this.conditions
            .filter((c) => c[0] === "itemType" && c[1] === "isNot")
            .map((c) => c[2]),
        );
        return [...store.items.values()]
          .filter((row) => row.libraryID === this.libraryID)
          .filter((row) => !excluded.has(TYPE_NAMES[row.itemTypeID]))
          .filter((row) => includeDeleted || !row.deleted)
          .map((row) => row.id);
      }
    },
    ItemTypes: {
      getTypes: () =>
        Object.entries(TYPE_NAMES).map(([id, name]) => ({
          id: Number(id),
          name,
        })),
      getName: (id) => TYPE_NAMES[id] || "",
      getID: (name) => TYPE_IDS[name] || false,
    },
    ItemFields: {
      getID: (name) => FIELD_IDS[name] || false,
      getName: (id) => FIELD_NAMES[id] || false,
      isValidForType: (fieldID, typeID) =>
        (TYPE_FIELDS[typeID] || []).includes(fieldID),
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
      getItemTypeFields: (typeID) => [...(TYPE_FIELDS[typeID] || [])],
      isMultiline: (fieldID) => fieldID === 5,
      isDate: (fieldID) => fieldID === 11 || fieldID === 22 || fieldID === 24,
    },
    CreatorTypes: {
      getID: (name) => CREATOR_IDS[name] || false,
      getName: (id) => CREATOR_NAMES[id] || false,
      getTypesForItemType: (typeID) =>
        (TYPE_CREATORS[typeID] || []).map((id) => ({
          id,
          name: CREATOR_NAMES[id],
        })),
      itemTypeHasCreators: (typeID) =>
        (TYPE_CREATORS[typeID] || []).length > 0,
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
      queryAsync: () => {
        throw new Error("direct query trap");
      },
      valueQueryAsync: () => {
        throw new Error("direct value query trap");
      },
      executeTransaction: async (fn) => {
        counters.transactions += 1;
        if (hooks.txThrows) throw new Error("SYNTHETIC_TX_FAILURE");
        const snap = snapshotStore();
        txDepth += 1;
        try {
          const result = await fn();
          txDepth -= 1;
          return result;
        } catch (error) {
          txDepth -= 1;
          counters.txRollbacks += 1;
          restoreStore(snap);
          throw error;
        }
      },
    },
    HTTP: {
      request: () => {
        counters.networkCalls += 1;
        throw new Error("network trap");
      },
    },
    File: {
      putContentsAsync: () => {
        counters.fileCalls += 1;
        throw new Error("file trap");
      },
      getContentsAsync: () => {
        counters.fileCalls += 1;
        throw new Error("file trap");
      },
    },
    Translate: function () {
      counters.fileCalls += 1;
      throw new Error("translator trap");
    },
    Attachments: {
      importFromFile: () => {
        counters.fileCalls += 1;
        throw new Error("attach trap");
      },
    },
  };
  globalThis.fetch = async () => {
    counters.networkCalls += 1;
    throw new Error("fetch trap");
  };
}

reset();
installZotero();

const { outputFiles } = await build({
  stdin: {
    contents:
      'export { StreamableMCPServer } from "./streamableMCPServer";\n',
    resolveDir: fileURLToPath(new URL("../src/modules/", import.meta.url)),
  },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const mod = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const { StreamableMCPServer } = mod;

function newServer(extraOptions = {}) {
  return new StreamableMCPServer({
    manualCreate: { now: () => clock, token: nextToken },
    bibliographyImport: { now: () => clock, token: nextToken },
    ...extraOptions,
  });
}

async function rpc(server, method, params) {
  return await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });
}

async function callTool(server, name, args) {
  const res = await rpc(server, "tools/call", { name, arguments: args });
  if (res.error) return { channel: "rpc", error: res.error };
  const text = res.result.content[0].text;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { channel: "raw", text };
  }
  return { channel: "ok", data, raw: text };
}

async function manual(server, payload) {
  return await callTool(server, "write_item", { manualCreate: payload });
}

function baseRecord(overrides = {}) {
  return {
    libraryID: 1,
    itemType: "journalArticle",
    fields: {
      title: "Synthetic Manual Creation Record",
      date: "2024-02-29",
      DOI: "https://doi.org/10.9000/MANUAL.ABC?x=1#frag",
      publicationTitle: "Journal of Synthetic Workflows",
      volume: "7",
    },
    creators: [
      { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
      { creatorType: "author", name: "Synthetic Institute" },
      { creatorType: "editor", firstName: "Grace", lastName: "Hopper" },
    ],
    tags: ["manual-synthetic", "  manual-synthetic  ", "second-tag"],
    collectionKeys: [],
    ...overrides,
  };
}

function codeList(data) {
  return data.blockerCodes || (data.blockers || []).map((b) => b.code);
}

async function prepareManualOk(server, record = baseRecord()) {
  setPref(true);
  const r = await manual(server, { action: "prepare", record });
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  assert.equal(r.data.success, true, JSON.stringify(r.data.error) + " blockers=" + JSON.stringify(r.data.blockerCodes || []));
  assert.equal(r.data.approvalIssued, true);
  assert.ok(typeof r.data.approvalToken === "string" && r.data.approvalToken.length > 0);
  return r.data;
}

async function createOk(server, record = baseRecord()) {
  const prepared = await prepareOk(server, record);
  const executed = await manual(server, {
    action: "execute",
    approvalToken: prepared.approvalToken,
  });
  assert.equal(executed.channel, "ok");
  assert.equal(executed.data.success, true, JSON.stringify(executed.data));
  assert.equal(executed.data.status, "created");
  return { prepared, executed: executed.data };
}

function zeroNetworkFile() {
  assert.equal(counters.networkCalls, 0, "zero network calls");
  assert.equal(counters.fileCalls, 0, "zero file calls");
}


function batch(server, payload) {
  return callTool(server, "write_item", { bibliographyImport: payload });
}
function risRecord(title, doi, year, author) {
  return [
    "TY  - JOUR",
    "TI  - " + title,
    author === undefined ? "AU  - Lovelace, Ada" : "AU  - " + author,
    "PY  - " + (year || "2024"),
    "JO  - Journal of Synthetic Batch",
    "DO  - " + (doi || ""),
    "ER  - ",
  ].join("\n");
}
function risBatch(records) {
  return records.map((r) => risRecord(r.title, r.doi, r.year, r.author)).join("\n") + "\n";
}
function externalEditRow(key, mutate) {
  const row = [...store.items.values()].find((r) => r.key === key);
  assert.ok(row, "row exists " + key);
  mutate(row);
  if (cache.has(row.id)) applyRow(cache.get(row.id), row);
}
function itemTitleRow(key) {
  const row = [...store.items.values()].find((r) => r.key === key);
  return row ? row.fields.title : null;
}
function findToolByName(list, name) {
  return list.result.tools.find((t) => t.name === name);
}
function recordsByIndex(data) {
  return new Map((data.records || []).map((r) => [r.sourceIndex, r]));
}
function reasonsOf(item) {
  return Array.isArray(item.reasonCodes) ? item.reasonCodes : [];
}
async function prepareOk(server, input) {
  setPref(true);
  const r = await batch(server, { action: "prepare", ...input });
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  assert.equal(r.data.success, true, JSON.stringify(r.data.error) + " " + JSON.stringify(r.data.blockerCodes || dataCodes(r.data)));
  assert.equal(r.data.approvalIssued, true);
  assert.ok(typeof r.data.approvalToken === "string" && r.data.approvalToken.length > 0);
  return r.data;
}
function dataCodes(data) {
  return [
    ...(data.blockerCodes || []),
    ...((data.approvalBlockers || []).map((b) => b.code || b)),
    ...((data.records || []).flatMap((r) => (r.reasons || []).map((x) => x.code || x))),
  ];
}

test("setup sanity", () => {
  reset();
  assert.ok(StreamableMCPServer);
});

test("discovery and Ajv schema: 20 read (old 19 + library_cite) / 16 write hidden, protected bibliographyImport branch is strict and mutually exclusive", async () => {
  reset();
  const srv = newServer();
  let list = await rpc(srv, "tools/list");
  let names = list.result.tools.map((t) => t.name);
  assert.equal(names.length, 30);
  assert.equal(names.includes("write_item"), false);
  assert.equal(names.includes("review_coverage"), true);
  assert.equal(names.includes("record_paper_decisions"), false);
  assert.equal(names.includes("preview_identifiers"), true);
  assert.equal(names.includes("library_cite"), true);
  assert.equal(names.includes("operation_log"), true);
  assert.equal(names[19], "library_cite");
  setPref(true);
  list = await rpc(srv, "tools/list");
  names = list.result.tools.map((t) => t.name);
  assert.equal(names.length, 51);
  assert.equal(names.includes("record_paper_decisions"), true);
  assert.equal(names.includes("preview_identifiers"), true);
  assert.equal(names.includes("write_library_tag"), true);
  assert.equal(names.includes("note_write"), true);
  assert.equal(names.includes("note_write_batch"), true);
  assert.equal(names.includes("annotate_pdf"), true);
  assert.equal(names.includes("reader_open"), true);
  assert.equal(names.includes("library_delete"), true);
  assert.equal(names.includes("library_cite"), true);
  assert.equal(names[35], "library_cite");
  const writeItem = findToolByName(list, "write_item");
  assert.ok(writeItem);
  assert.equal(writeItem.inputSchema.oneOf.length, 4);
  assert.equal(writeItem.inputSchema.oneOf[1].additionalProperties, false);
  assert.deepEqual(writeItem.inputSchema.oneOf[1].required, ["manualCreate"]);
  assert.equal(writeItem.inputSchema.oneOf[2].additionalProperties, false);
  assert.deepEqual(writeItem.inputSchema.oneOf[2].required, ["bibliographyImport"]);
  assert.equal(writeItem.inputSchema.oneOf[3].additionalProperties, false);
  assert.deepEqual(writeItem.inputSchema.oneOf[3].required, ["attachmentOps"]);
  const validate = new Ajv({ allErrors: true, logger: false }).compile(writeItem.inputSchema);
  const text = risRecord("Schema Synthetic Batch", "10.9000/schema.batch");
  assert.equal(validate({ bibliographyImport: { action: "prepare", format: "ris", text, selection: [1] } }), true);
  assert.equal(validate({ bibliographyImport: { action: "execute", approvalToken: "x".repeat(32) } }), true);
  assert.equal(validate({ bibliographyImport: { action: "status", requestId: "req" } }), true);
  assert.equal(validate({ bibliographyImport: { action: "abort", requestId: "req" } }), true);
  assert.equal(validate({ bibliographyImport: { action: "retryPrepare", requestId: "req" } }), true);
  assert.equal(validate({ bibliographyImport: { action: "undoPreview", operationId: "op" } }), true);
  assert.equal(validate({ bibliographyImport: { action: "undoExecute", undoToken: "ut" } }), true);
  assert.equal(validate({ bibliographyImport: { action: "prepare", format: "ris", text, selection: [1] }, action: "create", itemType: "book" }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", format: "ris", text, selection: [1] }, manualCreate: { action: "prepare", record: { itemType: "book" } } }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", text, selection: [] } }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", text, selection: [1, 1] } }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", text, selection: [0] } }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", text, selection: [-1] } }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", text, selection: [1], offset: 0 } }), false);
  assert.equal(validate({ bibliographyImport: { action: "prepare", text, selection: [1], approvalToken: "x" } }), false);
  assert.equal(validate({ bibliographyImport: { action: "execute" } }), false);
  assert.equal(validate({ bibliographyImport: { action: "status", requestId: "x", selection: [1] } }), false);
  assert.equal(validate({ manualCreate: { action: "execute", approvalToken: "x" } }), true);
  assert.equal(validate({ action: "create", itemType: "book" }), true);
  assert.equal(validate({}), false);
  const mixed = await callTool(srv, "write_item", { bibliographyImport: { action: "prepare", text, selection: [1] }, action: "create", itemType: "book" });
  assert.equal(mixed.channel, "ok");
  assert.equal(mixed.data.success, false);
  assert.equal(mixed.data.status, "rejected");
  const mixed2 = await callTool(srv, "write_item", { bibliographyImport: { action: "prepare", text, selection: [1] }, manualCreate: { action: "execute", approvalToken: "x" } });
  assert.equal(mixed2.channel, "ok");
  assert.equal(mixed2.data.success, false);
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  setPref(false);
});

test("write disabled rejects all protected batch actions before any lookup or validation", async () => {
  reset();
  const srv = newServer();
  const calls = [
    { action: "prepare", format: "ris", text: risRecord("Gate Synthetic", "10.9000/gate1"), selection: [1] },
    { action: "execute", approvalToken: "approval-token-000000000001" },
    { action: "status", requestId: "request-x" },
    { action: "abort", requestId: "request-x" },
    { action: "retryPrepare", requestId: "request-x" },
    { action: "undoPreview", operationId: "operation-x" },
    { action: "undoExecute", undoToken: "undo-x" },
  ];
  for (const payload of calls) {
    const r = await batch(srv, payload);
    assert.equal(r.channel, "rpc");
    assert.equal(r.error.code, -32603);
    assert.equal(r.error.message.includes("Write operations are currently disabled"), true);
  }
  assert.equal(counters.libraryLookups, 0);
  assert.equal(counters.collectionLookups, 0);
  assert.equal(counters.searchCalls, 0);
  assert.equal(counters.itemLoads, 0);
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  zeroNetworkFile();
});

test("prepare rejects duplicate, negative, zero, out-of-range, empty and over-limit selection before any write", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const text = risBatch([
    { title: "Selection Synthetic One", doi: "10.9000/sel.one" },
    { title: "Selection Synthetic Two", doi: "10.9000/sel.two" },
  ]);
  const invalidShapes = [
    { selection: [] },
    { selection: [1, 1] },
    { selection: [0] },
    { selection: [-1] },
    { selection: [1.5] },
    { selection: ["1"] },
    { selection: new Array(11).fill(1) },
  ];
  for (const extra of invalidShapes) {
    const r = await batch(srv, { action: "prepare", format: "ris", text, ...extra });
    if (r.channel === "rpc") {
      assert.equal(r.error.code, -32603);
    } else {
      assert.equal(r.channel, "ok");
      assert.equal(r.data.success, false);
      assert.equal(r.data.status, "rejected");
      assert.ok(r.data.error && r.data.error.code);
    }
  }
  const over = await batch(srv, { action: "prepare", format: "ris", text, selection: [3] });
  assert.equal(over.channel, "ok");
  assert.equal(over.data.success, false);
  assert.equal(over.data.approvalIssued, false);
  assert.equal(over.data.status, "rejected");
  assert.ok(over.data.error && over.data.error.code);
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  zeroNetworkFile();
});

test("prepare returns complete batch plan, full selection binding and zero writes; unselected rows stay not_selected", async () => {
  reset();
  makeCollection(1, "BATCHCOL");
  const srv = newServer();
  const text = risBatch([
    { title: "Plan Synthetic Alpha", doi: "10.9000/plan.a" },
    { title: "Plan Synthetic Beta", doi: "10.9000/plan.b" },
    { title: "Plan Synthetic Gamma", doi: "10.9000/plan.c" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [3], collectionKeys: ["BATCHCOL"] });
  assert.equal(typeof prepared.requestId, "string");
  assert.ok(prepared.requestId.length > 0);
  assert.equal(prepared.version, 1);
  assert.equal(prepared.mode, "protected_bibliography_import");
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.executed, false);
  assert.equal(prepared.readOnly, false);
  assert.equal(prepared.records.length, 3, "full batch plan is not paginated");
  const byIndex = recordsByIndex(prepared);
  assert.equal(byIndex.get(1).selected, false);
  assert.equal(byIndex.get(1).outcome, "not_selected");
  assert.equal(byIndex.get(3).selected, true);
  assert.equal(byIndex.get(3).outcome, "eligible");
  assert.equal(byIndex.get(3).executable, true);
  assert.equal(byIndex.get(3).normalized.fields.title, "Plan Synthetic Gamma");
  assert.equal(byIndex.get(3).normalized.collectionKeys[0], "BATCHCOL");
  assert.equal(byIndex.get(3).normalizedDigest, byIndex.get(3).payloadDigest);
  assert.equal(prepared.target.libraryID, 1);
  assert.equal(prepared.collections[0].key, "BATCHCOL");
  assert.equal(prepared.reversible.method, "native_trash");
  assert.equal(prepared.reversible.recoverable, true);
  assert.equal(prepared.reversible.permanent, false);
  assert.equal(prepared.summary.selectedTotal, 1);
  assert.equal(prepared.summary.notSelectedCount, 2);
  assert.equal(prepared.summary.eligibleSelectedCount, 1);
  assert.equal(prepared.summary.skippedSelectedCount, 0);
  assert.equal(prepared.summary.countsConserved, true);
  assert.equal(prepared.requiresConfirmation.some((c) => c.sourceIndex === 3 && c.codes.includes("intra_batch_exact_duplicate_representative")) , false);
  assert.equal(JSON.stringify(prepared).includes("approvalToken"), true);
  assert.equal(JSON.stringify(prepared.records).includes("plan.a"), false, "raw DOI not echoed in plan unless normalized selected; unselected fields omitted");
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  assert.equal(counters.searchCalls >= 1, true);
  zeroNetworkFile();
});

test("execute creates each selected item in its own transaction with independent read-back, exact fields/creators/tags/collections and exclusive counts", async () => {
  reset();
  makeCollection(1, "BATCHCOL");
  const srv = newServer();
  const text = risBatch([
    { title: "Execute Synthetic One", doi: "10.9000/exec.one" },
    { title: "Execute Synthetic Two", doi: "10.9000/exec.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2], collectionKeys: ["BATCHCOL"] });
  assert.equal(prepared.summary.eligibleSelectedCount, 2);
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.channel, "ok", JSON.stringify(exec.error));
  assert.equal(exec.data.success, true, JSON.stringify(exec.data.error));
  assert.equal(exec.data.status, "completed");
  assert.equal(exec.data.requestId, prepared.requestId);
  assert.equal(exec.data.executed, true);
  assert.equal(exec.data.approvalConsumed, true);
  assert.equal(exec.data.summary.selectedTotal, 2);
  assert.equal(exec.data.summary.verifiedCount, 2);
  assert.equal(exec.data.summary.skippedCount, 0);
  assert.equal(exec.data.summary.conflictCount, 0);
  assert.equal(exec.data.summary.failedCount, 0);
  assert.equal(exec.data.summary.uncertainCount, 0);
  assert.equal(exec.data.summary.unprocessedCount, 0);
  assert.equal(exec.data.summary.notSelectedCount, 0);
  assert.equal(exec.data.summary.countsConserved, true);
  assert.equal(exec.data.items.length, 2);
  const keys = exec.data.items.map((i) => i.itemKey);
  assert.equal(new Set(keys).size, 2);
  assert.equal(store.items.size, 2);
  assert.equal(counters.transactions, 2, "one independent transaction per item");
  assert.equal(counters.saves, 2);
  for (const item of exec.data.items) {
    assert.equal(item.status, "verified");
    assert.equal(item.independentReadBack, true);
    assert.equal(item.readBackVerified, true);
    assert.equal(item.committed, true);
    assert.equal(item.retryable, false);
    assert.ok(item.operationId);
    assert.equal(typeof item.undo.available, "boolean");
    assert.equal(item.undo.available, true);
    const row = [...store.items.values()].find((r) => r.key === item.itemKey);
    assert.ok(row);
    assert.equal(row.deleted, false);
    assert.equal(row.libraryID, 1);
    assert.equal(row.itemTypeID, 1);
    assert.deepEqual(row.collections, [store.collections.get("1:BATCHCOL").id]);
    assert.ok(row.fields.title.startsWith("Execute Synthetic "));
    assert.equal(row.fields.DOI.startsWith("10.9000/exec."), true);
    assert.equal(row.creators.length, 1);
    assert.equal(row.creators[0].creatorTypeID, 1);
    assert.equal(row.creators[0].firstName, "Ada");
    assert.equal(row.creators[0].lastName, "Lovelace");
    assert.equal(row.tags.length, 0);
    assert.equal(row.notes.length, 0);
    assert.equal(row.attachments.length, 0);
    assert.deepEqual(row.relations, {});
  }
  const replay = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(replay.channel, "ok");
  assert.equal(replay.data.success, false);
  assert.equal(replay.data.executed, false);
  assert.equal(store.items.size, 2);
  assert.equal(counters.saves, 2);
  assert.equal(counters.transactions, 2);
  const status = await batch(srv, { action: "status", requestId: prepared.requestId });
  assert.equal(status.data.success, true);
  assert.equal(status.data.batch.status, "completed");
  assert.equal(status.data.batch.summary.verifiedCount, 2);
  zeroNetworkFile();
});

test("four formats create equivalent persisted metadata through the protected batch entry", async () => {
  const cases = [
    ["ris", "TY  - JOUR\nTI  - Format Synthetic Equivalence\nAU  - Lovelace, Ada\nPY  - 2024\nJO  - Journal of Synthetic Formats\nVL  - 9\nIS  - 2\nSP  - 11-19\nDO  - 10.9000/format.eq\nER  - "],
    ["bibtex", "@article{fmtEq,\n  title = {Format Synthetic Equivalence},\n  author = {Lovelace, Ada},\n  journal = {Journal of Synthetic Formats},\n  year = {2024},\n  volume = {9},\n  number = {2},\n  pages = {11--19},\n  doi = {10.9000/format.eq}\n}"],
    ["csl-json", JSON.stringify({ type: "article-journal", title: "Format Synthetic Equivalence", author: [{ family: "Lovelace", given: "Ada" }], issued: { "date-parts": [[2024]] }, "container-title": "Journal of Synthetic Formats", volume: "9", issue: "2", page: "11-19", DOI: "10.9000/format.eq" })],
    ["reference-list", JSON.stringify({ type: "article-journal", title: "Format Synthetic Equivalence", authors: ["Lovelace, Ada"], year: "2024", journal: "Journal of Synthetic Formats", DOI: "10.9000/format.eq" })],
  ];
  for (const [format, text] of cases) {
    reset();
    const srv = newServer();
    const prepared = await prepareOk(srv, { format, text, selection: [1] });
    const rec = recordsByIndex(prepared).get(1);
    assert.equal(rec.outcome, "eligible", format + ":" + JSON.stringify(dataCodes(prepared)));
    assert.equal(rec.status, "preview_ready", format);
    const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
    assert.equal(exec.data.success, true, format + ":" + JSON.stringify(exec.data.error));
    assert.equal(exec.data.summary.verifiedCount, 1, format);
    const row = [...store.items.values()][0];
    assert.equal(row.fields.title, "Format Synthetic Equivalence", format);
    assert.equal(row.fields.date, "2024", format);
    assert.equal(row.fields.DOI, "10.9000/format.eq", format);
    assert.equal(row.fields.publicationTitle, "Journal of Synthetic Formats", format);
    assert.equal(row.creators.length, 1, format);
    assert.equal(row.creators[0].lastName, "Lovelace", format);
    assert.equal(row.creators[0].firstName, "Ada", format);
    assert.equal(counters.transactions, 1, format);
    zeroNetworkFile();
  }
});

test("cross-page: full batch plan covers all records and selection uses global 1-based sourceIndex", async () => {
  reset();
  const srv = newServer();
  const records = [];
  for (let i = 1; i <= 30; i += 1) records.push({ title: "Cross Page Synthetic " + i, doi: "10.9000/cross." + i });
  const text = risBatch(records);
  const preview = await callTool(srv, "preview_bibliography_import", { format: "ris", text, limit: 5, offset: 20 });
  assert.equal(preview.data.records.length, 5);
  assert.equal(preview.data.records[0].sourceIndex, 21);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [27, 30] });
  assert.equal(prepared.records.length, 30);
  const byIndex = recordsByIndex(prepared);
  assert.equal(byIndex.get(27).outcome, "eligible");
  assert.equal(byIndex.get(30).outcome, "eligible");
  assert.equal(byIndex.get(27).normalized.fields.title, "Cross Page Synthetic 27");
  assert.equal(prepared.summary.notSelectedCount, 28);
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.success, true);
  assert.equal(exec.data.summary.verifiedCount, 2);
  assert.equal(store.items.size, 2);
  const titles = [...store.items.values()].map((r) => r.fields.title).sort();
  assert.deepEqual(titles, ["Cross Page Synthetic 27", "Cross Page Synthetic 30"]);
  zeroNetworkFile();
});

test("mixed valid/invalid: selected invalid row is skipped zero-write, valid row executes, parse_error row is isolated and incompleteness disclosed", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const valid = risRecord("Mixed Valid Synthetic", "10.9000/mixed.valid");
  const missingTitle = "TY  - JOUR\nAU  - Doe, Jane\nPY  - 2024\nDO  - 10.9000/mixed.notitle\nER  - ";
  const badRef = "{not valid json";
  const text = [valid, missingTitle, badRef].join("\n");
  const r = await batch(srv, { action: "prepare", format: "ris", text, selection: [1, 2] });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.success, true, JSON.stringify(r.data.error) + JSON.stringify(dataCodes(r.data)));
  const byIndex = recordsByIndex(r.data);
  assert.equal(byIndex.get(1).outcome, "eligible");
  assert.equal(byIndex.get(2).outcome, "skipped");
  assert.equal(byIndex.get(2).executable, false);
  assert.ok(byIndex.get(2).reasons.some((x) => /missing|invalid|not_ready|record/.test(x.code)));
  assert.equal(byIndex.get(3).outcome, "not_selected");
  assert.equal(r.data.summary.intraBatchComplete, false);
  assert.ok((r.data.warnings || []).includes("intra_batch_dedupe_incomplete") || r.data.summary.warnings.includes("intra_batch_dedupe_incomplete") || r.data.requiresConfirmation.some((c) => c.codes.includes("intra_batch_dedupe_incomplete")));
  const exec = await batch(srv, { action: "execute", approvalToken: r.data.approvalToken });
  assert.equal(exec.data.success, true);
  assert.equal(exec.data.summary.selectedTotal, 2);
  assert.equal(exec.data.summary.verifiedCount, 1);
  assert.equal(exec.data.summary.skippedCount, 1);
  assert.equal(exec.data.summary.notSelectedCount, 1);
  assert.equal(store.items.size, 1);
  assert.equal([...store.items.values()][0].fields.title, "Mixed Valid Synthetic");
  const skippedItem = exec.data.items.find((i) => i.sourceIndex === 2);
  assert.equal(skippedItem.status, "skipped");
  assert.equal(skippedItem.committed, false);
  assert.equal(counters.saves, 1);
  zeroNetworkFile();
});

test("intra-batch exact duplicate requires exactly one explicitly selected representative; weak/conflict pairs are skipped without merge", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const dupText = risBatch([
    { title: "Batch Duplicate Synthetic A", doi: "10.9000/batch.dup" },
    { title: "Batch Duplicate Synthetic B", doi: "10.9000/BATCH.DUP" },
  ]);
  const one = await prepareOk(srv, { format: "ris", text: dupText, selection: [2] });
  const recsOne = recordsByIndex(one);
  assert.equal(recsOne.get(2).outcome, "eligible");
  assert.equal(recsOne.get(1).outcome, "not_selected");
  assert.ok(recsOne.get(2).intraBatch.candidates.some((c) => c.sourceIndex === 1 && c.classification === "exact_doi_match"));
  assert.ok(one.requiresConfirmation.some((c) => c.sourceIndex === 2 && c.codes.includes("intra_batch_exact_duplicate_representative")));
  const exec = await batch(srv, { action: "execute", approvalToken: one.approvalToken });
  assert.equal(exec.data.success, true);
  assert.equal(exec.data.summary.verifiedCount, 1);
  assert.equal(store.items.size, 1);
  assert.equal([...store.items.values()][0].fields.title, "Batch Duplicate Synthetic B", "explicitly selected representative, never first");

  reset();
  setPref(true);
  const srv2 = newServer();
  const ambiguous = await batch(srv2, { action: "prepare", format: "ris", text: dupText, selection: [1, 2] });
  assert.equal(ambiguous.channel, "ok");
  assert.equal(ambiguous.data.success, false);
  assert.equal(ambiguous.data.approvalIssued, false);
  assert.equal(ambiguous.data.status, "blocked");
  assert.ok(dataCodes(ambiguous.data).includes("intra_batch_duplicate_selection_ambiguous"));
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);

  reset();
  setPref(true);
  const srv3 = newServer();
  const weakText = risBatch([
    { title: "Same Title Conflict Synthetic", doi: "10.9000/weak.a", year: "2024", author: "Lovelace, Ada" },
    { title: "Same Title Conflict Synthetic", doi: "10.9000/weak.b", year: "2024", author: "Lovelace, Ada" },
    { title: "Same Title Conflict Synthetic", doi: "10.9000/conf.a", year: "2024", author: "Lovelace, Ada" },
  ]).replace("TY  - JOUR\nTI  - Same Title Conflict Synthetic\nAU  - Lovelace, Ada\nPY  - 2024\nJO  - Journal of Synthetic Batch\nDO  - 10.9000/conf.a", "TY  - CONF\nTI  - Same Title Conflict Synthetic\nAU  - Lovelace, Ada\nPY  - 2024\nJO  - Journal of Synthetic Batch\nDO  - 10.9000/conf.a");
  const weak = await batch(srv3, { action: "prepare", format: "ris", text: weakText, selection: [1, 3] });
  assert.equal(weak.channel, "ok");
  assert.equal(weak.data.success, false);
  assert.equal(weak.data.approvalIssued, false);
  const weakRecs = recordsByIndex(weak.data);
  assert.equal(weakRecs.get(1).outcome, "skipped");
  assert.ok(reasonsOf(weakRecs.get(1)).some((c) => /intra_batch|same_title|weak|conflict/.test(c)));
  assert.equal(weakRecs.get(3).outcome, "skipped");
  assert.ok(reasonsOf(weakRecs.get(3)).some((c) => /intra_batch|conference|weak|conflict/.test(c)));
  assert.equal(counters.saves, 0);
  zeroNetworkFile();
});

test("library exact active/trashed, weak candidates and incomplete dedupe block or skip selected rows with zero writes", async () => {
  reset();
  setPref(true);
  makeCollection(1, "BATCHCOL");
  createStoredItem({ itemTypeID: 1, key: "LIBEXACT", fields: { title: "Existing Library Exact", DOI: "10.9000/lib.exact", date: "2024", publicationTitle: "Journal of Synthetic Batch" }, creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }] });
  createStoredItem({ itemTypeID: 1, key: "LIBTRASH", deleted: true, fields: { title: "Existing Library Trash", DOI: "10.9000/lib.trash", date: "2024", publicationTitle: "Journal of Synthetic Batch" }, creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }] });
  createStoredItem({ itemTypeID: 1, key: "LIBWEAK", fields: { title: "Existing Library Weak Title", date: "2024", publicationTitle: "Journal of Synthetic Batch" }, creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }] });
  const srv = newServer();
  const text = risBatch([
    { title: "Exact Active Synthetic", doi: "10.9000/lib.exact", year: "2024" },
    { title: "Exact Trash Synthetic", doi: "10.9000/lib.trash", year: "2024" },
    { title: "Existing Library Weak Title", doi: "10.9000/lib.weaknew", year: "2024" },
  ]);
  const pre = await batch(srv, { action: "prepare", format: "ris", text, selection: [1, 2, 3] });
  assert.equal(pre.channel, "ok");
  assert.equal(pre.data.success, false);
  assert.equal(pre.data.approvalIssued, false);
  const recs = recordsByIndex(pre.data);
  for (const idx of [1, 2, 3]) {
    assert.equal(recs.get(idx).outcome, "skipped", "row " + idx);
    assert.equal(recs.get(idx).executable, false);
  }
  assert.ok(reasonsOf(recs.get(1)).includes("exact_doi_active"));
  assert.ok(reasonsOf(recs.get(2)).includes("trashed_exact_doi"));
  assert.ok(reasonsOf(recs.get(3)).includes("weak_title_candidates_present"));
  assert.equal(pre.data.records[0].libraryDedupe.exact.active.items.some((x) => x.key === "LIBEXACT"), true);
  assert.equal(pre.data.records[1].libraryDedupe.exact.trashed.items.some((x) => x.key === "LIBTRASH"), true);
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);

  reset();
  setPref(true);
  const srv2 = newServer();
  createStoredItem({ itemTypeID: 1, key: "LIBBAD", fields: { title: "Malformed Candidate DOI", DOI: "bad-doi-value", date: "2024" }, creators: [] });
  const preBad = await batch(srv2, { action: "prepare", format: "ris", text: risRecord("Malformed Candidate Batch", "10.9000/malformed.req"), selection: [1] });
  assert.equal(preBad.data.success, false);
  assert.equal(preBad.data.approvalIssued, false);
  assert.ok(reasonsOf(recordsByIndex(preBad.data).get(1)).includes("malformed_candidate_doi_present"));
  assert.equal(counters.saves, 0);

  reset();
  setPref(true);
  const srv3 = newServer();
  hooks.searchThrows = true;
  const preInc = await batch(srv3, { action: "prepare", format: "ris", text: risRecord("Incomplete Dedupe Batch", "10.9000/inc.req"), selection: [1] });
  assert.equal(preInc.data.success, false);
  assert.equal(preInc.data.approvalIssued, false);
  assert.ok(reasonsOf(recordsByIndex(preInc.data).get(1)).some((c) => /dedupe_incomplete|dedupe_risk/.test(c)));
  assert.equal(counters.saves, 0);
  zeroNetworkFile();
});

test("records with unverified unmapped field loss or missing title are skipped; zero writes", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const lossText = [
    "TY  - JOUR",
    "TI  - Unmapped Source Synthetic",
    "AU  - Lovelace, Ada",
    "PY  - 2024",
    "DO  - 10.9000/unmapped.syn",
    "N1  - unmapped synthetic note",
    "ER  - ",
  ].join("\n");
  const r = await batch(srv, { action: "prepare", format: "ris", text: lossText, selection: [1] });
  assert.equal(r.channel, "ok");
  assert.equal(r.data.success, false);
  assert.equal(r.data.approvalIssued, false);
  const rec = recordsByIndex(r.data).get(1);
  assert.equal(rec.outcome, "skipped");
  assert.ok(reasonsOf(rec).some((c) => /unmapped|field_loss/.test(c)));
  assert.equal(counters.saves, 0);

  reset();
  setPref(true);
  const srv2 = newServer();
  const noTitle = "TY  - JOUR\nAU  - Doe, Jane\nPY  - 2024\nDO  - 10.9000/notitle.syn\nER  - ";
  const r2 = await batch(srv2, { action: "prepare", format: "ris", text: noTitle, selection: [1] });
  assert.equal(r2.data.success, false);
  assert.equal(r2.data.approvalIssued, false);
  const rec2 = recordsByIndex(r2.data).get(1);
  assert.equal(rec2.outcome, "skipped");
  assert.ok(reasonsOf(rec2).some((c) => /missing|title|invalid|not_ready|record/.test(c)));
  assert.equal(counters.saves, 0);
  zeroNetworkFile();
});


test("approval is single-use: concurrent execute of the same token creates once and second is rejected without extra saves", async () => {
  reset();
  const srv = newServer();
  const text = risBatch([
    { title: "Concurrent Synthetic One", doi: "10.9000/conc.one" },
    { title: "Concurrent Synthetic Two", doi: "10.9000/conc.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2] });
  const [first, second] = await Promise.all([
    batch(srv, { action: "execute", approvalToken: prepared.approvalToken }),
    batch(srv, { action: "execute", approvalToken: prepared.approvalToken }),
  ]);
  const results = [first, second];
  const verified = results.filter((r) => r.channel === "ok" && r.data.success === true);
  const rejected = results.filter((r) => r.channel === "ok" && r.data.success === false);
  assert.equal(verified.length, 1, JSON.stringify(results.map((r) => r.data && r.data.status)));
  assert.equal(rejected.length, 1);
  assert.equal(verified[0].data.summary.verifiedCount, 2);
  assert.equal(store.items.size, 2);
  assert.equal(counters.saves, 2);
  assert.equal(counters.transactions, 2);
  zeroNetworkFile();
});

test("expired approval is rejected without writes and status remains stable", async () => {
  reset();
  const srv = newServer();
  const prepared = await prepareOk(srv, { format: "ris", text: risRecord("Expiry Synthetic", "10.9000/expiry.one"), selection: [1] });
  clock += 11 * 60 * 1000;
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.channel, "ok");
  assert.equal(exec.data.success, false);
  assert.equal(exec.data.executed, false);
  assert.equal(exec.data.status, "expired");
  assert.equal(exec.data.error.code, "approval_expired");
  assert.equal(store.items.size, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  const status = await batch(srv, { action: "status", requestId: prepared.requestId });
  assert.equal(status.data.success, true);
  assert.equal(status.data.batch.status, "expired");
  assert.equal(status.data.batch.executed, false);
  zeroNetworkFile();
});

test("two equivalent approvals executed concurrently create at most one item", async () => {
  reset();
  const srv = newServer();
  const text = risRecord("Equivalent Synthetic Record", "10.9000/equiv.one");
  const p1 = await prepareOk(srv, { format: "ris", text, selection: [1] });
  const p2 = await prepareOk(srv, { format: "ris", text, selection: [1] });
  assert.notEqual(p1.requestId, p2.requestId);
  const [r1, r2] = await Promise.all([
    batch(srv, { action: "execute", approvalToken: p1.approvalToken }),
    batch(srv, { action: "execute", approvalToken: p2.approvalToken }),
  ]);
  const results = [r1, r2];
  const totalVerified = results.reduce((sum, r) => sum + ((r.data && r.data.summary && r.data.summary.verifiedCount) || 0), 0);
  assert.equal(totalVerified, 1);
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 1);
  assert.equal(counters.transactions, 2);
  assert.equal(counters.txRollbacks, 1);
  assert.ok(results.some((r) => r.data && r.data.items && r.data.items[0] && r.data.items[0].status === "conflict"));
  zeroNetworkFile();
});

test("single-entry manualCreate and batch entry concurrent for equivalent content create at most one item", async () => {
  reset();
  const srv = newServer();
  const record = {
    libraryID: 1,
    itemType: "journalArticle",
    fields: {
      title: "Cross Entry Synthetic",
      date: "2024",
      DOI: "10.9000/cross.entry",
      publicationTitle: "Journal of Synthetic Batch",
    },
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
    tags: [],
    collectionKeys: [],
  };
  setPref(true);
  const manualPrepared = await manual(srv, { action: "prepare", record });
  assert.equal(manualPrepared.data.success, true, JSON.stringify(manualPrepared.data.error) + JSON.stringify(manualPrepared.data.blockerCodes));
  const text = risRecord("Cross Entry Synthetic", "10.9000/cross.entry", "2024");
  const batchPrepared = await prepareOk(srv, { format: "ris", text, selection: [1] });
  const [m, b] = await Promise.all([
    manual(srv, { action: "execute", approvalToken: manualPrepared.data.approvalToken }),
    batch(srv, { action: "execute", approvalToken: batchPrepared.approvalToken }),
  ]);
  const manualVerified = m.channel === "ok" && m.data.success === true ? 1 : 0;
  const batchVerified = b.channel === "ok" && b.data.success === true ? b.data.summary.verifiedCount : 0;
  assert.equal(manualVerified + batchVerified, 1, JSON.stringify({ m: m.data, b: b.data }));
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 1);
  assert.equal(counters.transactions, 2);
  assert.equal(counters.txRollbacks, 1);
  zeroNetworkFile();
});

test("async permission change, write-disable and expiry during execution fresh recheck block writes before save", async () => {
  reset();
  const srv = newServer();
  const prepared = await prepareOk(srv, { format: "ris", text: risRecord("Async Switch Synthetic", "10.9000/async.one"), selection: [1] });
  hooks.onSearch = () => { libs[1].editable = false; };
  const r1 = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r1.channel, "ok");
  assert.equal(r1.data.success, false);
  assert.equal(store.items.size, 0);
  assert.equal(counters.saves, 0);
  assert.ok(r1.data.items[0].status === "conflict" || r1.data.items[0].status === "failed");
  assert.equal(r1.data.items[0].committed, false);

  reset();
  const srv2 = newServer();
  const p2 = await prepareOk(srv2, { format: "ris", text: risRecord("Async Disable Synthetic", "10.9000/async.two"), selection: [1] });
  hooks.onSearch = () => { setPref(false); };
  const r2 = await batch(srv2, { action: "execute", approvalToken: p2.approvalToken });
  assert.equal(r2.data.success, false);
  assert.equal(store.items.size, 0);
  assert.equal(counters.saves, 0);

  reset();
  setPref(true);
  const srv3 = newServer();
  const p3 = await prepareOk(srv3, { format: "ris", text: risRecord("Async Expiry Synthetic", "10.9000/async.three"), selection: [1] });
  hooks.onSearch = () => { clock = clock + 11 * 60 * 1000; };
  const r3 = await batch(srv3, { action: "execute", approvalToken: p3.approvalToken });
  assert.equal(r3.data.success, false);
  assert.equal(store.items.size, 0);
  assert.equal(counters.saves, 0);
  zeroNetworkFile();
});

test("per-item save failure before persist isolates the failed row, later rows succeed, and only confirmed uncommitted failures retry with fresh approval", async () => {
  reset();
  const srv = newServer();
  const text = risBatch([
    { title: "Failure Synthetic One", doi: "10.9000/fail.one" },
    { title: "Failure Synthetic Two", doi: "10.9000/fail.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2] });
  hooks.saveThrows = (item) => item._fields.title === "Failure Synthetic One";
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.channel, "ok");
  assert.equal(exec.data.success, false);
  assert.equal(exec.data.status, "partial");
  assert.equal(exec.data.summary.selectedTotal, 2);
  assert.equal(exec.data.summary.verifiedCount, 1);
  assert.equal(exec.data.summary.failedCount, 1);
  assert.equal(exec.data.summary.conflictCount, 0);
  assert.equal(exec.data.summary.uncertainCount, 0);
  const failed = exec.data.items.find((i) => i.sourceIndex === 1);
  const verified = exec.data.items.find((i) => i.sourceIndex === 2);
  assert.equal(failed.status, "failed");
  assert.equal(failed.committed, false);
  assert.equal(failed.retryable, true);
  assert.ok(failed.reasonCodes.includes("save_failed"));
  assert.equal(verified.status, "verified");
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 2);
  assert.equal(verified.itemKey !== failed.itemKey, true);
  const secondRowBefore = clone([...store.items.values()][0]);
  hooks.saveThrows = null;
  const retry = await batch(srv, { action: "retryPrepare", requestId: prepared.requestId });
  assert.equal(retry.channel, "ok", JSON.stringify(retry.error));
  assert.equal(retry.data.success, true, JSON.stringify(retry.data.error));
  assert.equal(retry.data.approvalIssued, true);
  assert.deepEqual(retry.data.retrySourceIndexes, [1]);
  assert.equal(retry.data.requestId, prepared.requestId);
  const retryExec = await batch(srv, { action: "execute", approvalToken: retry.data.approvalToken });
  assert.equal(retryExec.data.success, true, JSON.stringify(retryExec.data.error));
  assert.equal(retryExec.data.summary.verifiedCount, 2);
  assert.equal(retryExec.data.summary.failedCount, 0);
  assert.equal(store.items.size, 2);
  assert.equal(counters.saves, 3);
  const secondRowAfter = [...store.items.values()].find((r) => r.key === verified.itemKey);
  assert.deepEqual(secondRowAfter, secondRowBefore, "verified row untouched by retry");
  const noRetry = await batch(srv, { action: "retryPrepare", requestId: prepared.requestId });
  assert.equal(noRetry.data.success, false);
  assert.equal(noRetry.data.approvalIssued, false);
  assert.equal(noRetry.data.error.code, "no_retryable_items");
  zeroNetworkFile();
});

test("post-persist save error rolls back and marks confirmed-uncommitted failure; later independent row still verifies", async () => {
  reset();
  const srv = newServer();
  const text = risBatch([
    { title: "Post Persist Synthetic One", doi: "10.9000/post.one" },
    { title: "Post Persist Synthetic Two", doi: "10.9000/post.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2] });
  hooks.saveThrowAfterPersist = (item) => item._fields.title === "Post Persist Synthetic One";
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.summary.verifiedCount, 1);
  assert.equal(exec.data.summary.failedCount, 1);
  const failed = exec.data.items.find((i) => i.sourceIndex === 1);
  assert.equal(failed.status, "failed");
  assert.equal(failed.committed, false);
  assert.equal(failed.retryable, true);
  assert.equal(failed.rollbackVerified, true);
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 2);
  zeroNetworkFile();
});

test("read-back uncertainty is marked uncertain, not success, blocks blind retry and new approval cannot create a second item", async () => {
  reset();
  const srv = newServer();
  const text = risRecord("Uncertain Synthetic Readback", "10.9000/uncertain.one");
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1] });
  hooks.noCacheReturnNull = true;
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.success, false);
  assert.equal(exec.data.status, "uncertain");
  assert.equal(exec.data.summary.verifiedCount, 0);
  assert.equal(exec.data.summary.uncertainCount, 1);
  assert.equal(exec.data.summary.failedCount, 0);
  assert.equal(exec.data.summary.countsConserved, true);
  const item = exec.data.items[0];
  assert.equal(item.status, "uncertain");
  assert.equal(item.committed, null);
  assert.equal(item.retryable, false);
  assert.equal(item.readBackVerified, false);
  assert.equal(typeof item.itemKey, "string");
  assert.equal(item.undo.available, false);
  assert.equal(store.items.size, 1, "transaction committed once");
  assert.equal(counters.saves, 1);
  const retry = await batch(srv, { action: "retryPrepare", requestId: prepared.requestId });
  assert.equal(retry.data.success, false);
  assert.equal(retry.data.approvalIssued, false);
  assert.equal(retry.data.error.code, "no_retryable_items");
  hooks.noCacheReturnNull = false;
  const replay = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(replay.data.success, false);
  assert.equal(replay.data.executed, false);
  const again = await batch(srv, { action: "prepare", format: "ris", text, selection: [1] });
  assert.equal(again.channel, "ok");
  assert.equal(again.data.success, false);
  assert.equal(again.data.approvalIssued, false);
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 1);
  zeroNetworkFile();
});

test("tampered independent read-back mismatch becomes uncertain, never verified", async () => {
  reset();
  const srv = newServer();
  const prepared = await prepareOk(srv, { format: "ris", text: risRecord("Tamper Readback Synthetic", "10.9000/tamper.one"), selection: [1] });
  hooks.tamperReadback = (work) => { work._fields.title = "Tampered Readback"; };
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.success, false);
  assert.equal(exec.data.status, "uncertain");
  assert.equal(exec.data.summary.verifiedCount, 0);
  assert.equal(exec.data.summary.uncertainCount, 1);
  assert.equal(exec.data.items[0].status, "uncertain");
  assert.equal(exec.data.items[0].retryable, false);
  assert.equal(store.items.size, 1);
  zeroNetworkFile();
});

test("status and controlled abort during a running batch stop later rows without undoing verified rows", async () => {
  reset();
  const srv = newServer();
  const text = risBatch([
    { title: "Abort Synthetic One", doi: "10.9000/abort.one" },
    { title: "Abort Synthetic Two", doi: "10.9000/abort.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2] });
  let releaseGate;
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  hooks.beforeSave = async (item) => {
    if (item._fields.title === "Abort Synthetic One") {
      enteredResolve();
      await gate;
    }
  };
  const execPromise = batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  await entered;
  const mid = await batch(srv, { action: "status", requestId: prepared.requestId });
  assert.equal(mid.channel, "ok");
  assert.equal(mid.data.success, true);
  assert.equal(mid.data.batch.status, "running");
  assert.equal(mid.data.batch.summary.verifiedCount + mid.data.batch.summary.unprocessedCount, 2);
  const abort = await batch(srv, { action: "abort", requestId: prepared.requestId });
  assert.equal(abort.channel, "ok");
  assert.equal(abort.data.success, true);
  assert.equal(abort.data.abortRequested, true);
  releaseGate();
  const exec = await execPromise;
  assert.equal(exec.data.status, "aborted");
  assert.equal(exec.data.summary.verifiedCount, 1);
  assert.equal(exec.data.summary.unprocessedCount, 1);
  assert.equal(exec.data.summary.failedCount, 0);
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 1);
  const item2 = exec.data.items.find((i) => i.sourceIndex === 2);
  assert.equal(item2.status, "unprocessed");
  assert.ok(item2.reasonCodes.includes("batch_aborted"));
  assert.equal([...store.items.values()][0].fields.title, "Abort Synthetic One");
  zeroNetworkFile();
});

test("abort before execute revokes the approval token and leaves all rows unprocessed zero-write", async () => {
  reset();
  const srv = newServer();
  const prepared = await prepareOk(srv, { format: "ris", text: risRecord("Abort Pre Synthetic", "10.9000/abortpre.one"), selection: [1] });
  const abort = await batch(srv, { action: "abort", requestId: prepared.requestId });
  assert.equal(abort.data.success, true);
  assert.equal(abort.data.status, "aborted");
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.success, false);
  assert.equal(exec.data.executed, false);
  assert.equal(store.items.size, 0);
  assert.equal(counters.saves, 0);
  const status = await batch(srv, { action: "status", requestId: prepared.requestId });
  assert.equal(status.data.batch.status, "aborted");
  assert.equal(status.data.batch.summary.unprocessedCount, 1);
  zeroNetworkFile();
});

test("per-item undo preview/execute moves only the selected created item to trash, retains collection and allows the other item to be undone independently", async () => {
  reset();
  makeCollection(1, "BATCHCOL");
  const srv = newServer();
  const text = risBatch([
    { title: "Undo Synthetic One", doi: "10.9000/undo.one" },
    { title: "Undo Synthetic Two", doi: "10.9000/undo.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2], collectionKeys: ["BATCHCOL"] });
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.summary.verifiedCount, 2);
  const one = exec.data.items.find((i) => i.sourceIndex === 1);
  const two = exec.data.items.find((i) => i.sourceIndex === 2);
  const p1 = await batch(srv, { action: "undoPreview", operationId: one.operationId });
  assert.equal(p1.channel, "ok", JSON.stringify(p1.error));
  assert.equal(p1.data.success, true, JSON.stringify(p1.data.error));
  assert.equal(p1.data.status, "undo_ready");
  assert.equal(typeof p1.data.undoToken, "string");
  const u1 = await batch(srv, { action: "undoExecute", undoToken: p1.data.undoToken });
  assert.equal(u1.channel, "ok");
  assert.equal(u1.data.success, true, JSON.stringify(u1.data.error));
  assert.equal(u1.data.status, "undone");
  assert.equal(u1.data.itemKey, one.itemKey);
  assert.equal(u1.data.itemDeleted, true);
  assert.equal(u1.data.itemStillExists, true);
  assert.equal(u1.data.collectionStillExists, true);
  assert.equal(counters.trashCalls, 1);
  assert.equal(counters.eraseCalls, 0);
  const rowOne = [...store.items.values()].find((r) => r.key === one.itemKey);
  const rowTwo = [...store.items.values()].find((r) => r.key === two.itemKey);
  assert.equal(rowOne.deleted, true);
  assert.equal(rowTwo.deleted, false);
  assert.equal(store.collections.has("1:BATCHCOL"), true);
  assert.deepEqual(rowOne.collections, [store.collections.get("1:BATCHCOL").id]);
  assert.deepEqual(rowTwo.collections, [store.collections.get("1:BATCHCOL").id]);
  const replayUndo = await batch(srv, { action: "undoExecute", undoToken: p1.data.undoToken });
  assert.equal(replayUndo.data.success, false);
  assert.ok(["undo_already_used", "undo_unavailable"].includes(replayUndo.data.error.code));
  const p1Again = await batch(srv, { action: "undoPreview", operationId: one.operationId });
  assert.equal(p1Again.data.success, false);
  const p2 = await batch(srv, { action: "undoPreview", operationId: two.operationId });
  assert.equal(p2.data.success, true, JSON.stringify(p2.data.error));
  const u2 = await batch(srv, { action: "undoExecute", undoToken: p2.data.undoToken });
  assert.equal(u2.data.success, true, JSON.stringify(u2.data.error));
  const rowTwoAfter = [...store.items.values()].find((r) => r.key === two.itemKey);
  assert.equal(rowTwoAfter.deleted, true);
  assert.equal(store.items.size, 2);
  assert.equal(store.collections.has("1:BATCHCOL"), true);
  assert.equal(counters.trashCalls, 2);
  assert.equal(counters.eraseCalls, 0);
  zeroNetworkFile();
});

test("undo conflicts: subsequent edit, edit between preview and execute, permission switch, expiry and unknown/skipped operation never trash", async () => {
  reset();
  const srv = newServer();
  const prepared = await prepareOk(srv, { format: "ris", text: risRecord("Undo Conflict Synthetic", "10.9000/undoconf.one"), selection: [1] });
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  const item = exec.data.items[0];
  externalEditRow(item.itemKey, (row) => {
    row.fields.title = "Updated After Creation";
    row.version = (row.version || 0) + 1;
    row.dateModified = nextDate();
  });
  const p1 = await batch(srv, { action: "undoPreview", operationId: item.operationId });
  assert.equal(p1.data.success, false);
  assert.equal(p1.data.error.code, "undo_conflict");
  assert.equal(counters.trashCalls, 0);
  assert.equal([...store.items.values()][0].deleted, false);

  reset();
  const srv2 = newServer();
  const prep2 = await prepareOk(srv2, { format: "ris", text: risRecord("Undo Preview Race Synthetic", "10.9000/undorace.one"), selection: [1] });
  const exec2 = await batch(srv2, { action: "execute", approvalToken: prep2.approvalToken });
  const item2 = exec2.data.items[0];
  const preview2 = await batch(srv2, { action: "undoPreview", operationId: item2.operationId });
  assert.equal(preview2.data.success, true);
  externalEditRow(item2.itemKey, (row) => {
    row.tags.push({ tag: "external-tag", type: 0 });
    row.version = (row.version || 0) + 1;
    row.dateModified = nextDate();
  });
  const undo2 = await batch(srv2, { action: "undoExecute", undoToken: preview2.data.undoToken });
  assert.equal(undo2.data.success, false);
  assert.equal(counters.trashCalls, 0);
  assert.equal([...store.items.values()][0].deleted, false);
  const previewAgain = await batch(srv2, { action: "undoPreview", operationId: item2.operationId });
  assert.equal(previewAgain.data.success, false);

  reset();
  const srv3 = newServer();
  const prep3 = await prepareOk(srv3, { format: "ris", text: risRecord("Undo Permission Synthetic", "10.9000/undoperm.one"), selection: [1] });
  const exec3 = await batch(srv3, { action: "execute", approvalToken: prep3.approvalToken });
  const item3 = exec3.data.items[0];
  libs[1].editable = false;
  const perm = await batch(srv3, { action: "undoPreview", operationId: item3.operationId });
  assert.equal(perm.data.success, false);
  assert.equal(perm.data.error.code, "permission_denied");
  libs[1].editable = true;
  clock += 31 * 60 * 1000;
  const exp = await batch(srv3, { action: "undoPreview", operationId: item3.operationId });
  assert.equal(exp.data.success, false);
  assert.equal(exp.data.error.code, "undo_expired");
  assert.equal(counters.trashCalls, 0);
  const unknown = await batch(srv3, { action: "undoPreview", operationId: "operation-does-not-exist" });
  assert.equal(unknown.data.success, false);
  assert.equal(unknown.data.error.code, "undo_unavailable");
  zeroNetworkFile();
});


test("after first verified item, own-batch candidate growth does not invalidate independents; true new duplicate or permission change blocks the next item", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const text = risBatch([
    { title: "Adjacent Synthetic One", doi: "10.9000/adj.one" },
    { title: "Adjacent Synthetic Two", doi: "10.9000/adj.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1, 2] });
  let injected = false;
  hooks.beforeSave = (item) => {
    if (!injected && item._fields.title === "Adjacent Synthetic One") {
      injected = true;
      createStoredItem({
        itemTypeID: 1,
        key: "EXTDUP01",
        fields: {
          title: "Adjacent Synthetic Two",
          DOI: "10.9000/adj.two",
          date: "2024",
          publicationTitle: "Journal of Synthetic Batch",
        },
        creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }],
      });
    }
  };
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.status, "partial");
  assert.equal(exec.data.summary.verifiedCount, 1);
  assert.equal(exec.data.summary.conflictCount, 1);
  const one = exec.data.items.find((i) => i.sourceIndex === 1);
  const two = exec.data.items.find((i) => i.sourceIndex === 2);
  assert.equal(one.status, "verified");
  assert.equal(two.status, "conflict");
  assert.equal(two.committed, false);
  assert.ok(two.reasonCodes.includes("duplicate_candidate_detected"));
  assert.equal(store.items.size, 2, "own item plus externally injected duplicate only");
  assert.equal(counters.saves, 1);

  reset();
  setPref(true);
  const srv2 = newServer();
  const text2 = risBatch([
    { title: "Perm Between One", doi: "10.9000/perm.one" },
    { title: "Perm Between Two", doi: "10.9000/perm.two" },
  ]);
  const prepared2 = await prepareOk(srv2, { format: "ris", text: text2, selection: [1, 2] });
  hooks.beforeSave = (item) => {
    if (item._fields.title === "Perm Between One") {
      libs[1].editable = false;
    }
  };
  const exec2 = await batch(srv2, { action: "execute", approvalToken: prepared2.approvalToken });
  assert.equal(exec2.data.status, "partial");
  assert.equal(exec2.data.summary.verifiedCount, 1);
  assert.equal(exec2.data.summary.conflictCount, 1);
  const p1 = exec2.data.items.find((i) => i.sourceIndex === 1);
  const p2 = exec2.data.items.find((i) => i.sourceIndex === 2);
  assert.equal(p1.status, "verified");
  assert.equal(p2.status, "conflict");
  assert.ok(p2.reasonCodes.some((c) => /permission|library/.test(c)));
  assert.equal(store.items.size, 1);
  assert.equal(counters.saves, 1);
  zeroNetworkFile();
});

test("undo rejects subsequent notes, attachments, tags, relations, collection edits and unsaved changes without trashing", async () => {
  const mutations = [
    ["note", (row) => { row.notes.push(9991); row.version += 1; row.dateModified = nextDate(); }],
    ["attachment", (row) => { row.attachments.push(9992); row.version += 1; row.dateModified = nextDate(); }],
    ["tag", (row) => { row.tags.push({ tag: "post-edit-tag", type: 0 }); row.version += 1; row.dateModified = nextDate(); }],
    ["relation", (row) => { row.relations = { "dc:replaces": ["http://zotero.org/users/local/synthetic/items/ABCD1234"] }; row.version += 1; row.dateModified = nextDate(); }],
    ["collection", (row) => { row.collections = []; row.version += 1; row.dateModified = nextDate(); }],
  ];
  for (const [label, mutate] of mutations) {
    reset();
    setPref(true);
    const srv = newServer();
    const prepared = await prepareOk(srv, { format: "ris", text: risRecord("Undo Variant " + label, "10.9000/undovar." + label), selection: [1] });
    const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
    const item = exec.data.items[0];
    externalEditRow(item.itemKey, mutate);
    const preview = await batch(srv, { action: "undoPreview", operationId: item.operationId });
    assert.equal(preview.data.success, false, label);
    assert.equal(preview.data.error.code, "undo_conflict", label);
    assert.equal(counters.trashCalls, 0, label);
    assert.equal([...store.items.values()][0].deleted, false, label);
  }
  reset();
  setPref(true);
  const srv2 = newServer();
  const prepared2 = await prepareOk(srv2, { format: "ris", text: risRecord("Undo Variant Unsaved", "10.9000/undovar.unsaved"), selection: [1] });
  const exec2 = await batch(srv2, { action: "execute", approvalToken: prepared2.approvalToken });
  const item2 = exec2.data.items[0];
  const row = [...store.items.values()][0];
  const shared = cache.get(row.id);
  shared._fields.title = "Unsaved Divergence";
  shared._dirty = true;
  const previewUnsaved = await batch(srv2, { action: "undoPreview", operationId: item2.operationId });
  assert.equal(previewUnsaved.data.success, false);
  assert.equal(previewUnsaved.data.error.code, "undo_conflict");
  assert.equal(counters.trashCalls, 0);
  zeroNetworkFile();
});

test("status/execute/error responses are sanitized and do not persist plaintext tokens or raw batch input", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const sentinel = "SENTINEL_M04D_BATCH_9f4c";
  const text = risBatch([
    { title: "Sanitized Synthetic One " + sentinel, doi: "10.9000/san.one" },
    { title: "Sanitized Synthetic Two", doi: "10.9000/san.two" },
  ]);
  const prepared = await prepareOk(srv, { format: "ris", text, selection: [1] });
  const statusPrepared = await batch(srv, { action: "status", requestId: prepared.requestId });
  assert.equal(statusPrepared.data.success, true);
  assert.equal(JSON.stringify(statusPrepared.data).includes("approvalToken"), false);
  assert.equal(JSON.stringify(statusPrepared.data).includes(sentinel), false);
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.success, true);
  const execText = JSON.stringify(exec.data);
  assert.equal(execText.includes(sentinel), false);
  assert.equal(execText.includes("Sanitized Synthetic One"), false);
  const statusDone = await batch(srv, { action: "status", requestId: prepared.requestId });
  assert.equal(JSON.stringify(statusDone.data).includes(sentinel), false);
  assert.equal(JSON.stringify(statusDone.data).includes("approvalToken"), false);
  assert.equal(JSON.stringify(statusDone.data).includes("undoToken"), false);
  const badText = "TY  - JOUR\nTI  - " + sentinel + "\nAU  - Doe, Jane\nPY  - 2024\nDO  - bad-" + sentinel + "\nER  - ";
  const bad = await batch(srv, { action: "prepare", format: "ris", text: badText, selection: [1] });
  assert.equal(bad.channel, "ok");
  assert.equal(bad.data.success, false);
  assert.equal(logs.join("\n").includes(sentinel), false);
  const unknown = await batch(srv, { action: "status", requestId: "request-unknown", extra: sentinel });
  assert.equal(unknown.channel, "ok");
  assert.equal(unknown.data.success, false);
  assert.equal(JSON.stringify(unknown.data).includes(sentinel), false);
  assert.equal(logs.join("\n").includes(sentinel), false);
  zeroNetworkFile();
});


test("ordered person and organization creators, editor role and keyword tags persist exactly through the batch entry", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const csl = JSON.stringify({
    type: "article-journal",
    title: "Creators And Tags Synthetic",
    DOI: "10.9000/creators.tags",
    issued: { "date-parts": [[2024]] },
    "container-title": "Journal of Synthetic Batch",
    author: [
      { family: "Lovelace", given: "Ada" },
      { literal: "Synthetic Institute" },
    ],
    editor: [{ family: "Hopper", given: "Grace" }],
    keyword: "tag-one; tag-two",
  });
  const prepared = await prepareOk(srv, { format: "csl-json", text: csl, selection: [1] });
  const rec = recordsByIndex(prepared).get(1);
  assert.equal(rec.outcome, "eligible");
  assert.deepEqual(
    rec.normalized.creators.map((c) => [c.creatorType, c.kind, c.firstName || "", c.lastName || "", c.name || ""]),
    [
      ["author", "person", "Ada", "Lovelace", ""],
      ["author", "organization", "", "", "Synthetic Institute"],
      ["editor", "person", "Grace", "Hopper", ""],
    ],
  );
  assert.deepEqual(rec.normalized.tags, ["tag-one", "tag-two"]);
  const exec = await batch(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(exec.data.success, true, JSON.stringify(exec.data.error));
  const row = [...store.items.values()][0];
  assert.equal(row.fields.title, "Creators And Tags Synthetic");
  assert.equal(row.creators.length, 3);
  assert.deepEqual(
    row.creators.map((c) => [c.creatorTypeID, c.fieldMode, c.firstName, c.lastName]),
    [
      [1, 0, "Ada", "Lovelace"],
      [1, 1, "", "Synthetic Institute"],
      [2, 0, "Grace", "Hopper"],
    ],
  );
  assert.deepEqual(row.tags, [{ tag: "tag-one", type: 0 }, { tag: "tag-two", type: 0 }]);
  assert.equal(exec.data.items[0].readBackVerified, true);
  assert.equal(counters.transactions, 1);
  assert.equal(counters.saves, 1);
  zeroNetworkFile();
});


test("retry recheck excludes own-batch items only while their verified snapshot is unchanged; external edits duplicate/weak/trash block zero-write", async () => {
  for (const timing of ["beforePrepare", "beforeExecute"]) {
    for (const kind of ["control", "doi", "weak", "trashDoi"]) {
      reset();
      const srv = newServer();
      const a = { title: "Retry Anchor Alpha", doi: "10.9000/retry.anchor" };
      const b = { title: "Retry Anchor Beta", doi: "10.9000/retry.other" };
      const p = await prepareOk(srv, { format: "ris", text: risBatch([a, b]), selection: [1, 2] });
      hooks.saveThrows = (item) => item._fields.title === a.title;
      const x = (await batch(srv, { action: "execute", approvalToken: p.approvalToken })).data;
      hooks.saveThrows = null;
      const success = x.items.find((i) => i.sourceIndex === 2);
      const failed = x.items.find((i) => i.sourceIndex === 1);
      assert.equal(success.status, "verified", timing + "/" + kind);
      assert.equal(failed.status, "failed");
      assert.equal(failed.retryable, true);
      assert.equal(store.items.size, 1);
      const mutate = () => {
        if (kind === "control") return;
        externalEditRow(success.itemKey, (row) => {
          if (kind === "weak") {
            row.fields.title = a.title;
            row.fields.DOI = "";
          } else {
            row.fields.DOI = a.doi;
          }
          if (kind === "trashDoi") row.deleted = true;
        });
      };
      const savesBefore = counters.saves;
      if (timing === "beforePrepare") mutate();
      const retry = (await batch(srv, { action: "retryPrepare", requestId: p.requestId })).data;
      if (timing === "beforeExecute") {
        assert.equal(retry.success, true, timing + "/" + kind + " " + JSON.stringify(retry.error));
        assert.equal(retry.approvalIssued, true, timing + "/" + kind);
        mutate();
      }
      const before = clone([...store.items.values()][0]);
      const out = retry.approvalIssued
        ? (await batch(srv, { action: "execute", approvalToken: retry.approvalToken })).data
        : null;
      const afterRow = [...store.items.values()].find((i) => i.key === success.itemKey);
      assert.deepEqual(afterRow, before, timing + "/" + kind + " existing row untouched");
      const added = counters.saves - savesBefore;
      const label = timing + "/" + kind;
      if (kind === "control") {
        assert.equal(out && out.success, true, label);
        assert.equal(store.items.size, 2, label);
        assert.equal(added, 1, label);
      } else {
        if (timing === "beforePrepare") {
          assert.equal(retry.approvalIssued, false, label);
        }
        assert.equal(store.items.size, 1, label);
        assert.equal(added, 0, label);
        if (timing === "beforeExecute") {
          assert.equal(out.success, false, label);
          assert.equal(out.items[0].status, "conflict", label);
          assert.equal(out.items[0].committed, false, label);
        }
      }
      const status = await batch(srv, { action: "status", requestId: p.requestId });
      assert.equal(status.data.success, true, label);
      assert.equal(status.data.batch.summary.countsConserved, true, label);
      zeroNetworkFile();
    }
  }
});

test("mixed retryable rows are judged independently and an initial execution edit between items blocks the next independent row", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const rows = [
    { title: "Mixed Retry One", doi: "10.9000/mixedretry.one" },
    { title: "Mixed Retry Two", doi: "10.9000/mixedretry.two" },
    { title: "Mixed Retry Three", doi: "10.9000/mixedretry.three" },
  ];
  const p = await prepareOk(srv, { format: "ris", text: risBatch(rows), selection: [1, 2, 3] });
  hooks.saveThrows = (item) => item._fields.title === rows[0].title || item._fields.title === rows[2].title;
  const first = (await batch(srv, { action: "execute", approvalToken: p.approvalToken })).data;
  hooks.saveThrows = null;
  assert.equal(first.summary.verifiedCount, 1);
  assert.equal(first.summary.failedCount, 2);
  const okRow = first.items.find((i) => i.sourceIndex === 2);
  assert.equal(okRow.status, "verified");
  externalEditRow(okRow.itemKey, (row) => { row.fields.DOI = rows[0].doi; });
  const retry = (await batch(srv, { action: "retryPrepare", requestId: p.requestId })).data;
  assert.equal(retry.success, true, JSON.stringify(retry.error));
  assert.equal(retry.approvalIssued, true);
  assert.deepEqual(retry.retrySourceIndexes, [3]);
  assert.ok(retry.records.some((r) => r.sourceIndex === 1 && r.outcome === "skipped" && r.reasonCodes.includes("duplicate_candidate_detected")));
  const exec = (await batch(srv, { action: "execute", approvalToken: retry.approvalToken })).data;
  assert.equal(exec.status, "partial");
  assert.equal(exec.success, false);
  assert.equal(exec.summary.verifiedCount, 2);
  assert.equal(exec.summary.conflictCount, 1);
  assert.equal(store.items.size, 2);
  assert.equal([...store.items.values()].some((r) => r.fields.title === rows[0].title), false);
  zeroNetworkFile();

  reset();
  setPref(true);
  const srv2 = newServer();
  const between = [
    { title: "Between Edit One", doi: "10.9000/between.one" },
    { title: "Between Edit Two", doi: "10.9000/between.two" },
  ];
  const p2 = await prepareOk(srv2, { format: "ris", text: risBatch(between), selection: [1, 2] });
  let searchCalls = 0;
  hooks.onSearch = () => {
    searchCalls += 1;
    if (searchCalls === 2) {
      const created = [...store.items.values()].find((r) => r.fields.title === between[0].title);
      if (created) {
        externalEditRow(created.key, (row) => {
          row.fields.DOI = between[1].doi;
          row.version += 1;
          row.dateModified = nextDate();
        });
      }
    }
  };
  const exec2 = (await batch(srv2, { action: "execute", approvalToken: p2.approvalToken })).data;
  hooks.onSearch = null;
  assert.equal(exec2.status, "partial");
  assert.equal(exec2.summary.verifiedCount, 1);
  assert.equal(exec2.summary.conflictCount, 1);
  assert.equal(exec2.items.find((i) => i.sourceIndex === 2).status, "conflict");
  assert.equal(store.items.size, 1, "second item blocked by edited first item");
  assert.equal(counters.saves, 1);
  zeroNetworkFile();
});

test("unverifiable own-batch snapshot verification safely refuses retry and blocks execution without writes", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const a = { title: "Unverifiable Alpha", doi: "10.9000/unver.one" };
  const b = { title: "Unverifiable Beta", doi: "10.9000/unver.two" };
  const p = await prepareOk(srv, { format: "ris", text: risBatch([a, b]), selection: [1, 2] });
  hooks.saveThrows = (item) => item._fields.title === a.title;
  const x = (await batch(srv, { action: "execute", approvalToken: p.approvalToken })).data;
  hooks.saveThrows = null;
  assert.equal(x.summary.failedCount, 1);
  const savesAfterInitial = counters.saves;
  hooks.keyLookupThrows = true;
  const denied = (await batch(srv, { action: "retryPrepare", requestId: p.requestId })).data;
  hooks.keyLookupThrows = false;
  assert.equal(denied.success, false);
  assert.equal(denied.approvalIssued, false);
  assert.ok(denied.error && /unverif/.test(String(denied.error.code)));
  assert.equal(counters.saves, savesAfterInitial);
  const retry = (await batch(srv, { action: "retryPrepare", requestId: p.requestId })).data;
  assert.equal(retry.success, true, JSON.stringify(retry.error));
  assert.equal(retry.approvalIssued, true);
  hooks.keyLookupThrows = false;
  // Simulate unverifiable snapshot read only during execute verification.
  const originalGet = Zotero.Items.getByLibraryAndKeyAsync;
  let calls = 0;
  Zotero.Items.getByLibraryAndKeyAsync = async (...args) => {
    calls += 1;
    if (calls === 1) throw new Error("SYNTHETIC_LOOKUP_FAILURE");
    return await originalGet(...args);
  };
  const out = (await batch(srv, { action: "execute", approvalToken: retry.approvalToken })).data;
  Zotero.Items.getByLibraryAndKeyAsync = originalGet;
  assert.equal(out.success, false);
  assert.equal(out.items[0].status, "conflict");
  assert.equal(out.items[0].committed, false);
  assert.equal(counters.saves, savesAfterInitial);
  assert.equal(store.items.size, 1);
  zeroNetworkFile();
});

test("concurrent retryPrepare is atomic: at most one issued approval, the issued token executes, busy responses release state", async () => {
  for (const mode of ["sequential", "concurrent"]) {
    reset();
    const srv = newServer();
    const p = await prepareOk(srv, { format: "ris", text: risBatch([
      { title: "Approve First", doi: "10.9000/appr.one" },
      { title: "Approve Second", doi: "10.9000/appr.two" },
    ]), selection: [1, 2] });
    hooks.saveThrows = (item) => item._fields.title === "Approve First";
    const x = (await batch(srv, { action: "execute", approvalToken: p.approvalToken })).data;
    hooks.saveThrows = null;
    assert.equal(x.summary.failedCount, 1);
    assert.equal(store.items.size, 1);
    const ask = () => batch(srv, { action: "retryPrepare", requestId: p.requestId });
    const responses = mode === "sequential" ? [await ask(), await ask()] : await Promise.all([ask(), ask()]);
    const issued = responses.filter((r) => r.data && r.data.approvalIssued === true);
    const refused = responses.filter((r) => r.data && r.data.approvalIssued === false);
    assert.equal(issued.length, 1, mode + " " + JSON.stringify(responses.map((r) => r.data && r.data.error)));
    assert.equal(refused.length, 1, mode);
    assert.ok(["approval_already_active", "retry_in_progress", "batch_busy"].includes(refused[0].data.error.code), mode);
    const beforeSaves = counters.saves;
    const out = (await batch(srv, { action: "execute", approvalToken: issued[0].data.approvalToken })).data;
    assert.equal(out.success, true, mode + " " + JSON.stringify(out.error));
    assert.equal(out.summary.verifiedCount, 2, mode);
    assert.equal(store.items.size, 2, mode);
    assert.equal(counters.saves - beforeSaves, 1, mode);
    zeroNetworkFile();
  }
});

test("retry approval can be re-issued after expiry, abort cancels it, and an exception during preparation releases the reservation", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const p = await prepareOk(srv, { format: "ris", text: risBatch([
    { title: "Expiry Retry One", doi: "10.9000/expretry.one" },
    { title: "Expiry Retry Two", doi: "10.9000/expretry.two" },
  ]), selection: [1, 2] });
  hooks.saveThrows = (item) => item._fields.title === "Expiry Retry One";
  const x = (await batch(srv, { action: "execute", approvalToken: p.approvalToken })).data;
  hooks.saveThrows = null;
  assert.equal(x.summary.failedCount, 1);
  const first = (await batch(srv, { action: "retryPrepare", requestId: p.requestId })).data;
  assert.equal(first.approvalIssued, true);
  clock += 11 * 60 * 1000;
  const second = (await batch(srv, { action: "retryPrepare", requestId: p.requestId })).data;
  assert.equal(second.approvalIssued, true, JSON.stringify(second.error));
  assert.notEqual(second.approvalToken, first.approvalToken);
  const out = (await batch(srv, { action: "execute", approvalToken: second.approvalToken })).data;
  assert.equal(out.success, true, JSON.stringify(out.error));
  assert.equal(store.items.size, 2);

  reset();
  setPref(true);
  const srv2 = newServer();
  const p2 = await prepareOk(srv2, { format: "ris", text: risBatch([
    { title: "Abort Retry One", doi: "10.9000/abretry.one" },
    { title: "Abort Retry Two", doi: "10.9000/abretry.two" },
  ]), selection: [1, 2] });
  hooks.saveThrows = (item) => item._fields.title === "Abort Retry One";
  await batch(srv2, { action: "execute", approvalToken: p2.approvalToken });
  hooks.saveThrows = null;
  let releaseSearch;
  let enteredSearch;
  const entered = new Promise((resolve) => { enteredSearch = resolve; });
  const gate = new Promise((resolve) => { releaseSearch = resolve; });
  hooks.onSearch = async () => {
    enteredSearch();
    await gate;
  };
  const pending = batch(srv2, { action: "retryPrepare", requestId: p2.requestId });
  await entered;
  const abort = await batch(srv2, { action: "abort", requestId: p2.requestId });
  releaseSearch();
  const cancelled = await pending;
  hooks.onSearch = null;
  assert.equal(abort.data.success, true);
  assert.equal(cancelled.data.success, false);
  assert.equal(cancelled.data.approvalIssued, false);
  assert.equal(store.items.size, 1);
  const again = await batch(srv2, { action: "retryPrepare", requestId: p2.requestId });
  assert.equal(again.data.success, true, JSON.stringify(again.data.error));
  assert.equal(again.data.approvalIssued, true);
  const abortAfter = await batch(srv2, { action: "abort", requestId: p2.requestId });
  assert.equal(abortAfter.data.success, true);
  const execAborted = await batch(srv2, { action: "execute", approvalToken: again.data.approvalToken });
  assert.equal(execAborted.data.success, false);
  assert.equal(store.items.size, 1);

  reset();
  setPref(true);
  let tokenCalls = 0;
  const srv3 = newServer({
    bibliographyImport: {
      now: () => clock,
      token: () => {
        tokenCalls += 1;
        if (tokenCalls === 4) throw new Error("SYNTHETIC_TOKEN_FAILURE");
        return nextToken();
      },
    },
  });
  const p3 = await prepareOk(srv3, { format: "ris", text: risBatch([
    { title: "Throw Retry One", doi: "10.9000/throwretry.one" },
    { title: "Throw Retry Two", doi: "10.9000/throwretry.two" },
  ]), selection: [1, 2] });
  hooks.saveThrows = (item) => item._fields.title === "Throw Retry One";
  await batch(srv3, { action: "execute", approvalToken: p3.approvalToken });
  hooks.saveThrows = null;
  const failedToken = await batch(srv3, { action: "retryPrepare", requestId: p3.requestId });
  assert.equal(failedToken.data.success, false);
  const recovered = await batch(srv3, { action: "retryPrepare", requestId: p3.requestId });
  assert.equal(recovered.data.success, true, JSON.stringify(recovered.data.error));
  assert.equal(recovered.data.approvalIssued, true);
  const finalExec = await batch(srv3, { action: "execute", approvalToken: recovered.data.approvalToken });
  assert.equal(finalExec.data.success, true);
  assert.equal(store.items.size, 2);
  zeroNetworkFile();
});
