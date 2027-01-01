// M05 classification operation verification (synthetic in-memory graph).
// Covers create, rename, move, archive (trash), single-collection restore,
// preservation of unrelated memberships and cycle rejection.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";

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
  Prefs: { get: (key, fallback) => (key === PREF_KEY ? prefValue : fallback) },
  Libraries: {
    userLibraryID: 1,
    getAll: () => [{ libraryID: 1, name: "Synthetic", libraryType: "user" }],
    hasTrash: () => (graph ? graph.state.hasTrash : true),
  },
  Collections: {
    getByLibraryAndKeyAsync: async (libraryID, key) =>
      graph ? graph.byLibraryKey.get(libraryID + ":" + key) ?? false : false,
    getByLibraryAndKey: (libraryID, key) =>
      graph ? graph.byLibraryKey.get(libraryID + ":" + key) ?? false : false,
    get: (id) => (graph ? graph.byId.get(id) ?? false : false),
  },
  Items: {
    getByLibraryAndKeyAsync: async (libraryID, key) =>
      graph ? graph.itemsByKey.get(libraryID + ":" + key) ?? false : false,
    get: (id) => (graph ? graph.itemsById.get(id) ?? false : false),
  },
  DB: {
    executeTransaction: async (fn) => {
      if (graph) graph.state.transactions += 1;
      return await fn();
    },
  },
};
globalThis.Zotero.Collection = class Collection {
  constructor() {
    this.id = undefined;
    this.key = undefined;
    this.version = 1;
    this.libraryID = undefined;
    this.name = "";
    this.parentKey = false;
    this._deleted = false;
    this.itemIDs = [];
    this.childIDs = [];
  }
  get deleted() {
    return this._deleted === true;
  }
  set deleted(value) {
    this._deleted = value === true;
  }
  getChildItems() {
    return this.itemIDs.slice();
  }
  getChildCollections(asIDs, includeTrashed) {
    return this.childIDs.filter((childID) => {
      const child = graph?.byId.get(childID);
      return includeTrashed === true || !child?._deleted;
    });
  }
  getDescendents() {
    const out = [];
    const visit = (node) => {
      for (const childID of node.childIDs) {
        const child = graph?.byId.get(childID);
        if (!child) continue;
        out.push({ type: "collection", id: child.id });
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  hasDescendent(type, id) {
    return this.getDescendents().some((d) => d.type === type && d.id === id);
  }
  hasItem(item) {
    const id = typeof item === "object" ? item.id : item;
    return this.itemIDs.includes(id);
  }
  async addItems(itemIDs) {
    for (const id of itemIDs) {
      if (!this.itemIDs.includes(id)) this.itemIDs.push(id);
      const item = graph.itemsById.get(id);
      if (item && !item.collectionIDs.includes(this.id)) {
        item.collectionIDs.push(this.id);
      }
    }
  }
  async removeItems(itemIDs) {
    this.itemIDs = this.itemIDs.filter((id) => !itemIDs.includes(id));
    for (const id of itemIDs) {
      const item = graph.itemsById.get(id);
      if (item) item.collectionIDs = item.collectionIDs.filter((c) => c !== this.id);
    }
  }
  async saveTx(options) {
    graph.state.saveCalls.push({
      key: this.key ?? null,
      id: this.id ?? null,
      options: options ?? null,
      deleted: this._deleted,
    });
    if (!this.id) {
      this.id = graph.nextCollectionID++;
      this.key = "C" + String(this.id).padStart(7, "0");
      this._deleted = false;
      graph.byId.set(this.id, this);
      graph.byLibraryKey.set(this.libraryID + ":" + this.key, this);
    }
    // Native save updates the cached parent/child relation on reparent.
    for (const node of graph.byId.values()) {
      if (node.id !== this.id) {
        node.childIDs = node.childIDs.filter((childID) => childID !== this.id);
      }
    }
    if (this.parentKey) {
      const parent = graph.byLibraryKey.get(this.libraryID + ":" + this.parentKey);
      if (parent && !parent.childIDs.includes(this.id)) parent.childIDs.push(this.id);
    }
    if (this._deleted) graph.trashSubtree(this, options);
  }
  async trash(options) {
    this._deleted = true;
    graph.state.saveCalls.push({
      key: this.key ?? null,
      id: this.id ?? null,
      options: options ?? null,
      deleted: true,
    });
    graph.trashSubtree(this, options);
  }
  async eraseTx(options) {
    graph.state.eraseCalls.push({ key: this.key, options: options ?? null });
    if (!this._deleted) graph.trashSubtree(this, options);
    const subtree = [this, ...this.childIDs.map((id) => graph.byId.get(id)).filter(Boolean)];
    for (const node of subtree) {
      graph.byId.delete(node.id);
      graph.byLibraryKey.delete(node.libraryID + ":" + node.key);
      for (const item of graph.itemsById.values()) {
        item.collectionIDs = item.collectionIDs.filter((c) => c !== node.id);
      }
      const parent = graph.byLibraryKey.get(node.libraryID + ":" + node.parentKey);
      if (parent) parent.childIDs = parent.childIDs.filter((c) => c !== node.id);
      graph.state.erasedCollections.push(node.key);
    }
  }
  getRelations() {
    return {};
  }
};

function makeGraph() {
  const state = {
    hasTrash: true,
    saveCalls: [],
    eraseCalls: [],
    erasedCollections: [],
    trashedItems: [],
    transactions: 0,
  };
  const byId = new Map();
  const byLibraryKey = new Map();
  const itemsById = new Map();
  const itemsByKey = new Map();
  const nextCollectionID = { value: 100 };
  const g = {
    state,
    byId,
    byLibraryKey,
    itemsById,
    itemsByKey,
    get nextCollectionID() {
      return nextCollectionID.value;
    },
    set nextCollectionID(v) {
      nextCollectionID.value = v;
    },
    trashSubtree(root, options) {
      const stack = [root];
      const seen = new Set();
      while (stack.length) {
        const node = stack.pop();
        if (!node || seen.has(node.id)) continue;
        seen.add(node.id);
        node._deleted = true;
        if (options && options.deleteItems === true) {
          for (const itemID of node.itemIDs) {
            const item = itemsById.get(itemID);
            if (item) {
              item._deleted = true;
              state.trashedItems.push(item.key);
            }
          }
        }
        for (const childID of node.childIDs) stack.push(byId.get(childID));
      }
    },
  };
  function collection(spec) {
    const c = new globalThis.Zotero.Collection();
    c.id = spec.id;
    c.key = spec.key;
    c.libraryID = 1;
    c.name = spec.name;
    c.parentKey = spec.parentKey ?? false;
    c._deleted = spec.deleted === true;
    c.itemIDs = (spec.itemIDs ?? []).slice();
    byId.set(c.id, c);
    byLibraryKey.set("1:" + c.key, c);
    return c;
  }
  function item(id, key, collectionIDs) {
    const it = {
      id,
      key,
      libraryID: 1,
      _deleted: false,
      collectionIDs: collectionIDs.slice(),
      getCollections() {
        return this.collectionIDs.slice();
      },
    };
    itemsById.set(id, it);
    itemsByKey.set("1:" + key, it);
    return it;
  }
  // Reading (id 10) -> Sub (id 11); Other (id 20). ITEM0001 is shared.
  const root = collection({
    id: 10,
    key: "C000000R",
    name: "Reading",
    itemIDs: [100, 101],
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
  root.childIDs = [11];
  item(100, "ITEM0001", [10, 20]);
  item(101, "ITEM0002", [10]);
  item(102, "ITEM0003", [11]);
  return Object.assign(g, { root, sub, other });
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

test("M05-A1 create_collection creates nested/top-level collections without touching existing memberships", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;

  const response = await handlers.handleCreateCollection({
    name: "  New Child  ",
    parentCollection: "C000000R",
    libraryID: 1,
  });
  const body = parse(response);
  assert.equal(response.status, 201);
  assert.equal(body.name, "New Child");
  assert.equal(body.parentCollection, "C000000R");
  assert.equal(body.path, "Reading > New Child");
  assert.equal(body.depth, 1);
  assert.ok(body.key);
  const created = graph.byLibraryKey.get("1:" + body.key);
  assert.ok(created);
  assert.equal(graph.root.childIDs.includes(created.id), true);
  assert.equal(graph.sub.parentKey, "C000000R");
  assert.equal(graph.other.parentKey, false);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs.sort(), [10, 20]);
  assert.deepEqual(graph.itemsById.get(101).collectionIDs, [10]);
  assert.deepEqual(graph.itemsById.get(102).collectionIDs, [11]);

  const top = parse(await handlers.handleCreateCollection({ name: "Top Only" }));
  assert.equal(top.parentCollection, false);
  assert.equal(top.depth, 0);
  assert.equal(top.path, "Top Only");
  assert.deepEqual(graph.root.childIDs.length, 2);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs.sort(), [10, 20]);
});

test("M05-A2 rename changes only the target name/key-identity stays and memberships are preserved", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;
  const beforeIds = {
    item100: graph.itemsById.get(100).collectionIDs.slice().sort(),
    item101: graph.itemsById.get(101).collectionIDs.slice().sort(),
    item102: graph.itemsById.get(102).collectionIDs.slice().sort(),
  };

  const response = await handlers.handleUpdateCollection(
    { 1: "C000000R" },
    { name: "Renamed Reading", libraryID: 1 },
  );
  const body = parse(response);
  assert.equal(response.status, 200);
  assert.equal(body.key, "C000000R");
  assert.equal(body.name, "Renamed Reading");
  assert.equal(body.parentCollection, false);
  assert.equal(graph.root.name, "Renamed Reading");
  assert.equal(graph.sub.name, "Sub");
  assert.equal(graph.other.name, "Other");
  assert.equal(graph.sub.parentKey, "C000000R");
  assert.equal(graph.other.parentKey, false);
  assert.deepEqual(graph.root.itemIDs.slice().sort(), [100, 101]);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs.slice().sort(), beforeIds.item100);
  assert.deepEqual(graph.itemsById.get(101).collectionIDs.slice().sort(), beforeIds.item101);
  assert.deepEqual(graph.itemsById.get(102).collectionIDs.slice().sort(), beforeIds.item102);
});

test("M05-A3 move changes only the target parent (including move to top level) and preserves memberships", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;
  const memberships = () =>
    [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort());

  const before = JSON.stringify(memberships());
  const moved = parse(
    await handlers.handleUpdateCollection(
      { 1: "C0000002" },
      { parentCollection: "", libraryID: 1 },
    ),
  );
  assert.equal(moved.key, "C0000002");
  assert.equal(moved.name, "Sub");
  assert.equal(moved.parentCollection, false);
  assert.equal(graph.sub.parentKey, false);
  assert.equal(graph.root.childIDs.includes(11), false);
  assert.equal(JSON.stringify(memberships()), before);

  const underOther = parse(
    await handlers.handleUpdateCollection(
      { 1: "C0000002" },
      { parentCollection: "C0000009", libraryID: 1 },
    ),
  );
  assert.equal(underOther.parentCollection, "C0000009");
  assert.equal(graph.sub.parentKey, "C0000009");
  assert.equal(graph.other.childIDs.includes(11), true);
  assert.equal(graph.root.name, "Reading");
  assert.equal(JSON.stringify(memberships()), before);
});

