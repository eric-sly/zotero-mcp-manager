// M04b synthetic tests for protected single-item manual creation, collection
// assignment, duplicate-submission protection and same-session recoverable
// undo. All Zotero objects are in-memory fakes; no real library, database,
// network or file is touched. Run: node --test scripts/test-manual-create.mjs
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
  2: [1, 5, 7, 10, 11, 12, 16, 28, 29],
  7: [1],
  8: [],
  9: [],
  41: [21, 22, 5],
  42: [23, 24],
};
const BASE_OF_TYPE_FIELD = { 21: 1, 22: 11, 23: 1, 24: 11 };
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

async function prepareOk(server, record = baseRecord()) {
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

test("setup sanity", () => {
  reset();
  assert.ok(StreamableMCPServer);
});

test("discovery: manualCreate is documented on write_item, write gate hides write_item, preview_import stays pure read-only", async () => {
  reset();
  let srv = newServer();
  let list = await rpc(srv, "tools/list");
  let names = list.result.tools.map((t) => t.name);
  assert.equal(names.includes("write_item"), false);
  assert.equal(names.length, 30, "30 read tools while disabled");
  assert.ok(names.includes("library_cite"));
  assert.equal(names.includes("preview_bibliography_import"), true);
  assert.equal(names.includes("preview_identifiers"), true);
  const previewTool = list.result.tools.find((t) => t.name === "preview_import");
  assert.ok(previewTool);
  assert.deepEqual(
    Object.keys(previewTool.inputSchema.properties).sort(),
    ["collectionKeys", "creators", "fields", "itemType", "libraryID", "tags"],
  );
  assert.equal(previewTool.inputSchema.additionalProperties, false);
  // preview_import rejects approval/execution parameters and never issues tokens
  const pr = await callTool(srv, "preview_import", {
    itemType: "journalArticle",
    fields: { title: "Pure Preview" },
    issueApproval: true,
  });
  assert.equal(pr.channel, "rpc");
  assert.equal(Boolean(pr.data?.approvalToken), false);

  setPref(true);
  list = await rpc(srv, "tools/list");
  names = list.result.tools.map((t) => t.name);
  assert.equal(names.length, 51);
  assert.ok(names.includes("review_coverage"));
  assert.ok(names.includes("record_paper_decisions"));
  assert.ok(names.includes("write_item"));
  assert.ok(names.includes("library_cite"));
  assert.ok(names.includes("preview_identifiers"));
  assert.ok(names.includes("write_library_tag"));
  assert.ok(names.includes("note_write"));
  assert.ok(names.includes("note_write_batch"));
  assert.ok(names.includes("annotate_pdf"));
  assert.ok(names.includes("reader_open"));
  assert.ok(names.includes("library_delete"));
  const writeItem = list.result.tools.find((t) => t.name === "write_item");
  assert.ok(writeItem.inputSchema.properties.manualCreate);
  assert.deepEqual(
    writeItem.inputSchema.properties.manualCreate.properties.action.enum,
    ["prepare", "execute", "undoPreview", "undoExecute"],
  );
  assert.equal(
    writeItem.inputSchema.properties.manualCreate.additionalProperties,
    false,
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(writeItem.inputSchema, "required"),
    false,
    "write_item has no global required: legacy action is required only in the legacy branch",
  );
  assert.ok(writeItem.inputSchema.properties.bibliographyImport);
  assert.equal(
    writeItem.inputSchema.properties.bibliographyImport.additionalProperties,
    false,
  );
  assert.ok(
    Array.isArray(writeItem.inputSchema.oneOf) &&
      writeItem.inputSchema.oneOf.length === 4,
    "legacy, manualCreate, bibliographyImport and attachmentOps branches are mutually exclusive",
  );
  const writeItemBranches = writeItem.inputSchema.oneOf;
  assert.equal(
    Array.isArray(writeItemBranches[0].not?.anyOf) &&
      writeItemBranches[0].not.anyOf.length === 3 &&
      ["manualCreate", "bibliographyImport", "attachmentOps"].every((key) =>
        writeItemBranches[0].not.anyOf.some((rule) => rule.required?.includes(key)),
      ),
    true,
    "legacy action branch forbids every protected branch",
  );
  assert.equal(
    writeItemBranches[1].additionalProperties === false &&
      JSON.stringify(writeItemBranches[1].required) === JSON.stringify(["manualCreate"]) &&
      JSON.stringify(Object.keys(writeItemBranches[1].properties)) === JSON.stringify(["manualCreate"]),
    true,
    "manualCreate-only branch accepts exactly manualCreate",
  );
  assert.equal(
    writeItemBranches[2].additionalProperties === false &&
      JSON.stringify(writeItemBranches[2].required) === JSON.stringify(["bibliographyImport"]) &&
      JSON.stringify(Object.keys(writeItemBranches[2].properties)) === JSON.stringify(["bibliographyImport"]),
    true,
    "bibliographyImport-only branch accepts exactly bibliographyImport",
  );
  assert.equal(
    writeItemBranches[3].additionalProperties === false &&
      JSON.stringify(writeItemBranches[3].required) === JSON.stringify(["attachmentOps"]) &&
      JSON.stringify(Object.keys(writeItemBranches[3].properties)) === JSON.stringify(["attachmentOps"]) &&
      ["manualCreate", "bibliographyImport", "action"].every((key) =>
        writeItemBranches[3].not?.anyOf?.some((rule) => rule.required?.includes(key)),
      ),
    true,
    "attachmentOps-only branch accepts exactly attachmentOps and never mixes other branches",
  );
  assert.deepEqual(
    writeItem.inputSchema.properties.action.enum,
    ["create", "reparent", "import"],
    "legacy action enum preserved",
  );
  const validateWriteItem = new Ajv({ allErrors: true, logger: false }).compile(
    writeItem.inputSchema,
  );
  assert.equal(
    validateWriteItem({
      manualCreate: { action: "execute", approvalToken: "x".repeat(20) },
      bibliographyImport: { action: "status", requestId: "req" },
    }),
    false,
    "manualCreate and bibliographyImport can never be combined",
  );
  assert.equal(
    validateWriteItem({ action: "create", itemType: "book", fields: { title: "Synthetic" } }),
    true,
    "legacy create remains valid without manualCreate",
  );
  assert.equal(
    validateWriteItem({ itemType: "book" }),
    false,
    "legacy branch still requires action",
  );
  assert.equal(validateWriteItem({}), false, "neither legacy action nor manualCreate");
  assert.equal(
    validateWriteItem({ manualCreate: { action: "prepare", record: baseRecord() } }),
    true,
    "protected prepare is valid without legacy action",
  );
  assert.equal(
    validateWriteItem({
      manualCreate: { action: "prepare", record: baseRecord() },
      action: "create",
    }),
    false,
    "legacy action and manualCreate cannot be mixed",
  );
  // preview_import remains read-only even with writes enabled
  const preview = await callTool(srv, "preview_import", baseRecord());
  assert.equal(preview.channel, "ok");
  assert.equal(preview.data.readOnly, true);
  assert.equal(preview.data.executed, false);
  assert.equal(preview.data.approvalToken, undefined);
  assert.equal(preview.data.approvalIssued, undefined);
  assert.equal(counters.transactions, 0);
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  zeroNetworkFile();
});

test("write gate disabled rejects protected write before any lookup or validation", async () => {
  reset();
  const srv = newServer();
  setPref(false);
  const cases = [
    { manualCreate: { action: "prepare", record: baseRecord() } },
    { manualCreate: { action: "execute", approvalToken: "x".repeat(20) } },
    { manualCreate: { action: "undoPreview", operationId: "x".repeat(20) } },
    { manualCreate: { action: "undoExecute", undoToken: "x".repeat(20) } },
    { manualCreate: { action: "prepare", record: { itemType: "journalArticle", fields: {} } }, action: "create" },
  ];
  for (const args of cases) {
    const res = await callTool(srv, "write_item", args);
    assert.equal(res.channel, "rpc");
    assert.equal(res.error.code, -32603);
    assert.match(res.error.message, /write operations are currently disabled/i);
  }
  assert.equal(counters.libraryLookups, 0);
  assert.equal(counters.collectionLookups, 0);
  assert.equal(counters.itemLoads, 0);
  assert.equal(counters.keyLookups, 0);
  assert.equal(counters.searchCalls, 0);
  assert.equal(counters.transactions, 0);
  assert.equal(counters.itemConstruct, 0);
  zeroNetworkFile();
});

test("envelope rejects unknown keys, misspellings, legacy mixing, cross-action params and forged shapes before lookup", async () => {
  reset();
  setPref(true);
  makeCollection(1, "COLAAAA1");
  const srv = newServer();
  const badTop = [
    { manualCreate: { action: "prepare", record: baseRecord() }, action: "create" },
    { manualCreate: { action: "prepare", record: baseRecord() }, itemType: "journalArticle", fields: { title: "x" } },
    { manualCreate: { action: "prepare", record: baseRecord() }, libraryID: 1 },
    { manualCreate: { action: "prepare", record: baseRecord() }, libraryRef: "user" },
    { manualCreate: { action: "prepare", record: baseRecord() }, tags: ["x"] },
    { manualCreate: { action: "prepare", record: baseRecord() }, creators: [] },
    { manualCreate: { action: "prepare", record: baseRecord() }, attachmentKeys: [] },
    { manualCreate: { action: "prepare", record: baseRecord() }, filePath: "x" },
  ];
  for (const args of badTop) {
    const res = await callTool(srv, "write_item", args);
    assert.equal(res.channel, "ok");
    assert.equal(res.data.success, false);
    assert.equal(res.data.status, "rejected");
    assert.equal(res.data.approvalIssued, false);
    assert.ok(res.data.error);
  }
  const badInner = [
    null,
    [],
    "x",
    {},
    { action: "create", record: baseRecord() },
    { action: "Prepare", record: baseRecord() },
    { action: "prepare" },
    { action: "prepare", record: baseRecord(), approvalToken: "x".repeat(20) },
    { action: "prepare", record: baseRecord(), undoToken: "x".repeat(20) },
    { action: "prepare", record: baseRecord(), operationId: "x".repeat(20) },
    { action: "prepare", record: { ...baseRecord(), unknown: 1 } },
    { action: "prepare", record: { ...baseRecord(), itemTpye: "book" } },
    { action: "prepare", record: { ...baseRecord(), libraryID: "1" } },
    { action: "prepare", record: { ...baseRecord(), fields: [] } },
    { action: "prepare", record: { ...baseRecord(), tags: "x" } },
    { action: "prepare", record: { ...baseRecord(), collectionKeys: "COLAAAA1" } },
    { action: "prepare", record: [] },
    { action: "execute" },
    { action: "execute", approvalToken: "" },
    { action: "execute", approvalToken: 123 },
    { action: "execute", approvalToken: "has space token" },
    { action: "execute", approvalToken: "x".repeat(20), record: baseRecord() },
    { action: "execute", approvalToken: "x".repeat(20), undoToken: "y".repeat(20) },
    { action: "undoPreview" },
    { action: "undoPreview", operationId: "x".repeat(20), approvalToken: "y".repeat(20) },
    { action: "undoPreview", operationId: 7 },
    { action: "undoExecute" },
    { action: "undoExecute", undoToken: "" },
    { action: "undoExecute", undoToken: "x".repeat(20), operationId: "y".repeat(20) },
  ];
  for (const inner of badInner) {
    const res = await manual(srv, inner);
    assert.equal(res.channel, "ok", "inner " + JSON.stringify(inner));
    assert.equal(res.data.success, false, "inner success " + JSON.stringify(inner));
    assert.equal(res.data.status, "rejected");
    assert.equal(res.data.executed, false);
    assert.equal(res.data.approvalIssued, false);
    assert.ok(res.data.error.code);
  }
  assert.equal(counters.libraryLookups, 0);
  assert.equal(counters.collectionLookups, 0);
  assert.equal(counters.itemLoads, 0);
  assert.equal(counters.keyLookups, 0);
  assert.equal(counters.searchCalls, 0);
  assert.equal(counters.transactions, 0);
  assert.equal(counters.itemConstruct, 0);
  zeroNetworkFile();
});

test("prepare with no collection shows target, normalized content, differences, dedupe and risk without any write", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const r = await manual(srv, { action: "prepare", record: baseRecord() });
  assert.equal(r.channel, "ok");
  const d = r.data;
  assert.equal(d.success, true);
  assert.equal(d.action, "manual_create_prepare");
  assert.equal(d.status, "approval_issued");
  assert.equal(d.executed, false);
  assert.equal(d.created, false);
  assert.equal(d.requiresConfirmation, true);
  assert.equal(d.sessionBound, true);
  assert.equal(d.approvalIssued, true);
  assert.equal(d.target.libraryID, 1);
  assert.equal(d.target.deleted, false);
  assert.equal(d.target.permissions.editable, true);
  assert.equal(d.target.hasTrash, true);
  assert.deepEqual(d.collections, []);
  assert.equal(d.record.itemType, "journalArticle");
  assert.equal(d.record.fields.DOI, "10.9000/manual.abc");
  assert.equal(d.record.fields.title, "Synthetic Manual Creation Record");
  assert.equal(d.record.fields.volume, "7");
  assert.deepEqual(
    d.record.creators.map((c) => [c.creatorType, c.kind, c.firstName || c.name, c.lastName || ""]),
    [
      ["author", "person", "Ada", "Lovelace"],
      ["author", "organization", "Synthetic Institute", ""],
      ["editor", "person", "Grace", "Hopper"],
    ],
  );
  assert.deepEqual(d.record.tags, ["manual-synthetic", "second-tag"]);
  assert.ok(d.record.differences.some((x) => x.path === "fields.DOI" && x.change === "prefix_removed"));
  assert.ok(d.record.differences.some((x) => x.path === "fields.DOI" && x.change === "query_or_fragment_removed"));
  assert.ok(d.record.differences.some((x) => x.path === "tags" && x.change === "duplicate_removed"));
  assert.equal(d.dedupe.status, "complete");
  assert.equal(d.dedupe.risk.level, "none");
  assert.equal(d.risk.approvalEligible, true);
  assert.deepEqual(d.blockers, []);
  assert.ok(d.expiresAt);
  assert.ok(d.payloadDigest && d.bindingDigest && d.dedupeBindingDigest);
  // no write side effects during prepare
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  assert.equal(counters.trashCalls, 0);
  zeroNetworkFile();
});

