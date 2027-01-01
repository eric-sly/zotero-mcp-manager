import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const WRITE_DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';

let prefValue = true;
let graph = null;

async function bundle(relPath) {
  const { outputFiles } = await build({
    entryPoints: [join(SRC, "modules", relPath)],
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

let handlersPromise;
let serverPromise;
const loadHandlers = () => (handlersPromise ??= bundle("apiHandlers.ts"));
const loadServer = () => (serverPromise ??= bundle("streamableMCPServer.ts"));

globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
globalThis.Zotero = {
  debug() {},
  log() {},
  logError() {},
  Prefs: {
    get: (key, fallback) => (key === PREF_KEY ? prefValue : fallback),
  },
  Libraries: {
    userLibraryID: 1,
    getAll: () => [{ libraryID: 1, name: "My Library", libraryType: "user" }],
    hasTrash: () => (graph ? graph.state.hasTrash : false),
  },
  Collections: {
    getByLibraryAndKeyAsync: async (_libraryID, key) =>
      graph ? graph.byKey.get(key) ?? false : false,
    getByLibraryAndKey: (_libraryID, key) =>
      graph ? graph.byKey.get(key) ?? false : false,
    get: (id) => (graph ? graph.byId.get(id) ?? false : false),
  },
  Items: {
    get: (id) => (graph ? graph.itemsById.get(id) ?? false : false),
  },
};

/**
 * Synthetic library:
 *   C000000R "Reading"  -> direct items ITEM0001, ITEM0002; child C0000002
 *   C0000002 "Sub"      -> direct item ITEM0003
 *   C0000009 "Other"    -> holds ITEM0001 as well (multi-membership)
 */
function makeGraph(options = {}) {
  const { hasTrash = true, supportsCollectionTrash = true, trashedKeys = [] } =
    options;
  const state = {
    hasTrash,
    eraseCalls: [],
    saveCalls: [],
    trashedCollections: [],
    trashedItems: [],
    erasedCollections: [],
  };
  const byId = new Map();
  const byKey = new Map();
  const itemsById = new Map();

  function subtreeOf(rootCollection) {
    const members = [];
    const stack = [rootCollection];
    const seen = new Set();
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current.id)) continue;
      seen.add(current.id);
      members.push(current);
      for (const childID of current.childIDs) {
        const child = byId.get(childID);
        if (child) stack.push(child);
      }
    }
    return members;
  }

  function trashSubtree(rootCollection, saveOptions) {
    const stack = [rootCollection];
    const seen = new Set();
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current.id)) continue;
      seen.add(current.id);
      current._deleted = true;
      state.trashedCollections.push(current.key);
      if (saveOptions && saveOptions.deleteItems) {
        for (const itemID of current.itemIDs) {
          const item = itemsById.get(itemID);
          if (item) {
            item._deleted = true;
            state.trashedItems.push(item.key);
          }
        }
      }
      for (const childID of current.getChildCollections(true, false)) {
        const child = byId.get(childID);
        if (child) stack.push(child);
      }
    }
  }

  function collection(spec) {
    const instance = {
      id: spec.id,
      key: spec.key,
      name: spec.name,
      parentKey: spec.parentKey ?? false,
      libraryID: 1,
      version: 1,
      itemIDs: spec.itemIDs ?? [],
      childIDs: spec.childIDs ?? [],
      _deleted: spec.deleted === true || trashedKeys.includes(spec.key),
      get deleted() {
        return this._deleted;
      },
      set deleted(next) {
        this._deleted = next === true;
      },
      getChildItems() {
        return this.itemIDs.slice();
      },
      getChildCollections(asIDs, includeTrashed) {
        return this.childIDs
          .filter(
            (childID) =>
              includeTrashed === true || !byId.get(childID)?._deleted,
          )
          .slice();
      },
      hasDescendent() {
        return false;
      },
      getRelations() {
        return {};
      },
      saveTx: async function (saveOptions) {
        state.saveCalls.push({
          key: this.key,
          options: saveOptions ?? null,
          deleted: this._deleted,
        });
        if (this._deleted === true) {
          trashSubtree(this, saveOptions);
        }
      },
      eraseTx: async function (eraseOptions) {
        // Zotero.Collection#_eraseData: trashes first (items -> trash when
        // deleteItems is set), then removes the collection rows for good.
        state.eraseCalls.push({ key: this.key, options: eraseOptions ?? null });
        if (!this.deleted) trashSubtree(this, eraseOptions);
        state.erasedCollections.push(...subtreeOf(this).map((c) => c.key));
      },
    };
    if (supportsCollectionTrash) {
      instance.trash = async function () {
        this._deleted = true;
        state.saveCalls.push({ key: this.key, options: null, deleted: true });
      };
    }
    byId.set(spec.id, instance);
    byKey.set(spec.key, instance);
    return instance;
  }

  function item(id, key, collectionIDs) {
    const instance = {
      id,
      key,
      collectionIDs: collectionIDs.slice(),
      _deleted: false,
      getCollections() {
        return this.collectionIDs.slice();
      },
    };
    itemsById.set(id, instance);
    return instance;
  }

  const root = collection({
    id: 10,
    key: "C000000R",
    name: "Reading",
    itemIDs: [100, 101],
    childIDs: [11],
  });
  const sub = collection({
    id: 11,
    key: "C0000002",
    name: "Sub",
    parentKey: "C000000R",
    itemIDs: [102],
  });
  const other = collection({
    id: 20,
    key: "C0000009",
    name: "Other",
    itemIDs: [100],
  });
  item(100, "ITEM0001", [10, 20]);
  item(101, "ITEM0002", [10]);
  item(102, "ITEM0003", [11]);

  return { state, byId, byKey, itemsById, root, sub, other };
}