test("M05-A4 self/descendant moves are rejected with zero mutation, including mixed rename attempts", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;
  const saveBefore = graph.state.saveCalls.length;
  const memberships = JSON.stringify(
    [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort()),
  );

  const self = await handlers.handleUpdateCollection(
    { 1: "C000000R" },
    { name: "Should Not Apply", parentCollection: "C000000R", libraryID: 1 },
  );
  const selfBody = parse(self);
  assert.equal(self.status, 400);
  assert.match(selfBody.error, /itself/i);
  assert.equal(graph.root.name, "Reading", "failed self move must not rename in memory");
  assert.equal(graph.root.parentKey, false);
  assert.equal(graph.other.name, "Other");

  const descendant = await handlers.handleUpdateCollection(
    { 1: "C000000R" },
    { name: "Also Not Applied", parentCollection: "C0000002", libraryID: 1 },
  );
  const descBody = parse(descendant);
  assert.equal(descendant.status, 400);
  assert.match(descBody.error, /descendant/i);
  assert.equal(graph.root.name, "Reading", "failed descendant move must not rename in memory");
  assert.equal(graph.root.parentKey, false);
  assert.equal(graph.sub.parentKey, "C000000R");
  assert.equal(graph.other.parentKey, false);
  assert.equal(graph.state.saveCalls.length, saveBefore, "rejected moves must not save");
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(
    JSON.stringify(
      [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort()),
    ),
    memberships,
  );

  // The old in-memory object must remain usable for a later valid rename.
  const after = parse(
    await handlers.handleUpdateCollection(
      { 1: "C000000R" },
      { name: "Still Valid", libraryID: 1 },
    ),
  );
  assert.equal(after.success === false, false);
  assert.equal(graph.root.name, "Still Valid");
  assert.equal(graph.root.parentKey, false);
});