test("execute creates one item in one transaction, exact fields/creators/tags/collections and independent persisted read-back", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const { prepared, executed } = await createOk(srv, baseRecord());
  assert.equal(executed.success, true);
  assert.equal(executed.action, "manual_create_execute");
  assert.equal(executed.status, "created");
  assert.equal(executed.executed, true);
  assert.equal(executed.created, true);
  assert.equal(executed.approvalConsumed, true);
  assert.equal(executed.libraryID, 1);
  assert.equal(executed.itemType, "journalArticle");
  assert.equal(executed.itemTypeID, 1);
  assert.match(executed.itemKey, /^N\d{7}$/);
  assert.ok(executed.itemID >= 100);
  assert.equal(executed.independentReadBack, true);
  assert.equal(executed.readBackVerified, true);
  assert.equal(executed.persisted.deleted, false);
  assert.equal(executed.persisted.version, 0, "new local item version 0 is accepted");
  assert.equal(executed.persisted.nonEmptyFields, 5);
  assert.equal(executed.persisted.creatorsCount, 3);
  assert.equal(executed.persisted.tagsCount, 2);
  assert.equal(executed.persisted.collectionsCount, 0);
  assert.equal(executed.persisted.notesCount, 0);
  assert.equal(executed.persisted.attachmentsCount, 0);
  assert.equal(executed.persisted.relationsCount, 0);
  assert.equal(executed.operation.status, "created");
  assert.equal(executed.undo.available, true);
  assert.equal(executed.undo.requiresPreview, true);
  assert.ok(executed.operationId);
  assert.equal(executed.operationId === prepared.approvalToken, false);
  // counters: exactly one native construction/save/transaction and at least one noCache readback
  assert.equal(counters.transactions, 1);
  assert.equal(counters.itemConstruct, 1);
  assert.equal(counters.saves, 1);
  assert.equal(counters.rowsCreated, 1);
  assert.equal(counters.txRollbacks, 0);
  assert.equal(counters.noCacheReads, 1);
  assert.equal(counters.trashCalls, 0);
  assert.equal(counters.eraseCalls, 0);
  // persisted store row was read back independently
  const stored = [...store.items.values()];
  assert.equal(stored.length, 1);
  const row = stored[0];
  assert.equal(row.id, executed.itemID);
  assert.equal(row.key, executed.itemKey);
  assert.equal(row.libraryID, 1);
  assert.equal(row.itemTypeID, 1);
  assert.equal(row.deleted, false);
  assert.equal(row.fields.title, "Synthetic Manual Creation Record");
  assert.equal(row.fields.DOI, "10.9000/manual.abc");
  assert.equal(row.fields.date, "2024-02-29");
  assert.equal(row.fields.publicationTitle, "Journal of Synthetic Workflows");
  assert.equal(row.fields.volume, "7");
  assert.deepEqual(row.creators, [
    { creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 },
    { creatorTypeID: 1, firstName: "", lastName: "Synthetic Institute", fieldMode: 1 },
    { creatorTypeID: 2, firstName: "Grace", lastName: "Hopper", fieldMode: 0 },
  ]);
  assert.deepEqual(row.tags, [
    { tag: "manual-synthetic", type: 0 },
    { tag: "second-tag", type: 0 },
  ]);
  assert.deepEqual(row.collections, []);
  assert.deepEqual(row.notes, []);
  assert.deepEqual(row.attachments, []);
  assert.deepEqual(row.relations, {});
  zeroNetworkFile();
});