function parse(response) {
  return JSON.parse(response.body);
}

async function call(server, name, args) {
  return server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

test("default delete moves the collection subtree to the trash and never erases", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;

  const response = await handlers.handleDeleteCollection(
    { 1: "C000000R" },
    { deleteItems: false },
  );
  const body = parse(response);

  assert.equal(response.status, 200);
  assert.equal(graph.state.eraseCalls.length, 0, "eraseTx must not be called");
  assert.equal(graph.root.deleted, true, "root collection must be trashed");
  assert.equal(graph.sub.deleted, true, "descendant collection must be trashed");
  assert.equal(graph.other.deleted, false, "unrelated collection untouched");
  assert.equal(graph.state.saveCalls.length >= 1, true, "saveTx must be used");
  assert.equal(graph.state.saveCalls[0].options.deleteItems, false);

  assert.equal(body.success, true);
  assert.equal(body.mode, "trash");
  assert.equal(body.movedToTrash, true);
  assert.equal(body.recoverable, true);
  assert.equal(body.permanentlyDeleted, false);
  assert.equal(body.verified.inTrash, true, "re-read backs the reported state");
  assert.deepEqual(body.restore.arguments, {
    collectionKey: "C000000R",
    deleted: false,
  });
});

test("deleteItems=true is forwarded to saveTx and trashes the subtree items", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection({ 1: "C000000R" }, { deleteItems: true }),
  );

  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.state.saveCalls[0].options.deleteItems, true);
  assert.equal(body.deleted.itemsDeleted, true);
  assert.equal(body.mode, "trash");
  assert.deepEqual(graph.state.trashedItems.sort(), [
    "ITEM0001",
    "ITEM0002",
    "ITEM0003",
  ]);
});

test("permanent=true erases the collections while items only move to the trash", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { deleteItems: true, permanent: true },
    ),
  );

  // Collections: erased through eraseTx, no garbage-collecting saveTx.
  assert.equal(graph.state.eraseCalls.length, 1, "eraseTx called once");
  assert.equal(graph.state.eraseCalls[0].key, "C000000R");
  assert.equal(graph.state.eraseCalls[0].options.deleteItems, true);
  assert.equal(graph.state.saveCalls.length, 0, "no trash save for collections");
  assert.deepEqual(graph.state.erasedCollections.sort(), ["C0000002", "C000000R"]);

  assert.equal(body.success, true);
  assert.equal(body.mode, "permanent");
  assert.equal(body.movedToTrash, false);
  assert.equal(body.recoverable, false, "the collection subtree is unrecoverable");
  assert.equal(body.permanentlyDeleted, true);
  assert.equal(body.restore, null);
  assert.equal(body.permanent.collectionsErased, true);
  assert.equal(body.permanent.collectionsRecoverable, false);
  assert.equal(body.permanent.itemsMovedToTrash, true);
  assert.equal(body.permanent.itemsRecoverable, true);
  assert.match(body.permanent.note, /collection/i);

  // Items were trashed, not erased: the old behaviour already kept them recoverable.
  assert.deepEqual(graph.state.trashedItems.sort(), [
    "ITEM0001",
    "ITEM0002",
    "ITEM0003",
  ]);
  assert.equal(graph.itemsById.get(100)._deleted, true);
  assert.deepEqual(graph.state.erasedItems ?? [], []);
});

