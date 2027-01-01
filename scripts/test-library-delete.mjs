// Synthetic tests for library_delete (M10). Runs entirely on in-memory mock
// Zotero objects; no live Zotero, profile, database, file system library data
// or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");
const HEX32 = /^[0-9a-f]{32}$/;
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';
const READ_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings", "operation_log", "review_coverage",
  "audit_library", "batch_task",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status",
];
const WRITE_TOOLS = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings", "undo", "record_paper_decisions",
  "batch_task_control", "papervault_export",
];
const ALL_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "create_collection", "update_collection",
  "delete_collection", "add_items_to_collection", "remove_items_from_collection",
  "get_item_abstract", "write_note", "write_tag", "write_metadata", "write_item",
  "get_tags", "get_item_types", "get_saved_searches", "preview_import",
  "preview_bibliography_import", "preview_identifiers", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "library_cite", "library_settings", "write_library_settings", "operation_log", "undo", "review_coverage", "record_paper_decisions",
  "audit_library", "batch_task", "batch_task_control",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export",
];

async function bundle(relPath) {
  const { outputFiles } = await build({
    entryPoints: [join(MODULES, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
}

const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
const toolAccess = await bundle("toolAccess.ts");
const objectLocator = await bundle("objectLocator.ts");
let deleteModulePromise;
function loadDeleteModule() {
  deleteModulePromise ??= bundle("libraryDelete.ts");
  return deleteModulePromise;
}

const ITEM_TYPES = { 1: "journalArticle", 2: "conferencePaper", 3: "book", 4: "manuscript", 5: "report" };
const TYPE_ID_BY_NAME = Object.fromEntries(Object.entries(ITEM_TYPES).map(([k, v]) => [v, Number(k)]));
const FIELDS = { title: 1, date: 2, abstractNote: 3, language: 4, shortTitle: 5, extra: 6, DOI: 7, ISBN: 8, ISSN: 9, PMID: 10 };
const VALID_FIELDS = {
  journalArticle: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISSN", "PMID"],
  conferencePaper: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISSN"],
  book: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "ISBN"],
  manuscript: ["title", "date", "abstractNote", "language", "shortTitle", "extra"],
  report: ["title", "date", "abstractNote", "language", "shortTitle", "extra", "DOI", "ISSN"],
};
const ALLOWLIST = ["title", "date", "abstractNote", "language", "shortTitle", "extra"];

function setup(options = {}) {
  const logs = [];
  const store = {
    logs,
    libraries: new Map([
      [1, { libraryID: 1, editable: options.editable1 !== undefined ? options.editable1 : true, hasTrash: options.hasTrash1 !== undefined ? options.hasTrash1 : true }],
      [2, { libraryID: 2, editable: true, hasTrash: true }],
      [3, { libraryID: 3, editable: false, hasTrash: true }],
      [4, { libraryID: 4, editable: true, hasTrash: false }],
    ]),
    groupMap: new Map([[77, 2], [33, 3], [55, 99]]),
    records: new Map(),
    keyToId: new Map(),
    collections: new Map(),
    collectionKeyToId: new Map(),
    searches: new Map(),
    searchKeyToId: new Map(),
    cache: new Map(),
    collectionCache: new Map(),
    searchCache: new Map(),
    nextId: options.nextId || 500,
    nextCollectionId: options.nextCollectionId || 50,
    nextSearchId: options.nextSearchId || 70,
    deletedItems: new Set(),
    deletedCollections: new Set(),
    deletedSearches: new Set(),
    calls: {
      getByKey: 0, getAsyncItem: 0, getAll: 0, getByKeyCollection: 0, getAsyncCollection: 0,
      getByKeySearch: 0, getAsyncSearch: 0, loadAllData: 0, saveTx: 0, setterCalls: 0,
      freshReadback: 0, prefSets: 0, getAnnotations: 0,
    },
    annotationCalls: [],
    saveLog: [],
    opLog: [],
    setterLog: [],
    clock: 0,
    failWhen: null,
    rewriteAfterSave: null,
  };
  const pref = { value: options.pref !== undefined ? options.pref : true };
  store.pref = pref;

  function nextTimestamp() {
    store.clock++;
    return "2024-06-01T00:00:" + String(store.clock % 60).padStart(2, "0") + "." + String(store.clock).padStart(3, "0") + "Z";
  }
  function itemURI(rec) {
    return "urn:zotero:item:" + rec.key;
  }
  function maybeFail(kind, info) {
    if (store.failWhen && store.failWhen({ ...info, kind })) {
      throw new Error("NATIVE_SECRET_FAIL_88 " + kind);
    }
  }

  class MockBase {
    constructor(rec) {
      this._store = store;
      this._recId = rec.id;
      this.id = rec.id;
      this.key = rec.key;
      this.libraryID = rec.libraryID;
      this._loaded = false;
      this._loadFail = rec.loadFail === true;
      if (rec.omitLoadAllData) this.loadAllData = undefined;
      this._w = {};
    }
    _requireLoaded() {
      if (!this._loaded) throw new Error("NATIVE_SECRET_UNLOADED_44");
    }
    async loadAllData() {
      store.calls.loadAllData++;
      if (this._loadFail || store.records.get(this._recId)?.loadFail === true) {
        throw new Error("NATIVE_SECRET_LOAD_19");
      }
      this._loaded = true;
    }
    get deleted() { this._requireLoaded(); return this._w.deleted; }
    set deleted(value) {
      this._requireLoaded();
      store.calls.setterCalls++;
      store.setterLog.push({ kind: this._kind, id: this.id, field: "deleted", value });
      maybeFail("setter", { kind: this._kind, id: this.id, field: "deleted" });
      this._w.deleted = value;
    }
  }

  class MockAnnotation extends MockBase {
    constructor(rec) {
      super(rec);
      this._kind = "annotation";
      this._w = { annotationType: rec.annotationType || "highlight", annotationColor: rec.annotationColor || "#ffd400", annotationComment: rec.annotationComment || "", annotationText: rec.annotationText || "SECRET_ANNOTATION_TEXT", annotationPageLabel: rec.annotationPageLabel || "1" };
      this._parentItemID = rec.parentItemID;
      this._deleted = rec.deleted === true;
    }
    get parentItemID() { return this._parentItemID; }
    get annotationType() { this._requireLoaded(); return this._w.annotationType; }
    get annotationColor() { this._requireLoaded(); return this._w.annotationColor; }
    get annotationComment() { this._requireLoaded(); return this._w.annotationComment; }
    get annotationText() { this._requireLoaded(); return this._w.annotationText; }
    get annotationPageLabel() { this._requireLoaded(); return this._w.annotationPageLabel; }
    isAnnotation() { return true; }
    isNote() { return false; }
    isAttachment() { return false; }
    isRegularItem() { return false; }
  }

  class MockItem extends MockBase {
    constructor(rec) {
      super(rec);
      this._kind = rec.kind === "item" ? "item" : rec.kind;
      this._w = {
        deleted: rec.deleted === true,
        fields: { ...(rec.fields || {}) },
        dateAdded: rec.dateAdded || "2024-01-01T00:00:00Z",
        collectionIds: [...(rec.collectionIds || [])],
        tags: (rec.tags || []).map((t) => ({ ...t })),
        relations: (rec.relations || []).map((r) => ({ ...r })),
        parentItemID: rec.parentItemID !== undefined ? rec.parentItemID : null,
      };
      this._creatorsThrow = rec.creatorsThrow === true;
      this._fieldThrows = rec.fieldThrows || null;
      this.itemTypeID = rec.itemTypeID;
      if (rec.isFileAttachmentMode === "missing") this.isFileAttachment = undefined;
      else if (rec.isFileAttachmentMode === "nonFunction") this.isFileAttachment = true;
    }
    get attachmentLinkMode() {
      this._requireLoaded();
      const rec = store.records.get(this._recId);
      if (rec && rec.attachmentLinkMode !== undefined) return rec.attachmentLinkMode;
      return this._kind === "attachment" ? 0 : undefined;
    }
    get attachmentContentType() {
      this._requireLoaded();
      const rec = store.records.get(this._recId);
      if (rec && rec.attachmentContentType !== undefined) return rec.attachmentContentType;
      return this._kind === "attachment" ? "" : undefined;
    }
    // Faithful native semantics: only file attachments (linkMode !== LINKED_URL)
    // are file attachments; embedded images (linkMode 4) and stored/linked files
    // are file attachments, URL attachments are not.
    isFileAttachment() {
      this._requireLoaded();
      if (this._kind !== "attachment") return false;
      const rec = store.records.get(this._recId);
      if (rec && rec.isFileAttachmentMode === "throw") throw new Error("NATIVE_SECRET_FILEATT_77");
      if (rec && rec.isFileAttachmentMode === "value") return rec.isFileAttachmentValue;
      const lm = rec && rec.attachmentLinkMode !== undefined ? rec.attachmentLinkMode : 0;
      return lm !== 3;
    }
    get parentItemID() { this._requireLoaded(); return this._w.parentItemID; }
    set parentItemID(value) {
      this._requireLoaded();
      store.calls.setterCalls++;
      store.setterLog.push({ kind: this._kind, id: this.id, field: "parentItemID", value });
      maybeFail("setter", { kind: this._kind, id: this.id, field: "parentItemID" });
      this._w.parentItemID = value;
    }
    get dateAdded() { this._requireLoaded(); return this._w.dateAdded; }
    get dateModified() {
      this._requireLoaded();
      return store.records.get(this._recId).dateModified || "2024-01-01T00:00:00Z";
    }
    set dateAdded(value) {
      this._requireLoaded();
      store.calls.setterCalls++;
      store.setterLog.push({ kind: this._kind, id: this.id, field: "dateAdded", value });
      maybeFail("setter", { kind: this._kind, id: this.id, field: "dateAdded" });
      this._w.dateAdded = value;
    }
    isRegularItem() { return this._kind === "item"; }
    isAttachment() { return this._kind === "attachment"; }
    isNote() { return this._kind === "note"; }
    isAnnotation() { return false; }
    getField(field) {
      this._requireLoaded();
      if (this._fieldThrows && this._fieldThrows.includes(field)) throw new Error("NATIVE_SECRET_FIELD_31");
      return Object.prototype.hasOwnProperty.call(this._w.fields, field) && this._w.fields[field] !== null && this._w.fields[field] !== undefined
        ? String(this._w.fields[field])
        : "";
    }
    setField(field, value) {
      this._requireLoaded();
      store.calls.setterCalls++;
      store.opLog.push({ op: "setField", id: this.id, key: this.key, field });
      store.setterLog.push({ kind: this._kind, id: this.id, field, value: undefined });
      maybeFail("setField", { kind: this._kind, id: this.id, field });
      this._w.fields[field] = value;
    }
    getCreators() {
      this._requireLoaded();
      if (this._creatorsThrow) throw new Error("NATIVE_SECRET_CREATORS_64");
      const rec = store.records.get(this._recId);
      return (rec.creators || []).map((c) => ({ ...c }));
    }
    getNote() {
      this._requireLoaded();
      return store.records.get(this._recId).noteHtml || "";
    }
    _childIds(kind, includeTrashed) {
      return [...store.records.values()]
        .filter((r) => r.kind === kind && r.parentItemID === this._recId && (includeTrashed || r.deleted !== true))
        .sort((a, b) => a.id - b.id)
        .map((r) => r.id);
    }
    getNotes(includeTrashed) { this._requireLoaded(); return this._childIds("note", includeTrashed); }
    getAttachments(includeTrashed) { this._requireLoaded(); return this._childIds("attachment", includeTrashed); }
    getAnnotations(includeTrashed) {
      this._requireLoaded();
      store.calls.getAnnotations++;
      store.annotationCalls.push({ id: this.id, key: this.key, includeTrashed });
      const rec = store.records.get(this._recId);
      if (this._kind === "attachment") {
        const lm = rec && rec.attachmentLinkMode !== undefined ? rec.attachmentLinkMode : 0;
        if (rec && rec.getAnnotationsMode === "throw") throw new Error("NATIVE_SECRET_ANN_88");
        // Faithful native semantics: getAnnotations() throws for non-file
        // attachments (URL/linked-URL attachments, linkMode 3).
        if (lm === 3) throw new Error("getAnnotations() can only be called on file attachments");
        if (rec && rec.getAnnotationsMode === "nonArray") return { unexpected: true };
      }
      return [...store.records.values()]
        .filter((r) => r.kind === "annotation" && r.parentItemID === this._recId && (includeTrashed || r.deleted !== true))
        .sort((a, b) => a.id - b.id)
        .map((r) => store.annotationObject(r.id));
    }
    getCollections(includeTrashed) {
      this._requireLoaded();
      return this._w.collectionIds.filter((cid) => includeTrashed || store.collections.get(cid)?.deleted !== true);
    }
    getTags() {
      this._requireLoaded();
      const rec = store.records.get(this._recId);
      if (rec && rec.getTagsMode === "throw") throw new Error("NATIVE_SECRET_GETTAGS_55");
      if (rec && rec.getTagsMode === "nonArray") return { unexpected: true };
      if (rec && rec.rawTags !== undefined) return rec.rawTags;
      if (rec && rec.nativeTagShape === true) {
        // Faithful native semantics: Zotero.Tags.cleanData omits the type
        // property for manual tags (type 0), while automatic tags keep type 1.
        return this._w.tags.map((t) => (
          t.type === 0 || t.type === undefined || t.type === null
            ? { tag: t.tag }
            : { tag: t.tag, type: t.type }
        ));
      }
      return this._w.tags.map((t) => ({ ...t }));
    }
    getRelations() { this._requireLoaded(); return this._w.relations.map((r) => ({ ...r })); }
    addToCollection(collectionID) {
      this._requireLoaded();
      store.opLog.push({ op: "addToCollection", id: this.id, key: this.key, collectionID });
      maybeFail("addToCollection", { kind: this._kind, id: this.id, collectionID });
      if (!this._w.collectionIds.includes(collectionID)) this._w.collectionIds.push(collectionID);
    }
    removeFromCollection(collectionID) {
      this._requireLoaded();
      store.opLog.push({ op: "removeFromCollection", id: this.id, key: this.key, collectionID });
      maybeFail("removeFromCollection", { kind: this._kind, id: this.id, collectionID });
      this._w.collectionIds = this._w.collectionIds.filter((id) => id !== collectionID);
    }
    addTag(tag, type) {
      this._requireLoaded();
      store.opLog.push({ op: "addTag", id: this.id, key: this.key, type });
      maybeFail("addTag", { kind: this._kind, id: this.id, type });
      const existing = this._w.tags.find((t) => t.tag === tag);
      if (existing) existing.type = type;
      else this._w.tags.push({ tag, type });
    }
    removeTag(tag) {
      this._requireLoaded();
      store.opLog.push({ op: "removeTag", id: this.id, key: this.key });
      maybeFail("removeTag", { kind: this._kind, id: this.id });
      this._w.tags = this._w.tags.filter((t) => t.tag !== tag);
    }
    addRelation(predicate, object) {
      this._requireLoaded();
      store.opLog.push({ op: "addRelation", id: this.id, key: this.key });
      maybeFail("addRelation", { kind: this._kind, id: this.id });
      if (!this._w.relations.some((r) => r.predicate === predicate && r.object === object)) {
        this._w.relations.push({ predicate, object });
      }
    }
    removeRelation(predicate, object) {
      this._requireLoaded();
      store.opLog.push({ op: "removeRelation", id: this.id, key: this.key });
      maybeFail("removeRelation", { kind: this._kind, id: this.id });
      this._w.relations = this._w.relations.filter((r) => !(r.predicate === predicate && r.object === object));
    }
    async saveTx(...args) {
      this._requireLoaded();
      const info = { type: "item", kind: this._kind, id: this.id, key: this.key, args };
      store.calls.saveTx++;
      store.saveLog.push(info);
      const saveFailInfo = { kind: "saveTx", id: this.id };
      const willFail = store.failWhen ? !!store.failWhen(saveFailInfo) : false;
      if (willFail && store.persistThenThrow !== true) {
        throw new Error("NATIVE_SECRET_FAIL_88 saveTx");
      }
      const rec = store.records.get(this._recId);
      if (!rec) throw new Error("NATIVE_SECRET_NO_RECORD");
      rec.fields = { ...this._w.fields };
      rec.dateAdded = this._w.dateAdded;
      rec.collectionIds = [...this._w.collectionIds];
      rec.tags = this._w.tags.map((t) => ({ ...t }));
      rec.relations = this._w.relations.map((r) => ({ ...r }));
      rec.parentItemID = this._w.parentItemID;
      rec.deleted = this._w.deleted === true;
      if (this._kind === "item") {
        if (rec.deleted) {
          store.deletedItems.add(this.id);
        } else {
          store.deletedItems.delete(this.id);
          const uri = itemURI(rec);
          for (const other of store.records.values()) {
            if (other.id === this.id) continue;
            if (!Array.isArray(other.relations)) continue;
            const before = other.relations.length;
            other.relations = other.relations.filter((r) => !(r.predicate === "dc:replaces" && r.object === uri));
            if (other.relations.length !== before) store.opsReplacesRemoved = (store.opsReplacesRemoved || 0) + 1;
          }
        }
      }
      rec.dateModified = nextTimestamp();
      if (store.rewriteAfterSave) store.rewriteAfterSave(rec, this._kind, store);
      if (willFail) {
        throw new Error("NATIVE_SECRET_FAIL_88 saveTx");
      }
      return true;
    }
  }

  class MockCollection extends MockBase {
    constructor(rec) {
      super(rec);
      this._kind = "collection";
      this._w = { deleted: rec.deleted === true, name: rec.name, parentID: rec.parentID ?? null, parentKey: rec.parentKey ?? null };
    }
    get name() { this._requireLoaded(); return this._w.name; }
    get parentID() { this._requireLoaded(); return this._w.parentID; }
    get parentKey() { this._requireLoaded(); return this._w.parentKey; }
    get dateModified() { return store.collections.get(this._recId).dateModified || "2024-01-01T00:00:00Z"; }
    getChildCollections(asIDs, includeTrashed) {
      this._requireLoaded();
      const ids = [...store.collections.values()]
        .filter((c) => c.parentID === this._recId && (includeTrashed || c.deleted !== true))
        .sort((a, b) => a.id - b.id)
        .map((c) => c.id);
      return asIDs === false ? ids.map((id) => store.collectionObject(id)) : ids;
    }
    getChildItems(asIDs) {
      this._requireLoaded();
      const ids = [...store.records.values()]
        .filter((r) => r.kind === "item" && r.libraryID === this.libraryID && (r.collectionIds || []).includes(this._recId))
        .sort((a, b) => a.id - b.id)
        .map((r) => r.id);
      return asIDs === false ? ids.map((id) => store.itemObject(id)) : ids;
    }
    saveTx(...args) {
      this._requireLoaded();
      const info = { type: "collection", kind: "collection", id: this.id, key: this.key, args };
      store.calls.saveTx++;
      store.saveLog.push(info);
      maybeFail("saveTx", { kind: "collection", id: this.id });
      const rec = store.collections.get(this._recId);
      if (!rec) throw new Error("NATIVE_SECRET_NO_COLLECTION");
      rec.deleted = this._w.deleted === true;
      if (rec.deleted) {
        // Native Collection#trash puts the collection and live descendants in
        // deletedCollections; it never changes collectionItems or items.
        const visit = (id) => {
          const c = store.collections.get(id);
          if (!c) return;
          if (c.deleted !== true) {
            c.deleted = true;
            store.deletedCollections.add(id);
          }
          for (const child of store.collections.values()) {
            if (child.parentID === id && child.deleted !== true) visit(child.id);
          }
        };
        visit(rec.id);
        store.deletedCollections.add(rec.id);
      } else {
        // Native restore only removes this collection's own deleted flag.
        store.deletedCollections.delete(rec.id);
      }
      rec.dateModified = nextTimestamp();
      if (store.rewriteAfterSave) store.rewriteAfterSave(rec, "collection", store);
      return true;
    }
  }

  class MockSearch extends MockBase {
    constructor(rec) {
      super(rec);
      this._kind = "search";
      this._w = { deleted: rec.deleted === true, name: rec.name, joinMode: rec.joinMode || "all", conditions: (rec.conditions || []).map((c) => ({ ...c })) };
    }
    get name() { this._requireLoaded(); return this._w.name; }
    get joinMode() { this._requireLoaded(); return this._w.joinMode; }
    get dateModified() { return store.searches.get(this._recId).dateModified || "2024-01-01T00:00:00Z"; }
    getConditions() {
      this._requireLoaded();
      return this._w.conditions.map((c, i) => ({ ...c, condition: c.condition, operator: c.operator, value: c.value, mode: c.mode ?? false, _index: i }));
    }
    saveTx(...args) {
      this._requireLoaded();
      const info = { type: "search", kind: "search", id: this.id, key: this.key, args };
      store.calls.saveTx++;
      store.saveLog.push(info);
      maybeFail("saveTx", { kind: "search", id: this.id });
      const rec = store.searches.get(this._recId);
      if (!rec) throw new Error("NATIVE_SECRET_NO_SEARCH");
      rec.deleted = this._w.deleted === true;
      if (rec.deleted) store.deletedSearches.add(this.id);
      else store.deletedSearches.delete(this.id);
      rec.dateModified = nextTimestamp();
      if (store.rewriteAfterSave) store.rewriteAfterSave(rec, "search", store);
      return true;
    }
  }

  store.itemObject = (id, fresh) => {
    if (!fresh && store.cache.has(id)) return store.cache.get(id);
    const rec = store.records.get(id);
    if (!rec) return null;
    let obj;
    if (rec.kind === "annotation") obj = new MockAnnotation(rec);
    else obj = new MockItem(rec);
    if (!fresh) store.cache.set(id, obj);
    return obj;
  };
  store.annotationObject = (id) => store.itemObject(id);
  store.collectionObject = (id, fresh) => {
    if (!fresh && store.collectionCache.has(id)) return store.collectionCache.get(id);
    const rec = store.collections.get(id);
    if (!rec) return null;
    const obj = new MockCollection(rec);
    if (!fresh) store.collectionCache.set(id, obj);
    return obj;
  };
  store.searchObject = (id, fresh) => {
    if (!fresh && store.searchCache.has(id)) return store.searchCache.get(id);
    const rec = store.searches.get(id);
    if (!rec) return null;
    const obj = new MockSearch(rec);
    if (!fresh) store.searchCache.set(id, obj);
    return obj;
  };

  store.addItem = (key, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextId++;
    const itemType = overrides.itemType || "journalArticle";
    const rec = {
      kind: overrides.kind || "item",
      id, key, libraryID: overrides.libraryID ?? 1,
      itemType, itemTypeID: overrides.itemTypeID ?? TYPE_ID_BY_NAME[itemType] ?? 1,
      deleted: overrides.deleted === true,
      fields: {
        title: overrides.title !== undefined ? overrides.title : "SECRET_TITLE_" + key,
        date: overrides.date !== undefined ? overrides.date : "2020",
        abstractNote: overrides.abstractNote !== undefined ? overrides.abstractNote : "SECRET_ABS_" + key,
        language: overrides.language !== undefined ? overrides.language : "en",
        shortTitle: overrides.shortTitle !== undefined ? overrides.shortTitle : "",
        extra: overrides.extra !== undefined ? overrides.extra : "",
        ...(overrides.fields || {}),
      },
      creators: overrides.creators !== undefined ? overrides.creators : [{ firstName: "Sec", lastName: "Ret", creatorType: "author", creatorTypeID: 1 }],
      collectionIds: [...(overrides.collectionIds || [])],
      tags: (overrides.tags || []).map((t) => ({ ...t })),
      relations: (overrides.relations || []).map((r) => ({ ...r })),
      dateAdded: overrides.dateAdded !== undefined ? overrides.dateAdded : "2020-01-01T00:00:00Z",
      dateModified: "2024-01-01T00:00:00Z",
      parentItemID: overrides.parentItemID !== undefined ? overrides.parentItemID : null,
      noteHtml: overrides.noteHtml,
      fieldThrows: overrides.fieldThrows || null,
      creatorsThrow: overrides.creatorsThrow === true,
      loadFail: overrides.loadFail === true,
      omitLoadAllData: overrides.omitLoadAllData === true,
      attachmentLinkMode: overrides.attachmentLinkMode,
      attachmentContentType: overrides.attachmentContentType,
      isFileAttachmentMode: overrides.isFileAttachmentMode,
      isFileAttachmentValue: overrides.isFileAttachmentValue,
      getAnnotationsMode: overrides.getAnnotationsMode,
      nativeTagShape: overrides.nativeTagShape === true,
      rawTags: overrides.rawTags,
      getTagsMode: overrides.getTagsMode,
    };
    store.records.set(id, rec);
    if (!store.keyToId.has(rec.libraryID + ":" + key)) store.keyToId.set(rec.libraryID + ":" + key, id);
    return rec;
  };
  store.addNote = (key, parentId, overrides = {}) => store.addItem(key, {
    kind: "note", parentItemID: parentId, itemType: "note",
    noteHtml: overrides.noteHtml !== undefined ? overrides.noteHtml : "<p>SECRET_NOTE_" + key + "</p>",
    ...overrides,
  });
  store.addAttachment = (key, parentId, overrides = {}) => {
    const rec = store.addItem(key, {
      kind: "attachment", parentItemID: parentId, itemType: "attachment",
      ...overrides,
    });
    const anns = overrides.annotations || [];
    for (const ann of anns) {
      store.addAnnotation(ann.key || ("AN" + key), rec.id, ann);
    }
    return rec;
  };
  store.addAnnotation = (key, parentId, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextId++;
    const rec = {
      kind: "annotation", id, key, libraryID: overrides.libraryID ?? 1, parentItemID: parentId,
      deleted: overrides.deleted === true,
      annotationType: overrides.annotationType || "highlight",
      annotationColor: overrides.annotationColor || "#ffd400",
      annotationComment: overrides.annotationComment !== undefined ? overrides.annotationComment : "SECRET_COMMENT_" + key,
      annotationText: overrides.annotationText !== undefined ? overrides.annotationText : "SECRET_ANNOT_TEXT_" + key,
      annotationPageLabel: overrides.annotationPageLabel || "1",
    };
    store.records.set(id, rec);
    if (!store.keyToId.has(rec.libraryID + ":" + key)) store.keyToId.set(rec.libraryID + ":" + key, id);
    return rec;
  };
  store.addCollection = (key, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextCollectionId++;
    const rec = {
      id, key, libraryID: overrides.libraryID ?? 1,
      name: overrides.name !== undefined ? overrides.name : "SECRET_COLLECTION_" + key,
      parentID: overrides.parentID !== undefined ? overrides.parentID : null,
      parentKey: overrides.parentKey !== undefined ? overrides.parentKey : null,
      deleted: overrides.deleted === true,
      dateModified: "2024-01-01T00:00:00Z",
    };
    store.collections.set(id, rec);
    if (!store.collectionKeyToId.has(rec.libraryID + ":" + key)) store.collectionKeyToId.set(rec.libraryID + ":" + key, id);
    return rec;
  };
  store.addSearch = (key, overrides = {}) => {
    const id = overrides.id !== undefined ? overrides.id : store.nextSearchId++;
    const rec = {
      id, key, libraryID: overrides.libraryID ?? 1,
      name: overrides.name !== undefined ? overrides.name : "SECRET_SEARCH_" + key,
      joinMode: overrides.joinMode || "all",
      conditions: overrides.conditions || [
        { condition: "title", operator: "contains", value: "SECRET_CONDITION_" + key, mode: false },
      ],
      deleted: overrides.deleted === true,
      dateModified: "2024-01-01T00:00:00Z",
      loadFail: overrides.loadFail === true,
      omitLoadAllData: overrides.omitLoadAllData === true,
    };
    store.searches.set(id, rec);
    if (!store.searchKeyToId.has(rec.libraryID + ":" + key)) store.searchKeyToId.set(rec.libraryID + ":" + key, id);
    return rec;
  };

  const Items = {
    async getByLibraryAndKeyAsync(libraryID, key) {
      store.calls.getByKey++;
      const id = store.keyToId.get(libraryID + ":" + key);
      if (id === undefined) return null;
      const rec = store.records.get(id);
      if (!rec || rec.libraryID !== libraryID) return null;
      return store.itemObject(id);
    },
    async getAsync(idOrIds, opts) {
      if (Array.isArray(idOrIds)) return idOrIds.map((id) => store.itemObject(id));
      store.calls.getAsyncItem++;
      const fresh = !!(opts && opts.noCache);
      if (fresh) store.calls.freshReadback++;
      return store.itemObject(idOrIds, fresh);
    },
    unload(id) { store.cache.delete(id); },
    registerObject(obj) { if (obj && obj.id !== undefined) store.cache.set(obj.id, obj); },
    async getAll(libraryID, onlyTopLevel, includeDeleted, asIDs) {
      store.calls.getAll++;
      const rows = [...store.records.values()]
        .filter((r) => r.libraryID === libraryID && r.kind !== "annotation")
        .filter((r) => includeDeleted || r.deleted !== true)
        .sort((a, b) => a.id - b.id);
      return asIDs ? rows.map((r) => r.id) : rows.map((r) => store.itemObject(r.id));
    },
  };
  const Collections = {
    async getByLibraryAndKeyAsync(libraryID, key) {
      store.calls.getByKeyCollection++;
      const id = store.collectionKeyToId.get(libraryID + ":" + key);
      if (id === undefined) return null;
      const rec = store.collections.get(id);
      if (!rec || rec.libraryID !== libraryID) return null;
      return store.collectionObject(id);
    },
    async getAsync(id, opts) {
      store.calls.getAsyncCollection++;
      const fresh = !!(opts && opts.noCache);
      if (fresh) store.calls.freshReadback++;
      return store.collectionObject(id, fresh);
    },
    get(id) { return store.collectionObject(id); },
    unload(id) { store.collectionCache.delete(id); },
    registerObject(obj) { if (obj && obj.id !== undefined) store.collectionCache.set(obj.id, obj); },
  };
  const Searches = {
    async getByLibraryAndKeyAsync(libraryID, key) {
      store.calls.getByKeySearch++;
      const id = store.searchKeyToId.get(libraryID + ":" + key);
      if (id === undefined) return null;
      const rec = store.searches.get(id);
      if (!rec || rec.libraryID !== libraryID) return null;
      return store.searchObject(id);
    },
    async getAsync(id, opts) {
      store.calls.getAsyncSearch++;
      const fresh = !!(opts && opts.noCache);
      if (fresh) store.calls.freshReadback++;
      return store.searchObject(id, fresh);
    },
    unload(id) { store.searchCache.delete(id); },
    registerObject(obj) { if (obj && obj.id !== undefined) store.searchCache.set(obj.id, obj); },
  };

  const Zotero = {
    Prefs: {
      get(key, fallback) { return key === PREF_KEY ? pref.value : fallback; },
      set(key) { if (key === PREF_KEY) store.calls.prefSets++; return true; },
    },
    Libraries: {
      userLibraryID: 1,
      get(id) {
        if (store.librariesMissing) throw new Error("NATIVE_SECRET_LIB_71");
        return store.libraries.get(id);
      },
    },
    Groups: {
      getLibraryIDFromGroupID(groupID) {
        if (store.groupsMissing) throw new Error("NATIVE_SECRET_GROUP_71");
        return store.groupMap.get(groupID) ?? null;
      },
    },
    Items,
    Collections,
    Searches,
    ItemTypes: { getName(id) { return ITEM_TYPES[id] ?? null; }, getID(name) { return TYPE_ID_BY_NAME[name] ?? false; } },
    ItemFields: {
      getID(name) { return FIELDS[name] ?? false; },
      isValidForType(fieldID, itemTypeID) {
        const typeName = ITEM_TYPES[itemTypeID];
        const fieldName = Object.keys(FIELDS).find((k) => FIELDS[k] === fieldID);
        return !!typeName && !!fieldName && (VALID_FIELDS[typeName] || []).includes(fieldName);
      },
    },
    Relations: { replacedItemPredicate: "dc:replaces" },
    URI: { getItemURI(item) { return "urn:zotero:item:" + item.key; } },
  };
  store.Zotero = Zotero;
  store.rpcSeq = 0;
  store.server = new StreamableMCPServer();
  store.rpc = async (method, params = {}) => {
    const id = ++store.rpcSeq;
    return store.server.processRequest({ jsonrpc: "2.0", id, method, params });
  };
  store.call = async (name, args) => {
    const body = await store.rpc("tools/call", { name, arguments: args });
    if (body.error) {
      return { channel: "rpc", code: body.error.code, message: body.error.message, data: body.error.data, body };
    }
    const content = body.result && body.result.content && body.result.content[0];
    let data = null;
    try { data = JSON.parse(content.text); } catch {}
    return { channel: "ok", data, body };
  };
  globalThis.Zotero = Zotero;
  globalThis.ztoolkit = {
    log: (...parts) => { logs.push(parts.map(String).join(" ")); },
    logError: (...parts) => { logs.push(parts.map(String).join(" ")); },
    debug() {},
  };
  return store;
}

function itemURI(key) { return "urn:zotero:item:" + key; }

async function okCall(store, args) {
  const r = await store.call("library_delete", args);
  assert.equal(r.channel, "ok", `${JSON.stringify(args)} -> ${r.message} ${JSON.stringify(r.data)}`);
  return r.data;
}
async function rpcCode(store, args, code) {
  const r = await store.call("library_delete", args);
  assert.equal(r.channel, "rpc", `${JSON.stringify(args)} expected rpc ${code}, got ${JSON.stringify(r.data)}`);
  assert.equal(r.code, -32603);
  assert.equal(r.data?.code, code, `expected ${code}, got ${JSON.stringify(r.data)}`);
  assert.ok(r.message.startsWith(`Error executing library_delete: ${code}: `), "message template: " + r.message);
  assert.equal(r.result, undefined);
  return r;
}
function assertNoLeak(value, sentinels, label = "") {
  const text = JSON.stringify(value);
  for (const s of sentinels) assert.equal(text.includes(s), false, `${label} leaked ${s}`);
}
function noMutation(store, label = "") {
  assert.equal(store.calls.saveTx, 0, label + " saveTx");
  assert.equal(store.calls.setterCalls, 0, label + " setterCalls");
  assert.equal(store.opLog.length, 0, label + " operations");
}

function simpleItemFixture(options = {}) {
  const store = setup(options);
  const col1 = store.addCollection("COL00001", { id: 10 });
  const col2 = store.addCollection("COL00002", { id: 11 });
  const item = store.addItem("ITEM0001", {
    id: 100,
    collectionIds: [col1.id],
    tags: [{ tag: "SECRET_TAG_A", type: 0 }, { tag: "SECRET_TAG_B", type: 1 }],
    relations: [{ predicate: "dc:relation", object: "urn:other:thing" }],
  });
  const note = store.addNote("NOTE0001", item.id, { id: 200 });
  const att = store.addAttachment("ATT00001", item.id, {
    id: 210,
    annotations: [{ key: "ANN00001", id: 220, annotationComment: "SECRET_NOTE_COMMENT_1", annotationText: "SECRET_ANNOT_TEXT_1" }],
  });
  return { store, item, note, att, col1, col2 };
}

// ---------------------------------------------------------------------------
// Registry, schema, gating, early branch
// ---------------------------------------------------------------------------
test("M10 library_delete: registry and three lists keep 30 read order (old reads + 2.3 reads) and append library_delete as 16th write (51 enabled)", async () => {
  assert.deepEqual(Object.keys(toolAccess.TOOL_ACCESS), ALL_TOOLS);
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(READ_TOOLS[19], "library_cite");
  assert.equal(READ_TOOLS[22], "review_coverage");
  assert.equal(WRITE_TOOLS.length, 21);
  assert.equal(WRITE_TOOLS[18], "record_paper_decisions");
  assert.equal(WRITE_TOOLS[15], "library_delete");
  assert.equal(WRITE_TOOLS[20], "papervault_export");
  assert.equal(toolAccess.TOOL_ACCESS.library_delete, "write");
  assert.equal("library_update" in toolAccess.TOOL_ACCESS, false);
  const store = setup({ pref: false });
  const disabled = await store.rpc("tools/list", {});
  assert.deepEqual(disabled.result.tools.map((t) => t.name), READ_TOOLS);
  assert.equal(disabled.result.tools.some((t) => t.name === "library_delete"), false);
  assert.equal(store.server.getStatus().availableTools.length, 30);
  store.pref.value = true;
  const enabled = await store.rpc("tools/list", {});
  const names = enabled.result.tools.map((t) => t.name);
  assert.deepEqual(names, ALL_TOOLS);
  assert.equal(names.length, 51);
  assert.equal(names[40], "review_coverage");
  assert.equal(names[41], "record_paper_decisions");
  assert.equal(names[34], "library_delete");
  assert.equal(names[35], "library_cite");
  assert.equal(names[32], "annotate_pdf");
  assert.equal(names[33], "reader_open");
  assert.equal(store.server.getStatus().availableTools.length, 51);
  assert.deepEqual(store.server.getStatus().availableTools, ALL_TOOLS);
  const defs = store.server.getToolDefinitions();
  assert.equal(defs.length, 51);
  assert.equal(defs[35].name, "library_cite");
  const del = defs.find((t) => t.name === "library_delete");
  assert.ok(del && typeof del.description === "string" && del.description.length > 200);
  assert.equal(del.inputSchema.type, "object");
  assert.equal(del.inputSchema.additionalProperties, false);
  assert.deepEqual(del.inputSchema.required, ["action"]);
  assert.equal(del.inputSchema.properties.permanent, undefined);
  assert.equal(del.inputSchema.properties.erase, undefined);
  assert.equal(del.inputSchema.properties.deleteItems, undefined);
  assert.equal(del.inputSchema.properties.libraryRef.pattern, "^(user|group/[1-9][0-9]*)$");
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(del.inputSchema);
  const valid = [
    { action: "trash", targetType: "item", itemKey: "ITEM0001" },
    { action: "restore", targetType: "collection", collectionKey: "COL00001" },
    { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" },
    { action: "restore", targetType: "savedSearch", savedSearchID: 70 },
    { action: "restore", targetType: "savedSearch", savedSearchKey: "SSSS0001", savedSearchID: 70 },
    { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], fieldChoices: { title: "ITEM0002" }, acknowledgeWeakMatch: true },
    { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: "a".repeat(32), libraryID: 1, libraryRef: "user" },
  ];
  for (const arg of valid) assert.equal(validate(arg), true, JSON.stringify(arg) + " " + JSON.stringify(validate.errors));
  const invalid = [
    {},
    { action: "erase", targetType: "item", itemKey: "X" },
    { action: "trash", targetType: "item", itemKey: "X", permanent: true },
    { action: "trash", targetType: "item", itemKey: "X", erase: true },
    { action: "trash", targetType: "item", itemKey: "X", deleteItems: true },
    { action: "trash", targetType: "item", itemKey: "X", force: true },
    { action: "trash", targetType: "item", itemKey: "X", extra: 1 },
    { action: "trash", targetType: "bad", itemKey: "X" },
    { action: "merge", primaryKey: "A", otherKeys: [] },
    { action: "merge", primaryKey: "A", otherKeys: ["B"], fieldChoices: { unknown: "B" } },
    { action: "merge", primaryKey: "A", otherKeys: ["B"], targetType: "item" },
    { action: "trash", targetType: "item", itemKey: "X", execute: true, expectedDigest: "short" },
    { action: "trash", targetType: "item", itemKey: "X", libraryRef: "group/0" },
  ];
  for (const arg of invalid) assert.equal(validate(arg), false, JSON.stringify(arg));
  // describeLocators must not inject numeric locators into library_delete.
  const fake = { name: "library_delete", inputSchema: JSON.parse(JSON.stringify(del.inputSchema)) };
  objectLocator.describeLocators(fake);
  assert.deepEqual(Object.keys(fake.inputSchema.properties).sort(), Object.keys(del.inputSchema.properties).sort());
  assert.equal(fake.inputSchema.properties.itemID, undefined);
  assert.equal(fake.inputSchema.properties.collectionID, undefined);
});

test("M10 library_delete: write-disabled gate rejects every direct form before parsing or object lookup with no echo", async () => {
  const { store } = simpleItemFixture({ pref: false });
  const sentinel = "M10DEL_SENTINEL_RAW_99";
  const calls = [
    ["trash_item_preview", { action: "trash", targetType: "item", itemKey: "ITEM0001" }],
    ["trash_collection_preview", { action: "trash", targetType: "collection", collectionKey: "COL00001" }],
    ["trash_search_preview", { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" }],
    ["restore_item_preview", { action: "restore", targetType: "item", itemKey: "ITEM0001" }],
    ["restore_collection_preview", { action: "restore", targetType: "collection", collectionKey: "COL00001" }],
    ["restore_search_preview", { action: "restore", targetType: "savedSearch", savedSearchID: 70 }],
    ["merge_preview", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"] }],
    ["merge_fake_digest", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], execute: true, expectedDigest: "a".repeat(32) }],
    ["invalid_action", { action: "delete", targetType: "item", itemKey: sentinel, extra: sentinel }],
    ["permanent_field", { action: "trash", targetType: "item", itemKey: "ITEM0001", permanent: true }],
    ["unknown_field", { action: "trash", targetType: "item", itemKey: "ITEM0001", unknown: sentinel }],
    ["mixed_fields", { action: "trash", targetType: "item", itemKey: sentinel, primaryKey: sentinel }],
    ["non_object", sentinel],
    ["array", [sentinel]],
    ["null", null],
  ];
  for (const [label, args] of calls) {
    const r = await store.call("library_delete", args);
    assert.equal(r.channel, "rpc", label + " channel");
    assert.equal(r.code, -32603, label);
    assert.equal(r.message, "Error executing library_delete: " + DISABLED_MESSAGE, label);
    assert.equal(r.result, undefined, label);
    assertNoLeak({ message: r.message, data: r.data }, [sentinel], label);
  }
  assert.equal(store.calls.getByKey, 0);
  assert.equal(store.calls.getAsyncItem, 0);
  assert.equal(store.calls.getByKeyCollection, 0);
  assert.equal(store.calls.getByKeySearch, 0);
  assert.equal(store.calls.loadAllData, 0);
  noMutation(store);
});

test("M10 library_delete: early branch runs before resolveLocators and never injects or consults locators", async () => {
  const store = setup({ pref: true });
  const sentinel = "M10DEL_EARLY_SENTINEL";
  // library_delete does not accept numeric itemID; locator resolution must not
  // look up itemID=999 or convert it into itemKey.
  const r = await rpcCode(store, { action: "trash", targetType: "item", itemKey: sentinel, itemID: 999 }, "invalid_request");
  assert.equal(store.calls.getAsyncItem, 0);
  assert.equal(store.calls.getByKey, 0);
  assertNoLeak(r, [sentinel]);
  // resolveLocators returns the input untouched for library_delete.
  const args = { action: "trash", targetType: "item", itemKey: "ITEM0001", itemID: 999, libraryRef: "user" };
  const resolved = await objectLocator.resolveLocators("library_delete", args);
  assert.deepEqual(resolved, args);
  assert.equal(store.calls.getAsyncItem, 0);
  const source = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  const early = source.indexOf("if (name === 'library_delete')");
  const resolver = source.indexOf("const args = await resolveLocators(name, input)");
  assert.ok(early > 0 && resolver > early, "library_delete early branch precedes resolveLocators");
});

// ---------------------------------------------------------------------------
// Strict validation, library and permission rules
// ---------------------------------------------------------------------------
test("M10 library_delete: strict validation rejects malformed, mixed, permanent and digest-misused requests with zero side effects", async () => {
  const { store } = simpleItemFixture({ pref: true });
  const sentinel = "M10DEL_VALID_SENTINEL";
  const bad = [
    ["non_object_string", sentinel, "invalid_request"],
    ["non_object_null", null, "invalid_request"],
    ["non_object_array", [sentinel], "invalid_request"],
    ["missing_action", { targetType: "item", itemKey: "ITEM0001" }, "invalid_request"],
    ["bad_action", { action: "erase", targetType: "item", itemKey: sentinel }, "invalid_request"],
    ["bad_targetType", { action: "trash", targetType: "note", itemKey: "ITEM0001" }, "invalid_request"],
    ["trash_missing_targetType", { action: "trash", itemKey: "ITEM0001" }, "invalid_request"],
    ["trash_missing_itemKey", { action: "trash", targetType: "item" }, "invalid_request"],
    ["trash_missing_collectionKey", { action: "trash", targetType: "collection" }, "invalid_request"],
    ["savedSearch_no_identifier", { action: "trash", targetType: "savedSearch" }, "invalid_request"],
    ["savedSearchID_zero", { action: "trash", targetType: "savedSearch", savedSearchID: 0 }, "invalid_request"],
    ["savedSearchID_float", { action: "trash", targetType: "savedSearch", savedSearchID: 1.5 }, "invalid_request"],
    ["savedSearchID_string", { action: "trash", targetType: "savedSearch", savedSearchID: "70" }, "invalid_request"],
    ["itemKey_with_collectionKey", { action: "trash", targetType: "item", itemKey: "ITEM0001", collectionKey: "COL00001" }, "invalid_request"],
    ["itemKey_with_savedSearchKey", { action: "trash", targetType: "item", itemKey: "ITEM0001", savedSearchKey: "SSSS0001" }, "invalid_request"],
    ["collection_with_itemKey", { action: "trash", targetType: "collection", collectionKey: "COL00001", itemKey: "ITEM0001" }, "invalid_request"],
    ["collection_with_savedSearchID", { action: "trash", targetType: "collection", collectionKey: "COL00001", savedSearchID: 70 }, "invalid_request"],
    ["savedSearch_with_itemKey", { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", itemKey: "ITEM0001" }, "invalid_request"],
    ["trash_with_primaryKey", { action: "trash", targetType: "item", itemKey: "ITEM0001", primaryKey: "ITEM0002" }, "invalid_request"],
    ["trash_with_otherKeys", { action: "trash", targetType: "item", itemKey: "ITEM0001", otherKeys: ["ITEM0002"] }, "invalid_request"],
    ["trash_with_fieldChoices", { action: "trash", targetType: "item", itemKey: "ITEM0001", fieldChoices: { title: "ITEM0001" } }, "invalid_request"],
    ["trash_with_ack", { action: "trash", targetType: "item", itemKey: "ITEM0001", acknowledgeWeakMatch: true }, "invalid_request"],
    ["restore_with_merge_fields", { action: "restore", targetType: "collection", collectionKey: "COL00001", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"] }, "invalid_request"],
    ["permanent_field", { action: "trash", targetType: "item", itemKey: "ITEM0001", permanent: true }, "invalid_request"],
    ["erase_field", { action: "trash", targetType: "item", itemKey: "ITEM0001", erase: true }, "invalid_request"],
    ["deleteItems_field", { action: "trash", targetType: "collection", collectionKey: "COL00001", deleteItems: true }, "invalid_request"],
    ["force_field", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], force: true }, "invalid_request"],
    ["unknown_field", { action: "trash", targetType: "item", itemKey: "ITEM0001", unknown: sentinel }, "invalid_request"],
    ["key_whitespace", { action: "trash", targetType: "item", itemKey: " ITEM0001" }, "invalid_request"],
    ["key_control", { action: "trash", targetType: "item", itemKey: "ITEM\u0001" }, "invalid_request"],
    ["key_too_long", { action: "trash", targetType: "item", itemKey: "A".repeat(129) }, "invalid_request"],
    ["key_empty", { action: "trash", targetType: "item", itemKey: "" }, "invalid_request"],
    ["key_non_string", { action: "trash", targetType: "item", itemKey: 5 }, "invalid_request"],
    ["merge_missing_primary", { action: "merge", otherKeys: ["ITEM0002"] }, "invalid_request"],
    ["merge_missing_others", { action: "merge", primaryKey: "ITEM0001" }, "invalid_request"],
    ["merge_empty_others", { action: "merge", primaryKey: "ITEM0001", otherKeys: [] }, "invalid_request"],
    ["merge_others_not_array", { action: "merge", primaryKey: "ITEM0001", otherKeys: "ITEM0002" }, "invalid_request"],
    ["merge_others_duplicate", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002", "ITEM0002"] }, "invalid_request"],
    ["merge_others_contains_primary", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0001"] }, "invalid_request"],
    ["merge_others_over_20", { action: "merge", primaryKey: "ITEM0001", otherKeys: Array.from({ length: 21 }, (_, i) => "OTHER" + String(i).padStart(3, "0")) }, "invalid_request"],
    ["merge_other_bad_key", { action: "merge", primaryKey: "ITEM0001", otherKeys: [""] }, "invalid_request"],
    ["merge_with_targetType", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], targetType: "item" }, "invalid_request"],
    ["merge_with_itemKey", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], itemKey: "ITEM0001" }, "invalid_request"],
    ["merge_with_collectionKey", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], collectionKey: "COL00001" }, "invalid_request"],
    ["merge_with_savedSearchKey", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], savedSearchKey: "SSSS0001" }, "invalid_request"],
    ["merge_ack_string", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], acknowledgeWeakMatch: "true" }, "invalid_request"],
    ["merge_fieldChoices_array", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], fieldChoices: [] }, "invalid_request"],
    ["merge_fieldChoices_null", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], fieldChoices: null }, "invalid_request"],
    ["fieldChoices_non_allowlist", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], fieldChoices: { DOI: "ITEM0002" } }, "invalid_field_choice"],
    ["fieldChoices_not_group", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], fieldChoices: { title: "OUTSIDER" } }, "invalid_field_choice"],
    ["fieldChoices_non_string_value", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], fieldChoices: { title: 5 } }, "invalid_field_choice"],
    ["libraryID_zero", { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryID: 0 }, "invalid_request"],
    ["libraryID_float", { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryID: 1.5 }, "invalid_request"],
    ["libraryRef_bad", { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryRef: "group/0" }, "invalid_request"],
    ["execute_false_with_digest", { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: false, expectedDigest: "a".repeat(32) }, "invalid_request"],
    ["expectedDigest_short", { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: "abc" }, "invalid_request"],
    ["expectedDigest_uppercase", { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: "A".repeat(32) }, "invalid_request"],
    ["execute_non_boolean", { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: "true" }, "invalid_request"],
    ["execute_true_no_digest", { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true }, "preview_required"],
    ["merge_execute_no_digest", { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"], execute: true }, "preview_required"],
  ];
  for (const [label, args, code] of bad) {
    const r = await rpcCode(store, args, code);
    assertNoLeak(r, [sentinel], label);
  }
  assert.equal(store.calls.getByKey, 0, "no item lookups on structural errors");
  assert.equal(store.calls.getByKeyCollection, 0);
  assert.equal(store.calls.getByKeySearch, 0);
  noMutation(store);
});

