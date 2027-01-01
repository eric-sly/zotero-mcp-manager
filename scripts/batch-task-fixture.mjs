// Shared offline Zotero mock for batch task tests (no real Zotero, no I/O).

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const WRITE_PREF = "extensions.zotero.zotero-mcp-manager.write.enabled";

const FIELD_IDS = {
  title: 1,
  abstractNote: 2,
  extra: 3,
  date: 4,
  publicationTitle: 5,
  DOI: 6,
  language: 7,
  shortTitle: 8,
  volume: 9,
  issue: 10,
  pages: 11,
  ISSN: 12,
  ISBN: 13,
};
const TYPE_IDS = { journalArticle: 1, book: 2, note: 14 };
const FIELD_BY_ID = Object.fromEntries(Object.entries(FIELD_IDS).map(([k, v]) => [v, k]));

export function makeEnv() {
  const env = {
    records: new Map(),
    collections: new Map(),
    nextId: 100,
    nextKey: 1,
    clock: 0,
    prefMap: new Map(),
    writeEnabled: true,
    editable: true,
    invalidFieldsByType: {},
    failSaveOnceIds: new Set(),
    failSaveAlwaysIds: new Set(),
    saveAttempts: 0,
  };
  function nextDate() {
    env.clock += 1;
    const total = env.clock;
    const hh = String(Math.floor(total / 3600) % 24).padStart(2, "0");
    const mm = String(Math.floor(total / 60) % 60).padStart(2, "0");
    const ss = String(total % 60).padStart(2, "0");
    return `2026-01-01 ${hh}:${mm}:${ss}`;
  }
  function newKey() {
    const n = env.nextKey++;
    return ("BK" + String(n).padStart(6, "0")).slice(0, 8);
  }
  class ItemView {
    constructor(rec, isNew = false) {
      this._rec = rec;
      this._work = clone(rec);
      this._isNew = isNew;
    }
    get id() { return this._work.id; }
    get key() { return this._work.key; }
    get libraryID() { return this._work.libraryID; }
    set libraryID(value) { this._work.libraryID = value; }
    get parentKey() { return this._work.parentKey ?? null; }
    set parentKey(value) { this._work.parentKey = value; }
    get parentID() { return this._work.parentID ?? null; }
    set parentID(value) { this._work.parentID = value; }
    get deleted() { return this._work.deleted === true; }
    set deleted(value) { this._work.deleted = value === true; }
    get dateModified() { return this._work.dateModified; }
    get itemType() { return this._work.type; }
    get itemTypeID() { return TYPE_IDS[this._work.type] ?? 1; }
    isRegularItem() {
      return this._work.type !== "note" && this._work.type !== "attachment";
    }
    isNote() { return this._work.type === "note"; }
    isAttachment() { return false; }
    async loadAllData() {}
    getField(name) {
      if (!(name in FIELD_IDS)) throw new Error("unknown field");
      return this._work.fields[name] ?? "";
    }
    setField(name, value) {
      if (!(name in FIELD_IDS)) throw new Error("unknown field");
      if (!this._fieldValid(name)) throw new Error("invalid field for type");
      const before = this._work.fields[name] ?? "";
      this._work.fields[name] = value;
      return before !== value;
    }
    _fieldValid(name) {
      const invalid = env.invalidFieldsByType[TYPE_IDS[this._work.type]] ?? [];
      return !invalid.includes(name);
    }
    getTags() { return clone(this._work.tags ?? []); }
    setTags(tags) { this._work.tags = clone(tags); }
    addTag(tag) {
      const list = this._work.tags ?? [];
      const entry = typeof tag === "string" ? { tag, type: 0 } : { tag: tag.tag, type: tag.type ?? 0 };
      if (!list.some((t) => t.tag === entry.tag)) list.push(entry);
      this._work.tags = list;
    }
    removeTag(tag) {
      const name = typeof tag === "string" ? tag : tag.tag;
      this._work.tags = (this._work.tags ?? []).filter((t) => t.tag !== name);
    }
    getCollections() { return [...(this._work.collectionIds ?? [])].sort((a, b) => a - b); }
    addToCollection(id) {
      const ids = new Set(this._work.collectionIds ?? []);
      ids.add(id);
      this._work.collectionIds = [...ids].sort((a, b) => a - b);
    }
    getNotes() {
      const out = [];
      for (const rec of env.records.values()) {
        if (rec.type === "note" && rec.parentKey === this._work.key && rec.libraryID === this._work.libraryID) {
          out.push(rec.id);
        }
      }
      return out.sort((a, b) => a - b);
    }
    setNote(html) {
      if (this._work.type !== "note") throw new Error("not note");
      this._work.noteHtml = html;
      return true;
    }
    getNote() {
      if (this._work.type !== "note") throw new Error("not note");
      return this._work.noteHtml ?? "";
    }
    async saveTx() {
      env.saveAttempts += 1;
      const id = this._work.id;
      if (env.failSaveAlwaysIds.has(id)) throw new Error("native save failure");
      if (env.failSaveOnceIds.has(id)) {
        env.failSaveOnceIds.delete(id);
        throw new Error("native save failure");
      }
      this._work.dateModified = nextDate();
      const updated = clone(this._work);
      if (this._isNew) {
        env.records.set(id, updated);
        this._isNew = false;
      } else {
        env.records.set(id, updated);
      }
      this._rec = updated;
      this._work = clone(updated);
    }
    async eraseTx() {
      env.records.delete(this._work.id);
    }
  }
  function collectionView(rec) {
    return {
      id: rec.id,
      key: rec.key,
      libraryID: rec.libraryID,
      deleted: rec.deleted === true,
      hasItem(item) {
        const r = env.records.get(item.id);
        return !!r && (r.collectionIds ?? []).includes(rec.id);
      },
      addItems(ids) {
        for (const id of ids) {
          const r = env.records.get(id);
          if (!r) continue;
          const set = new Set(r.collectionIds ?? []);
          set.add(rec.id);
          r.collectionIds = [...set].sort((a, b) => a - b);
        }
      },
      removeItems(ids) {
        for (const id of ids) {
          const r = env.records.get(id);
          if (!r) continue;
          r.collectionIds = (r.collectionIds ?? []).filter((c) => c !== rec.id);
        }
      },
    };
  }
  env.addItem = (spec = {}) => {
    const id = env.nextId++;
    const type = spec.type ?? "journalArticle";
    const rec = {
      id,
      key: spec.key ?? newKey(),
      libraryID: spec.libraryID ?? 1,
      type,
      deleted: spec.deleted === true,
      fields: { title: `Title ${id}`, abstractNote: "", ...(spec.fields ?? {}) },
      tags: clone(spec.tags ?? []),
      collectionIds: [...(spec.collections ?? [])].sort((a, b) => a - b),
      parentKey: spec.parentKey ?? null,
      noteHtml: spec.noteHtml ?? "",
      dateModified: nextDate(),
    };
    env.records.set(id, rec);
    return rec;
  };
  env.addCollection = (key, opts = {}) => {
    const rec = {
      id: opts.id ?? env.nextId++,
      key,
      libraryID: opts.libraryID ?? 1,
      deleted: opts.deleted === true,
    };
    env.collections.set(key, rec);
    return rec;
  };
  env.rec = (key) => [...env.records.values()].find((r) => r.key === key);
  env.notesOf = (key) =>
    [...env.records.values()].filter(
      (r) => r.type === "note" && r.parentKey === key && !r.deleted,
    );
  env.touchItem = (key, mutate) => {
    const rec = env.rec(key);
    if (!rec) throw new Error("missing item " + key);
    mutate(rec);
    rec.dateModified = nextDate();
  };
  env.addManualNote = (parentKey, html) => {
    const rec = env.addItem({
      type: "note",
      parentKey,
      noteHtml: html,
    });
    return rec;
  };
  env.prefs = {
    get(key) {
      if (key === WRITE_PREF) return env.writeEnabled;
      return env.prefMap.has(key) ? env.prefMap.get(key) : undefined;
    },
    set(key, value) {
      if (key === WRITE_PREF) {
        env.writeEnabled = value === true;
        return;
      }
      env.prefMap.set(key, value);
    },
  };
  env.Zotero = {
    Prefs: env.prefs,
    Libraries: {
      userLibraryID: 1,
      get(id) {
        if (id === 1) return { libraryID: 1, editable: env.editable };
        if (id === 2) return { libraryID: 2, editable: env.editable };
        return undefined;
      },
    },
    Groups: { getLibraryIDFromGroupID: (gid) => (gid === 9 ? 2 : undefined) },
    Items: {
      getAll: async (libraryID) =>
        [...env.records.values()]
          .filter((r) => r.libraryID === libraryID)
          .map((r) => new ItemView(r)),
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        const rec = [...env.records.values()].find(
          (r) => r.libraryID === libraryID && r.key === key,
        );
        return rec ? new ItemView(rec) : null;
      },
      getAsync: async (id) => {
        const rec = env.records.get(id);
        return rec ? new ItemView(rec) : null;
      },
      unload() {},
      registerObject() {},
      trashTx: async (ids) => {
        for (const id of ids) {
          const rec = env.records.get(id);
          if (rec) rec.deleted = true;
        }
      },
      erase: async (ids) => {
        for (const id of ids) env.records.delete(id);
      },
    },
    Collections: {
      getByLibraryAndKeyAsync: async (libraryID, key) => {
        const rec = env.collections.get(key);
        if (!rec || rec.libraryID !== libraryID) return null;
        return collectionView(rec);
      },
    },
    ItemFields: {
      getID: (name) => FIELD_IDS[name] ?? false,
      isValidForType: (fieldID, typeID) => {
        const name = FIELD_BY_ID[fieldID];
        if (!name) return false;
        const invalid = env.invalidFieldsByType[typeID] ?? [];
        return !invalid.includes(name);
      },
    },
    ItemTypes: { getID: (name) => TYPE_IDS[name] ?? false },
    Item: function ItemCtor(type) {
      const rec = {
        id: env.nextId++,
        key: newKey(),
        libraryID: 1,
        type,
        deleted: false,
        fields: {},
        tags: [],
        collectionIds: [],
        parentKey: null,
        noteHtml: "",
        dateModified: nextDate(),
      };
      return new ItemView(rec, true);
    },
    DB: { executeTransaction: async (fn) => await fn() },
  };
  return env;
}
