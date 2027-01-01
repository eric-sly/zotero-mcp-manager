import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const load = async (name) => {
  const out = await build({
    entryPoints: [
      fileURLToPath(new URL("../src/modules/" + name + ".ts", import.meta.url)),
    ],
    write: false,
    platform: "node",
    bundle: true,
    format: "esm",
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(out.outputFiles[0].contents).toString("base64")
  );
};
let lookups = 0;
let writable = true;
const store = (prefix) => ({
  async getAsync(id) {
    ++lookups;
    return id > 3 ? false : { key: prefix + id, libraryID: id === 3 ? 9 : 1 };
  },
});
globalThis.ztoolkit = { log() {} };
globalThis.Zotero = {
  Libraries: {
    userLibraryID: 1,
    getAll: () => [
      { libraryID: 1, libraryType: "user", name: "User" },
      { libraryID: 9, libraryType: "group", name: "Group" },
    ],
  },
  Groups: {
    getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : false),
    getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : false),
  },
  Prefs: { get: () => writable },
  Items: store("I"),
  Collections: store("C"),
  Searches: store("Q"),
};
const { resolveLocators: resolve } = await load("objectLocator");
const { StreamableMCPServer } = await load("streamableMCPServer");
const server = new StreamableMCPServer();
const invoke = (name, args) =>
  server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
const call = async (name, args) =>
  JSON.parse((await invoke(name, args)).result.content[0].text);

test("library permissions separate metadata, files and the Manager write preference", async () => {
  const options = { includePermissions: true, includeLibraryRef: true };
  const search = () => call("search_libraries", { ...options, q: "Group" });
  const native = { editable: true, filesEditable: false };
  Zotero.Libraries.get = (id) =>
    id === 9 ? native : { editable: true, filesEditable: true };
  try {
    const rows = await call("get_libraries", options);
    assert.equal(rows[0].permissions.canEditFiles, true);
    assert.equal(rows[1].libraryRef, "group/44");
    assert.deepEqual(rows[1].permissions, {
      editable: true,
      filesEditable: false,
      managerWriteEnabled: true,
      canEditItems: true,
      canEditFiles: false,
    });
    assert.deepEqual(await search(), [rows[1]]);
    native.editable = false;
    native.filesEditable = true;
    const [readonly] = await search();
    assert.equal(readonly.permissions.canEditFiles, false);
    assert.equal(readonly.permissions.canEditItems, false);
    native.editable = true;
    writable = false;
    const [disabled] = await search();
    assert.deepEqual(disabled.permissions, {
      editable: true,
      filesEditable: true,
      managerWriteEnabled: false,
      canEditItems: false,
      canEditFiles: false,
    });
    writable = true;
    Zotero.Libraries.get = () => ({
      editable: true,
      get filesEditable() {
        throw Error();
      },
    });
    const [unknown] = await search();
    assert.equal(unknown.permissions.filesEditable, null);
    assert.equal(unknown.permissions.canEditFiles, false);
    assert.equal(unknown.permissions.canEditItems, true);
    Zotero.Libraries.get = () => false;
    const [missing] = await search();
    assert.equal(missing.permissions.editable, null);
    assert.equal(missing.permissions.canEditItems, false);
    assert.deepEqual(
      await call("get_libraries", { includePermissions: false }),
      Zotero.Libraries.getAll(),
    );
  } finally {
    delete Zotero.Libraries.get;
    writable = true;
  }
});