test("single and multiple collections are bound by identity and memberships match exactly", async () => {
  for (const keys of [["COLAAAA1"], ["COLAAAA1", "COLBBBB2"]]) {
    reset();
    setPref(true);
    const c1 = makeCollection(1, "COLAAAA1");
    const c2 = makeCollection(1, "COLBBBB2");
    const srv = newServer();
    const { prepared, executed } = await createOk(
      srv,
      baseRecord({ collectionKeys: keys }),
    );
    const expectedIds = keys.map((k) => store.collections.get("1:" + k).id).sort((a, b) => a - b);
    assert.deepEqual(prepared.collections.map((c) => c.key), keys);
    assert.deepEqual(
      prepared.collections.map((c) => c.collectionID),
      keys.map((k) => store.collections.get("1:" + k).id),
    );
    assert.deepEqual(
      executed.collections.map((c) => c.key),
      keys,
    );
    assert.deepEqual(executed.persisted.collections, expectedIds);
    assert.deepEqual(executed.persisted.collectionsCount, keys.length);
    const row = [...store.items.values()][0];
    assert.deepEqual(row.collections, expectedIds);
    assert.equal(counters.saves, 1);
    assert.equal(counters.transactions, 1);
    zeroNetworkFile();
  }
});

test("type-specific title/date fields (case/statute), DOI URL variants and title-only record succeed", async () => {
  reset();
  setPref(true);
  let srv = newServer();
  let res = await createOk(
    srv,
    baseRecord({
      itemType: "case",
      fields: {
        caseName: "Synthetic Case of Protected Creation",
        dateDecided: "2023-12-31",
        abstractNote: "Synthetic case abstract",
      },
      creators: [{ creatorType: "author", name: "Synthetic Court" }],
      tags: [],
    }),
  );
  assert.equal(res.executed.itemType, "case");
  let row = [...store.items.values()][0];
  assert.equal(row.fields.caseName, "Synthetic Case of Protected Creation");
  assert.equal(row.fields.dateDecided, "2023-12-31");
  assert.equal(row.fields.title, undefined, "no fabricated base field");
  assert.equal(res.executed.persisted.itemType, "case");

  reset();
  setPref(true);
  srv = newServer();
  res = await createOk(
    srv,
    baseRecord({
      fields: {
        title: "URL Variant Synthetic Article",
        DOI: "  doi.org/10.9000/URLVARIANT?src=1#part  ",
      },
    }),
  );
  row = [...store.items.values()][0];
  assert.equal(row.fields.DOI, "10.9000/urlvariant");

  reset();
  setPref(true);
  srv = newServer();
  res = await createOk(
    srv,
    baseRecord({
      itemType: "statute",
      fields: { nameOfAct: "Synthetic Statute Act", dateEnacted: "2020" },
      creators: [],
      tags: [],
    }),
  );
  assert.equal(res.executed.itemType, "statute");
  row = [...store.items.values()][0];
  assert.equal(row.fields.nameOfAct, "Synthetic Statute Act");
  assert.equal(row.fields.dateEnacted, "2020");

  reset();
  setPref(true);
  srv = newServer();
  res = await createOk(
    srv,
    baseRecord({
      fields: { title: "Title Only Synthetic Record" },
      creators: [],
      tags: [],
    }),
  );
  assert.equal(res.executed.success, true);
  assert.equal(res.executed.persisted.nonEmptyFields, 1);
  assert.equal(res.executed.persisted.creatorsCount, 0);
  row = [...store.items.values()][0];
  assert.equal(row.fields.title, "Title Only Synthetic Record");
  zeroNetworkFile();
});