test("permanent=true without deleteItems leaves items alone but still erases collections", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C0000002" },
      { permanent: true },
    ),
  );

  assert.equal(graph.state.eraseCalls.length, 1);
  assert.equal(graph.state.eraseCalls[0].options.deleteItems, false);
  assert.deepEqual(graph.state.erasedCollections, ["C0000002"]);
  assert.deepEqual(graph.state.trashedItems, [], "items stay in the library");
  assert.equal(body.permanent.itemsMovedToTrash, false);
  assert.equal(body.permanent.itemsRecoverable, true);
  assert.equal(body.deleted.itemsDeleted, false);
});

test("no library trash: refuses instead of silently erasing items", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ hasTrash: false });

  // deleteItems would make Zotero erase the items outright (no trash exists).
  const withItems = await handlers.handleDeleteCollection(
    { 1: "C000000R" },
    { deleteItems: true },
  );
  const withItemsBody = parse(withItems);
  assert.equal(withItems.status, 400);
  assert.equal(withItemsBody.success, false);
  assert.equal(withItemsBody.refused, true);
  assert.equal(withItemsBody.reason, "library-has-no-trash");
  assert.match(withItemsBody.error, /trash/i);
  assert.match(withItemsBody.error, /item/i);
  assert.match(withItemsBody.error, /permanently erased/i);

  // The collection itself cannot be trashed either, so this branch refuses too.
  const withoutItems = await handlers.handleDeleteCollection(
    { 1: "C000000R" },
    { deleteItems: false },
  );
  const withoutItemsBody = parse(withoutItems);
  assert.equal(withoutItems.status, 400);
  assert.equal(withoutItemsBody.refused, true);
  assert.match(withoutItemsBody.error, /trash/i);

  assert.equal(graph.state.eraseCalls.length, 0, "must not fall back to erase");
  assert.equal(graph.root.deleted, false, "collection must stay intact");
  assert.equal(graph.sub.deleted, false);
  assert.equal(graph.state.saveCalls.length, 0);
  assert.deepEqual(graph.state.trashedItems, []);
});

test("Zotero without collection trashing: refuses instead of erasing", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ supportsCollectionTrash: false });

  const response = await handlers.handleDeleteCollection(
    { 1: "C000000R" },
    { deleteItems: false },
  );
  const body = parse(response);

  assert.equal(response.status, 400);
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.root.deleted, false);
  assert.equal(body.refused, true);
  assert.match(body.error, /trash/i);
});

test("stats cover direct items, descendant collections, descendant items and multi-membership", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection({ 1: "C000000R" }, { deleteItems: true }),
  );

  assert.equal(body.deleted.numItems, 2, "legacy direct-member count");
  assert.equal(body.deleted.numSubcollections, 1, "legacy direct child count");
  assert.equal(body.before.directItems, 2);
  assert.equal(body.before.descendantCollections, 1);
  assert.equal(body.before.descendantItems, 3);
  assert.equal(body.affected.collections, 2, "root + descendants");
  assert.equal(body.affected.items, 3);
  assert.equal(body.multiCollectionItems.count, 1);
  assert.deepEqual(body.multiCollectionItems.keys, ["ITEM0001"]);
  assert.equal(body.multiCollectionItems.items.length, 1);
  assert.equal(body.multiCollectionItems.items[0].key, "ITEM0001");
  assert.deepEqual(body.multiCollectionItems.items[0].otherCollections, [
    "C0000009",
  ]);
});

test("legacy response fields survive, so existing callers keep working", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection({ 1: "C000000R" }, {}),
  );

  assert.deepEqual(Object.keys(body.deleted).sort(), [
    "itemsDeleted",
    "key",
    "name",
    "numItems",
    "numSubcollections",
  ]);
  assert.equal(body.deleted.key, "C000000R");
  assert.equal(body.deleted.name, "Reading");
  assert.equal(body.deleted.itemsDeleted, false);
});