test("legacy key calls including digit strings are passed through without lookups", async () => {
  const args = { itemKey: "23456789" };
  const before = lookups;
  assert.equal(await resolve("get_item_details", args), args);
  assert.equal(lookups, before);
});
test("portable reference is opt-in and resolves via local group mapping", async () => {
  const expected = Zotero.Libraries.getAll();
  assert.deepEqual(await call("get_libraries", {}), expected);
  assert.deepEqual(await call("get_libraries", { includeLibraryRef: true }), [
    { ...expected[0], libraryRef: "user" },
    { ...expected[1], libraryRef: "group/44" },
  ]);
  assert.deepEqual(
    await resolve("get_item_details", { libraryRef: "group/44", itemID: 3 }),
    { libraryID: 9, itemKey: "I3" },
  );
  for (const args of [
    { libraryRef: "group/44", libraryID: 1 },
    { libraryRef: "group/42" },
    { libraryRef: "group/0" },
    { libraryRef: "user", libraryID: 9 },
    { libraryRef: "group/44", itemID: 1 },
    { libraryID: 1, itemID: 3 },
    { itemID: 99 },
    { itemID: 0 },
    { itemID: 1.4 },
    { itemID: "1" },
    { itemID: null },
  ]) {
    await assert.rejects(resolve("get_item_details", args));
  }
});
test("single and batch alternatives resolve all targets before dispatch", async () => {
  const cases = [
    [
      "search_library",
      { itemID: 1, collectionID: 2 },
      { key: "I1", collection: "C2" },
    ],
    ["get_saved_searches", { savedSearchID: 2 }, { savedSearchKey: "Q2" }],
    ["search_library", { savedSearchID: 2 }, { savedSearchKey: "Q2" }],
    ["get_item_details", { itemID: 1 }, { itemKey: "I1" }],
    ["get_item_abstract", { itemID: 1 }, { itemKey: "I1" }],
    ["get_content", { attachmentID: 1 }, { attachmentKey: "I1" }],
    ["get_annotations", { annotationID: 1 }, { annotationId: "I1" }],
    [
      "get_annotations",
      { annotationIDs: [2, 1] },
      { annotationIds: ["I2", "I1"] },
    ],
    ["search_annotations", { itemIDs: [1, 2] }, { itemKeys: ["I1", "I2"] }],
    ["get_collections", { parentCollectionID: 1 }, { parentCollection: "C1" }],
    ...[
      "get_collection_details",
      "get_collection_items",
      "get_subcollections",
      "update_collection",
      "delete_collection",
    ].map((n) => [n, { collectionID: 1 }, { collectionKey: "C1" }]),
    [
      "create_collection",
      { parentCollectionID: 2 },
      { parentCollection: "C2" },
    ],
    ...["add_items_to_collection", "remove_items_from_collection"].map((n) => [
      n,
      { collectionID: 1, itemIDs: [2, 1] },
      { collectionKey: "C1", itemKeys: ["I2", "I1"] },
    ]),
    ["write_tag", { itemID: 2 }, { itemKey: "I2" }],
    ["write_metadata", { itemID: 2 }, { itemKey: "I2" }],
    [
      "write_note",
      { parentID: 1, noteID: 2 },
      { parentKey: "I1", noteKey: "I2" },
    ],
    [
      "write_item",
      { attachmentIDs: [1], parentID: 2 },
      { attachmentKeys: ["I1"], parentKey: "I2" },
    ],
    ["write_item", { parentItemID: 1 }, { parentItemKey: "I1" }],
  ];
  for (const [name, ids, keys] of cases) {
    assert.deepEqual(await resolve(name, ids), { libraryID: 1, ...keys });
    assert.deepEqual(await resolve(name, { ...ids, ...keys }), {
      libraryID: 1,
      ...keys,
    });
    for (const key of Object.keys(keys))
      await assert.rejects(
        resolve(name, { ...ids, [key]: "wrong" }),
        /Conflicting/,
      );
  }
});
test("library and key conflicts fail without reaching writes, even on the final element", async () => {
  let writes = 0;
  server.callAddItemsToCollection = async (args) => {
    ++writes;
    return args;
  };
  const args = { collectionID: 2, itemIDs: [1, 2] };
  for (const change of [
    { itemKeys: ["I1", "I1"] },
    { itemIDs: [1, 3] },
    { itemIDs: [] },
    { itemIDs: 1 },
    { itemKeys: ["I2", "I1"] },
    { itemKeys: ["I1"] },
    { collectionKey: "C1" },
    { libraryRef: "group/44", libraryID: 1 },
  ]) {
    assert.equal(
      (await invoke("add_items_to_collection", { ...args, ...change })).error
        .code,
      -32603,
    );
  }
  assert.equal(writes, 0);
  assert.deepEqual(await call("add_items_to_collection", args), {
    libraryID: 1,
    collectionKey: "C2",
    itemKeys: ["I1", "I2"],
  });
  assert.equal(writes, 1);
  await assert.rejects(
    resolve("write_item", {
      action: "import",
      parentItemKey: "I2",
      parentID: 1,
    }),
    /Conflicting/,
  );
});
test("write gate runs before any ID lookup", async () => {
  const before = lookups;
  writable = false;
  try {
    assert.match(
      (await invoke("write_tag", { itemID: 1 })).error.message,
      /write operations are currently disabled/i,
    );
    assert.equal(lookups, before);
  } finally {
    writable = true;
  }
});
test("write_item.attachmentOps branch rejects top-level mixing before locator lookups", async () => {
  writable = true;
  try {
    const before = lookups;
    for (const args of [
      { attachmentOps: { action: "detach", attachmentKeys: ["I1"] }, libraryID: 1 },
      { attachmentOps: { action: "detach", attachmentKeys: ["I1"] }, action: "create", itemType: "book" },
      { attachmentOps: { action: "detach", attachmentKeys: ["I1"] }, manualCreate: { action: "execute", approvalToken: "x".repeat(20) } },
      { attachmentOps: { action: "detach", attachmentKeys: ["I1"] }, bibliographyImport: { action: "status", requestId: "req" } },
    ]) {
      const res = await invoke("write_item", args);
      assert.equal(res.error?.code, -32603);
      assert.match(res.error?.message || "", /Error executing write_item: invalid_request:/);
      assert.doesNotMatch(res.error?.message || "", /I1|ABCD1234/);
    }
    assert.equal(lookups, before, "attachmentOps early branch never reaches resolveLocators");
  } finally {
    writable = true;
  }
});

test("schema advertises library references and allows ID or Key per required position", () => {
  const schemas = new Map(
    server.getToolDefinitions().map((t) => [t.name, t.inputSchema]),
  );
  for (const [name, s] of schemas) {
    if (["get_libraries", "search_libraries"].includes(name))
      assert.ok(s.properties.includeLibraryRef);
    else if (name === "get_item_types") {
      assert.equal(Object.hasOwn(s.properties, "libraryRef"), false);
      assert.equal(Object.hasOwn(s.properties, "libraryID"), false);
    } else if (name === "library_settings" || name === "write_library_settings" || name === "operation_log" || name === "undo") {
      assert.equal(Object.hasOwn(s.properties, "libraryRef"), false);
      assert.equal(Object.hasOwn(s.properties, "libraryID"), false);
    } else if (name === "preview_import" || name === "preview_bibliography_import" || name === "preview_identifiers") {
      assert.equal(Object.hasOwn(s.properties, "libraryRef"), false);
      assert.ok(s.properties.libraryID);
    } else assert.ok(s.properties.libraryRef);
  }
  assert.deepEqual(schemas.get("add_items_to_collection").allOf, [
    {
      anyOf: [{ required: ["collectionKey"] }, { required: ["collectionID"] }],
    },
    { anyOf: [{ required: ["itemKeys"] }, { required: ["itemIDs"] }] },
  ]);
  assert.deepEqual(schemas.get("write_tag").required, ["action", "tags"]);
});