test("M10 library_delete: library resolution and editable/hasTrash gates fail closed before any lookup or change", async () => {
  const { store } = simpleItemFixture({ pref: true });
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryID: 1, libraryRef: "group/77" }, "conflicting_library");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryID: 999 }, "unknown_library");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryRef: "group/55" }, "unknown_library");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001", libraryID: 3 }, "library_not_editable");
  // Permission flag unknown / missing
  store.libraries.get(1).editable = "yes";
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "library_permission_unknown");
  delete store.libraries.get(1).editable;
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "library_permission_unknown");
  store.libraries.get(1).editable = true;
  // hasTrash must be strictly true
  store.libraries.get(1).hasTrash = false;
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "trash_unavailable");
  await rpcCode(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" }, "trash_unavailable");
  await rpcCode(store, { action: "merge", primaryKey: "ITEM0001", otherKeys: ["ITEM0002"] }, "trash_unavailable");
  delete store.libraries.get(1).hasTrash;
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "trash_unavailable");
  store.libraries.get(1).hasTrash = "true";
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "trash_unavailable");
  store.libraries.get(1).hasTrash = true;
  store.librariesMissing = true;
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "native_api_unavailable");
  store.librariesMissing = false;
  assert.equal(store.calls.getByKey, 0);
  assert.equal(store.calls.getByKeyCollection, 0);
  assert.equal(store.calls.getByKeySearch, 0);
  noMutation(store);
});