test("update_collection with deleted:false restores without touching name or parent", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C0000002"] });
  assert.equal(graph.sub.deleted, true);
  const nameBefore = graph.sub.name;
  const parentBefore = graph.sub.parentKey;

  const body = parse(
    await handlers.handleUpdateCollection({ 1: "C0000002" }, { deleted: false }),
  );

  assert.equal(graph.sub.deleted, false);
  assert.equal(graph.sub.name, nameBefore);
  assert.equal(graph.sub.parentKey, parentBefore);
  assert.equal(body.key, "C0000002");
  assert.equal(body.name, nameBefore);
  assert.equal(body.parentCollection, parentBefore);
  assert.equal(body.inTrash, false);
  assert.equal(body.restored, true);
  assert.equal(graph.state.eraseCalls.length, 0);
  const restoreSave = graph.state.saveCalls.at(-1);
  assert.equal(restoreSave.deleted, false);
});

test("update_collection rejects deleted:true and points at delete_collection", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  const nameBefore = graph.root.name;

  const response = await handlers.handleUpdateCollection(
    { 1: "C000000R" },
    { deleted: true },
  );
  const body = parse(response);

  assert.equal(response.status, 400);
  assert.equal(body.success, false);
  assert.match(body.error, /delete_collection/);
  assert.equal(graph.root.deleted, false, "no implicit trashing");
  assert.equal(graph.root.name, nameBefore);
  assert.equal(graph.state.saveCalls.length, 0);
});

test("update_collection cannot rename or move while restoring", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C0000002"] });

  const response = await handlers.handleUpdateCollection(
    { 1: "C0000002" },
    { deleted: false, name: "Renamed" },
  );
  const body = parse(response);

  assert.equal(response.status, 400);
  assert.match(body.error, /restor/i);
  assert.equal(graph.sub.name, "Sub");
  assert.equal(graph.sub.deleted, true);
  assert.equal(graph.state.saveCalls.length, 0);
});

test("update_collection rejects restoring a collection that is not in the trash", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const response = await handlers.handleUpdateCollection(
    { 1: "C000000R" },
    { deleted: false },
  );
  const body = parse(response);

  assert.equal(response.status, 400);
  assert.equal(body.success, false);
  assert.match(body.error, /not in the trash/i);
  assert.equal(body.inTrash, false);
});

test("tool schema documents the recoverable default, permanent flag and restore", async () => {
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  prefValue = true;

  const { result } = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const tools = new Map(result.tools.map((tool) => [tool.name, tool]));
  const del = tools.get("delete_collection");
  const upd = tools.get("update_collection");

  assert.ok(del, "delete_collection listed");
  assert.match(del.description, /trash|recycle/i);
  assert.match(del.description, /permanent/i);
  assert.equal(del.inputSchema.properties.permanent.type, "boolean");
  assert.match(del.inputSchema.properties.permanent.description, /permanent/i);
  assert.match(
    del.inputSchema.properties.deleteItems.description,
    /trash|recycle/i,
  );

  assert.ok(upd, "update_collection listed");
  assert.equal(upd.inputSchema.properties.deleted.type, "boolean");
  assert.match(upd.inputSchema.properties.deleted.description, /restor/i);
});

test("tools/call delete_collection is recoverable through the real dispatch", async () => {
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  graph = makeGraph();
  prefValue = true;

  const response = await call(server, "delete_collection", {
    collectionKey: "C000000R",
    deleteItems: true,
  });

  assert.equal(response.error, undefined);
  const body = JSON.parse(response.result.content[0].text);
  assert.equal(body.mode, "trash");
  assert.equal(body.recoverable, true);
  assert.equal(body.deleted.itemsDeleted, true);
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.root.deleted, true);
  assert.equal(graph.state.saveCalls[0].options.deleteItems, true);
});

test("tools/call surfaces the refusal as an error, never as a silent success", async () => {
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  graph = makeGraph({ hasTrash: false });
  prefValue = true;

  const response = await call(server, "delete_collection", {
    collectionKey: "C000000R",
    deleteItems: true,
  });

  assert.equal(response.result, undefined);
  assert.equal(response.error?.code, -32603);
  assert.match(response.error.message, /trash/i);
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.root.deleted, false);
});