test("prepare blocks exact active and trashed DOI matches, weak candidates (active/trash), conflicts and malformed candidate DOI", async () => {
  const scenarios = [
    {
      name: "exact active",
      setup: () => createStoredItem({ key: "EXACTACT", fields: { title: "Different", DOI: "https://doi.org/10.9000/manual.abc" } }),
      expected: "exact_doi_active",
    },
    {
      name: "exact trashed",
      setup: () => createStoredItem({ key: "EXACTTRS", deleted: true, fields: { title: "Different", DOI: "doi:10.9000/MANUAL.abc." } }),
      expected: "trashed_exact_doi",
    },
    {
      name: "weak active",
      setup: () => createStoredItem({
        key: "WEAKACT1",
        fields: { title: "  synthetic   manual creation record ", date: "2024", DOI: "10.9000/other" },
        creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }],
      }),
      expected: "weak_title_candidates_present",
    },
    {
      name: "weak trashed",
      setup: () => createStoredItem({
        key: "WEAKTRS1",
        deleted: true,
        fields: { title: "Synthetic Manual Creation Record", date: "2024" },
        creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }],
      }),
      expected: "trashed_weak_candidates_present",
    },
    {
      name: "same title different work",
      setup: () => createStoredItem({
        key: "CONFLICT",
        fields: { title: "Synthetic Manual Creation Record", date: "1999", DOI: "10.9000/otherwork" },
        creators: [{ creatorTypeID: 1, firstName: "Other", lastName: "Author", fieldMode: 0 }],
      }),
      expected: "weak_title_candidates_present",
    },
    {
      name: "malformed candidate DOI",
      setup: () => createStoredItem({
        key: "MALFORM1",
        fields: { title: "Unrelated Title", DOI: "not a valid doi" },
      }),
      expected: "malformed_candidate_doi_present",
    },
  ];
  for (const scenario of scenarios) {
    reset();
    setPref(true);
    scenario.setup();
    const srv = newServer();
    const r = await manual(srv, {
      action: "prepare",
      record: baseRecord({
        fields: {
          title: "Synthetic Manual Creation Record",
          date: "2024-02-29",
          DOI: "10.9000/manual.abc",
        },
      }),
    });
    assert.equal(r.channel, "ok", scenario.name);
    assert.equal(r.data.success, false, scenario.name);
    assert.equal(r.data.status, "blocked", scenario.name);
    assert.equal(r.data.approvalIssued, false, scenario.name);
    assert.equal(r.data.approvalToken, undefined, scenario.name);
    assert.ok(codeList(r.data).includes(scenario.expected), scenario.name + " codes=" + codeList(r.data));
    assert.equal(r.data.risk.approvalEligible, false, scenario.name);
    assert.equal(counters.itemConstruct, 0, scenario.name);
    assert.equal(counters.saves, 0, scenario.name);
    assert.equal(counters.transactions, 0, scenario.name);
    zeroNetworkFile();
  }
});