// ---------------------------------------------------------------------------
// Protected objects and not-found / type checks
// ---------------------------------------------------------------------------
test("M10 library_delete: protected keys are rejected as trash/restore/merge targets and merge members with zero side effects", async () => {
  const store = setup({ pref: true });
  const item = store.addItem("SMDZP6N4", { id: 601 });
  const other = store.addItem("ITEM0002", { id: 602, fields: { DOI: "10.1/x" } });
  item.fields.DOI = "10.1/x";
  const col = store.addCollection("W95FGGAA", { id: 501 });
  store.addItem("HHA6DSPP", { id: 603 });
  store.addItem("IDJKIASV", { id: 604 });
  const cases = [
    { action: "trash", targetType: "item", itemKey: "SMDZP6N4" },
    { action: "restore", targetType: "item", itemKey: "SMDZP6N4" },
    { action: "restore", targetType: "item", itemKey: "HHA6DSPP" },
    { action: "trash", targetType: "item", itemKey: "IDJKIASV" },
    { action: "trash", targetType: "collection", collectionKey: "W95FGGAA" },
    { action: "restore", targetType: "collection", collectionKey: "W95FGGAA" },
    { action: "merge", primaryKey: "SMDZP6N4", otherKeys: ["ITEM0002"] },
    { action: "merge", primaryKey: "ITEM0002", otherKeys: ["SMDZP6N4"] },
    { action: "merge", primaryKey: "SMDZP6N4", otherKeys: ["HHA6DSPP"] },
    { action: "merge", primaryKey: "ITEM0002", otherKeys: ["IDJKIASV"] },
  ];
  for (const args of cases) {
    const r = await rpcCode(store, args, "protected_object");
    assert.equal(JSON.stringify(r.data).includes("SMDZP6N4"), false);
    assert.equal(JSON.stringify(r.data).includes("W95FGGAA"), false);
  }
  assert.equal(store.calls.getByKey, 0);
  assert.equal(store.calls.getByKeyCollection, 0);
  noMutation(store);
  // Sanity: objects remain intact in the mock.
  assert.equal(store.deletedItems.size, 0);
  assert.equal(store.deletedCollections.size, 0);
  assert.equal(item.deleted, false);
  assert.equal(col.deleted, false);
});

test("M10 library_delete: not-found, non-regular, cross-library and conflicting-identifier cases", async () => {
  const { store, item } = simpleItemFixture({ pref: true });
  const att = store.addAttachment("ATTONLY1", item.id, { id: 230 });
  const note = store.addNote("NOTEONLY", item.id, { id: 231 });
  const ann = store.addAnnotation("ANNONLY1", att.id, { id: 232 });
  const foreign = store.addItem("FOREIGN1", { id: 300, libraryID: 2 });
  const colForeign = store.addCollection("COLFORE1", { id: 301, libraryID: 2 });
  const search = store.addSearch("SSSS0001", { id: 70 });
  const search2 = store.addSearch("SSSS0002", { id: 71 });

  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "NOITEM01" }, "item_not_found");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "FOREIGN1" }, "item_not_found");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ATTONLY1" }, "not_a_regular_item");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "NOTEONLY" }, "not_a_regular_item");
  await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ANNONLY1" }, "not_a_regular_item");
  await rpcCode(store, { action: "trash", targetType: "collection", collectionKey: "NOCOL001" }, "collection_not_found");
  await rpcCode(store, { action: "trash", targetType: "collection", collectionKey: "COLFORE1" }, "collection_not_found");
  await rpcCode(store, { action: "trash", targetType: "savedSearch", savedSearchKey: "NOSEARCH" }, "saved_search_not_found");
  await rpcCode(store, { action: "trash", targetType: "savedSearch", savedSearchID: 999 }, "saved_search_not_found");
  await rpcCode(store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", savedSearchID: 71 }, "conflicting_identifier");
  await rpcCode(store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", savedSearchID: 999 }, "saved_search_not_found");
  assert.equal(store.deletedItems.size, 0);
  assert.equal(store.deletedSearches.size, 0);
  noMutation(store);

  // loadAllData missing / throwing fail closed with stable codes
  const failing = setup({ pref: true });
  failing.addItem("LAFAILL1", { id: 1, omitLoadAllData: true });
  let r = await rpcCode(failing, { action: "trash", targetType: "item", itemKey: "LAFAILL1" }, "native_api_unavailable");
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);
  const failing2 = setup({ pref: true });
  failing2.addItem("LAFAILL2", { id: 1, loadFail: true });
  r = await rpcCode(failing2, { action: "trash", targetType: "item", itemKey: "LAFAILL2" }, "native_api_shape_unexpected");
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);
  const failing3 = setup({ pref: true });
  failing3.addCollection("COLLOAD1", { id: 1 });
  failing3.collections.get(1).loadFail = true;
  await rpcCode(failing3, { action: "trash", targetType: "collection", collectionKey: "COLLOAD1" }, "native_api_shape_unexpected");
  const failing4 = setup({ pref: true });
  failing4.addSearch("SSLOAD01", { id: 1 });
  failing4.searches.get(1).omitLoadAllData = true;
  await rpcCode(failing4, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSLOAD01" }, "native_api_unavailable");
});

// ---------------------------------------------------------------------------
// Item trash / restore preview, execution, idempotency, compensation
// ---------------------------------------------------------------------------
test("M10 library_delete item preview: read-only, safe summary, digest deterministic and sensitive to every state dimension", async () => {
  const { store, item, note, att, col1 } = simpleItemFixture({ pref: true });
  const preview = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(preview.success, true);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.version, 1);
  assert.equal(preview.action, "trash");
  assert.equal(preview.targetType, "item");
  assert.equal(preview.libraryID, 1);
  assert.match(preview.previewDigest, HEX32);
  assert.equal(preview.wouldChange, true);
  assert.equal(preview.editable, true);
  assert.deepEqual(preview.warnings, []);
  assert.equal(preview.target.targetType, "item");
  assert.equal(preview.target.key, "ITEM0001");
  assert.equal(preview.target.id, item.id);
  assert.equal(preview.target.deletedBefore, false);
  assert.equal(preview.target.deletedAfter, true);
  assert.equal(preview.target.itemType, "journalArticle");
  assert.equal(preview.before.deleted, false);
  assert.equal(preview.after.deleted, true);
  assert.deepEqual({ ...preview.after, deleted: preview.before.deleted }, preview.before);
  assert.equal(preview.before.creatorCount, 1);
  assert.equal(preview.before.collectionCount, 1);
  assert.equal(preview.before.tagCount, 2);
  assert.equal(preview.before.notesCount, 1);
  assert.equal(preview.before.attachmentsCount, 1);
  assert.equal(preview.before.annotationsCount, 1);
  assert.equal(preview.before.relationCount, 1);
  for (const key of ["fieldsDigest", "creatorsDigest", "collectionsDigest", "tagsDigest", "notesDigest", "attachmentsDigest", "annotationsDigest", "relationsDigest"]) {
    assert.match(preview.before[key], HEX32, key);
  }
  assert.equal(typeof preview.before.dateModified, "string");
  assert.equal(preview.affected.itemKey, "ITEM0001");
  assert.equal(preview.affected.childNotesCount, 1);
  assert.equal(preview.affected.childAttachmentsCount, 1);
  assert.equal(preview.affected.annotationsCount, 1);
  assertNoLeak(preview, ["SECRET_TITLE_ITEM0001", "SECRET_ABS_ITEM0001", "SECRET_NOTE_ITEM0001", "SECRET_NOTE_COMMENT_1", "SECRET_ANNOT_TEXT_1", "SECRET_TAG_A", "SECRET_COLLECTION_COL00001", "SECRET_COMMENT_ANN00001"], "preview");
  noMutation(store, "preview");

  const again = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(again.previewDigest, preview.previewDigest, "deterministic digest");

  const digestOf = async (args = { action: "trash", targetType: "item", itemKey: "ITEM0001" }) =>
    (await okCall(store, args)).previewDigest;
  const base = await digestOf();
  const mutations = [
    () => { store.records.get(item.id).fields.title = "Changed title"; },
    () => { store.records.get(item.id).dateModified = "2030-01-01T00:00:00Z"; },
    () => { store.records.get(item.id).creators = [{ firstName: "New", lastName: "Author", creatorType: "author" }]; },
    () => { store.records.get(note.id).noteHtml = "<p>changed note</p>"; },
    () => { store.records.get(note.id).deleted = true; },
    () => { store.records.get(att.id).deleted = true; },
    () => { store.records.get(220).annotationComment = "changed comment"; },
    () => { store.records.get(item.id).tags = [{ tag: "SECRET_TAG_A", type: 1 }, { tag: "SECRET_TAG_B", type: 1 }]; },
    () => { store.records.get(item.id).collectionIds = []; },
    () => { store.records.get(item.id).relations = [{ predicate: "dc:relation", object: "urn:other:other" }]; },
  ];
  let last = base;
  for (const mutate of mutations) {
    const snapshot = {
      item: JSON.parse(JSON.stringify(store.records.get(item.id))),
      note: JSON.parse(JSON.stringify(store.records.get(note.id))),
      att: JSON.parse(JSON.stringify(store.records.get(att.id))),
      ann: JSON.parse(JSON.stringify(store.records.get(220))),
    };
    mutate();
    const next = await digestOf();
    assert.notEqual(next, last, "digest sensitive to mutation " + mutate.toString());
    last = next;
    // restore snapshot and cached objects
    store.records.set(item.id, snapshot.item);
    store.records.set(note.id, snapshot.note);
    store.records.set(att.id, snapshot.att);
    store.records.set(220, snapshot.ann);
    store.cache.clear();
  }
  assert.equal(await digestOf(), base, "state restored -> digest restored");
  // request sensitivity: same resolved request keeps digest; action changes it
  assert.equal(await digestOf({ action: "trash", targetType: "item", itemKey: "ITEM0001", libraryID: 1 }), base);
  assert.notEqual((await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" })).previewDigest, base);
  noMutation(store, "sensitivity checks");
});

test("M10 library_delete item trash: executes native deleted flag, one saveTx, fresh readback, invariants and children preserved", async () => {
  const { store, item, note, att } = simpleItemFixture({ pref: true });
  const before = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  const out = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: before.previewDigest });
  assert.equal(out.success, true);
  assert.equal(out.readOnly, false);
  assert.equal(out.executed, true);
  assert.equal(out.mode, "executed");
  assert.equal(out.action, "trash");
  assert.equal(out.targetType, "item");
  assert.equal(out.changed, true);
  assert.equal(out.wouldChange, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.deepEqual(out.recovery, { attempted: false, recovered: false });
  assert.equal(out.after.deleted, true);
  assert.equal(store.deletedItems.has(item.id), true);
  assert.equal(store.deletedItems.has(note.id), false, "child note is not written to deletedItems");
  assert.equal(store.deletedItems.has(att.id), false, "child attachment is not written to deletedItems");
  assert.equal(store.calls.saveTx, 1);
  assert.equal(store.saveLog.length, 1);
  assert.equal(store.saveLog[0].id, item.id);
  assert.equal(store.saveLog[0].type, "item");
  for (const key of ["fieldsDigest", "creatorsDigest", "collectionsDigest", "tagsDigest", "notesDigest", "attachmentsDigest", "annotationsDigest", "relationsDigest"]) {
    assert.equal(out.after[key], out.before[key], key + " preserved");
  }
  assert.equal(out.after.notesCount, 1);
  assert.equal(out.after.attachmentsCount, 1);
  assert.equal(out.after.annotationsCount, 1);
  assert.equal(store.records.get(note.id).deleted, false, "child note deleted flag unchanged");
  assert.equal(store.records.get(att.id).deleted, false, "child attachment deleted flag unchanged");
  assert.equal(store.records.get(220).deleted, false, "annotation deleted flag unchanged");
  assert.equal(store.records.get(item.id).collectionIds.includes(10), true, "collection membership unchanged");
  assert.deepEqual(store.records.get(item.id).tags, [{ tag: "SECRET_TAG_A", type: 0 }, { tag: "SECRET_TAG_B", type: 1 }]);
  assert.equal(store.records.get(item.id).relations.length, 1);
  assertNoLeak(out, ["SECRET_TITLE_", "SECRET_ABS_", "SECRET_NOTE_", "SECRET_TAG_", "SECRET_COLLECTION_"], "executed");
});