test("F07 gate still rejects both collection writes while writes are disabled", async () => {
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  graph = makeGraph();
  prefValue = false;

  for (const [name, args] of [
    ["delete_collection", { collectionKey: "C000000R" }],
    ["update_collection", { collectionKey: "C000000R", deleted: false }],
  ]) {
    const response = await call(server, name, args);
    assert.equal(response.result, undefined, name);
    assert.equal(response.error?.code, -32603, name);
    assert.equal(
      response.error?.message,
      "Error executing " + name + ": " + WRITE_DISABLED_MESSAGE,
      name,
    );
  }
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.state.saveCalls.length, 0);
  assert.equal(graph.root.deleted, false);
});

test("permanent=true on a collection already in the trash does not claim items were moved to the trash", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C000000R"] });
  assert.equal(graph.root.deleted, true);

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { deleteItems: true, permanent: true },
    ),
  );

  assert.equal(body.success, true);
  assert.equal(body.mode, "permanent");
  assert.equal(body.permanent.collectionWasInTrash, true);
  assert.equal(body.permanent.deleteItemsApplied, false);
  assert.equal(body.permanent.itemsMovedToTrash, false, "deleteItems is skipped for an already trashed collection");
  assert.equal(body.permanent.itemsRecoverable, true, "items remain in the library");
  assert.match(body.permanent.note, /already in the trash/i);
  assert.match(body.permanent.note, /deleteItems has no effect/i);
  assert.match(body.permanent.note, /remain in the library/i);
  assert.equal(body.multiCollectionItems.count, 0);
  assert.deepEqual(body.multiCollectionItems.keys, []);
  assert.equal(body.permanent.deleteItemsRequested, true);
  assert.equal(body.permanent.itemsErased, false);
  assert.equal(
    body.deleted.itemsDeleted,
    false,
    "legacy field must reflect the actual effect, not the requested deleteItems",
  );
});

test("permanent=true on a trashed collection includes trashed descendants in its stats", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C000000R", "C0000002"] });
  assert.equal(graph.root.deleted, true);
  assert.equal(graph.sub.deleted, true);

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { deleteItems: false, permanent: true },
    ),
  );

  assert.equal(body.success, true);
  assert.equal(body.mode, "permanent");
  assert.equal(body.before.descendantCollections, 1);
  assert.equal(body.affected.collections, 2);
  assert.deepEqual(body.affected.collectionKeys, [
    "C000000R",
    "C0000002",
  ]);
  assert.deepEqual(body.affected.descendantCollectionKeys, ["C0000002"]);
  assert.equal(body.deleted.numSubcollections, 1);
  assert.equal(body.before.descendantItems, 3);
  assert.equal(body.affected.items, 3);
  assert.equal(body.permanent.deleteItemsRequested, false);
  assert.equal(body.deleted.itemsDeleted, false);
});

test("multiCollectionItems is empty and explained when deleteItems=false", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection({ 1: "C000000R" }, { deleteItems: false }),
  );

  const report = body.multiCollectionItems;
  assert.equal(report.count, 0, "no item will leave another collection");
  assert.deepEqual(report.keys, []);
  assert.deepEqual(report.items, []);
  assert.equal(report.deleteItems, false);
  assert.match(report.note, /no items move/i);
  assert.match(report.note, /other collections/i);
});

test("delete response lists descendant collection keys and the restore hint is per-collection", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();

  const body = parse(
    await handlers.handleDeleteCollection({ 1: "C000000R" }, { deleteItems: false }),
  );

  assert.deepEqual(body.affected.collectionKeys, ["C000000R", "C0000002"]);
  assert.deepEqual(body.affected.descendantCollectionKeys, ["C0000002"]);
  assert.equal(body.restore.restoresOnlyThisCollection, true);
  assert.equal(body.restore.descendantCollectionsRemaining, 1);
  assert.deepEqual(body.restore.descendantCollectionKeys, ["C0000002"]);
  assert.doesNotMatch(body.restore.hint, /restore the collection subtree/i);
  assert.match(body.restore.hint, /only this collection/i);
  assert.match(body.restore.hint, /individually/i);
  assert.match(body.restore.hint, /C0000002/);
});