test("prepare does not rely on the truncated first 25 candidates and reports explicit candidate risk", async () => {
  reset();
  setPref(true);
  for (let i = 0; i < 30; i++) {
    createStoredItem({
      key: "TRUNC" + String(i).padStart(3, "0"),
      fields: { title: "Synthetic Manual Creation Record", date: "2024", DOI: "10.9000/trunc" + i },
      creators: [{ creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace", fieldMode: 0 }],
    });
  }
  const srv = newServer();
  const r = await manual(srv, {
    action: "prepare",
    record: baseRecord({
      fields: { title: "Synthetic Manual Creation Record", date: "2024-02-29", DOI: "10.9000/manual.abc" },
    }),
  });
  assert.equal(r.data.success, false);
  assert.equal(r.data.status, "blocked");
  assert.equal(r.data.dedupe.weak.active.totalCount, 30);
  assert.equal(r.data.dedupe.weak.active.returnedCount, 25);
  assert.equal(r.data.dedupe.weak.active.truncated, true);
  assert.equal(r.data.risk.completeScanCounts.weakActive, 30);
  assert.equal(r.data.risk.weakCandidatesMustBeResolved, true);
  assert.ok(codeList(r.data).includes("weak_title_candidates_present"));
  assert.equal(r.data.approvalToken, undefined);
});

test("prepare blocks incomplete/skipped dedupe, invalid records, permissions, deleted/feed/no-trash libraries and bad collections", async () => {
  reset();
  setPref(true);
  createStoredItem({ key: "SOMEITEM", fields: { title: "Existing" } });
  let srv = newServer();

  hooks.searchThrows = true;
  let r = await manual(srv, { action: "prepare", record: baseRecord() });
  assert.equal(r.data.success, false);
  assert.equal(r.data.status, "blocked");
  assert.ok(codeList(r.data).includes("dedupe_incomplete"));
  assert.equal(r.data.approvalToken, undefined);
  hooks = {};

  r = await manual(srv, {
    action: "prepare",
    record: baseRecord({ fields: { title: "" } }),
  });
  assert.equal(r.data.success, false);
  assert.equal(r.data.status, "blocked");
  assert.ok(codeList(r.data).includes("missing_required_field"));

  r = await manual(srv, {
    action: "prepare",
    record: baseRecord({ fields: { title: "X", date: "2023-02-29" } }),
  });
  assert.equal(r.data.success, false);
  assert.ok(codeList(r.data).includes("invalid_date"));

  // read-only library
  r = await manual(srv, { action: "prepare", record: baseRecord({ libraryID: 2 }) });
  assert.equal(r.data.success, false);
  assert.equal(r.data.approvalIssued, false);
  assert.ok(codeList(r.data).includes("library_read_only") || codeList(r.data).includes("library_permission_unknown"));
  // unknown permission
  r = await manual(srv, { action: "prepare", record: baseRecord({ libraryID: 3 }) });
  assert.ok(codeList(r.data).includes("library_permission_unknown"));
  // deleted library
  r = await manual(srv, { action: "prepare", record: baseRecord({ libraryID: 5 }) });
  assert.ok(codeList(r.data).includes("library_deleted") || codeList(r.data).includes("library_deleted_or_unverified"));
  // feed library
  r = await manual(srv, { action: "prepare", record: baseRecord({ libraryID: 6 }) });
  assert.equal(r.data.success, false);
  // no trash library
  r = await manual(srv, { action: "prepare", record: baseRecord({ libraryID: 7 }) });
  assert.ok(codeList(r.data).includes("library_trash_unavailable"));
  // unknown library
  r = await manual(srv, { action: "prepare", record: baseRecord({ libraryID: 99 }) });
  assert.equal(r.data.success, false);
  assert.equal(r.data.approvalIssued, false);

  // collections: cross-library, trashed, missing
  makeCollection(1, "COLTRASH", true);
  makeCollection(2, "COLOTHER", false);
  for (const [keys, expected] of [
    [["COLMISS1"], "collection_not_found"],
    [["COLTRASH"], "collection_trashed"],
    [["COLOTHER"], "collection_not_found"],
    [["12345678"], "invalid_collection_key"],
  ]) {
    r = await manual(srv, {
      action: "prepare",
      record: baseRecord({ collectionKeys: keys }),
    });
    assert.equal(r.data.success, false, keys.join(","));
    assert.equal(r.data.approvalIssued, false);
    assert.ok(codeList(r.data).includes(expected), keys.join(",") + " => " + codeList(r.data));
  }
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  zeroNetworkFile();
});

test("execute rejects unknown, forged, cross-action, expired, restart-lost and tampered tokens without saving", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const prepared = await prepareOk(srv);
  // unknown
  let r = await manual(srv, { action: "execute", approvalToken: "forged-token-000000000" });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "unknown_approval");
  // approval token used as wrong action credentials
  r = await manual(srv, { action: "undoPreview", operationId: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_unavailable");
  r = await manual(srv, { action: "undoExecute", undoToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_unavailable");
  // restart loses tokens
  const restarted = newServer();
  r = await manual(restarted, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "unknown_approval");
  // expiry
  clock += 10 * 60 * 1000 + 1;
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "approval_expired");
  assert.equal(r.data.status, "expired");
  // replay expired token stays rejected
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.error.code, "approval_expired");
  assert.equal(counters.itemConstruct, 0);
  assert.equal(counters.saves, 0);
  assert.equal(counters.transactions, 0);
  zeroNetworkFile();
});

test("replay, same-content different approvals, concurrent same and different approvals never create a second item", async () => {
  reset();
  setPref(true);
  let srv = newServer();
  const a = await prepareOk(srv);
  const b = await prepareOk(srv);
  assert.notEqual(a.approvalToken, b.approvalToken);
  assert.equal(a.payloadDigest, b.payloadDigest);
  let r = await manual(srv, { action: "execute", approvalToken: a.approvalToken });
  assert.equal(r.data.success, true);
  assert.equal(r.data.status, "created");
  const firstKey = r.data.itemKey;
  const firstId = r.data.itemID;
  const firstOp = r.data.operationId;
  // same approval replay
  r = await manual(srv, { action: "execute", approvalToken: a.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "approval_already_used");
  assert.equal(r.data.approvalConsumed, true);
  assert.equal(r.data.existingOperation.operationId, firstOp);
  assert.equal(r.data.existingOperation.itemKey, firstKey);
  // same content different approval: fresh dedupe/registry rejects, no save
  r = await manual(srv, { action: "execute", approvalToken: b.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "duplicate_candidate_detected");
  assert.equal(counters.saves, 1);
  assert.equal(counters.rowsCreated, 1);
  assert.equal(store.items.size, 1);
  // replaying the conflicting token reports previous rejection
  r = await manual(srv, { action: "execute", approvalToken: b.approvalToken });
  assert.equal(r.data.error.code, "approval_already_used");
  assert.equal(r.data.error.previousErrorCode, "duplicate_candidate_detected");

  // concurrent same approval
  reset();
  setPref(true);
  srv = newServer();
  const same = await prepareOk(srv);
  const results = await Promise.all([
    manual(srv, { action: "execute", approvalToken: same.approvalToken }),
    manual(srv, { action: "execute", approvalToken: same.approvalToken }),
  ]);
  const wins = results.filter((x) => x.data.success === true);
  const rejects = results.filter((x) => x.data.success === false);
  assert.equal(wins.length, 1);
  assert.equal(rejects.length, 1);
  assert.equal(rejects[0].data.error.code, "approval_already_used");
  assert.equal(counters.saves, 1);

  // concurrent different approvals, same content
  reset();
  setPref(true);
  srv = newServer();
  const c = await prepareOk(srv);
  const d = await prepareOk(srv);
  const concurrent = await Promise.all([
    manual(srv, { action: "execute", approvalToken: c.approvalToken }),
    manual(srv, { action: "execute", approvalToken: d.approvalToken }),
  ]);
  const ok2 = concurrent.filter((x) => x.data.success === true);
  const bad2 = concurrent.filter((x) => x.data.success === false);
  assert.equal(ok2.length, 1);
  assert.equal(bad2.length, 1);
  assert.ok(
    ["duplicate_candidate_detected", "duplicate_existing_creation"].includes(
      bad2[0].data.error.code,
    ),
    JSON.stringify(bad2[0].data.error),
  );
  assert.equal(counters.saves, 1);
  assert.equal(store.items.size, 1);
  assert.equal(counters.rowsCreated, 1);
  zeroNetworkFile();
});

test("execute revalidates permissions, collections, expiry and duplicate state immediately before saving", async () => {
  // permission revoked after prepare
  reset();
  setPref(true);
  let srv = newServer();
  let prepared = await prepareOk(srv);
  libs[1].editable = false;
  let r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.ok(["permission_denied", "approval_revalidation_failed"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(counters.saves, 0);
  assert.equal(counters.rowsCreated, 0);
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.error.code, "approval_already_used");

  // collection trashed after prepare
  reset();
  setPref(true);
  srv = newServer();
  makeCollection(1, "COLAAAA1");
  prepared = await prepareOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  store.collections.get("1:COLAAAA1").deleted = true;
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.ok(["collection_trashed", "approval_revalidation_failed", "collection_invalid"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(counters.saves, 0);
  assert.equal(store.items.size, 0);

  // collection deleted/recreated with different id after prepare
  reset();
  setPref(true);
  srv = newServer();
  const original = makeCollection(1, "COLAAAA1");
  prepared = await prepareOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  store.collections.delete("1:COLAAAA1");
  store.collectionsById.delete(original.id);
  const replaced = makeCollection(1, "COLAAAA1");
  assert.notEqual(replaced.id, original.id);
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.ok(["approval_conflict", "approval_revalidation_failed", "collection_identity_mismatch"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(counters.saves, 0);

  // new duplicate candidate appears after prepare
  reset();
  setPref(true);
  srv = newServer();
  prepared = await prepareOk(srv);
  createStoredItem({
    key: "LATE001A",
    fields: { title: "Unrelated", DOI: "10.9000/manual.abc" },
  });
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "duplicate_candidate_detected");
  assert.equal(counters.saves, 0);

  // permission flips while prepare is awaiting collection lookup
  reset();
  setPref(true);
  srv = newServer();
  makeCollection(1, "COLAAAA1");
  hooks.collectionLookupFlipPermission = true;
  r = await manual(srv, {
    action: "prepare",
    record: baseRecord({ collectionKeys: ["COLAAAA1"] }),
  });
  assert.equal(r.data.success, false);
  assert.equal(r.data.approvalIssued, false);
  assert.equal(r.data.approvalToken, undefined);
  assert.ok(codeList(r.data).includes("permission_denied"));

  // permission flips while execute is awaiting the fresh dedupe scan
  reset();
  setPref(true);
  srv = newServer();
  prepared = await prepareOk(srv);
  hooks.searchFlipPermission = true;
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.ok(["permission_denied", "approval_revalidation_failed"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(counters.saves, 0);
  assert.equal(store.items.size, 0);

  // approval expires while execute is awaiting
  reset();
  setPref(true);
  srv = newServer();
  prepared = await prepareOk(srv);
  hooks.searchAdvanceClock = () => {
    clock += 10 * 60 * 1000 + 5;
  };
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "approval_expired");
  assert.equal(counters.saves, 0);
  zeroNetworkFile();
});

test("transaction rollback on save failure leaves no row or membership, marks approval consumed and prevents duplicate retry", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  makeCollection(1, "COLAAAA1");
  const prepared = await prepareOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  hooks.saveThrows = () => true;
  let r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.status, "rejected");
  assert.equal(r.data.executed, false);
  assert.equal(r.data.created, false);
  assert.equal(r.data.error.code, "save_failed");
  assert.equal(r.data.approvalConsumed, true);
  assert.equal(counters.transactions, 1);
  assert.equal(counters.txRollbacks, 1);
  assert.equal(counters.saves, 1);
  assert.equal(counters.rowsCreated, 0);
  assert.equal(store.items.size, 0);
  assert.equal(store.keys.size, 0);
  // retry same approval never saves again
  r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "approval_already_used");
  assert.equal(counters.saves, 1);
  assert.equal(store.items.size, 0);

  // save throwing after persistence is rolled back by the transaction
  reset();
  setPref(true);
  const srv2 = newServer();
  makeCollection(1, "COLAAAA1");
  const prepared2 = await prepareOk(srv2, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  hooks.saveThrowAfterPersist = () => true;
  r = await manual(srv2, { action: "execute", approvalToken: prepared2.approvalToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "save_failed");
  assert.equal(counters.txRollbacks, 1);
  assert.equal(store.items.size, 0);
  assert.equal(store.keys.size, 0);
  // new prepare works after clean rollback and creates exactly one item
  hooks = {};
  const created = await createOk(srv2, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  assert.equal(created.executed.success, true);
  assert.equal(store.items.size, 1);
  assert.equal(counters.rowsCreated, 2);

  // save returns false: no row and approval consumed
  reset();
  setPref(true);
  const srv3 = newServer();
  const prepared3 = await prepareOk(srv3);
  hooks.saveReturnsFalse = () => true;
  r = await manual(srv3, { action: "execute", approvalToken: prepared3.approvalToken });
  assert.equal(r.data.success, false);
  assert.ok(["save_not_applied", "save_failed"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(store.items.size, 0);
  assert.equal(counters.rowsCreated, 0);
  zeroNetworkFile();
});

test("save/read-back faults return uncertain without retry duplication and provide redacted verification info", async () => {
  for (const fault of ["throw", "null", "tamper"]) {
    reset();
    setPref(true);
    const srv = newServer();
    const prepared = await prepareOk(srv);
    if (fault === "throw") hooks.noCacheThrows = true;
    if (fault === "null") hooks.noCacheReturnNull = true;
    if (fault === "tamper") {
      hooks.tamperReadback = (work) => {
        work._fields.volume = "999";
      };
    }
    const r = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
    assert.equal(r.data.success, false, fault);
    assert.equal(r.data.status, "uncertain", fault);
    assert.equal(r.data.executed, null, fault);
    assert.equal(r.data.created, null, fault);
    assert.equal(r.data.readBackVerified, false, fault);
    assert.ok(r.data.operationId, fault);
    assert.match(r.data.itemKey, /^N\d{7}$/, fault);
    assert.ok(r.data.itemID >= 100, fault);
    assert.equal(r.data.operation.undoAvailable, false, fault);
    assert.equal(r.data.verification.retryCreate, false, fault);
    assert.equal(r.data.verification.itemKey, r.data.itemKey, fault);
    assert.equal(JSON.stringify(r.data).includes("Synthetic Manual Creation Record"), false, "no raw title in execute response");
    assert.equal(JSON.stringify(r.data).includes("Lovelace"), false, "no raw creator in execute response");
    // item was persisted exactly once
    assert.equal(counters.saves, 1, fault);
    assert.equal(store.items.size, 1, fault);
    // same token replay never creates a second item
    const replay = await manual(srv, { action: "execute", approvalToken: prepared.approvalToken });
    assert.equal(replay.data.success, false, fault);
    assert.equal(replay.data.error.code, "approval_already_used", fault);
    assert.equal(replay.data.existingOperation.status, "uncertain", fault);
    assert.equal(counters.saves, 1, fault);
    assert.equal(store.items.size, 1, fault);
    // new prepare is blocked by the created duplicate
    hooks = {};
    const next = await manual(srv, { action: "prepare", record: baseRecord() });
    assert.equal(next.data.success, false, fault);
    assert.equal(next.data.approvalIssued, false, fault);
    assert.equal(counters.saves, 1, fault);
    zeroNetworkFile();
  }
});

test("legacy write_item create/reparent/import contract and behaviour stay reachable when writes are enabled", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const legacy = await callTool(srv, "write_item", {
    action: "create",
    itemType: "journalArticle",
    fields: { title: "Legacy Synthetic Item" },
    creators: [{ creatorType: "author", firstName: "Old", lastName: "Path" }],
    tags: ["legacy"],
  });
  assert.equal(legacy.channel, "ok");
  assert.equal(legacy.data.action, "create");
  assert.equal(legacy.data.success, true);
  assert.equal(legacy.data.data.itemType, "journalArticle");
  assert.equal(counters.legacySaveTx, 1);
  assert.equal(store.items.size, 1);
  const id = legacy.data.data.itemKey;
  assert.ok(store.keys.get("1:" + id));
  // unknown legacy action still fails like the old implementation
  const unknown = await callTool(srv, "write_item", { action: "manualCreate" });
  assert.equal(unknown.channel, "ok");
  assert.equal(unknown.data.success, false);
  assert.match(String(unknown.data.error), /Unknown action/);
  zeroNetworkFile();
});

test("undo preview and execute move only the created item to trash, keep the collection and reject replay/unknown/cross tokens", async () => {
  reset();
  setPref(true);
  const coll = makeCollection(1, "COLAAAA1");
  const srv = newServer();
  const { executed } = await createOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  const opId = executed.operationId;
  const beforeTx = counters.transactions;
  const beforeTrash = counters.trashCalls;
  // preview issues a single-use token without writing
  const preview = await manual(srv, { action: "undoPreview", operationId: opId });
  assert.equal(preview.data.success, true, JSON.stringify(preview.data));
  assert.equal(preview.data.status, "undo_ready");
  assert.equal(preview.data.executed, false);
  assert.equal(preview.data.undoAvailable, true);
  assert.equal(preview.data.plan.recoverable, true);
  assert.equal(preview.data.plan.permanent, false);
  assert.equal(preview.data.plan.collectionRetained, true);
  assert.equal(preview.data.itemKey, executed.itemKey);
  assert.equal(counters.transactions, beforeTx);
  assert.equal(counters.trashCalls, beforeTrash);
  // executing with a previously consumed/unknown token is rejected
  const bad = await manual(srv, { action: "undoExecute", undoToken: "unknown-undo-token-0001" });
  assert.equal(bad.data.success, false);
  assert.equal(bad.data.error.code, "undo_unavailable");
  // approval token cannot be used as undo token
  const cross = await manual(srv, { action: "undoExecute", undoToken: executed.operationId });
  assert.equal(cross.data.success, false);
  assert.equal(cross.data.error.code, "undo_unavailable");
  // execute undo
  const undone = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(undone.data.success, true, JSON.stringify(undone.data));
  assert.equal(undone.data.status, "undone");
  assert.equal(undone.data.executed, true);
  assert.equal(undone.data.trashed, true);
  assert.equal(undone.data.permanent, false);
  assert.equal(undone.data.recoverable, true);
  assert.equal(undone.data.undoAvailable, false);
  assert.equal(undone.data.itemStillExists, true);
  assert.equal(undone.data.itemDeleted, true);
  assert.equal(undone.data.collectionStillExists, true);
  assert.equal(undone.data.collectionDeleted, false);
  assert.equal(undone.data.nativeCollectionMembershipRetained, true);
  assert.equal(undone.data.visibleCollectionMember, false);
  assert.equal(counters.trashCalls, 1);
  assert.equal(counters.eraseCalls, 0);
  // persisted item is in trash, still exists, native membership retained
  const row = store.items.get(executed.itemID);
  assert.ok(row);
  assert.equal(row.deleted, true);
  assert.deepEqual(row.collections, [coll.id]);
  assert.equal(store.collections.get("1:COLAAAA1").deleted, false);
  assert.equal(store.items.size, 1);
  // repeated token rejected, no extra trash
  const replay = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(replay.data.success, false);
  assert.equal(replay.data.error.code, "undo_already_used");
  assert.equal(counters.trashCalls, 1);
  // preview after undone rejected
  const again = await manual(srv, { action: "undoPreview", operationId: opId });
  assert.equal(again.data.success, false);
  assert.equal(again.data.error.code, "undo_already_used");
  // unknown operation
  const unknownOp = await manual(srv, { action: "undoPreview", operationId: "unknown-operation-0001" });
  assert.equal(unknownOp.data.success, false);
  assert.equal(unknownOp.data.error.code, "undo_unavailable");
  // legacy item not created by this operation cannot be undone via approval token
  const crossOp = await manual(srv, { action: "undoPreview", operationId: executed.itemKey });
  assert.equal(crossOp.data.success, false);
  zeroNetworkFile();
});

test("undo conflicts: edits (incl same-second), unsaved changes, children/relations/tags/collections changes, identity/permission/expiry/restart/async changes never trash", async () => {
  const conflictScenarios = [
    {
      name: "field edited",
      mutate: (executed) => {
        const item = getSharedItem(executed.itemID);
        item.setField("volume", "8");
        item.save(); // persist
      },
    },
    {
      name: "same-second edit",
      freeze: true,
      mutate: (executed) => {
        const item = getSharedItem(executed.itemID);
        item.setField("volume", "8");
        item.dateModified = "2026-01-01 00:00:05";
        item.version = item.version + 1;
        rowOfAndStore(item);
      },
    },
    {
      name: "unsaved change",
      mutate: (executed) => {
        const item = getSharedItem(executed.itemID);
        item.setField("volume", "9");
      },
    },
    {
      name: "new note",
      mutate: (executed) => {
        const row = store.items.get(executed.itemID);
        row.notes.push(999);
      },
    },
    {
      name: "new attachment",
      mutate: (executed) => {
        const row = store.items.get(executed.itemID);
        row.attachments.push(998);
      },
    },
    {
      name: "new relation",
      mutate: (executed) => {
        const row = store.items.get(executed.itemID);
        row.relations["dc:relation"] = ["http://zotero.org/users/local/1/items/OTHER123"];
      },
    },
    {
      name: "tag changed",
      mutate: (executed) => {
        const row = store.items.get(executed.itemID);
        row.tags.push({ tag: "late-tag", type: 0 });
      },
    },
    {
      name: "collection membership changed",
      mutate: (executed) => {
        const row = store.items.get(executed.itemID);
        row.collections = [];
      },
    },
    {
      name: "extra collection added",
      mutate: (executed) => {
        const extra = makeCollection(1, "COLEXTRA");
        const row = store.items.get(executed.itemID);
        row.collections.push(extra.id);
      },
    },
    {
      name: "collection trashed",
      mutate: (executed) => {
        store.collections.get("1:COLAAAA1").deleted = true;
      },
    },
    {
      name: "permission revoked",
      mutate: () => {
        libs[1].editable = false;
      },
    },
    {
      name: "identity mismatch",
      mutate: (executed) => {
        const row = store.items.get(executed.itemID);
        const other = createStoredItem({ key: row.key, fields: { title: "Other" } });
        // point key at different id, keep original id row under a different key
        store.keys.set("1:" + row.key, other.id);
        row.key = row.key + "X";
        store.keys.set("1:" + row.key, executed.itemID);
      },
    },
  ];
  for (const scenario of conflictScenarios) {
    reset();
    setPref(true);
    if (scenario.freeze) frozenDateModified = "2026-01-01 00:00:05";
    makeCollection(1, "COLAAAA1");
    const srv = newServer();
    const { executed } = await createOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
    scenario.mutate(executed);
    const preview = await manual(srv, { action: "undoPreview", operationId: executed.operationId });
    assert.equal(preview.data.success, false, scenario.name);
    assert.equal(
      ["undo_conflict", "undo_unavailable", "permission_denied", "write_disabled", "library_read_only", "collection_trashed"].includes(preview.data.error.code),
      true,
      scenario.name + " => " + JSON.stringify(preview.data.error),
    );
    const row = store.items.get(executed.itemID);
    assert.equal(row.deleted, false, scenario.name + " item must stay live");
    assert.equal(counters.trashCalls, 0, scenario.name + " no trash");
    assert.equal(counters.eraseCalls, 0, scenario.name);
    frozenDateModified = null;
  }

  // expiry of undo window / undo token
  reset();
  setPref(true);
  let srv = newServer();
  let created = await createOk(srv);
  clock += 30 * 60 * 1000 + 1;
  let r = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_expired");
  assert.equal(counters.trashCalls, 0);

  reset();
  setPref(true);
  srv = newServer();
  created = await createOk(srv);
  const preview = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  assert.equal(preview.data.success, true);
  clock += 10 * 60 * 1000 + 1;
  r = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_expired");
  assert.equal(counters.trashCalls, 0);

  // restart loses undo tokens and operations
  reset();
  setPref(true);
  srv = newServer();
  created = await createOk(srv);
  const preview2 = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  assert.equal(preview2.data.success, true);
  const restarted = newServer();
  r = await manual(restarted, { action: "undoExecute", undoToken: preview2.data.undoToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_unavailable");
  assert.equal(counters.trashCalls, 0);

  // async state change between undoPreview and undoExecute
  reset();
  setPref(true);
  makeCollection(1, "COLAAAA1");
  srv = newServer();
  created = await createOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  const preview3 = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  assert.equal(preview3.data.success, true);
  const item = getSharedItem(created.executed.itemID);
  item.setField("volume", "77");
  item.save();
  await item.save();
  r = await manual(srv, { action: "undoExecute", undoToken: preview3.data.undoToken });
  assert.equal(r.data.success, false);
  assert.ok(["undo_conflict", "approval_conflict"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(store.items.get(created.executed.itemID).deleted, false);
  assert.equal(counters.trashCalls, 0);
  zeroNetworkFile();
});

test("undo permission flip during async wait and trash failure rollback keep the item live and never erase", async () => {
  // permission flips during undo execute async verification
  reset();
  setPref(true);
  makeCollection(1, "COLAAAA1");
  let srv = newServer();
  let created = await createOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  let preview = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  assert.equal(preview.data.success, true);
  // flip permission when the next persisted read happens inside undoExecute
  hooks.onNoCacheRead = () => {
    libs[1].editable = false;
  };
  let r = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(r.data.success, false);
  assert.ok(["permission_denied", "undo_conflict"].includes(r.data.error.code), JSON.stringify(r.data.error));
  assert.equal(store.items.get(created.executed.itemID).deleted, false);
  assert.equal(counters.trashCalls, 0);

  // trash failure rolls back; item stays live, token spent, new preview allowed
  reset();
  setPref(true);
  makeCollection(1, "COLAAAA1");
  srv = newServer();
  created = await createOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
  preview = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  hooks.trashThrows = true;
  r = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_failed");
  assert.equal(counters.txRollbacks, 1);
  assert.equal(store.items.get(created.executed.itemID).deleted, false);
  assert.equal(counters.eraseCalls, 0);
  // token cannot be replayed
  r = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(r.data.success, false);
  assert.equal(r.data.error.code, "undo_already_used");
  // fresh preview still possible after rollback
  hooks = {};
  preview = await manual(srv, { action: "undoPreview", operationId: created.executed.operationId });
  assert.equal(preview.data.success, true);
  r = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
  assert.equal(r.data.success, true);
  assert.equal(store.items.get(created.executed.itemID).deleted, true);
  zeroNetworkFile();
});


test("write_item tools/list inputSchema (Ajv) separates legacy and protected branches and enforces per-action manualCreate parameters", async () => {
  reset();
  setPref(true);
  const srv = newServer();
  const list = await rpc(srv, "tools/list");
  const tool = list.result.tools.find((t) => t.name === "write_item");
  assert.ok(tool);
  const validate = new Ajv({ allErrors: true, logger: false }).compile(
    tool.inputSchema,
  );
  const schemaOk = (args, expected, label) => {
    assert.equal(validate(args) === true, expected, label + " schema mismatch");
  };

  for (const args of [
    { action: "create", itemType: "book", fields: { title: "Synthetic" } },
    { action: "reparent", parentKey: "AAAA1111", attachmentKeys: ["BBBB2222"] },
    { action: "import", parentItemKey: "AAAA1111", filePath: "synthetic.pdf" },
  ]) {
    schemaOk(args, true, "legacy " + args.action);
  }
  schemaOk({}, false, "empty object");
  schemaOk({ itemType: "book" }, false, "legacy without action");
  schemaOk({ action: "manualCreate" }, false, "unknown legacy action");
  schemaOk(
    {
      action: "create",
      itemType: "book",
      manualCreate: { action: "prepare", record: baseRecord() },
    },
    false,
    "mixed legacy and manualCreate",
  );
  for (const bad of [null, [], "manualCreate", 1]) {
    schemaOk({ manualCreate: bad }, false, "non-object manualCreate");
  }

  // The four real steps from one in-memory prepare/execute/undoPreview/
  // undoExecute chain must pass the schema published by tools/list.
  let step = { action: "prepare", record: baseRecord() };
  for (const action of ["prepare", "execute", "undoPreview", "undoExecute"]) {
    schemaOk({ manualCreate: step }, true, "manualCreate " + action);
    schemaOk(
      { manualCreate: step, action: "create", itemType: "book" },
      false,
      action + " mixed legacy",
    );
    schemaOk({ manualCreate: step, extra: true }, false, action + " unknown top-level");
    schemaOk({ manualCreate: step, libraryID: 1 }, false, action + " top-level libraryID");
    const r = await manual(srv, step);
    assert.equal(r.channel, "ok", action + " channel");
    assert.equal(r.data.success, true, action + " runtime: " + JSON.stringify(r.data.error || {}));
    if (action === "prepare") {
      assert.ok(r.data.approvalToken);
      step = { action: "execute", approvalToken: r.data.approvalToken };
    } else if (action === "execute") {
      assert.ok(r.data.operationId);
      assert.equal(r.data.status, "created");
      step = { action: "undoPreview", operationId: r.data.operationId };
    } else if (action === "undoPreview") {
      assert.ok(r.data.undoToken);
      assert.equal(r.data.status, "undo_ready");
      step = { action: "undoExecute", undoToken: r.data.undoToken };
    } else {
      assert.equal(r.data.status, "undone");
    }
  }
  assert.equal(counters.eraseCalls, 0, "schema test undo never erases");

  const prepareRecord = baseRecord();
  const invalidInner = [
    {},
    { action: "unknown" },
    { action: "Prepare", record: prepareRecord },
    { action: "prepare" },
    { action: "prepare", record: null },
    { action: "prepare", record: [] },
    { action: "prepare", record: {} },
    { action: "prepare", record: { itemType: 7 } },
    { action: "prepare", record: { itemType: "book", unknown: true } },
    { action: "prepare", record: { itemType: "book", fields: { title: 1 } } },
    { action: "prepare", record: { itemType: "book", creators: "Ada" } },
    { action: "prepare", record: { itemType: "book", tags: [1] } },
    { action: "prepare", record: { itemType: "book", collectionKeys: [1] } },
    { action: "prepare", record: prepareRecord, approvalToken: "approval-token" },
    { action: "prepare", record: prepareRecord, operationId: "operation-id" },
    { action: "prepare", record: prepareRecord, undoToken: "undo-token" },
    { action: "execute" },
    { action: "execute", approvalToken: 123 },
    { action: "execute", approvalToken: "approval-token", record: prepareRecord },
    { action: "execute", approvalToken: "approval-token", operationId: "operation-id" },
    { action: "execute", approvalToken: "approval-token", undoToken: "undo-token" },
    { action: "undoPreview" },
    { action: "undoPreview", operationId: 7 },
    { action: "undoPreview", operationId: "operation-id", approvalToken: "approval-token" },
    { action: "undoPreview", operationId: "operation-id", undoToken: "undo-token" },
    { action: "undoExecute" },
    { action: "undoExecute", undoToken: 7 },
    { action: "undoExecute", undoToken: "undo-token", approvalToken: "approval-token" },
    { action: "undoExecute", undoToken: "undo-token", operationId: "operation-id" },
  ];
  for (const inner of invalidInner) {
    schemaOk({ manualCreate: inner }, false, "invalid inner " + JSON.stringify(inner));
  }
  zeroNetworkFile();
});

test("undo execute rechecks write gate, token and operation expiry after final async wait on both persisted read points", async () => {
  const timings = ["getAsync", "loadAllData"];
  const modes = ["control", "token", "operation", "gate", "permission", "dirty"];
  for (const timing of timings) {
    for (const mode of modes) {
      reset();
      setPref(true);
      const coll = makeCollection(1, "COLAAAA1");
      const srv = newServer();
      const { executed } = await createOk(srv, baseRecord({ collectionKeys: ["COLAAAA1"] }));
      if (mode === "operation") clock += 29 * 60 * 1000;
      const preview = await manual(srv, {
        action: "undoPreview",
        operationId: executed.operationId,
      });
      assert.equal(preview.data.success, true, timing + "/" + mode + " preview");
      const before = structuredClone(store.items.get(executed.itemID));
      const shared = getSharedItem(executed.itemID);
      const originalGetAsync = Zotero.Items.getAsync;
      let fired = 0;
      const flip = () => {
        if (fired > 0) return;
        fired += 1;
        if (mode === "token") clock += 11 * 60 * 1000;
        if (mode === "operation") clock += 2 * 60 * 1000;
        if (mode === "gate") setPref(false);
        if (mode === "permission") libs[1].editable = false;
        if (mode === "dirty") shared.setField("title", "external synthetic edit");
      };
      Zotero.Items.getAsync = async (ids, options = {}) => {
        const work = await originalGetAsync(ids, options);
        if (
          txDepth > 0 &&
          options?.noCache === true &&
          ids === executed.itemID &&
          fired === 0
        ) {
          if (timing === "getAsync") {
            flip();
          } else {
            const load = work.loadAllData.bind(work);
            work.loadAllData = async (...args) => {
              await load(...args);
              flip();
            };
          }
        }
        return work;
      };
      let r;
      try {
        r = await manual(srv, { action: "undoExecute", undoToken: preview.data.undoToken });
      } finally {
        Zotero.Items.getAsync = originalGetAsync;
      }
      const label = timing + "/" + mode;
      const row = store.items.get(executed.itemID);
      assert.equal(fired, 1, label + " flip fired exactly once");
      assert.equal(counters.eraseCalls, 0, label + " never erase");
      assert.deepEqual(row?.collections, [coll.id], label + " native membership");
      assert.equal(store.collections.get("1:COLAAAA1").deleted, false, label + " collection stays live");
      if (mode === "dirty") {
        assert.equal(shared.hasChanged(), true, label + " external dirty edit preserved");
        assert.equal(shared.getField("title"), "external synthetic edit", label);
      }
      if (mode === "control") {
        assert.equal(r.data.success, true, label + " control undone");
        assert.equal(r.data.status, "undone", label);
        assert.equal(r.data.executed, true, label);
        assert.equal(counters.trashCalls, 1, label);
        assert.equal(row.deleted, true, label);
      } else {
        assert.equal(r.data.success, false, label + " rejected");
        assert.equal(r.data.executed, false, label);
        assert.equal(counters.trashCalls, 0, label + " zero trash");
        assert.deepEqual(row, before, label + " persisted row unchanged");
        assert.equal(row.deleted, false, label);
        if (mode === "gate") assert.equal(r.data.error.code, "write_disabled", label);
        if (mode === "token" || mode === "operation") {
          assert.equal(r.data.error.code, "undo_expired", label);
        }
        if (mode === "permission") {
          assert.ok(
            ["permission_denied", "undo_conflict"].includes(r.data.error.code),
            label + " " + JSON.stringify(r.data.error),
          );
        }
        if (mode === "dirty") assert.equal(r.data.error.code, "undo_conflict", label);
        if (mode === "gate") setPref(true);
        const replay = await manual(srv, {
          action: "undoExecute",
          undoToken: preview.data.undoToken,
        });
        assert.equal(replay.data.success, false, label + " replay rejected");
        assert.equal(replay.data.error.code, "undo_already_used", label + " replay used");
        assert.equal(counters.trashCalls, 0, label + " replay zero trash");
        assert.deepEqual(store.items.get(executed.itemID), before, label + " replay keeps row");
      }
      zeroNetworkFile();
    }
  }
});

function rowOfAndStore(item) {
  const row = rowOf(item);
  store.items.set(item.id, row);
}