test("M10 library_delete item restore: removes trash flag and inbound dc:replaces; children already trashed or moved stay as-is", async () => {
  const { store, item, note, att } = simpleItemFixture({ pref: true });
  // Put target in trash along with an individually trashed child note and an inbound dc:replaces relation.
  const other = store.addItem("OTHER001", { id: 150, relations: [
    { predicate: "dc:replaces", object: itemURI("ITEM0001") },
    { predicate: "dc:relation", object: "urn:keep:me" },
  ] });
  store.records.get(item.id).deleted = true;
  store.deletedItems.add(item.id);
  store.records.get(note.id).deleted = true;
  store.deletedItems.add(note.id);

  const prev = await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prev.wouldChange, true);
  assert.equal(prev.before.deleted, true);
  assert.equal(prev.after.deleted, false);
  assert.equal(prev.before.notesCount, 1);
  assert.equal(prev.before.attachmentsCount, 1);
  noMutation(store, "restore preview");

  const out = await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(out.after.deleted, false);
  assert.equal(store.records.get(item.id).deleted, false);
  assert.equal(store.deletedItems.has(item.id), false);
  assert.equal(store.records.get(note.id).deleted, true, "individually trashed child remains trashed");
  assert.equal(store.deletedItems.has(note.id), true);
  assert.equal(store.records.get(att.id).deleted, false);
  assert.equal(store.calls.saveTx, 1);
  // Mock native restore removed the inbound dc:replaces relation pointing at the restored item.
  const rels = store.records.get(other.id).relations;
  assert.equal(rels.some((r) => r.predicate === "dc:replaces" && r.object === itemURI("ITEM0001")), false);
  assert.equal(rels.some((r) => r.predicate === "dc:relation" && r.object === "urn:keep:me"), true);
  assert.equal((store.opsReplacesRemoved || 0) >= 1, true);
  for (const key of ["fieldsDigest", "creatorsDigest", "collectionsDigest", "tagsDigest", "notesDigest", "attachmentsDigest", "annotationsDigest", "relationsDigest"]) {
    assert.equal(out.after[key], out.before[key], key + " preserved on restore");
  }
});

test("M10 library_delete item idempotent no-op: already in target state returns changed:false with zero setter/saveTx", async () => {
  const { store, item } = simpleItemFixture({ pref: true });
  store.records.get(item.id).deleted = true;
  store.deletedItems.add(item.id);
  const prevTrash = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prevTrash.wouldChange, false);
  assert.equal(prevTrash.before.deleted, true);
  assert.equal(prevTrash.after.deleted, true);
  const execTrash = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: prevTrash.previewDigest });
  assert.equal(execTrash.changed, false);
  assert.equal(execTrash.wouldChange, false);
  assert.equal(execTrash.verified, true);
  assert.equal(execTrash.readback, true);
  assert.deepEqual(execTrash.recovery, { attempted: false, recovered: false });
  noMutation(store, "trash no-op");

  store.records.get(item.id).deleted = false;
  store.deletedItems.delete(item.id);
  store.cache.clear();
  const prevRestore = await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prevRestore.wouldChange, false);
  const execRestore = await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: prevRestore.previewDigest });
  assert.equal(execRestore.changed, false);
  assert.equal(execRestore.verified, true);
  assert.equal(execRestore.readback, true);
  noMutation(store, "restore no-op");
});

test("M10 library_delete item execution: stale digest, save failure and readback mismatch compensate honestly without leaking", async () => {
  const sentinel = "M10DEL_COMP_SENTINEL";
  // stale digest
  let f = simpleItemFixture({ pref: true });
  const prev = await okCall(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  f.store.records.get(f.item.id).fields.title = "changed after preview";
  let r = await rpcCode(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: prev.previewDigest }, "preview_stale");
  assert.match(r.data.currentDigest, HEX32);
  assert.equal(f.store.calls.saveTx, 0);
  assert.equal(f.store.records.get(f.item.id).deleted, false);

  // saveTx throws, compensation saves old state -> write_failed recovered
  f = simpleItemFixture({ pref: true });
  f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.item.id && f.store.calls.saveTx === 1;
  const p2 = await okCall(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: p2.previewDigest }, "write_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(r.data.changed, false);
  assert.equal(f.store.records.get(f.item.id).deleted, false);
  assert.equal(f.store.deletedItems.has(f.item.id), false);
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);

  // saveTx persists then throws and compensation save fails -> recovery_failed recovered false
  f = simpleItemFixture({ pref: true });
  f.store.persistThenThrow = true;
  f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.item.id;
  const p3 = await okCall(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: p3.previewDigest }, "recovery_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });

  // save "succeeds" but native writeback silently drops the deleted flag -> readback_mismatch + restore
  f = simpleItemFixture({ pref: true });
  let corrupted = false;
  f.store.rewriteAfterSave = (rec, kind) => {
    if (kind === "item" && rec.id === f.item.id && !corrupted) {
      corrupted = true;
      rec.deleted = false;
      f.store.deletedItems.delete(rec.id);
    }
  };
  const p4 = await okCall(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: p4.previewDigest }, "readback_mismatch");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(f.store.records.get(f.item.id).deleted, false, "old deleted flag is the restored state");
  assert.equal(f.store.deletedItems.has(f.item.id), false);
  assert.equal(JSON.stringify(r).includes(sentinel), false);

  // readback mismatch (corrupted field) and compensation save also fails -> recovery_failed
  f = simpleItemFixture({ pref: true });
  let corrupted2 = false;
  f.store.rewriteAfterSave = (rec, kind) => {
    if (kind === "item" && rec.id === f.item.id && !corrupted2) {
      corrupted2 = true;
      rec.fields.abstractNote = "CORRUPTED_BY_NATIVE";
    }
  };
  f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.item.id && f.store.calls.saveTx >= 2;
  const p5 = await okCall(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "item", itemKey: "ITEM0001", execute: true, expectedDigest: p5.previewDigest }, "recovery_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);
});

// ---------------------------------------------------------------------------
// Collection trash / restore
// ---------------------------------------------------------------------------
function collectionFixture(options = {}) {
  const store = setup(options);
  const root = store.addCollection("COL00001", { id: 10, name: "SECRET_COLLECTION_ROOT" });
  const child = store.addCollection("COL00002", { id: 11, name: "SECRET_COLLECTION_CHILD", parentID: 10, parentKey: "COL00001" });
  const grand = store.addCollection("COL00003", { id: 12, name: "SECRET_COLLECTION_GRAND", parentID: 11, parentKey: "COL00002" });
  const trashedChild = store.addCollection("COL00004", { id: 13, name: "SECRET_COLLECTION_TRASHED", parentID: 10, parentKey: "COL00001", deleted: true });
  store.deletedCollections.add(13);
  const itemA = store.addItem("ITEM0001", { id: 100, collectionIds: [10], title: "SECRET_ITEM_A" });
  const itemB = store.addItem("ITEM0002", { id: 101, collectionIds: [11], title: "SECRET_ITEM_B" });
  const itemC = store.addItem("ITEM0003", { id: 102, collectionIds: [10, 11], title: "SECRET_ITEM_C" });
  return { store, root, child, grand, trashedChild, itemA, itemB, itemC };
}

test("M10 library_delete collection trash: preview read-only, live descendant keys sorted, safe summary; executes without deleteItems and preserves items", async () => {
  const f = collectionFixture({ pref: true });
  const prev = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  assert.equal(prev.success, true);
  assert.equal(prev.readOnly, true);
  assert.equal(prev.executed, false);
  assert.equal(prev.mode, "preview");
  assert.equal(prev.action, "trash");
  assert.equal(prev.targetType, "collection");
  assert.match(prev.previewDigest, HEX32);
  assert.equal(prev.wouldChange, true);
  assert.equal(prev.target.key, "COL00001");
  assert.equal(prev.target.id, 10);
  assert.equal(prev.target.deletedBefore, false);
  assert.equal(prev.target.deletedAfter, true);
  assert.equal(prev.target.parentID, null);
  assert.equal(prev.target.parentKey, null);
  assert.equal(prev.target.nameLength, "SECRET_COLLECTION_ROOT".length);
  assert.match(prev.target.nameDigest, HEX32);
  assert.deepEqual(prev.target.descendantCollectionKeys, ["COL00002", "COL00003"]);
  assert.equal(prev.before.deleted, false);
  assert.equal(prev.after.deleted, true);
  assert.deepEqual({ ...prev.after, deleted: prev.before.deleted }, prev.before);
  assert.equal(prev.before.descendantCount, 3);
  assert.deepEqual(prev.before.descendantKeys, ["COL00002", "COL00003", "COL00004"]);
  assert.equal(prev.before.childItemCount, 2);
  assert.match(prev.before.childItemsDigest, HEX32);
  assert.match(prev.before.descendantTreeDigest, HEX32);
  assert.deepEqual(prev.affected.descendantCollectionKeys, ["COL00002", "COL00003"]);
  assert.equal(prev.affected.descendantCollectionCount, 2);
  assert.equal(prev.affected.childItemCount, 2);
  assertNoLeak(prev, ["SECRET_COLLECTION_", "SECRET_ITEM_"], "collection preview");
  noMutation(f.store, "collection preview");

  const out = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.success, true);
  assert.equal(out.readOnly, false);
  assert.equal(out.executed, true);
  assert.equal(out.mode, "executed");
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.deepEqual(out.recovery, { attempted: false, recovered: false });
  assert.equal(out.after.deleted, true);
  assert.equal(f.store.calls.saveTx, 1);
  assert.equal(f.store.saveLog.length, 1);
  assert.equal(f.store.saveLog[0].type, "collection");
  assert.deepEqual(f.store.saveLog[0].args, [], "collection saveTx must not pass deleteItems");
  for (const id of [10, 11, 12]) assert.equal(f.store.collections.get(id).deleted, true, "collection " + id + " trashed");
  assert.equal(f.store.collections.get(13).deleted, true);
  assert.equal(f.store.deletedCollections.has(10), true);
  assert.equal(f.store.deletedCollections.has(11), true);
  assert.equal(f.store.deletedCollections.has(12), true);
  // Items and memberships untouched; no items moved to trash.
  for (const rec of [f.itemA, f.itemB, f.itemC]) {
    assert.equal(f.store.records.get(rec.id).deleted, false);
    assert.equal(f.store.deletedItems.size, 0);
  }
  assert.deepEqual(f.store.records.get(f.itemA.id).collectionIds, [10]);
  assert.deepEqual(f.store.records.get(f.itemB.id).collectionIds, [11]);
  assert.deepEqual(f.store.records.get(f.itemC.id).collectionIds, [10, 11]);
  assert.equal(f.store.collections.get(11).parentID, 10);
  assert.equal(f.store.collections.get(12).parentID, 11);
  assert.equal(out.after.nameDigest, out.before.nameDigest);
  assert.equal(out.after.parentID, out.before.parentID);
  assert.equal(out.after.parentKey, out.before.parentKey);
  assert.deepEqual(out.after.descendantKeys, out.before.descendantKeys);
  assert.equal(out.after.childItemsDigest, out.before.childItemsDigest);
  assertNoLeak(out, ["SECRET_COLLECTION_", "SECRET_ITEM_"], "collection executed");
});

test("M10 library_delete collection restore: restores only target, descendants remain trashed, parent relation preserved, parentDeleted recorded", async () => {
  const f = collectionFixture({ pref: true });
  // Trash root through the tool first.
  const p0 = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: p0.previewDigest });
  // Restore the grandchild while its parent is still trashed.
  const pg = await okCall(f.store, { action: "restore", targetType: "collection", collectionKey: "COL00003" });
  assert.equal(pg.wouldChange, true);
  assert.equal(pg.before.deleted, true);
  assert.equal(pg.after.deleted, false);
  assert.equal(pg.target.parentDeleted, true);
  assert.equal(pg.affected.parentDeleted, true);
  const g = await okCall(f.store, { action: "restore", targetType: "collection", collectionKey: "COL00003", execute: true, expectedDigest: pg.previewDigest });
  assert.equal(g.changed, true);
  assert.equal(g.verified, true);
  assert.equal(g.readback, true);
  assert.equal(f.store.collections.get(12).deleted, false, "only target grandchild restored");
  assert.equal(f.store.deletedCollections.has(12), false);
  assert.equal(f.store.collections.get(10).deleted, true, "parent still trashed");
  assert.equal(f.store.collections.get(11).deleted, true, "intermediate parent still trashed");
  assert.equal(f.store.collections.get(11).parentID, 10);
  assert.equal(f.store.collections.get(12).parentID, 11);
  assert.equal(g.target.parentDeleted, true);
  // Restore root: only root restored; child stays trashed.
  f.store.cache.clear();
  const pr = await okCall(f.store, { action: "restore", targetType: "collection", collectionKey: "COL00001" });
  assert.equal(pr.wouldChange, true);
  assert.equal(pr.target.parentDeleted, false);
  const r = await okCall(f.store, { action: "restore", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: pr.previewDigest });
  assert.equal(r.verified, true);
  assert.equal(f.store.collections.get(10).deleted, false);
  assert.equal(f.store.collections.get(11).deleted, true, "descendant remains in trash");
  assert.equal(f.store.collections.get(12).deleted, false, "previously restored descendant unchanged");
  assert.equal(f.store.collections.get(13).deleted, true);
  assert.equal(f.store.collections.get(11).parentID, 10);
  assert.equal(f.store.records.get(f.itemC.id).deleted, false);
  assert.equal(f.store.deletedItems.size, 0);
});

test("M10 library_delete collection idempotent no-op and digest sensitivity", async () => {
  const f = collectionFixture({ pref: true });
  const base = (await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" })).previewDigest;
  assert.match(base, HEX32);
  const digest = async (args = { action: "trash", targetType: "collection", collectionKey: "COL00001" }) =>
    (await okCall(f.store, args)).previewDigest;
  assert.equal(await digest(), base, "deterministic");
  const mutations = [
    () => { f.store.collections.get(10).name = "Changed collection"; },
    () => { f.store.collections.get(10).dateModified = "2030-01-01T00:00:00Z"; },
    () => { f.store.collections.get(11).deleted = true; },
    () => { f.store.collections.get(12).parentID = 10; },
    () => { f.store.collections.get(10).parentID = 999; f.store.collections.get(10).parentKey = "P9999999"; },
    () => { f.store.records.get(f.itemA.id).collectionIds = []; },
    () => { f.store.collections.get(13).name = "Changed trashed descendant"; },
    () => { f.store.collections.get(13).deleted = false; },
  ];
  let last = base;
  for (const mutate of mutations) {
    const snap = {
      cols: new Map([...f.store.collections].map(([k, v]) => [k, { ...v }])),
      itemA: { ...f.store.records.get(f.itemA.id) },
    };
    mutate();
    f.store.cache.clear(); f.store.collectionCache.clear();
    const next = await digest();
    assert.notEqual(next, last, "collection digest sensitive to " + mutate.toString());
    last = next;
    f.store.collections = snap.cols;
    f.store.records.set(f.itemA.id, snap.itemA);
    f.store.cache.clear(); f.store.collectionCache.clear();
  }
  assert.equal(await digest(), base, "restored collection digest");
  assert.notEqual((await okCall(f.store, { action: "restore", targetType: "collection", collectionKey: "COL00001" })).previewDigest, base);
  // No-op: trash already trashed collection
  f.store.collections.get(10).deleted = true;
  f.store.deletedCollections.add(10);
  f.store.collectionCache.clear();
  const np = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  assert.equal(np.wouldChange, false);
  const ne = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: np.previewDigest });
  assert.equal(ne.changed, false);
  assert.equal(ne.verified, true);
  assert.equal(ne.readback, true);
  noMutation(f.store, "collection no-op");
});

test("M10 library_delete collection failures: stale digest, saveTx throw and readback mismatch compensate or fail honestly", async () => {
  let f = collectionFixture({ pref: true });
  const p = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  f.store.collections.get(10).name = "Changed after preview";
  let r = await rpcCode(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: p.previewDigest }, "preview_stale");
  assert.match(r.data.currentDigest, HEX32);
  assert.equal(f.store.calls.saveTx, 0);

  f = collectionFixture({ pref: true });
  f.store.failWhen = (info) => info.kind === "saveTx" && f.store.calls.saveTx === 1;
  const q = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: q.previewDigest }, "write_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(f.store.collections.get(10).deleted, false);
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);

  // readback mismatch: rewrite flips target back to live after save -> compensation succeeds
  f = collectionFixture({ pref: true });
  let once = false;
  f.store.rewriteAfterSave = (rec, kind, store) => {
    if (kind === "collection" && rec.id === 10 && !once) {
      once = true;
      rec.deleted = false;
      store.deletedCollections.delete(10);
      for (const id of [11, 12]) {
        store.collections.get(id).deleted = false;
        store.deletedCollections.delete(id);
      }
    }
  };
  const w = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: w.previewDigest }, "readback_mismatch");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(f.store.collections.get(10).deleted, false);

  // compensation save fails
  f = collectionFixture({ pref: true });
  let once2 = false;
  f.store.rewriteAfterSave = (rec, kind, store) => {
    if (kind === "collection" && rec.id === 10 && !once2) {
      once2 = true;
      rec.deleted = false;
    }
  };
  f.store.failWhen = (info) => info.kind === "saveTx" && storeSaveCount(f.store) >= 2;
  const w2 = await okCall(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001" });
  r = await rpcCode(f.store, { action: "trash", targetType: "collection", collectionKey: "COL00001", execute: true, expectedDigest: w2.previewDigest }, "recovery_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
});
function storeSaveCount(store) { return store.calls.saveTx; }

// ---------------------------------------------------------------------------
// Saved search trash / restore
// ---------------------------------------------------------------------------
function searchFixture(options = {}) {
  const store = setup(options);
  const s1 = store.addSearch("SSSS0001", {
    id: 70,
    name: "SECRET_SEARCH_ONE",
    joinMode: "any",
    conditions: [
      { condition: "title", operator: "contains", value: "SECRET_CONDITION_VALUE_1", mode: false },
      { condition: "itemType", operator: "is", value: "journalArticle", mode: false },
    ],
  });
  const s2 = store.addSearch("SSSS0002", { id: 71, name: "SECRET_SEARCH_TWO", libraryID: 2 });
  return { store, s1, s2 };
}