test("permanent=true on a collection not in the trash reports trashed descendants it erases", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C0000002"] });
  assert.equal(graph.root.deleted, false, "root stays out of the trash");
  assert.equal(graph.sub.deleted, true, "descendant is already in the trash");

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { deleteItems: false, permanent: true },
    ),
  );

  // Zotero's Collection#_eraseData erases every descendant, trashed or not,
  // so the response must report the trashed child that was erased too.
  assert.equal(body.success, true);
  assert.equal(body.mode, "permanent");
  assert.equal(body.permanent.collectionWasInTrash, false);
  assert.equal(body.before.descendantCollections, 1);
  assert.equal(body.affected.collections, 2);
  assert.deepEqual(body.affected.collectionKeys, [
    "C000000R",
    "C0000002",
  ]);
  assert.deepEqual(body.affected.descendantCollectionKeys, ["C0000002"]);
  assert.equal(body.deleted.numSubcollections, 1);
  assert.equal(graph.state.eraseCalls.length, 1, "deletion call stays eraseTx");
  assert.equal(graph.state.eraseCalls[0].key, "C000000R");
});

test("permanent delete counts only live branches for items, including shared items once", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C0000002"] });
  // ITEM0001 is also in the live root; ITEM0003 only has an outside
  // membership besides the trashed child, so it must not be reported.
  graph.sub.itemIDs.push(100);
  graph.itemsById.get(100).collectionIDs.push(graph.sub.id);
  graph.other.itemIDs.push(102);
  graph.itemsById.get(102).collectionIDs.push(graph.other.id);
  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: graph.root.key },
      { deleteItems: true, permanent: true },
    ),
  );
  assert.deepEqual(graph.state.trashedItems.sort(), ["ITEM0001", "ITEM0002"]);
  assert.deepEqual(body.affected.collectionKeys, graph.state.erasedCollections);
  assert.equal(body.before.descendantItems, 2);
  assert.equal(body.affected.items, 2);
  assert.deepEqual(body.multiCollectionItems.items, [
    { key: "ITEM0001", otherCollections: [graph.other.key] },
  ]);
  assert.equal(body.permanent.itemsMovedToTrash, true);
  assert.equal(body.deleted.itemsDeleted, true);
});

test("permanent delete with items only in a trashed child reports no item movement", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C0000002"] });
  graph.root.itemIDs = [];
  graph.other.itemIDs.push(102);
  graph.itemsById.get(102).collectionIDs.push(graph.other.id);
  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: graph.root.key },
      { deleteItems: true, permanent: true },
    ),
  );
  assert.deepEqual(graph.state.eraseCalls, [
    { key: graph.root.key, options: { deleteItems: true } },
  ]);
  assert.deepEqual(graph.state.trashedItems, []);
  assert.deepEqual(body.affected.collectionKeys, [graph.root.key, graph.sub.key]);
  assert.equal(body.before.descendantCollections, 1);
  assert.equal(body.deleted.numSubcollections, 1);
  assert.equal(body.before.descendantItems, 0);
  assert.equal(body.affected.items, 0);
  assert.equal(body.multiCollectionItems.count, 0);
  assert.equal(body.permanent.deleteItemsRequested, true);
  assert.equal(body.permanent.deleteItemsApplied, false);
  assert.equal(body.permanent.itemsMovedToTrash, false);
  assert.equal(body.permanent.itemsErased, false);
  assert.equal(body.deleted.itemsDeleted, false);
  assert.match(body.permanent.note, /no eligible items/i);
});

test("trash path still excludes trashed descendants from its stats and keys", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph({ trashedKeys: ["C0000002"] });
  assert.equal(graph.root.deleted, false);
  assert.equal(graph.sub.deleted, true);

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { deleteItems: false },
    ),
  );

  // Collection#trash uses getDescendents(false), so trashed children are not
  // part of the trash-path subtree.
  assert.equal(body.success, true);
  assert.equal(body.mode, "trash");
  assert.equal(body.before.descendantCollections, 0);
  assert.equal(body.affected.collections, 1);
  assert.deepEqual(body.affected.collectionKeys, ["C000000R"]);
  assert.deepEqual(body.affected.descendantCollectionKeys, []);
  assert.equal(body.deleted.numSubcollections, 0);
});