test("M05-A5 default archive moves only the target subtree to trash and preserves items and non-target collections", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;
  const membershipsBefore = JSON.stringify(
    [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort()),
  );

  const body = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { libraryID: 1 },
    ),
  );
  assert.equal(body.success, true);
  assert.equal(body.mode, "trash");
  assert.equal(body.recoverable, true);
  assert.equal(body.permanentlyDeleted, false);
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.root.deleted, true);
  assert.equal(graph.sub.deleted, true);
  assert.equal(graph.other.deleted, false, "non-target collection remains live");
  assert.equal(graph.other.name, "Other");
  assert.equal(graph.other.itemIDs.includes(100), true);
  assert.deepEqual(graph.state.trashedItems, [], "default archive moves no items");
  assert.equal(
    JSON.stringify(
      [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort()),
    ),
    membershipsBefore,
  );
});

test("M05-A6 restore restores only the target collection, preserving name/parent/memberships and leaving descendants trashed", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;
  parse(await handlers.handleDeleteCollection({ 1: "C000000R" }, { libraryID: 1 }));
  assert.equal(graph.root.deleted, true);
  assert.equal(graph.sub.deleted, true);
  const membershipsBefore = JSON.stringify(
    [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort()),
  );

  const body = parse(
    await handlers.handleUpdateCollection(
      { 1: "C000000R" },
      { deleted: false, libraryID: 1 },
    ),
  );
  assert.equal(body.key, "C000000R");
  assert.equal(body.name, "Reading");
  assert.equal(body.parentCollection, false);
  assert.equal(body.inTrash, false);
  assert.equal(body.restored, true);
  assert.equal(graph.root.deleted, false);
  assert.equal(graph.sub.deleted, true, "descendant restore stays per-collection");
  assert.equal(graph.other.deleted, false);
  assert.equal(
    JSON.stringify(
      [100, 101, 102].map((id) => graph.itemsById.get(id).collectionIDs.slice().sort()),
    ),
    membershipsBefore,
  );

  const saves = graph.state.saveCalls.length;
  const blocked = await handlers.handleUpdateCollection(
    { 1: "C0000002" },
    { deleted: false, name: "Blocked", libraryID: 1 },
  );
  assert.equal(blocked.status, 400);
  assert.equal(graph.sub.name, "Sub");
  assert.equal(graph.sub.deleted, true);
  assert.equal(graph.state.saveCalls.length, saves);
});