test("M10 library_delete saved search preview/trash/restore by key and id: safe summaries, identity checks and unchanged definitions", async () => {
  const f = searchFixture({ pref: true });
  const prev = await okCall(f.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" });
  assert.equal(prev.success, true);
  assert.equal(prev.readOnly, true);
  assert.equal(prev.executed, false);
  assert.equal(prev.mode, "preview");
  assert.equal(prev.action, "trash");
  assert.equal(prev.targetType, "savedSearch");
  assert.match(prev.previewDigest, HEX32);
  assert.equal(prev.wouldChange, true);
  assert.equal(prev.target.key, "SSSS0001");
  assert.equal(prev.target.id, 70);
  assert.equal(prev.target.deletedBefore, false);
  assert.equal(prev.target.deletedAfter, true);
  assert.equal(prev.target.nameLength, "SECRET_SEARCH_ONE".length);
  assert.match(prev.target.nameDigest, HEX32);
  assert.equal(prev.target.joinMode, "any");
  assert.equal(prev.target.conditionCount, 2);
  assert.match(prev.target.conditionsDigest, HEX32);
  assert.equal(prev.before.deleted, false);
  assert.equal(prev.after.deleted, true);
  assert.deepEqual({ ...prev.after, deleted: prev.before.deleted }, prev.before);
  assert.equal(prev.before.joinMode, "any");
  assert.equal(prev.before.conditionCount, 2);
  assertNoLeak(prev, ["SECRET_SEARCH_ONE", "SECRET_CONDITION_VALUE_1", "journalArticle"], "search preview");
  noMutation(f.store, "search preview");

  const out = await okCall(f.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(f.store.searches.get(70).deleted, true);
  assert.equal(f.store.deletedSearches.has(70), true);
  assert.equal(f.store.calls.saveTx, 1);
  assert.equal(f.store.saveLog[0].type, "search");
  assert.equal(out.after.joinMode, out.before.joinMode);
  assert.equal(out.after.nameDigest, out.before.nameDigest);
  assert.equal(out.after.conditionsDigest, out.before.conditionsDigest);
  assert.equal(out.after.conditionCount, 2);
  assert.equal(f.store.searches.get(70).name, "SECRET_SEARCH_ONE");
  assert.equal(f.store.searches.get(70).joinMode, "any");
  assert.equal(f.store.searches.get(70).conditions.length, 2);

  // Restore by savedSearchID only.
  const pr = await okCall(f.store, { action: "restore", targetType: "savedSearch", savedSearchID: 70 });
  assert.equal(pr.wouldChange, true);
  assert.equal(pr.before.deleted, true);
  assert.equal(pr.after.deleted, false);
  const r = await okCall(f.store, { action: "restore", targetType: "savedSearch", savedSearchID: 70, execute: true, expectedDigest: pr.previewDigest });
  assert.equal(r.verified, true);
  assert.equal(f.store.searches.get(70).deleted, false);
  assert.equal(f.store.deletedSearches.size, 0);
  assert.equal(r.after.nameDigest, prev.before.nameDigest);
  assert.equal(r.after.joinMode, "any");
  assert.equal(r.after.conditionsDigest, prev.before.conditionsDigest);

  // Restore by both key and id (agreeing).
  f.store.searches.get(70).deleted = true;
  f.store.deletedSearches.add(70);
  f.store.searchCache.clear();
  const pb = await okCall(f.store, { action: "restore", targetType: "savedSearch", savedSearchKey: "SSSS0001", savedSearchID: 70 });
  assert.equal(pb.target.key, "SSSS0001");
  assert.equal(pb.target.id, 70);
  const rb = await okCall(f.store, { action: "restore", targetType: "savedSearch", savedSearchKey: "SSSS0001", savedSearchID: 70, execute: true, expectedDigest: pb.previewDigest });
  assert.equal(rb.verified, true);
  assert.equal(f.store.searches.get(70).deleted, false);

  // Cross-library id lookup is not found.
  await rpcCode(f.store, { action: "trash", targetType: "savedSearch", savedSearchID: 71 }, "saved_search_not_found");
});

test("M10 library_delete saved search idempotent no-op, digest sensitivity and failure compensation", async () => {
  const baseFixture = searchFixture({ pref: true });
  const base = (await okCall(baseFixture.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" })).previewDigest;
  const digest = async (f, args = { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" }) =>
    (await okCall(f.store, args)).previewDigest;
  assert.equal(await digest(baseFixture), base, "deterministic");
  const mutations = [
    () => { baseFixture.store.searches.get(70).name = "Changed search"; },
    () => { baseFixture.store.searches.get(70).joinMode = "all"; },
    () => { baseFixture.store.searches.get(70).conditions[0].value = "Changed value"; },
    () => { baseFixture.store.searches.get(70).conditions[0].operator = "is"; },
    () => { baseFixture.store.searches.get(70).conditions.push({ condition: "date", operator: "contains", value: "2020", mode: false }); },
    () => { baseFixture.store.searches.get(70).dateModified = "2030-01-01T00:00:00Z"; },
    () => { baseFixture.store.searches.get(70).deleted = true; },
  ];
  let last = base;
  for (const mutate of mutations) {
    const snap = JSON.parse(JSON.stringify(baseFixture.store.searches.get(70)));
    mutate();
    baseFixture.store.searchCache.clear();
    const next = await digest(baseFixture);
    assert.notEqual(next, last, "search digest sensitive to " + mutate.toString());
    last = next;
    baseFixture.store.searches.set(70, snap);
    baseFixture.store.searchCache.clear();
  }
  assert.equal(await digest(baseFixture), base, "restored search digest");
  assert.notEqual((await okCall(baseFixture.store, { action: "restore", targetType: "savedSearch", savedSearchKey: "SSSS0001" })).previewDigest, base);

  // No-op trash on already trashed search
  const f = searchFixture({ pref: true });
  f.store.searches.get(70).deleted = true;
  f.store.deletedSearches.add(70);
  f.store.searchCache.clear();
  const np = await okCall(f.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" });
  assert.equal(np.wouldChange, false);
  const ne = await okCall(f.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", execute: true, expectedDigest: np.previewDigest });
  assert.equal(ne.changed, false);
  assert.equal(ne.verified, true);
  noMutation(f.store, "search no-op");

  // saveTx throws; compensation restores old deleted flag
  const f2 = searchFixture({ pref: true });
  f2.store.failWhen = (info) => info.kind === "saveTx" && f2.store.calls.saveTx === 1;
  const p2 = await okCall(f2.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" });
  let r = await rpcCode(f2.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", execute: true, expectedDigest: p2.previewDigest }, "write_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(f2.store.searches.get(70).deleted, false);

  // rewrite flips deleted back -> readback_mismatch then compensation succeeds
  const f3 = searchFixture({ pref: true });
  let once = false;
  f3.store.rewriteAfterSave = (rec, kind, store) => {
    if (kind === "search" && rec.id === 70 && !once) {
      once = true;
      rec.deleted = false;
      store.deletedSearches.delete(70);
    }
  };
  const p3 = await okCall(f3.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" });
  r = await rpcCode(f3.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", execute: true, expectedDigest: p3.previewDigest }, "readback_mismatch");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(f3.store.searches.get(70).deleted, false);

  // readback mismatch that compensation cannot repair (definition corruption) plus failed save -> recovery_failed
  const f4 = searchFixture({ pref: true });
  let once4 = false;
  f4.store.rewriteAfterSave = (rec, kind) => {
    if (kind === "search" && rec.id === 70 && !once4) {
      once4 = true;
      rec.name = "CORRUPTED_SEARCH_NAME";
    }
  };
  f4.store.failWhen = (info) => info.kind === "saveTx" && f4.store.calls.saveTx >= 2;
  const p4 = await okCall(f4.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001" });
  r = await rpcCode(f4.store, { action: "trash", targetType: "savedSearch", savedSearchKey: "SSSS0001", execute: true, expectedDigest: p4.previewDigest }, "recovery_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
});

// ---------------------------------------------------------------------------
// Merge preview / gate / execution / compensation
// ---------------------------------------------------------------------------
function mergeFixture(options = {}) {
  const store = setup({ pref: options.pref !== undefined ? options.pref : true });
  store.addCollection("COL00001", { id: 10, name: "SECRET_COLLECTION_C1" });
  store.addCollection("COL00002", { id: 11, name: "SECRET_COLLECTION_C2" });
  store.addCollection("COL00003", { id: 12, name: "SECRET_COLLECTION_C3" });
  const primary = store.addItem("PRIM0001", {
    id: 100,
    itemType: "journalArticle",
    dateAdded: "2022-01-01T00:00:00Z",
    fields: {
      title: "SECRET_P_TITLE", date: "2020", abstractNote: "SECRET_P_ABS",
      language: "en", shortTitle: "", extra: "", DOI: "10.1234/merge", PMID: "999",
    },
    creators: [{ firstName: "Pri", lastName: "Mary", creatorType: "author", creatorTypeID: 1 }],
    collectionIds: [10],
    tags: [{ tag: "SECRET_TAG_1", type: 0 }, { tag: "SECRET_TAG_SHARED", type: 1 }],
    relations: [{ predicate: "dc:relation", object: "urn:shared:p" }],
  });
  const o1 = store.addItem("OTHR0001", {
    id: 101,
    itemType: "journalArticle",
    dateAdded: "2020-01-01T00:00:00Z",
    fields: {
      title: "SECRET_O1_TITLE", date: "2021", abstractNote: "",
      language: "fr", shortTitle: "SECRET_O1_SHORT", extra: "", DOI: "10.1234/merge",
    },
    creators: [{ firstName: "One", lastName: "Other", creatorType: "author", creatorTypeID: 1 }],
    collectionIds: [11, 10],
    tags: [{ tag: "SECRET_TAG_SHARED", type: 0 }, { tag: "SECRET_TAG_O1", type: 1 }],
    relations: [
      { predicate: "dc:replaces", object: "urn:old:replaces" },
      { predicate: "dc:relation", object: "urn:o1:rel" },
      { predicate: "dc:relation", object: itemURI("PRIM0001") },
      { predicate: "dc:relation", object: itemURI("OTHR0001") },
    ],
  });
  const o2 = store.addItem("OTHR0002", {
    id: 102,
    itemType: "journalArticle",
    dateAdded: "2018-01-01T00:00:00Z",
    fields: {
      title: "SECRET_O2_TITLE", date: "2018", abstractNote: "SECRET_O2_ABS",
      language: "de", shortTitle: "", extra: "SECRET_O2_EXTRA", PMID: "999",
    },
    creators: [{ firstName: "Two", lastName: "Other", creatorType: "author", creatorTypeID: 1 }],
    collectionIds: [11],
    tags: [{ tag: "SECRET_TAG_O2", type: 0 }],
    relations: [{ predicate: "dc:relation", object: "urn:o2:rel" }],
  });
  const pNote = store.addNote("PNOTE001", primary.id, { id: 190, noteHtml: "<p>SECRET_P_NOTE</p>" });
  const pAtt = store.addAttachment("PATT0001", primary.id, {
    id: 195, annotations: [{ key: "PANN0001", id: 196, annotationComment: "SECRET_P_ANNOT" }],
  });
  const n1 = store.addNote("NOTE0001", o1.id, { id: 200, noteHtml: "<p>SECRET_NOTE_N1</p>" });
  const n2 = store.addNote("NOTE0002", o1.id, { id: 201, deleted: true, noteHtml: "<p>SECRET_NOTE_N2</p>" });
  const a1 = store.addAttachment("ATT00001", o1.id, {
    id: 210, annotations: [{ key: "ANN00001", id: 220, annotationComment: "SECRET_O1_ANNOT" }],
  });
  const a2 = store.addAttachment("ATT00002", o1.id, { id: 211, deleted: true });
  const n3 = store.addNote("NOTE0003", o2.id, { id: 202, noteHtml: "<p>SECRET_NOTE_N3</p>" });
  const a3 = store.addAttachment("ATT00003", o2.id, {
    id: 212, annotations: [{ key: "ANN00003", id: 222, annotationComment: "SECRET_O2_ANNOT" }],
  });
  const s1 = store.addItem("SUBJ0001", { id: 150, relations: [{ predicate: "dc:relation", object: itemURI("OTHR0001") }] });
  const s2 = store.addItem("SUBJ0002", { id: 151, relations: [{ predicate: "dc:replaces", object: itemURI("OTHR0001") }] });
  const s3 = store.addItem("SUBJ0003", { id: 152, relations: [{ predicate: "dc:relation", object: itemURI("OTHR0002") }] });
  const s4 = store.addItem("SUBJ0004", { id: 153, deleted: true, relations: [{ predicate: "dc:relation", object: itemURI("OTHR0001") }] });
  const foreign = store.addItem("FORIGN01", { id: 154, libraryID: 2, relations: [{ predicate: "dc:relation", object: itemURI("OTHR0001") }] });
  return {
    store, primary, o1, o2, pNote, pAtt, n1, n2, a1, a2, n3, a3, s1, s2, s3, s4, foreign,
  };
}

function snapshotState(store, ids = null) {
  const recs = {};
  for (const [id, rec] of store.records) {
    if (ids && !ids.includes(id)) continue;
    recs[id] = JSON.parse(JSON.stringify({
      fields: rec.fields, tags: rec.tags, collectionIds: rec.collectionIds,
      relations: rec.relations, parentItemID: rec.parentItemID,
      deleted: rec.deleted, dateAdded: rec.dateAdded, noteHtml: rec.noteHtml,
      annotationComment: rec.annotationComment,
    }));
  }
  return {
    recs,
    deletedItems: [...store.deletedItems].sort(),
    deletedCollections: [...store.deletedCollections].sort(),
    deletedSearches: [...store.deletedSearches].sort(),
  };
}
function assertSnapshotRestored(store, snap, ids) {
  const after = snapshotState(store, ids);
  assert.deepEqual(after, snap);
}

test("M10 library_delete merge gates: strong same-type allowed; weak requires acknowledgement; conference/journal variants conflict unless acknowledged; type rules", async () => {
  let store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, fields: { title: "Shared Weak Title", date: "2020" } });
  const o = store.addItem("OTHR0001", { id: 101, fields: { title: "shared weak title.", date: "2020" } });
  const sentinel = "M10MERGE_GATE_SENTINEL";
  let r = await rpcCode(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] }, "weak_match_confirmation_required");
  assertNoLeak(r, [sentinel, "Shared Weak Title", "shared weak title"]);
  noMutation(store, "weak gate");
  const wp = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"], acknowledgeWeakMatch: true });
  assert.equal(wp.matchStrength, "weak");
  assert.equal(wp.automatic, false);
  assert.equal(wp.weakMatchAcknowledged, true);
  assert.equal(wp.conferenceJournalVariant, false);
  assert.equal(wp.mixedItemType, false);
  noMutation(store, "weak preview");
  const we = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"], acknowledgeWeakMatch: true, execute: true, expectedDigest: wp.previewDigest });
  assert.equal(we.matchStrength, "weak");
  assert.equal(we.automatic, false);
  assert.equal(we.weakMatchAcknowledged, true);
  assert.equal(store.records.get(o.id).deleted, true);

  store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, itemType: "journalArticle", fields: { title: "Versioned Work", date: "2020" } });
  store.addItem("CONF0001", { id: 101, itemType: "conferencePaper", fields: { title: "versioned work", date: "2020" } });
  const r2 = await rpcCode(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"] }, "version_variant_conflict");
  assertNoLeak(r2, ["Versioned Work", "versioned work"]);
  await rpcCode(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"], acknowledgeWeakMatch: false }, "version_variant_conflict");
  noMutation(store, "variant gate");
  const vp = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"], acknowledgeWeakMatch: true });
  assert.equal(vp.matchStrength, "weak");
  assert.equal(vp.conferenceJournalVariant, true);
  assert.equal(vp.automatic, false);
  assert.equal(vp.weakMatchAcknowledged, true);
  const ve = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"], acknowledgeWeakMatch: true, execute: true, expectedDigest: vp.previewDigest });
  assert.equal(ve.conferenceJournalVariant, true);
  assert.equal(ve.automatic, false);
  assert.equal(ve.weakMatchAcknowledged, true);

  store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, itemType: "journalArticle", fields: { title: "Journal", DOI: "10.5555/version" } });
  store.addItem("CONF0001", { id: 101, itemType: "conferencePaper", fields: { title: "Conference", DOI: "10.5555/version" } });
  const sp = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"] });
  assert.equal(sp.matchStrength, "strong");
  assert.equal(sp.conferenceJournalVariant, true);
  assert.equal(sp.automatic, false);
  assert.equal(sp.weakMatchAcknowledged, false);

  store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, itemType: "journalArticle", fields: { title: "Mixed A", DOI: "10.5555/mix" } });
  store.addItem("REPT0001", { id: 101, itemType: "report", fields: { title: "Mixed B", DOI: "10.5555/mix" } });
  const mp = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["REPT0001"] });
  assert.equal(mp.matchStrength, "strong");
  assert.equal(mp.mixedItemType, true);
  assert.equal(mp.conferenceJournalVariant, false);

  store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, fields: { title: "Strong A", DOI: "10.5555/same" } });
  store.addItem("OTHR0001", { id: 101, fields: { title: "Strong B", DOI: "10.5555/same" } });
  const stp = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] });
  assert.equal(stp.matchStrength, "strong");
  assert.equal(stp.automatic, false);

  const f = mergeFixture();
  const plan = await okCall(f.store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001", "OTHR0002"] });
  assert.equal(plan.matchStrength, "strong");
});

test("M10 library_delete merge target validation: trashed, non-regular, missing and empty fieldChoices source fail closed", async () => {
  const f = mergeFixture();
  f.store.records.get(f.o1.id).deleted = true;
  f.store.deletedItems.add(f.o1.id);
  await rpcCode(f.store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] }, "item_in_trash");
  await rpcCode(f.store, { action: "merge", primaryKey: "OTHR0001", otherKeys: ["PRIM0001"] }, "item_in_trash");
  await rpcCode(f.store, { action: "merge", primaryKey: "NOPE0001", otherKeys: ["PRIM0001"] }, "item_not_found");
  await rpcCode(f.store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["NOPE0002"] }, "item_not_found");
  await rpcCode(f.store, { action: "merge", primaryKey: "PNOTE001", otherKeys: ["PRIM0001"] }, "not_a_regular_item");
  await rpcCode(f.store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["PATT0001"] }, "not_a_regular_item");
  // Restore O1 to live before field-choice value checks (earlier trash checks mutated it).
  f.store.records.get(f.o1.id).deleted = false;
  f.store.deletedItems.delete(f.o1.id);
  f.store.cache.clear();
  await rpcCode(f.store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"], fieldChoices: { shortTitle: "PRIM0001" } }, "invalid_field_choice");
  await rpcCode(f.store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"], fieldChoices: { title: "NOPE0001" } }, "invalid_field_choice");
  noMutation(f.store, "merge target validation");

  const f2 = setup({ pref: true });
  f2.addItem("PRIM0001", { id: 100 });
  f2.addAttachment("ATTONLY1", 100, { id: 101 });
  await rpcCode(f2, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["ATTONLY1"] }, "not_a_regular_item");
  noMutation(f2);
});

