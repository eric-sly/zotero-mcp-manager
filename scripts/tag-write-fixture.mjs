// Synthetic in-memory Zotero tag fixture for M06 write_tag and
// write_library_tag tests. Not a test file itself.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";

export async function loadServer() {
  const { outputFiles } = await build({
    entryPoints: [
      fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url)),
    ],
    platform: "node",
    bundle: true,
    format: "esm",
    write: false,
  });
  const mod = await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
  return mod.StreamableMCPServer;
}

export async function loadModule(name) {
  const { outputFiles } = await build({
    entryPoints: [
      fileURLToPath(new URL("../src/modules/" + name + ".ts", import.meta.url)),
    ],
    platform: "node",
    bundle: true,
    format: "esm",
    write: false,
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
}

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeTag(raw) {
  if (typeof raw === "string") return { tag: raw.trim().normalize("NFC"), type: 0 };
  return {
    tag: String(raw.tag).trim().normalize("NFC"),
    type: raw.type ? 1 : 0,
  };
}

export function createTagFixture() {
  const logs = [];
  const prefs = new Map();
  const calls = {
    getAll: [],
    getTagItems: [],
    getColors: [],
    setColor: [],
    rename: [],
    removeFromLibrary: [],
    reload: [],
    getAsync: [],
    saveTx: [],
  };
  const faults = {};
  const libraries = new Map([
    [1, { libraryID: 1, libraryType: "user", name: "Synthetic User", editable: true }],
    [2, { libraryID: 2, libraryType: "user", name: "Synthetic Other", editable: true }],
    [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group 44", editable: false }],
  ]);
  const items = new Map();
  const itemsByLibraryKey = new Map();
  const globalTags = new Map();
  let nextTagID = 1;
  const synced = new Map(); // libraryID -> [{name,color}]

  function ensureGlobalTag(name) {
    const normalized = name.trim().normalize("NFC");
    if (!globalTags.has(normalized)) {
      globalTags.set(normalized, nextTagID++);
    }
    return globalTags.get(normalized);
  }

  function purgeUnusedGlobalTags() {
    const used = new Set();
    for (const item of items.values()) {
      for (const tag of item._persistedTags) used.add(tag.tag);
    }
    for (const name of [...globalTags.keys()]) {
      if (!used.has(name)) globalTags.delete(name);
    }
  }

  function addItem(spec) {
    const id = spec.id;
    const key = spec.key ?? "ITEM" + String(id).padStart(4, "0");
    const libraryID = spec.libraryID ?? 1;
    const tags = (spec.tags ?? []).map(normalizeTag);
    for (const tag of tags) ensureGlobalTag(tag.tag);
    const item = {
      id,
      key,
      libraryID,
      _workingTags: clone(tags),
      _persistedTags: clone(tags),
      getTags() {
        if (faults.getTagsThrow) throw new Error("SECRET_GET_TAGS_FAILURE");
        if (faults.getTagsShape !== undefined) return faults.getTagsShape;
        if (typeof faults.transformGetTags === "function") {
          return faults.transformGetTags(clone(this._workingTags), this);
        }
        return clone(this._workingTags);
      },
      setTags(next) {
        if (faults.setTagsThrow) throw new Error("SECRET_SET_TAGS_FAILURE");
        if (!Array.isArray(next)) throw new Error("bad setTags input");
        const normalized = next.map(normalizeTag);
        const sorted = normalized.slice().sort((a, b) => {
          if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
          return a.type - b.type;
        });
        for (const tag of sorted) ensureGlobalTag(tag.tag);
        this._workingTags = sorted;
      },
      addTag(name, type) {
        const normalized = normalizeTag({ tag: name, type });
        const index = this._workingTags.findIndex((t) => t.tag === normalized.tag);
        if (index >= 0) {
          if (this._workingTags[index].type === normalized.type) return false;
          this._workingTags[index].type = normalized.type;
          return true;
        }
        this._workingTags.push(normalized);
        return true;
      },
      removeTag(name) {
        const before = this._workingTags.length;
        this._workingTags = this._workingTags.filter((t) => t.tag !== name);
        return this._workingTags.length !== before;
      },
      async saveTx() {
        calls.saveTx.push({ id: this.id, key: this.key });
        if (
          typeof faults.failSaveAfterCalls === "number" &&
          calls.saveTx.length > faults.failSaveAfterCalls
        ) {
          throw new Error("SECRET_SAVE_FAILURE_AFTER_CALL_LIMIT");
        }
        if (faults.saveError) throw new Error("SECRET_SAVE_FAILURE");
        if (faults.failSaveAfterPersistOnce) {
          faults.failSaveAfterPersistOnce = false;
          this._persistedTags = clone(this._workingTags);
          throw new Error("SECRET_SAVE_AFTER_PERSIST_FAILURE");
        }
        this._persistedTags = clone(this._workingTags);
        for (const tag of this._persistedTags) ensureGlobalTag(tag.tag);
        if (typeof faults.afterSavePersist === "function") {
          faults.afterSavePersist(this, fixture, faults);
        }
        return this.id;
      },
      async eraseTx() {
        items.delete(this.id);
        itemsByLibraryKey.delete(this.libraryID + ":" + this.key);
      },
    };
    items.set(id, item);
    itemsByLibraryKey.set(libraryID + ":" + key, item);
    return item;
  }

  function getKey(id) {
    return items.get(id)?.key ?? null;
  }

  function libraryItems(libraryID) {
    return [...items.values()].filter((item) => item.libraryID === libraryID);
  }

  function rawColors(libraryID) {
    return synced.get(libraryID) ? clone(synced.get(libraryID)) : undefined;
  }

  function writeRawColors(libraryID, list) {
    if (!list || !list.length) synced.delete(libraryID);
    else synced.set(libraryID, clone(list));
  }

  function colorMap(libraryID) {
    const raw = rawColors(libraryID) || [];
    const map = new Map();
    raw.forEach((entry, index) => {
      map.set(entry.name.normalize("NFC"), {
        color: entry.color,
        position: index,
      });
    });
    return map;
  }

  function setColorInternal(libraryID, name, color, position, fromTool = false) {
    const normalized = String(name).trim().normalize("NFC");
    const raw = rawColors(libraryID) || [];
    if (!color) {
      const filtered = raw.filter((entry) => entry.name !== normalized);
      writeRawColors(libraryID, filtered);
      return;
    }
    const currentIndex = raw.findIndex((entry) => entry.name === normalized);
    if (currentIndex >= 0) {
      const currentPos = currentIndex;
      if (position === undefined) position = currentPos;
      raw.splice(currentIndex, 1);
    }
    const entry = { name: normalized, color };
    if (position === undefined || position >= raw.length) raw.push(entry);
    else raw.splice(position, 0, entry);
    writeRawColors(libraryID, raw);
  }

  function globalTagName(tagID) {
    for (const [name, id] of globalTags.entries()) {
      if (id === tagID) return name;
    }
    return null;
  }

  function setItemTagsPersisted(item, tags) {
    const normalized = tags.map(normalizeTag).sort((a, b) => {
      if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
      return a.type - b.type;
    });
    for (const tag of normalized) ensureGlobalTag(tag.tag);
    item._workingTags = clone(normalized);
    item._persistedTags = clone(normalized);
  }

  const Tags = {
    MAX_COLORED_TAGS: 9,
    async getAll(libraryID, types) {
      calls.getAll.push({ libraryID, types: types ?? null });
      if (faults.getAllThrow) throw new Error("SECRET_GET_ALL_FAILURE");
      if (faults.getAllShape) return faults.getAllShape;
      const seen = new Set();
      const out = [];
      for (const item of libraryItems(libraryID)) {
        for (const tag of item._persistedTags) {
          if (Array.isArray(types) && types.length && !types.includes(tag.type)) continue;
          const key = tag.tag + "\0" + tag.type;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ tag: tag.tag, type: tag.type });
        }
      }
      return out.sort((a, b) => (a.tag !== b.tag ? (a.tag < b.tag ? -1 : 1) : a.type - b.type));
    },
    async toResponseJSON(libraryID, tags) {
      return tags.map((tag) => {
        const count = libraryItems(libraryID).filter((item) =>
          item._persistedTags.some((t) => t.tag === tag.tag && t.type === (tag.type ?? 0)),
        ).length;
        return { tag: tag.tag, meta: { type: tag.type ?? 0, numItems: count } };
      });
    },
    getID(name) {
      if (faults.getIDThrow) throw new Error("SECRET_GET_ID_FAILURE");
      if (faults.getIDShape !== undefined) return faults.getIDShape;
      const normalized = String(name).trim().normalize("NFC");
      return globalTags.has(normalized) ? globalTags.get(normalized) : false;
    },
    getTagItems(libraryID, tagID) {
      if (faults.getTagItemsThrow) throw new Error("SECRET_GET_TAG_ITEMS_FAILURE");
      if (faults.getTagItemsShape !== undefined) return faults.getTagItemsShape;
      const name = globalTagName(tagID);
      if (!name) return [];
      return libraryItems(libraryID)
        .filter((item) => item._persistedTags.some((tag) => tag.tag === name))
        .map((item) => item.id);
    },
    getColors(libraryID) {
      if (faults.getColorsThrow) throw new Error("SECRET_GET_COLORS_FAILURE");
      if (faults.getColorsShape !== undefined) return faults.getColorsShape;
      calls.getColors.push({ libraryID });
      if (typeof faults.getColorsTransform === "function") {
        return faults.getColorsTransform(colorMap(libraryID), libraryID);
      }
      return colorMap(libraryID);
    },
    getColor(libraryID, name) {
      return this.getColors(libraryID).get(name) || false;
    },
    async setColor(libraryID, name, color, position) {
      if (faults.setColorThrow) throw new Error("SECRET_SET_COLOR_FAILURE");
      if (
        typeof faults.setColorFailOnCall === "number" &&
        calls.setColor.length === faults.setColorFailOnCall
      ) {
        faults.setColorFailOnCall = undefined;
        throw new Error("SECRET_SET_COLOR_CALL_FAILURE");
      }
      calls.setColor.push({
        libraryID,
        name: String(name),
        color: color === false ? null : color,
        position: position === undefined ? null : position,
      });
      if (
        typeof faults.setColorThrowAfter === "number" &&
        calls.setColor.length > faults.setColorThrowAfter
      ) {
        throw new Error("SECRET_SET_COLOR_AFTER_FAILURE");
      }
      setColorInternal(libraryID, name, color, position, true);
      if (typeof faults.afterSetColor === "function") {
        faults.afterSetColor(libraryID, name, color, position, fixture);
      }
    },
    async rename(libraryID, oldName, newName) {
      calls.rename.push({ libraryID, oldName, newName });
      if (faults.renameThrow) throw new Error("SECRET_RENAME_FAILURE");
      if (faults.renameShape) return faults.renameShape;
      const oldNormalized = String(oldName).trim().normalize("NFC");
      const newNormalized = String(newName).trim().normalize("NFC");
      if (oldNormalized === newNormalized) return;
      const affected = libraryItems(libraryID).filter((item) =>
        item._persistedTags.some((tag) => tag.tag === oldNormalized),
      );
      if (faults.renamePartial && affected.length > 1) {
        const first = affected[0];
        const next = first._persistedTags.filter((tag) => tag.tag !== oldNormalized);
        next.push({ tag: newNormalized, type: 0 });
        setItemTagsPersisted(first, next);
        throw new Error("SECRET_RENAME_PARTIAL_FAILURE");
      }
      ensureGlobalTag(newNormalized);
      for (const item of affected) {
        const hadTarget = item._persistedTags.some((tag) => tag.tag === newNormalized);
        let next = item._persistedTags.filter((tag) => tag.tag !== oldNormalized);
        if (hadTarget) {
          next = next.filter((tag) => tag.tag !== newNormalized);
        }
        next.push({ tag: newNormalized, type: 0 });
        setItemTagsPersisted(item, next);
      }
      purgeUnusedGlobalTags();
      const colorData = colorMap(libraryID).get(oldNormalized);
      if (colorData) {
        setColorInternal(libraryID, oldNormalized, false);
        setColorInternal(libraryID, newNormalized, colorData.color, colorData.position);
      }
      if (typeof faults.afterRename === "function") {
        faults.afterRename(libraryID, oldNormalized, newNormalized, fixture);
      }
    },
    async removeFromLibrary(libraryID, tagIDs, onProgress, types) {
      const ids = Array.isArray(tagIDs) ? tagIDs : [tagIDs];
      const typeList = types === undefined ? null : Array.isArray(types) ? types : [types];
      calls.removeFromLibrary.push({
        libraryID,
        tagIDs: ids.slice(),
        types: typeList ? typeList.slice() : null,
      });
      if (faults.removeThrow) throw new Error("SECRET_REMOVE_FAILURE");
      const names = ids.map(globalTagName).filter(Boolean);
      const affected = libraryItems(libraryID).filter((item) =>
        item._persistedTags.some(
          (tag) =>
            names.includes(tag.tag) && (!typeList || typeList.includes(tag.type)),
        ),
      );
      if (faults.removePartial && affected.length > 1) {
        const first = affected[0];
        const next = first._persistedTags.filter(
          (tag) => !(names.includes(tag.tag) && (!typeList || typeList.includes(tag.type))),
        );
        setItemTagsPersisted(first, next);
        throw new Error("SECRET_REMOVE_PARTIAL_FAILURE");
      }
      if (!typeList) {
        for (const name of names) {
          if (colorMap(libraryID).has(name)) {
            setColorInternal(libraryID, name, false);
          }
        }
      }
      for (const item of affected) {
        const next = item._persistedTags.filter(
          (tag) => !(names.includes(tag.tag) && (!typeList || typeList.includes(tag.type))),
        );
        setItemTagsPersisted(item, next);
      }
      purgeUnusedGlobalTags();
      if (typeof faults.afterRemove === "function") {
        faults.afterRemove(libraryID, names, typeList, fixture);
      }
    },
  };

  const Items = {
    async getAsync(ids) {
      calls.getAsync.push(Array.isArray(ids) ? ids.slice() : [ids]);
      if (faults.getAsyncThrow) throw new Error("SECRET_GET_ASYNC_FAILURE");
      if (faults.getAsyncShape) return faults.getAsyncShape;
      if (Array.isArray(ids)) {
        return ids.map((id) => items.get(id) ?? false);
      }
      return items.get(ids) ?? false;
    },
    async getByLibraryAndKeyAsync(libraryID, key) {
      calls.getAsync.push([libraryID, key]);
      if (faults.getByKeyThrow) throw new Error("SECRET_GET_BY_KEY_FAILURE");
      return itemsByLibraryKey.get(libraryID + ":" + key) ?? false;
    },
    async reload(ids, types) {
      calls.reload.push({ ids: Array.isArray(ids) ? ids.slice() : [ids], types });
      if (faults.reloadThrow) throw new Error("SECRET_RELOAD_FAILURE");
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        const item = items.get(id);
        if (item) item._workingTags = clone(item._persistedTags);
      }
    },
  };

  const SyncedSettings = {
    async get(libraryID, key) {
      if (key !== "tagColors") return undefined;
      if (faults.syncedGetThrow) throw new Error("SECRET_SYNCED_GET_FAILURE");
      if (faults.syncedGetShape !== undefined) return faults.syncedGetShape;
      if (typeof faults.syncedGetTransform === "function") {
        return faults.syncedGetTransform(rawColors(libraryID), libraryID);
      }
      return rawColors(libraryID);
    },
  };

  const Zotero = {
    Prefs: {
      get(key, fallback) {
        if (key === PREF_KEY) return prefs.has(key) ? prefs.get(key) : fallback;
        return fallback;
      },
    },
    Libraries: {
      userLibraryID: 1,
      getAll: () => [...libraries.values()],
      get: (id) => libraries.get(id) || false,
    },
    Groups: {
      getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : false),
      getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : false),
    },
    Tags,
    Items,
    SyncedSettings,
  };

  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    logError: (...args) => logs.push(args.map(String).join(" ")),
    debug() {},
  };
  globalThis.Zotero = Zotero;

  const fixture = {
    Zotero,
    prefs,
    calls,
    faults,
    libraries,
    items,
    logs,
    addItem,
    libraryItems,
    rawColors,
    writeRawColors,
    setColorInternal,
    setItemTagsPersisted,
    setPref(value) {
      if (value === undefined) prefs.delete(PREF_KEY);
      else prefs.set(PREF_KEY, value);
    },
    entriesFor(libraryID, key) {
      const item = itemsByLibraryKey.get(libraryID + ":" + key);
      return item ? clone(item._persistedTags) : null;
    },
    allEntries(libraryID) {
      return libraryItems(libraryID).map((item) => ({
        id: item.id,
        key: item.key,
        tags: clone(item._persistedTags),
      }));
    },
    colorsRaw(libraryID) {
      return rawColors(libraryID) ?? [];
    },
  };
  return fixture;
}

export function makeRpc(server) {
  let seq = 0;
  return {
    async raw(name, args = {}) {
      const response = await server.processRequest({
        jsonrpc: "2.0",
        id: ++seq,
        method: "tools/call",
        params: { name, arguments: args },
      });
      if (response.error) return { channel: "rpc", error: response.error };
      const text = response.result.content[0].text;
      return { channel: "ok", data: JSON.parse(text) };
    },
  };
}