test("M05-A7 permanent archive requires explicit permanent:true and never happens on the default path", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;

  const trash = parse(
    await handlers.handleDeleteCollection({ 1: "C000000R" }, { deleteItems: false, libraryID: 1 }),
  );
  assert.equal(trash.mode, "trash");
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.other.name, "Other");

  graph = makeGraph();
  const permanent = parse(
    await handlers.handleDeleteCollection(
      { 1: "C000000R" },
      { permanent: true, deleteItems: false, libraryID: 1 },
    ),
  );
  assert.equal(permanent.mode, "permanent");
  assert.equal(permanent.recoverable, false);
  assert.equal(permanent.permanentlyDeleted, true);
  assert.equal(permanent.restore, null);
  assert.equal(graph.state.eraseCalls.length, 1);
  assert.equal(graph.state.eraseCalls[0].options.deleteItems, false);
  assert.equal(graph.byLibraryKey.has("1:C000000R"), false);
  assert.equal(graph.byLibraryKey.has("1:C0000002"), false);
  assert.equal(graph.byLibraryKey.has("1:C0000009"), true);
  assert.equal(graph.itemsById.get(100).collectionIDs.includes(20), true);
});

test("M05-A8 add_items_to_collection adds only to the target and preserves other memberships", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;

  const body = parse(
    await handlers.handleAddItemsToCollection(
      { 1: "C0000009" },
      { itemKeys: ["ITEM0002", "ITEM0003", "MISSING"], libraryID: 1 },
    ),
  );
  assert.equal(body.success, true);
  assert.deepEqual(body.added, ["ITEM0002", "ITEM0003"]);
  assert.deepEqual(body.notFound, ["MISSING"]);
  assert.deepEqual(body.alreadyInCollection, []);
  assert.deepEqual(graph.other.itemIDs.slice().sort(), [101, 102, 100].sort());
  assert.equal(graph.itemsById.get(101).collectionIDs.includes(10), true);
  assert.equal(graph.itemsById.get(101).collectionIDs.includes(20), true);
  assert.equal(graph.itemsById.get(102).collectionIDs.includes(11), true);
  assert.equal(graph.itemsById.get(102).collectionIDs.includes(20), true);
  assert.deepEqual(graph.root.itemIDs.slice().sort(), [100, 101]);
  assert.deepEqual(graph.sub.itemIDs, [102]);

  const again = parse(
    await handlers.handleAddItemsToCollection(
      { 1: "C0000009" },
      { itemKeys: ["ITEM0001", "ITEM0002", "MISSING"], libraryID: 1 },
    ),
  );
  assert.deepEqual(again.added, []);
  assert.deepEqual(again.alreadyInCollection, ["ITEM0001", "ITEM0002"]);
  assert.deepEqual(again.notFound, ["MISSING"]);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs.sort(), [10, 20]);
  assert.deepEqual(graph.itemsById.get(101).collectionIDs.sort(), [10, 20]);
});