test("M10 library_delete merge preview: complete safe plan (fieldPlan, movedChildren, collections, tags, relations, others, affected) with zero mutations", async () => {
  const f = mergeFixture();
  const args = {
    action: "merge",
    primaryKey: "PRIM0001",
    otherKeys: ["OTHR0001", "OTHR0002"],
    fieldChoices: { title: "OTHR0001", date: "OTHR0002" },
  };
  const p = await okCall(f.store, args);
  assert.equal(p.success, true);
  assert.equal(p.readOnly, true);
  assert.equal(p.executed, false);
  assert.equal(p.mode, "preview");
  assert.equal(p.action, "merge");
  assert.equal(p.targetType, null);
  assert.equal(p.libraryID, 1);
  assert.match(p.previewDigest, HEX32);
  assert.equal(p.wouldChange, true);
  assert.equal(p.editable, true);
  assert.equal(p.automatic, false);
  assert.equal(p.matchStrength, "strong");
  assert.equal(p.conferenceJournalVariant, false);
  assert.equal(p.mixedItemType, false);
  assert.equal(p.weakMatchAcknowledged, false);
  assert.deepEqual(p.secondaryWarnings, []);
  assert.equal(p.target.primaryKey, "PRIM0001");
  assert.deepEqual(p.target.otherKeys, ["OTHR0001", "OTHR0002"]);
  assert.equal(p.target.matchStrength, "strong");
  assert.equal(p.target.conferenceJournalVariant, false);
  assert.equal(p.target.mixedItemType, false);
  const fp = p.fieldPlan;
  assert.deepEqual(fp.choiceFields.map((c) => [c.field, c.sourceKey]), [["title", "OTHR0001"], ["date", "OTHR0002"]]);
  assert.equal(fp.choiceFields[0].before.length, "SECRET_P_TITLE".length);
  assert.equal(fp.choiceFields[0].after.length, "SECRET_O1_TITLE".length);
  assert.match(fp.choiceFields[0].before.digest, HEX32);
  assert.notEqual(fp.choiceFields[0].before.digest, fp.choiceFields[0].after.digest);
  assert.equal(fp.choiceFields[1].before.length, "2020".length);
  assert.equal(fp.choiceFields[1].after.length, "2018".length);
  assert.deepEqual(fp.changedFields, ["title", "date"]);
  assert.deepEqual(fp.unchangedFields, ["abstractNote", "language", "shortTitle", "extra"]);
  assert.equal(fp.dateAdded.changed, true);
  assert.equal(fp.dateAdded.before.length, "2022-01-01T00:00:00Z".length);
  assert.equal(fp.dateAdded.after.length, "2018-01-01T00:00:00Z".length);
  assert.match(fp.dateAdded.after.digest, HEX32);
  const mc = p.movedChildren;
  assert.deepEqual(mc.notesFromOthers.map((x) => [x.itemKey, x.count]), [["OTHR0001", 2], ["OTHR0002", 1]]);
  assert.deepEqual(mc.attachmentsFromOthers.map((x) => [x.itemKey, x.count]), [["OTHR0001", 2], ["OTHR0002", 1]]);
  for (const x of [...mc.notesFromOthers, ...mc.attachmentsFromOthers]) assert.match(x.digest, HEX32);
  assert.equal(mc.totalNotes, 3);
  assert.equal(mc.totalAttachments, 3);
  assert.equal(mc.annotationsOnAttachments, 2);
  assert.deepEqual(p.collections.primaryBeforeKeys, ["COL00001"]);
  assert.deepEqual(p.collections.toAddKeys, ["COL00002"]);
  assert.deepEqual(p.collections.alreadyPresentKeys, ["COL00001"]);
  assert.equal(p.tags.primaryBeforeCount, 2);
  assert.equal(p.tags.toAddCount, 2);
  assert.equal(p.tags.toUpgradeCount, 1);
  assert.equal(p.tags.afterCount, 4);
  assert.equal(p.relations.toCopyCount, 2);
  assert.equal(p.relations.inboundToRepointCount, 2);
  assert.equal(p.relations.mergeTrackingCount, 2);
  assert.deepEqual(p.others, { trashedKeys: ["OTHR0001", "OTHR0002"], recoverable: true });
  assert.equal(p.affected.primaryKey, "PRIM0001");
  assert.deepEqual(p.affected.otherKeys, ["OTHR0001", "OTHR0002"]);
  assert.equal(p.affected.fieldsChangedCount, 2);
  assert.equal(p.affected.dateAddedChanged, true);
  assert.equal(p.affected.notesMoved, 3);
  assert.equal(p.affected.attachmentsMoved, 3);
  assert.equal(p.affected.collectionsAdded, 1);
  assert.equal(p.affected.tagsAdded, 2);
  assert.equal(p.affected.tagsUpgraded, 1);
  assert.equal(p.affected.relationsCopied, 2);
  assert.equal(p.affected.inboundRelationsRepointed, 2);
  assert.equal(p.affected.mergeTrackingRelations, 2);
  assert.equal(p.affected.othersTrashed, 2);
  assert.equal(p.before.primary.itemKey, "PRIM0001");
  assert.equal(p.before.primary.deleted, false);
  assert.equal(p.before.primary.itemType, "journalArticle");
  assert.equal(p.before.primary.notesCount, 1);
  assert.equal(p.before.primary.attachmentsCount, 1);
  assert.equal(p.before.primary.collectionCount, 1);
  assert.equal(p.before.primary.tagCount, 2);
  assert.equal(p.before.others.length, 2);
  assert.deepEqual(p.before.others.map((x) => x.itemKey), ["OTHR0001", "OTHR0002"]);
  assert.equal(p.before.others[0].deleted, false);
  assert.equal(p.before.others[0].notesCount, 2);
  assert.equal(p.before.others[0].attachmentsCount, 2);
  assert.equal(p.before.others[1].notesCount, 1);
  assert.equal(p.after.primary.deleted, false);
  assert.equal(p.after.primary.notesCount, 4);
  assert.equal(p.after.primary.attachmentsCount, 4);
  assert.equal(p.after.others.every((x) => x.deleted === true), true);
  assert.equal(p.after.others.every((x) => x.notesCount === 0 && x.attachmentsCount === 0), true);
  assertNoLeak(p, [
    "SECRET_P_TITLE", "SECRET_O1_TITLE", "SECRET_O2_TITLE", "SECRET_P_ABS", "SECRET_NOTE_",
    "SECRET_O1_ANNOT", "SECRET_TAG_", "SECRET_COLLECTION_", "urn:o1:rel", "urn:shared:p",
    "NATIVE_SECRET", "SECRET_P_NOTE", "SECRET_CONDITION",
  ], "merge preview");
  noMutation(f.store, "merge preview");
});

test("M10 library_delete merge previewDigest is deterministic and sensitive to request, selections, confirmation and each underlying item state", async () => {
  const f = mergeFixture();
  const baseArgs = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001", "OTHR0002"], fieldChoices: { title: "OTHR0001" } };
  const base = (await okCall(f.store, baseArgs)).previewDigest;
  assert.equal((await okCall(f.store, baseArgs)).previewDigest, base, "deterministic");
  assert.notEqual((await okCall(f.store, { ...baseArgs, otherKeys: ["OTHR0002", "OTHR0001"] })).previewDigest, base, "otherKeys order");
  assert.notEqual((await okCall(f.store, { ...baseArgs, fieldChoices: { title: "OTHR0002" } })).previewDigest, base, "fieldChoices");
  assert.notEqual((await okCall(f.store, { ...baseArgs, acknowledgeWeakMatch: true })).previewDigest, base, "acknowledge flag");
  const swapped = setup({ pref: true });
  swapped.addItem("OTHR0001", { id: 101, fields: { title: "Swap A", DOI: "10.1234/swap" } });
  swapped.addItem("PRIM0001", { id: 100, fields: { title: "Swap B", DOI: "10.1234/swap" } });
  const swappedDigest = (await okCall(swapped, { action: "merge", primaryKey: "OTHR0001", otherKeys: ["PRIM0001"] })).previewDigest;
  assert.match(swappedDigest, HEX32);
  assert.notEqual(swappedDigest, (await okCall(swapped, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] })).previewDigest, "primary key");
  globalThis.Zotero = f.store.Zotero;
  const mutations = [
    () => { f.store.records.get(f.primary.id).fields.abstractNote = "Changed"; },
    () => { f.store.records.get(f.primary.id).dateAdded = "2010-01-01T00:00:00Z"; },
    () => { f.store.records.get(f.primary.id).tags[0].type = 1; },
    () => { f.store.records.get(f.primary.id).collectionIds = [10, 11]; },
    () => { f.store.records.get(f.primary.id).relations = []; },
    () => { f.store.records.get(f.o1.id).fields.title = "Changed O1"; },
    () => { f.store.records.get(f.o2.id).fields.date = "1999"; },
    () => { f.store.records.get(f.n1.id).noteHtml = "<p>changed note html</p>"; },
    () => { f.store.records.get(f.n2.id).deleted = false; },
    () => { f.store.records.get(f.a1.id).deleted = true; },
    () => { f.store.records.get(f.o1.id).tags[1].type = 0; },
    () => { f.store.records.get(f.o2.id).relations = []; },
    () => { f.store.records.get(f.s1.id).relations = []; },
    () => { f.store.records.get(f.o2.id).itemType = "report"; f.store.records.get(f.o2.id).itemTypeID = 5; },
    () => { f.store.records.get(220).annotationComment = "Changed annotation comment"; },
  ];
  for (const mutate of mutations) {
    const snap = new Map([...f.store.records].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
    mutate();
    f.store.cache.clear();
    let next;
    try {
      next = (await okCall(f.store, baseArgs)).previewDigest;
    } catch (e) {
      next = "gate_changed";
    }
    assert.notEqual(next, base, "merge digest sensitive to " + mutate.toString());
    f.store.records = snap;
    f.store.cache.clear();
  }
  assert.equal((await okCall(f.store, baseArgs)).previewDigest, base, "restored merge digest");
});

test("M10 library_delete merge execution: applies fieldPlan, unions, children, relations, inbound repoint, trashes others, verifies fresh state", async () => {
  const f = mergeFixture();
  const args = {
    action: "merge",
    primaryKey: "PRIM0001",
    otherKeys: ["OTHR0001", "OTHR0002"],
    fieldChoices: { title: "OTHR0001", date: "OTHR0002" },
  };
  const prev = await okCall(f.store, args);
  const out = await okCall(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.success, true);
  assert.equal(out.readOnly, false);
  assert.equal(out.executed, true);
  assert.equal(out.mode, "executed");
  assert.equal(out.version, 1);
  assert.equal(out.action, "merge");
  assert.equal(out.targetType, null);
  assert.equal(out.libraryID, 1);
  assert.equal(out.changed, true);
  assert.equal(out.wouldChange, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.deepEqual(out.recovery, { attempted: false, recovered: false });
  assert.equal(out.automatic, false);
  assert.equal(out.matchStrength, "strong");
  assert.equal(out.conferenceJournalVariant, false);
  assert.equal(out.mixedItemType, false);
  assert.equal(out.weakMatchAcknowledged, false);
  assert.equal(out.primaryKey, "PRIM0001");
  assert.deepEqual(out.otherKeys, ["OTHR0001", "OTHR0002"]);
  assert.deepEqual(out.fieldPlan, prev.fieldPlan);
  assert.deepEqual(out.others, { trashedKeys: ["OTHR0001", "OTHR0002"], recoverable: true });
  assert.equal(out.recoverable, true);
  assert.ok(Array.isArray(out.limitations));
  assert.ok(out.limitations.includes("note_key_references_not_rewritten"));
  assert.ok(out.limitations.includes("restore_does_not_move_children_back"));
  assert.equal(typeof out.restoreHint, "string");
  assert.ok(out.restoreHint.includes("restore"));
  assertNoLeak(out, [
    "SECRET_P_TITLE", "SECRET_O1_TITLE", "SECRET_O2_TITLE", "SECRET_P_ABS", "SECRET_NOTE_",
    "SECRET_O1_ANNOT", "SECRET_TAG_", "SECRET_COLLECTION_", "urn:o1:rel", "urn:shared:p", "NATIVE_SECRET",
  ], "merge executed");

  const primaryRec = f.store.records.get(f.primary.id);
  assert.equal(primaryRec.fields.title, "SECRET_O1_TITLE");
  assert.equal(primaryRec.fields.date, "2018");
  assert.equal(primaryRec.fields.abstractNote, "SECRET_P_ABS");
  assert.equal(primaryRec.fields.language, "en");
  assert.equal(primaryRec.fields.shortTitle, "");
  assert.equal(primaryRec.fields.extra, "");
  assert.equal(primaryRec.dateAdded, "2018-01-01T00:00:00Z");
  assert.deepEqual([...primaryRec.collectionIds].sort(), [10, 11]);
  const tagMap = Object.fromEntries(primaryRec.tags.map((t) => [t.tag, t.type]));
  assert.deepEqual(tagMap, {
    SECRET_TAG_1: 0,
    SECRET_TAG_SHARED: 0,
    SECRET_TAG_O1: 1,
    SECRET_TAG_O2: 0,
  });
  for (const childKey of ["PNOTE001", "PATT0001", "NOTE0001", "NOTE0002", "ATT00001", "ATT00002", "NOTE0003", "ATT00003"]) {
    const child = [...f.store.records.values()].find((r) => r.key === childKey);
    assert.equal(child.parentItemID, f.primary.id, childKey + " moved to primary");
  }
  assert.equal(f.store.records.get(f.n1.id).noteHtml, "<p>SECRET_NOTE_N1</p>");
  assert.equal(f.store.records.get(f.n2.id).noteHtml, "<p>SECRET_NOTE_N2</p>");
  assert.equal(f.store.records.get(f.n2.id).deleted, true);
  assert.equal(f.store.records.get(f.a2.id).deleted, true);
  assert.equal(f.store.records.get(220).parentItemID, f.a1.id);
  assert.equal(f.store.records.get(222).parentItemID, f.a3.id);
  for (const o of [f.o1, f.o2]) {
    const rec = f.store.records.get(o.id);
    assert.equal(rec.deleted, true);
    assert.equal(f.store.deletedItems.has(o.id), true);
    const fresh = await f.store.Zotero.Items.getAsync(o.id, { noCache: true });
    assert.ok(fresh);
    await fresh.loadAllData();
    assert.equal(fresh.deleted, true);
  }
  assert.equal(f.store.records.get(f.o1.id).fields.title, "SECRET_O1_TITLE");
  assert.deepEqual([...f.store.records.get(f.o1.id).collectionIds].sort(), [10, 11]);
  assert.deepEqual(f.store.records.get(f.o1.id).tags, [{ tag: "SECRET_TAG_SHARED", type: 0 }, { tag: "SECRET_TAG_O1", type: 1 }]);
  assert.equal(f.store.records.get(f.o1.id).relations.length, 4);
  assert.equal(f.store.records.get(f.o2.id).relations.length, 1);
  assert.equal(f.store.records.get(f.o2.id).dateAdded, "2018-01-01T00:00:00Z");
  const prels = primaryRec.relations.map((r) => r.predicate + "|" + r.object).sort();
  assert.ok(prels.includes("dc:relation|urn:shared:p"));
  assert.ok(prels.includes("dc:relation|urn:o1:rel"));
  assert.ok(prels.includes("dc:relation|urn:o2:rel"));
  assert.ok(prels.includes("dc:replaces|" + itemURI("OTHR0001")));
  assert.ok(prels.includes("dc:replaces|" + itemURI("OTHR0002")));
  assert.equal(prels.includes("dc:replaces|urn:old:replaces"), false);
  assert.equal(prels.length, 5);
  assert.deepEqual(f.store.records.get(f.s1.id).relations, [{ predicate: "dc:relation", object: itemURI("PRIM0001") }]);
  assert.deepEqual(f.store.records.get(f.s2.id).relations, [{ predicate: "dc:replaces", object: itemURI("OTHR0001") }]);
  assert.deepEqual(f.store.records.get(f.s3.id).relations, [{ predicate: "dc:relation", object: itemURI("PRIM0001") }]);
  assert.deepEqual(f.store.records.get(f.s4.id).relations, [{ predicate: "dc:relation", object: itemURI("OTHR0001") }]);
  assert.deepEqual(f.store.records.get(f.foreign.id).relations, [{ predicate: "dc:relation", object: itemURI("OTHR0001") }]);
  const saves = f.store.saveLog.map((s) => s.key);
  assert.equal(saves.filter((k) => k === "PRIM0001").length, 1, "primary saved exactly once");
  assert.equal(saves.filter((k) => k === "OTHR0001").length, 1);
  assert.equal(saves.filter((k) => k === "OTHR0002").length, 1);
  assert.equal(saves.filter((k) => k === "SUBJ0001").length, 1);
  assert.equal(saves.filter((k) => k === "SUBJ0003").length, 1);
  assert.equal(saves.includes("SUBJ0002"), false);
  assert.equal(saves.includes("SUBJ0004"), false);
  for (const childKey of ["NOTE0001", "NOTE0002", "NOTE0003", "ATT00001", "ATT00002", "ATT00003"]) {
    assert.equal(saves.filter((k) => k === childKey).length, 1, childKey + " saved once");
  }
  const pIdx = saves.indexOf("PRIM0001");
  for (const k of ["SUBJ0001", "SUBJ0003", "NOTE0001", "NOTE0002", "NOTE0003", "ATT00001", "ATT00002", "ATT00003"]) {
    assert.ok(saves.indexOf(k) < pIdx, k + " saved before primary");
  }
  assert.ok(saves.indexOf("OTHR0001") > pIdx && saves.indexOf("OTHR0002") > pIdx, "others trashed after primary save");
  assert.equal(out.after.primary.fieldsDigest !== undefined, true);
  assert.equal(out.after.others.length, 2);
  assert.equal(out.after.others.every((x) => x.deleted === true), true);
  assert.equal(f.store.deletedItems.size, 2);
});

test("M10 library_delete merge weak/variant execution with acknowledgement and strong variant without acknowledgement", async () => {
  let store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, fields: { title: "Same Weak", date: "2020" } });
  const o = store.addItem("OTHR0001", { id: 101, fields: { title: "same weak.", date: "2020" } });
  let prev = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"], acknowledgeWeakMatch: true });
  let out = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"], acknowledgeWeakMatch: true, execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.matchStrength, "weak");
  assert.equal(out.weakMatchAcknowledged, true);
  assert.equal(out.automatic, false);
  assert.equal(out.verified, true);
  assert.equal(store.records.get(o.id).deleted, true);

  store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, itemType: "journalArticle", fields: { title: "Version Work" } });
  store.addItem("CONF0001", { id: 101, itemType: "conferencePaper", fields: { title: "version work" } });
  prev = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"], acknowledgeWeakMatch: true });
  out = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"], acknowledgeWeakMatch: true, execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.conferenceJournalVariant, true);
  assert.equal(out.automatic, false);
  assert.equal(out.weakMatchAcknowledged, true);

  store = setup({ pref: true });
  store.addItem("PRIM0001", { id: 100, itemType: "journalArticle", fields: { title: "J", DOI: "10.5555/sv" } });
  store.addItem("CONF0001", { id: 101, itemType: "conferencePaper", fields: { title: "C", DOI: "10.5555/sv" } });
  prev = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"] });
  out = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["CONF0001"], execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.matchStrength, "strong");
  assert.equal(out.conferenceJournalVariant, true);
  assert.equal(out.verified, true);
});

test("M10 library_delete merge failure injection at every key step compensates back to the before state (write_failed recovery true)", async () => {
  const cases = [
    ["setField_primary", (f) => { f.store.failWhen = (info) => info.kind === "setField" && info.id === f.primary.id; }],
    ["addToCollection_primary", (f) => { f.store.failWhen = (info) => info.kind === "addToCollection" && info.id === f.primary.id; }],
    ["addTag_primary", (f) => { f.store.failWhen = (info) => info.kind === "addTag" && info.id === f.primary.id; }],
    ["addRelation_primary", (f) => { f.store.failWhen = (info) => info.kind === "addRelation" && info.id === f.primary.id; }],
    ["subject_repoint_save", (f) => { f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.s1.id; }],
    ["child_note_save", (f) => { f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.n1.id; }],
    ["primary_save", (f) => { f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.primary.id; }],
    ["other_save", (f) => { f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.o1.id; }],
  ];
  for (const [name, arm] of cases) {
    const f = mergeFixture();
    const ids = [f.primary.id, f.o1.id, f.o2.id, f.n1.id, f.n2.id, f.a1.id, f.a2.id, f.n3.id, f.a3.id, f.s1.id, f.s2.id, f.s3.id, f.s4.id, f.pNote.id, f.pAtt.id];
    const snap = snapshotState(f.store, ids);
    const args = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001", "OTHR0002"], fieldChoices: { title: "OTHR0001" } };
    const prev = await okCall(f.store, args);
    arm(f);
    const r = await rpcCode(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest }, "write_failed");
    assert.deepEqual(r.data.recovery, { attempted: true, recovered: true }, name);
    assert.equal(r.data.changed, false, name);
    assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false, name + " no native leak");
    assertSnapshotRestored(f.store, snap, ids);
  }
  const f = mergeFixture();
  const ids = [f.primary.id, f.o1.id, f.o2.id, f.n1.id, f.n2.id, f.a1.id, f.a2.id, f.n3.id, f.a3.id, f.s1.id, f.s2.id, f.s3.id];
  const snap = snapshotState(f.store, ids);
  const args = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001", "OTHR0002"] };
  const prev = await okCall(f.store, args);
  f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.a1.id;
  const r = await rpcCode(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest }, "write_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assertSnapshotRestored(f.store, snap, ids);
});

test("M10 library_delete merge compensation failure and readback mismatch report recovery_failed / readback_mismatch honestly", async () => {
  let f = mergeFixture();
  const args = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001", "OTHR0002"] };
  let prev = await okCall(f.store, args);
  let triggered = false;
  f.store.failWhen = (info) => {
    if (!triggered && info.kind === "saveTx" && info.id === f.primary.id) {
      triggered = true;
      return true;
    }
    return triggered;
  };
  let r = await rpcCode(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest }, "recovery_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);

  f = mergeFixture();
  prev = await okCall(f.store, args);
  let corrupted = false;
  f.store.rewriteAfterSave = (rec, kind) => {
    if (kind === "item" && rec.id === f.primary.id && !corrupted) {
      corrupted = true;
      rec.fields.abstractNote = "CORRUPTED_BY_NATIVE";
    }
  };
  r = await rpcCode(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest }, "readback_mismatch");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: true });
  assert.equal(f.store.records.get(f.primary.id).fields.abstractNote, "SECRET_P_ABS");
  assert.equal(f.store.records.get(f.o1.id).deleted, false);
  assert.equal(f.store.records.get(f.o2.id).deleted, false);
  for (const childKey of ["NOTE0001", "NOTE0002", "NOTE0003", "ATT00001", "ATT00002", "ATT00003"]) {
    const child = [...f.store.records.values()].find((x) => x.key === childKey);
    assert.notEqual(child.parentItemID, f.primary.id, childKey + " restored to original parent");
  }
  assert.deepEqual(f.store.records.get(f.s1.id).relations, [{ predicate: "dc:relation", object: itemURI("OTHR0001") }]);
  assert.deepEqual(f.store.records.get(f.s3.id).relations, [{ predicate: "dc:relation", object: itemURI("OTHR0002") }]);
  assert.equal(JSON.stringify(r).includes("CORRUPTED_BY_NATIVE"), false);

  f = mergeFixture();
  prev = await okCall(f.store, args);
  let corrupted2 = false;
  let mismatchSeen = false;
  f.store.rewriteAfterSave = (rec, kind) => {
    if (kind === "item" && rec.id === f.primary.id && !corrupted2) {
      corrupted2 = true;
      mismatchSeen = true;
      rec.fields.abstractNote = "CORRUPTED_BY_NATIVE";
    }
  };
  f.store.failWhen = (info) => info.kind === "saveTx" && info.id === f.primary.id && mismatchSeen;
  r = await rpcCode(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest }, "recovery_failed");
  assert.deepEqual(r.data.recovery, { attempted: true, recovered: false });
});

test("M10 library_delete merge stale digest zero mutation and restore of a merged other keeps children under primary", async () => {
  const f = mergeFixture();
  const args = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001", "OTHR0002"] };
  const prev = await okCall(f.store, args);
  f.store.records.get(f.o1.id).fields.title = "Changed after preview";
  const r = await rpcCode(f.store, { ...args, execute: true, expectedDigest: prev.previewDigest }, "preview_stale");
  assert.match(r.data.currentDigest, HEX32);
  assert.equal(f.store.calls.saveTx, 0);
  assert.equal(f.store.records.get(f.o1.id).deleted, false);
  f.store.records.get(f.o1.id).fields.title = "SECRET_O1_TITLE";
  f.store.cache.clear();
  const prev2 = await okCall(f.store, args);
  const r2 = await rpcCode(f.store, { ...args, execute: true, expectedDigest: "0".repeat(32) }, "preview_stale");
  assert.equal(r2.data.currentDigest, prev2.previewDigest);
  const out = await okCall(f.store, { ...args, execute: true, expectedDigest: prev2.previewDigest });
  assert.equal(out.verified, true);
  const rp = await okCall(f.store, { action: "restore", targetType: "item", itemKey: "OTHR0001" });
  assert.equal(rp.wouldChange, true);
  const ro = await okCall(f.store, { action: "restore", targetType: "item", itemKey: "OTHR0001", execute: true, expectedDigest: rp.previewDigest });
  assert.equal(ro.verified, true);
  assert.equal(f.store.records.get(f.o1.id).deleted, false);
  for (const childKey of ["NOTE0001", "NOTE0002", "ATT00001", "ATT00002"]) {
    const child = [...f.store.records.values()].find((x) => x.key === childKey);
    assert.equal(child.parentItemID, f.primary.id, childKey + " stays under primary after restore");
  }
  const o1Notes = [...f.store.records.values()].filter((x) => x.kind === "note" && x.parentItemID === f.o1.id);
  assert.equal(o1Notes.length, 0);
  assert.equal(f.store.records.get(f.primary.id).relations.some((x) => x.predicate === "dc:replaces" && x.object === itemURI("OTHR0001")), false);
  assert.equal(f.store.records.get(f.primary.id).relations.some((x) => x.predicate === "dc:replaces" && x.object === itemURI("OTHR0002")), true);
});

// ---------------------------------------------------------------------------
// M10-FIX regressions: non-file (URL/linked-URL) child attachments must never
// trigger native getAnnotations(); native isFileAttachment() decides instead.
// ---------------------------------------------------------------------------
test("M10fix library_delete: URL child attachment trash/restore preview, execute and readback never call getAnnotations", async () => {
  const store = setup({ pref: true });
  const item = store.addItem("ITEM0001", { id: 100 });
  const urlAtt = store.addAttachment("ATTURL01", item.id, {
    id: 210,
    attachmentLinkMode: 3,
    attachmentContentType: "text/html",
  });
  const linkMode = 3;
  const contentType = "text/html";
  // Trash preview: succeeds with zero annotations and zero getAnnotations calls.
  const prev = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prev.success, true);
  assert.equal(prev.readOnly, true);
  assert.equal(prev.executed, false);
  assert.equal(prev.before.attachmentsCount, 1);
  assert.equal(prev.affected.childAttachmentsCount, 1);
  assert.equal(prev.before.annotationsCount, 0);
  assert.equal(prev.affected.annotationsCount, 0);
  assert.match(prev.before.annotationsDigest, HEX32);
  assert.match(prev.before.attachmentsDigest, HEX32);
  assert.equal(store.calls.getAnnotations, 0, "URL attachment getAnnotations must not be called");
  assert.equal(store.annotationCalls.length, 0);
  assert.equal(store.records.get(urlAtt.id).attachmentLinkMode, linkMode);
  assert.equal(store.records.get(urlAtt.id).attachmentContentType, contentType);
  assert.equal(store.records.get(urlAtt.id).deleted, false);
  noMutation(store, "url trash preview");
  const prevAgain = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prevAgain.previewDigest, prev.previewDigest, "deterministic URL digest");
  assert.equal(prevAgain.before.annotationsDigest, prev.before.annotationsDigest);
  assert.equal(store.calls.getAnnotations, 0);
  noMutation(store, "url trash preview repeat");

  // Trash execute + fresh readback.
  const out = await okCall(store, {
    action: "trash", targetType: "item", itemKey: "ITEM0001",
    execute: true, expectedDigest: prev.previewDigest,
  });
  assert.equal(out.success, true);
  assert.equal(out.executed, true);
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(out.after.deleted, true);
  assert.equal(out.before.deleted, false);
  assert.equal(out.after.attachmentsCount, 1);
  assert.equal(out.after.annotationsCount, 0);
  assert.equal(out.after.annotationsDigest, out.before.annotationsDigest);
  assert.equal(out.after.attachmentsDigest, out.before.attachmentsDigest);
  assert.equal(out.affected.childAttachmentsCount, 1);
  assert.equal(out.affected.annotationsCount, 0);
  assert.equal(store.calls.getAnnotations, 0);
  assert.equal(store.annotationCalls.length, 0);
  assert.equal(store.records.get(urlAtt.id).deleted, false, "child attachment deleted flag unchanged");
  assert.equal(store.records.get(urlAtt.id).parentItemID, item.id);
  assert.equal(store.records.get(urlAtt.id).attachmentLinkMode, linkMode);
  assert.equal(store.records.get(urlAtt.id).attachmentContentType, contentType);
  assert.equal(store.deletedItems.has(urlAtt.id), false);

  // Restore preview + execute + readback.
  const beforeRestorePreview = {
    saveTx: store.calls.saveTx,
    setterCalls: store.calls.setterCalls,
    opLog: store.opLog.length,
  };
  const rp = await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(rp.wouldChange, true);
  assert.equal(rp.before.deleted, true);
  assert.equal(rp.after.deleted, false);
  assert.equal(rp.before.attachmentsCount, 1);
  assert.equal(rp.before.annotationsCount, 0);
  assert.equal(rp.before.annotationsDigest, out.before.annotationsDigest);
  assert.equal(rp.before.attachmentsDigest, out.before.attachmentsDigest);
  assert.equal(store.calls.getAnnotations, 0);
  assert.deepEqual(
    { saveTx: store.calls.saveTx, setterCalls: store.calls.setterCalls, opLog: store.opLog.length },
    beforeRestorePreview,
    "url restore preview mutates nothing",
  );
  const ro = await okCall(store, {
    action: "restore", targetType: "item", itemKey: "ITEM0001",
    execute: true, expectedDigest: rp.previewDigest,
  });
  assert.equal(ro.success, true);
  assert.equal(ro.executed, true);
  assert.equal(ro.changed, true);
  assert.equal(ro.verified, true);
  assert.equal(ro.readback, true);
  assert.equal(ro.after.deleted, false);
  assert.equal(ro.after.attachmentsCount, 1);
  assert.equal(ro.after.annotationsCount, 0);
  assert.equal(ro.after.annotationsDigest, out.before.annotationsDigest);
  assert.equal(ro.after.attachmentsDigest, out.before.attachmentsDigest);
  assert.equal(store.calls.getAnnotations, 0);
  assert.equal(store.annotationCalls.length, 0);
  assert.equal(store.records.get(urlAtt.id).deleted, false);
  assert.equal(store.records.get(urlAtt.id).attachmentLinkMode, linkMode);
  assert.equal(store.records.get(urlAtt.id).attachmentContentType, contentType);
});

test("M10fix library_delete: URL child attachment merge preview/execute reattaches to primary with zero getAnnotations", async () => {
  const store = setup({ pref: true });
  const primary = store.addItem("PRIM0001", { id: 100, fields: { title: "Shared URL Merge", DOI: "10.5555/url-merge" } });
  const other = store.addItem("OTHR0001", { id: 101, fields: { title: "Other URL Merge", DOI: "10.5555/url-merge" } });
  const pUrl = store.addAttachment("PURL0001", primary.id, {
    id: 210, attachmentLinkMode: 3, attachmentContentType: "text/html",
  });
  const oUrl = store.addAttachment("OURL0001", other.id, {
    id: 211, attachmentLinkMode: 3, attachmentContentType: "text/html",
  });
  const args = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] };
  const prev = await okCall(store, args);
  assert.equal(prev.movedChildren.totalAttachments, 1);
  assert.deepEqual(prev.movedChildren.attachmentsFromOthers.map((x) => [x.itemKey, x.count]), [["OTHR0001", 1]]);
  assert.equal(prev.movedChildren.annotationsOnAttachments, 0);
  assert.equal(prev.after.primary.attachmentsCount, 2);
  assert.equal(prev.after.primary.annotationsCount, 0);
  assert.equal(store.calls.getAnnotations, 0);
  assert.equal(store.annotationCalls.length, 0);
  noMutation(store, "url merge preview");
  const out = await okCall(store, { ...args, execute: true, expectedDigest: prev.previewDigest });
  assert.equal(out.success, true);
  assert.equal(out.executed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(out.after.primary.attachmentsCount, 2);
  assert.equal(out.after.primary.annotationsCount, 0);
  assert.equal(out.affected.attachmentsMoved, 1);
  assert.equal(store.records.get(oUrl.id).parentItemID, primary.id, "URL attachment reattached to primary");
  assert.equal(store.records.get(pUrl.id).parentItemID, primary.id);
  assert.equal(store.records.get(oUrl.id).attachmentLinkMode, 3);
  assert.equal(store.records.get(oUrl.id).attachmentContentType, "text/html");
  assert.equal(store.records.get(pUrl.id).attachmentLinkMode, 3);
  assert.equal(store.records.get(pUrl.id).attachmentContentType, "text/html");
  assert.equal(store.records.get(other.id).deleted, true);
  assert.equal(store.records.get(primary.id).deleted, false);
  assert.equal(store.calls.getAnnotations, 0, "getAnnotations still never called on URL attachments after merge");
  assert.equal(store.annotationCalls.length, 0);
  assertNoLeak(out, ["NATIVE_SECRET", "Shared URL Merge", "Other URL Merge"], "url merge executed");
});

test("M10fix library_delete: mixed file and URL child attachments read annotations only from file attachments", async () => {
  const store = setup({ pref: true });
  const primary = store.addItem("PRIM0001", { id: 100, fields: { title: "Mixed Parent", DOI: "10.5555/mixed-merge" } });
  const fileAtt = store.addAttachment("ATTFILE1", primary.id, {
    id: 210,
    attachmentLinkMode: 0,
    attachmentContentType: "application/pdf",
    annotations: [
      { key: "ANN00001", id: 220, annotationComment: "SECRET_MIXED_COMMENT_1" },
      { key: "ANN00002", id: 221, annotationComment: "SECRET_MIXED_COMMENT_2" },
    ],
  });
  const urlAtt = store.addAttachment("ATTURL01", primary.id, {
    id: 211,
    attachmentLinkMode: 3,
    attachmentContentType: "text/html",
  });
  const assertOnlyFileCalls = (fromIndex, allowedKeys, label) => {
    const calls = store.annotationCalls.slice(fromIndex);
    assert.ok(calls.length > 0, label + " file attachment getAnnotations called");
    for (const call of calls) {
      assert.equal(allowedKeys.includes(call.key), true, label + " only file attachment getAnnotations called: " + call.key);
      assert.equal(call.key === "ATTURL01" || call.key === "OURL0001", false, label + " URL attachment never queried");
      assert.equal(call.includeTrashed, true, label + " includeTrashed true");
    }
  };
  // Trash preview does exactly one state read -> exactly one getAnnotations(true) for the file attachment.
  let idx = store.annotationCalls.length;
  const prev = await okCall(store, { action: "trash", targetType: "item", itemKey: "PRIM0001" });
  assert.equal(store.annotationCalls.length - idx, 1, "exactly one getAnnotations call for the single file attachment per state read");
  assertOnlyFileCalls(idx, ["ATTFILE1"], "trash preview");
  assert.equal(prev.before.attachmentsCount, 2);
  assert.equal(prev.before.annotationsCount, 2);
  assert.equal(prev.affected.annotationsCount, 2);
  assert.equal(prev.affected.childAttachmentsCount, 2);
  assert.equal(prev.before.annotationsDigest === prev.before.attachmentsDigest, false);
  assert.ok(store.annotationCalls.every((c) => c.id !== urlAtt.id));
  noMutation(store, "mixed trash preview");

  // Trash execute + readback: only the file attachment is ever queried.
  idx = store.annotationCalls.length;
  const out = await okCall(store, {
    action: "trash", targetType: "item", itemKey: "PRIM0001",
    execute: true, expectedDigest: prev.previewDigest,
  });
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(out.before.annotationsCount, 2);
  assert.equal(out.after.annotationsCount, 2);
  assert.equal(out.after.attachmentsCount, 2);
  assert.equal(out.after.annotationsDigest, out.before.annotationsDigest);
  assert.equal(out.after.attachmentsDigest, out.before.attachmentsDigest);
  assertOnlyFileCalls(idx, ["ATTFILE1"], "trash execute/readback");
  assert.ok(store.annotationCalls.every((c) => c.id !== urlAtt.id));
  assert.equal(store.records.get(fileAtt.id).deleted, false);
  assert.equal(store.records.get(urlAtt.id).deleted, false);

  // Restore preview + execute/readback.
  const beforeRestorePreview = {
    saveTx: store.calls.saveTx,
    setterCalls: store.calls.setterCalls,
    opLog: store.opLog.length,
  };
  idx = store.annotationCalls.length;
  const rp = await okCall(store, { action: "restore", targetType: "item", itemKey: "PRIM0001" });
  assert.equal(rp.before.annotationsCount, 2);
  assert.equal(rp.before.attachmentsCount, 2);
  assert.equal(rp.before.annotationsDigest, out.before.annotationsDigest);
  assert.equal(store.annotationCalls.length - idx, 1, "restore preview one file attachment read");
  assertOnlyFileCalls(idx, ["ATTFILE1"], "restore preview");
  assert.deepEqual(
    { saveTx: store.calls.saveTx, setterCalls: store.calls.setterCalls, opLog: store.opLog.length },
    beforeRestorePreview,
    "mixed restore preview mutates nothing",
  );
  const ro = await okCall(store, {
    action: "restore", targetType: "item", itemKey: "PRIM0001",
    execute: true, expectedDigest: rp.previewDigest,
  });
  assert.equal(ro.verified, true);
  assert.equal(ro.readback, true);
  assert.equal(ro.after.annotationsCount, 2);
  assert.equal(ro.after.attachmentsCount, 2);
  assert.equal(ro.after.annotationsDigest, out.before.annotationsDigest);
  assert.equal(ro.after.attachmentsDigest, out.before.attachmentsDigest);
  assertOnlyFileCalls(idx, ["ATTFILE1"], "restore execute/readback");
  assert.ok(store.annotationCalls.every((c) => c.id !== urlAtt.id));

  // Merge with mixed attachments on primary and other: only file attachment annotations count.
  const other = store.addItem("OTHR0001", { id: 101, fields: { title: "Mixed Other", DOI: "10.5555/mixed-merge" } });
  const oFile = store.addAttachment("OFILE001", other.id, {
    id: 212, attachmentLinkMode: 0, attachmentContentType: "application/pdf",
    annotations: [{ key: "ANN00003", id: 222, annotationComment: "SECRET_MIXED_COMMENT_3" }],
  });
  const oUrl = store.addAttachment("OURL0001", other.id, {
    id: 213, attachmentLinkMode: 3, attachmentContentType: "text/html",
  });
  const mergeArgs = { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] };
  const beforeMergePreview = {
    saveTx: store.calls.saveTx,
    setterCalls: store.calls.setterCalls,
    opLog: store.opLog.length,
  };
  idx = store.annotationCalls.length;
  const mp = await okCall(store, mergeArgs);
  assert.equal(mp.movedChildren.totalAttachments, 2);
  assert.deepEqual(mp.movedChildren.attachmentsFromOthers.map((x) => [x.itemKey, x.count]), [["OTHR0001", 2]]);
  assert.equal(mp.movedChildren.annotationsOnAttachments, 1);
  assert.equal(mp.after.primary.attachmentsCount, 4);
  assert.equal(mp.after.primary.annotationsCount, 3);
  assertOnlyFileCalls(idx, ["ATTFILE1", "OFILE001"], "merge preview");
  assert.ok(store.annotationCalls.every((c) => c.id !== urlAtt.id && c.id !== oUrl.id));
  assert.deepEqual(
    { saveTx: store.calls.saveTx, setterCalls: store.calls.setterCalls, opLog: store.opLog.length },
    beforeMergePreview,
    "mixed merge preview mutates nothing",
  );
  idx = store.annotationCalls.length;
  const mo = await okCall(store, { ...mergeArgs, execute: true, expectedDigest: mp.previewDigest });
  assert.equal(mo.verified, true);
  assert.equal(mo.readback, true);
  assert.equal(mo.after.primary.attachmentsCount, 4);
  assert.equal(mo.after.primary.annotationsCount, 3);
  assert.equal(mo.affected.attachmentsMoved, 2);
  assertOnlyFileCalls(idx, ["ATTFILE1", "OFILE001"], "merge execute/readback");
  assert.ok(store.annotationCalls.every((c) => c.id !== urlAtt.id && c.id !== oUrl.id));
  for (const att of [fileAtt, urlAtt, oFile, oUrl]) {
    const rec = store.records.get(att.id);
    assert.equal(rec.parentItemID, primary.id, att.key + " retained under primary");
    assert.equal(rec.attachmentLinkMode, att.attachmentLinkMode);
    assert.equal(rec.attachmentContentType, att.attachmentContentType);
  }
  assert.equal(store.records.get(other.id).deleted, true);
  assertNoLeak([prev, out, rp, ro, mp, mo], ["SECRET_MIXED_COMMENT", "NATIVE_SECRET", "Mixed Parent", "Mixed Other"], "mixed attachments");
});