test("M05-A9 remove_items_from_collection removes only the target membership and preserves others", async () => {
  const handlers = await loadHandlers();
  graph = makeGraph();
  prefValue = true;

  const body = parse(
    await handlers.handleRemoveItemsFromCollection(
      { 1: "C000000R" },
      { itemKeys: ["ITEM0001", "ITEM0002", "MISSING"], libraryID: 1 },
    ),
  );
  assert.equal(body.success, true);
  assert.deepEqual(body.removed, ["ITEM0001", "ITEM0002"]);
  assert.deepEqual(body.notFound, ["MISSING"]);
  assert.deepEqual(body.notInCollection, []);
  assert.deepEqual(graph.root.itemIDs, []);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs, [20], "other membership kept");
  assert.deepEqual(graph.itemsById.get(101).collectionIDs, []);
  assert.deepEqual(graph.itemsById.get(102).collectionIDs, [11]);
  assert.equal(graph.byLibraryKey.get("1:C0000009").itemIDs.includes(100), true);
  assert.equal(graph.byLibraryKey.get("1:C0000009").itemIDs.includes(101), false);

  const again = parse(
    await handlers.handleRemoveItemsFromCollection(
      { 1: "C0000009" },
      { itemKeys: ["ITEM0001", "ITEM0003", "MISSING"], libraryID: 1 },
    ),
  );
  assert.deepEqual(again.removed, ["ITEM0001"]);
  assert.deepEqual(again.notInCollection, ["ITEM0003"]);
  assert.deepEqual(again.notFound, ["MISSING"]);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs, []);
  assert.deepEqual(graph.itemsById.get(102).collectionIDs, [11]);
});

test("M05-A10 collection write tools remain permission-gated through MCP dispatch", async () => {
  const { StreamableMCPServer } = await loadServer();
  const server = new StreamableMCPServer();
  graph = makeGraph();
  prefValue = false;
  for (const [name, args] of [
    ["create_collection", { name: "Blocked" }],
    ["update_collection", { collectionKey: "C000000R", name: "Blocked" }],
    ["delete_collection", { collectionKey: "C000000R" }],
    ["add_items_to_collection", { collectionKey: "C0000009", itemKeys: ["ITEM0002"] }],
    ["remove_items_from_collection", { collectionKey: "C000000R", itemKeys: ["ITEM0001"] }],
  ]) {
    const response = await call(server, name, args);
    assert.equal(response.error?.code, -32603, name);
    assert.match(response.error.message, /write operations are currently disabled/i, name);
  }
  assert.equal(graph.root.name, "Reading");
  assert.equal(graph.root.deleted, false);
  assert.equal(graph.state.saveCalls.length, 0);
  assert.equal(graph.state.eraseCalls.length, 0);
  assert.equal(graph.state.transactions, 0);
  assert.deepEqual(graph.itemsById.get(100).collectionIDs.sort(), [10, 20]);
});