test("M10fix library_delete: isFileAttachment unavailable/shape faults fail closed with zero mutation", async () => {
  const cases = [
    { label: "missing", overrides: { isFileAttachmentMode: "missing" }, code: "native_api_unavailable" },
    { label: "nonFunction", overrides: { isFileAttachmentMode: "nonFunction" }, code: "native_api_unavailable" },
    { label: "stringTrue", overrides: { isFileAttachmentMode: "value", isFileAttachmentValue: "true" }, code: "native_api_shape_unexpected" },
    { label: "undefinedValue", overrides: { isFileAttachmentMode: "value", isFileAttachmentValue: undefined }, code: "native_api_shape_unexpected" },
    { label: "numberValue", overrides: { isFileAttachmentMode: "value", isFileAttachmentValue: 1 }, code: "native_api_shape_unexpected" },
    { label: "throws", overrides: { isFileAttachmentMode: "throw" }, code: "native_api_shape_unexpected" },
  ];
  for (const c of cases) {
    const store = setup({ pref: true });
    const item = store.addItem("ITEM0001", { id: 100 });
    const att = store.addAttachment("ATTFILE1", item.id, {
      id: 210, attachmentLinkMode: 0, attachmentContentType: "application/pdf", ...c.overrides,
    });
    const r = await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, c.code);
    assert.equal(r.message.includes("NATIVE_SECRET"), false, c.label + " no native error text");
    assert.equal(r.message.includes("FILEATT"), false, c.label + " no native error text");
    noMutation(store, c.label + " trash preview");
    assert.equal(store.records.get(item.id).deleted, false, c.label + " item unchanged");
    assert.equal(store.records.get(att.id).parentItemID, item.id);
    assert.equal(store.records.get(att.id).attachmentLinkMode, 0);
    assert.equal(store.calls.getAnnotations, 0, c.label + " never reaches getAnnotations");
    // restore preview and merge preview fail closed the same way
    await rpcCode(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" }, c.code);
    noMutation(store, c.label + " restore preview");
    const other = store.addItem("OTHR0001", { id: 101, fields: { title: "SECRET_FAIL_TITLE", DOI: "10.5555/fail-closed" } });
    store.records.get(item.id).fields.title = "SECRET_FAIL_TITLE";
    store.records.get(item.id).fields.DOI = "10.5555/fail-closed";
    store.cache.clear();
    const mr = await rpcCode(store, { action: "merge", primaryKey: "ITEM0001", otherKeys: ["OTHR0001"] }, c.code);
    assertNoLeak(mr, ["SECRET_FAIL_TITLE", "NATIVE_SECRET", "FILEATT"], c.label + " merge");
    noMutation(store, c.label + " merge preview");
    assert.equal(store.records.get(other.id).deleted, false);
    assert.equal(store.calls.getAnnotations, 0, c.label + " getAnnotations remains zero after merge preview");
  }
});

test("M10fix library_delete: file attachments still call getAnnotations(true) and validate records", async () => {
  const store = setup({ pref: true });
  const item = store.addItem("ITEM0001", { id: 100 });
  const fileAtt = store.addAttachment("ATTFILE1", item.id, {
    id: 210,
    attachmentLinkMode: 0,
    attachmentContentType: "application/pdf",
    annotations: [{ key: "ANN00001", id: 220, annotationComment: "SECRET_FILE_COMMENT" }],
  });
  const prev = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prev.before.attachmentsCount, 1);
  assert.equal(prev.before.annotationsCount, 1);
  assert.equal(store.calls.getAnnotations, 1, "file attachment read once per state read");
  assert.deepEqual(store.annotationCalls, [{ id: fileAtt.id, key: "ATTFILE1", includeTrashed: true }]);
  assertNoLeak(prev, ["SECRET_FILE_COMMENT", "NATIVE_SECRET"], "file preview");

  // Non-array getAnnotations result still fails closed.
  store.records.get(fileAtt.id).getAnnotationsMode = "nonArray";
  store.cache.clear();
  let r = await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "native_api_shape_unexpected");
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);
  // Throwing getAnnotations still fails closed.
  store.records.get(fileAtt.id).getAnnotationsMode = "throw";
  store.cache.clear();
  r = await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "native_api_shape_unexpected");
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);
  // Shape/identity/type validation of annotations is preserved.
  store.records.get(fileAtt.id).getAnnotationsMode = undefined;
  store.records.get(220).libraryID = 2;
  store.cache.clear();
  r = await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "native_api_shape_unexpected");
  assert.equal(JSON.stringify(r).includes("NATIVE_SECRET"), false);
  noMutation(store, "file attachment failures");
});

test("M10 library_delete: old tools untouched and no literal library_update tool is introduced", async () => {
  const f = simpleItemFixture({ pref: true });
  const source = readFileSync(join(MODULES, "streamableMCPServer.ts"), "utf8");
  assert.equal(source.includes("name: 'library_update'"), false);
  assert.equal("library_update" in toolAccess.TOOL_ACCESS, false);
  for (const legacy of ["case 'delete_collection'", "case 'update_collection'", "if (name === 'write_saved_search')", "case 'write_item'", "case 'write_metadata'", "if (name === 'annotate_pdf' || name === 'reader_open')"]) {
    assert.ok(source.includes(legacy), "legacy dispatch preserved: " + legacy);
  }
  assert.deepEqual(WRITE_TOOLS.slice(0, 15), [
    "create_collection", "update_collection", "delete_collection",
    "add_items_to_collection", "remove_items_from_collection", "write_note",
    "write_tag", "write_metadata", "write_item", "write_saved_search",
    "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
    "reader_open",
  ]);
  const resolved = await objectLocator.resolveLocators("delete_collection", { collectionKey: "COL00001", libraryID: 1 });
  assert.deepEqual(resolved, { collectionKey: "COL00001", libraryID: 1 });
  noMutation(f.store, "legacy check");
});

test("M10 library_delete: new module has zero forbidden static symbols and exports pure helpers", async () => {
  const path = join(MODULES, "libraryDelete.ts");
  assert.equal(existsSync(path), true, "libraryDelete.ts exists");
  const src = readFileSync(path, "utf8");
  const forbidden = [
    ["Zotero", ".DB"].join(""),
    ["execute", "Transaction"].join(""),
    ["new", "Function"].join(" "),
    ["fetch", "("].join(""),
    ["XML", "HttpRequest"].join(""),
    ["Hidden", "Browser"].join(""),
    ["Zotero", ".HTTP"].join(""),
    ["import", "FromURL"].join(""),
    ["download", "File"].join(""),
    ["add", "AvailablePDF"].join(""),
    ["add", "AvailableFile"].join(""),
    ["resolve", "_identifier"].join(""),
    ["Components", ".classes"].join(""),
    ["Services", ".io"].join(""),
    ["window", ".open"].join(""),
    "_readers",
    "_internalReader",
    "mergeItems",
    ["Zotero", ".Items.merge"].join(""),
  ];
  for (const token of forbidden) assert.equal(src.includes(token), false, "forbidden token " + token);
  assert.equal(/\beval\s*\(/.test(src), false, "eval call");
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(src), false, "uppercase SQL keyword");
  const mod = await loadDeleteModule();
  assert.equal(typeof mod.handleLibraryDelete, "function");
  assert.equal(typeof mod.parseLibraryDeleteRequest, "function");
  assert.equal(typeof mod.buildLibraryDeleteInputSchema, "function");
  assert.equal(typeof mod.LIBRARY_DELETE_TOOL_DESCRIPTION, "string");
  assert.equal(typeof mod.isLibraryDeleteError, "function");
});

// ---------------------------------------------------------------------------
// M10-FIX2: native manual tags omit the type property (Zotero.Tags.cleanData)
// ---------------------------------------------------------------------------
function nativeManualTagFixture() {
  const store = setup({ pref: true });
  const item = store.addItem("ITEM0001", {
    id: 100,
    nativeTagShape: true,
    tags: [{ tag: "T-manual", type: 0 }, { tag: "T-auto", type: 1 }],
    fields: { title: "Manual Tag Title", DOI: "10.5555/manual-tag" },
  });
  const other = store.addItem("OTHR0001", {
    id: 101,
    nativeTagShape: true,
    tags: [{ tag: "T-other-manual", type: 0 }],
    fields: { title: "Manual Tag Other", DOI: "10.5555/manual-tag" },
  });
  return { store, item, other };
}

test("M10fix2 library_delete: manual tags without type property read as type 0 for trash/restore/merge preview, execute and readback", async () => {
  // Digests for the same tag set with explicit type:0 are identical to the native no-type shape.
  // (The explicit reference store is created and queried first so the native store is the active global.)
  const explicit = setup({ pref: true });
  explicit.addItem("ITEM0001", {
    id: 100,
    tags: [{ tag: "T-manual", type: 0 }, { tag: "T-auto", type: 1 }],
    fields: { title: "Manual Tag Title", DOI: "10.5555/manual-tag" },
  });
  const explicitPrev = await okCall(explicit, { action: "trash", targetType: "item", itemKey: "ITEM0001" });

  const f = nativeManualTagFixture();
  const { store, item, other } = f;
  // Mock fidelity: stored manual tag (type 0) is returned by getTags() without a type property.
  const initial = store.itemObject(item.id, true);
  await initial.loadAllData();
  const rawInitial = initial.getTags();
  assert.deepEqual(rawInitial.find((t) => t.tag === "T-manual"), { tag: "T-manual" });
  assert.equal("type" in rawInitial.find((t) => t.tag === "T-manual"), false);
  assert.deepEqual(rawInitial.find((t) => t.tag === "T-auto"), { tag: "T-auto", type: 1 });

  // Trash preview.
  const prev = await okCall(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(prev.before.tagCount, 2);
  assert.equal(prev.before.tagsDigest, explicitPrev.before.tagsDigest);
  assert.equal(prev.before.tagsDigest, prev.after.tagsDigest);
  assert.equal(prev.before.deleted, false);
  assert.equal(prev.after.deleted, true);
  noMutation(store, "native manual trash preview");

  // Trash execute + readback (fresh primary read also gets manual tag without type).
  const out = await okCall(store, {
    action: "trash", targetType: "item", itemKey: "ITEM0001",
    execute: true, expectedDigest: prev.previewDigest,
  });
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(out.before.tagCount, 2);
  assert.equal(out.after.tagCount, 2);
  assert.equal(out.after.tagsDigest, explicitPrev.before.tagsDigest);
  assert.equal(out.after.deleted, true);
  assert.deepEqual(store.records.get(item.id).tags, [{ tag: "T-manual", type: 0 }, { tag: "T-auto", type: 1 }]);
  assert.equal(store.records.get(item.id).deleted, true);

  // Restore preview + execute/readback.
  assert.equal(store.records.get(item.id).deleted, true);
  const beforeRestorePreview = {
    saveTx: store.calls.saveTx,
    setterCalls: store.calls.setterCalls,
    opLog: store.opLog.length,
  };
  const rp = await okCall(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(rp.before.tagCount, 2);
  assert.equal(rp.before.tagsDigest, explicitPrev.before.tagsDigest);
  assert.equal(rp.after.tagsDigest, explicitPrev.before.tagsDigest);
  assert.equal(rp.after.deleted, false);
  assert.deepEqual(
    { saveTx: store.calls.saveTx, setterCalls: store.calls.setterCalls, opLog: store.opLog.length },
    beforeRestorePreview,
    "native manual restore preview mutates nothing",
  );
  const ro = await okCall(store, {
    action: "restore", targetType: "item", itemKey: "ITEM0001",
    execute: true, expectedDigest: rp.previewDigest,
  });
  assert.equal(ro.verified, true);
  assert.equal(ro.readback, true);
  assert.equal(ro.after.deleted, false);
  assert.equal(ro.after.tagCount, 2);
  assert.equal(ro.after.tagsDigest, explicitPrev.before.tagsDigest);
  assert.deepEqual(store.records.get(item.id).tags, [{ tag: "T-manual", type: 0 }, { tag: "T-auto", type: 1 }]);

  // Merge preview + execute/readback with manual tags on both members.
  const mp = await okCall(store, { action: "merge", primaryKey: "ITEM0001", otherKeys: ["OTHR0001"] });
  assert.equal(mp.matchStrength, "strong");
  assert.deepEqual(mp.tags, { primaryBeforeCount: 2, toAddCount: 1, toUpgradeCount: 0, afterCount: 3 });
  assert.equal(mp.before.primary.tagCount, 2);
  assert.equal(mp.before.others[0].tagCount, 1);
  assert.equal(mp.after.primary.tagCount, 3);
  const mo = await okCall(store, {
    action: "merge", primaryKey: "ITEM0001", otherKeys: ["OTHR0001"],
    execute: true, expectedDigest: mp.previewDigest,
  });
  assert.equal(mo.verified, true);
  assert.equal(mo.readback, true);
  assert.equal(mo.after.primary.tagCount, 3);
  assert.equal(mo.after.primary.tagsDigest, mp.after.primary.tagsDigest);
  const mergedTags = Object.fromEntries(store.records.get(item.id).tags.map((t) => [t.tag, t.type]));
  assert.deepEqual(mergedTags, { "T-manual": 0, "T-auto": 1, "T-other-manual": 0 });
  assert.equal(store.records.get(other.id).deleted, true);
  const addCalls = store.opLog.filter((o) => o.op === "addTag");
  assert.deepEqual(addCalls.map((o) => [o.key, o.type]), [["ITEM0001", 0]]);
  assertNoLeak([prev, out, rp, ro, mp, mo], ["SECRET_", "NATIVE_SECRET", "Manual Tag"], "native manual tags");

  // A null type value is treated like an omitted type (manual 0).
  const nullStore = setup({ pref: true });
  nullStore.addItem("ITEM0001", {
    id: 100,
    rawTags: [{ tag: "T-manual", type: null }, { tag: "T-auto", type: 1 }],
    fields: { title: "Manual Tag Title", DOI: "10.5555/manual-tag" },
  });
  const nullPrev = await okCall(nullStore, { action: "trash", targetType: "item", itemKey: "ITEM0001" });
  assert.equal(nullPrev.before.tagCount, 2);
  assert.equal(nullPrev.before.tagsDigest, explicitPrev.before.tagsDigest);
  noMutation(nullStore, "null type trash preview");
});

test("M10fix2 library_delete: merge upgrades an automatic primary tag to manual when the other manual tag omits type, adds new tags, and fresh readback succeeds", async () => {
  const store = setup({ pref: true });
  const primary = store.addItem("PRIM0001", {
    id: 100,
    nativeTagShape: true,
    tags: [{ tag: "T1", type: 1 }],
    fields: { title: "Tag Upgrade Primary", DOI: "10.5555/tag-upgrade" },
  });
  const other = store.addItem("OTHR0001", {
    id: 101,
    nativeTagShape: true,
    tags: [{ tag: "T1", type: 0 }, { tag: "T-new-manual", type: 0 }, { tag: "T-new-auto", type: 1 }],
    fields: { title: "Tag Upgrade Other", DOI: "10.5555/tag-upgrade" },
  });
  // Mock fidelity: manual tags are returned without a type property.
  const freshOther = store.itemObject(other.id, true);
  await freshOther.loadAllData();
  const rawOther = freshOther.getTags();
  assert.deepEqual(rawOther.find((t) => t.tag === "T1"), { tag: "T1" });
  assert.equal("type" in rawOther.find((t) => t.tag === "T1"), false);
  assert.deepEqual(rawOther.find((t) => t.tag === "T-new-auto"), { tag: "T-new-auto", type: 1 });

  const mp = await okCall(store, { action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"] });
  assert.equal(mp.matchStrength, "strong");
  assert.deepEqual(mp.tags, { primaryBeforeCount: 1, toAddCount: 2, toUpgradeCount: 1, afterCount: 3 });
  assert.equal(mp.affected.tagsAdded, 2);
  assert.equal(mp.affected.tagsUpgraded, 1);
  assert.equal(mp.after.primary.tagCount, 3);
  noMutation(store, "tag upgrade merge preview");

  const out = await okCall(store, {
    action: "merge", primaryKey: "PRIM0001", otherKeys: ["OTHR0001"],
    execute: true, expectedDigest: mp.previewDigest,
  });
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.readback, true);
  assert.equal(out.after.primary.tagCount, 3);
  assert.equal(out.after.primary.tagsDigest, mp.after.primary.tagsDigest);
  const tagMap = Object.fromEntries(store.records.get(primary.id).tags.map((t) => [t.tag, t.type]));
  assert.deepEqual(tagMap, { T1: 0, "T-new-manual": 0, "T-new-auto": 1 });
  assert.equal(store.records.get(other.id).deleted, true);
  const addTagTypes = store.opLog.filter((o) => o.op === "addTag").map((o) => o.type);
  // addTag(tag, type) receives only normalized numeric 0/1 types.
  assert.ok(addTagTypes.every((t) => t === 0 || t === 1));
  const primaryAddTagTypes = store.opLog.filter((o) => o.op === "addTag" && o.key === "PRIM0001").map((o) => o.type);
  assert.equal(primaryAddTagTypes.length, 3);
  assert.deepEqual([...primaryAddTagTypes].sort(), [0, 0, 1]);

  // Fresh post-execute primary getTags() returns manual tags without type; a new
  // read via readTagsStrict (trash preview) succeeds and sees 3 tags.
  const freshPrimary = store.itemObject(primary.id, true);
  await freshPrimary.loadAllData();
  const rawFreshPrimary = freshPrimary.getTags();
  assert.deepEqual(rawFreshPrimary.find((t) => t.tag === "T1"), { tag: "T1" });
  assert.equal("type" in rawFreshPrimary.find((t) => t.tag === "T1"), false);
  const postPreview = await okCall(store, { action: "trash", targetType: "item", itemKey: "PRIM0001" });
  assert.equal(postPreview.before.tagCount, 3);
  assert.equal(postPreview.before.tagsDigest, mp.after.primary.tagsDigest);
  const current = snapshotState(store, [primary.id, other.id]);
  assert.equal(current.recs[primary.id].deleted, false);
  assertNoLeak([mp, out, postPreview], ["SECRET_", "NATIVE_SECRET", "Tag Upgrade"], "tag upgrade merge");
});

test("M10fix2 library_delete: invalid tag shapes fail closed with native_api_shape_unexpected and zero mutation", async () => {
  const cases = [
    ["type2", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: 2 }] }],
    ["typeNeg1", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: -1 }] }],
    ["typeString0", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: "0" }] }],
    ["typeString1", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: "1" }] }],
    ["typeTrue", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: true }] }],
    ["typeFalse", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: false }] }],
    ["typeObject", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: {} }] }],
    ["typeArray", { rawTags: [{ tag: "SECRET_TAGSHAPE", type: [] }] }],
    ["missingTag", { rawTags: [{ type: 0 }] }],
    ["tagNumber", { rawTags: [{ tag: 5, type: 0 }] }],
    ["tagNull", { rawTags: [{ tag: null, type: 0 }] }],
    ["tagGetterThrows", { rawTags: [{ get tag() { throw new Error("NATIVE_SECRET_TAG_66"); }, type: 0 }] }],
    ["typeGetterThrows", { rawTags: [{ tag: "SECRET_TAGSHAPE", get type() { throw new Error("NATIVE_SECRET_TAGTYPE_33"); } }] }],
    ["entryNonObject", { rawTags: ["SECRET_TAGSHAPE"] }],
    ["getTagsNonArray", { getTagsMode: "nonArray" }],
    ["getTagsThrows", { getTagsMode: "throw" }],
  ];
  for (const [label, overrides] of cases) {
    const store = setup({ pref: true });
    const item = store.addItem("ITEM0001", {
      id: 100,
      fields: { title: "Tag Shape Primary", DOI: "10.5555/tag-shape" },
      ...overrides,
    });
    const other = store.addItem("OTHR0001", {
      id: 101,
      fields: { title: "Tag Shape Other", DOI: "10.5555/tag-shape" },
    });
    const r = await rpcCode(store, { action: "trash", targetType: "item", itemKey: "ITEM0001" }, "native_api_shape_unexpected");
    assertNoLeak(r, ["NATIVE_SECRET", "SECRET_TAGSHAPE", "Tag Shape"], label + " trash preview");
    noMutation(store, label + " trash preview");
    assert.equal(store.records.get(item.id).deleted, false, label + " item unchanged");
    const rr = await rpcCode(store, { action: "restore", targetType: "item", itemKey: "ITEM0001" }, "native_api_shape_unexpected");
    assertNoLeak(rr, ["NATIVE_SECRET", "SECRET_TAGSHAPE", "Tag Shape"], label + " restore preview");
    noMutation(store, label + " restore preview");
    const mr = await rpcCode(store, { action: "merge", primaryKey: "ITEM0001", otherKeys: ["OTHR0001"] }, "native_api_shape_unexpected");
    assertNoLeak(mr, ["NATIVE_SECRET", "SECRET_TAGSHAPE", "Tag Shape"], label + " merge preview");
    noMutation(store, label + " merge preview");
    assert.equal(store.records.get(other.id).deleted, false, label + " other unchanged");
  }
});
