// Run with node --test scripts/test-item-types.mjs. Synthetic objects only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { formatItem, formatItemBrief } from "./itemFormatter";
      export { StreamableMCPServer } from "./streamableMCPServer";
    `,
    resolveDir: fileURLToPath(new URL("../src/modules/", import.meta.url)),
  },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const { formatItem, formatItemBrief, StreamableMCPServer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const server = new StreamableMCPServer();
const types = ["journalArticle", "thesis", "attachment", "note"];
const items = new Map();
globalThis.ztoolkit = { log() {} };
globalThis.Zotero = {
  Libraries: { userLibraryID: 1 },
  Prefs: { get: () => undefined },
  Items: {
    getByLibraryAndKeyAsync: async (_, key) => items.get(key),
    get: () => [],
  },
  ItemTypes: {
    getName(id) {
      if (id === 500) throw Error("private failure details");
      return types[id - 1] || "";
    },
  },
};

function makeItem(itemTypeID, itemType) {
  return {
    key: "TYPE000" + itemTypeID,
    itemTypeID,
    itemType,
    parentID: false,
    fieldsRead: [],
    getField(name) {
      this.fieldsRead.push(name);
      return name === "title" ? "Synthetic title" : "";
    },
    getCreators: () => [],
    getTags: () => [],
    getNotes: () => [],
    getAttachments: () => [],
  };
}

async function getDetails(item) {
  items.set(item.key, item);
  const response = await server.handleMCPRequest(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_item_details",
        arguments: { itemKey: item.key, mode: "complete" },
      },
    }),
  );
  const rpc = JSON.parse(response.body);
  assert.equal(rpc.error, undefined);
  return JSON.parse(rpc.result.content[0].text);
}

for (const [index, type] of types.entries()) {
  test(`complete get_item_details returns the native type for ${type}`, async () => {
    const item = makeItem(index + 1, type);
    const result = await getDetails(item);
    assert.equal(result.key, item.key);
    assert.equal(result.itemType, type);
    assert.equal(result.itemTypeReason, undefined);
    assert.ok(!item.fieldsRead.includes("itemType"));
  });
}

test("selected fields and brief results also resolve a numeric type ID", async () => {
  const item = makeItem(2);
  for (const result of [
    await formatItem(item, ["itemType", "title"]),
    await formatItem(item, ["title"]),
    formatItemBrief(item),
  ]) {
    assert.equal(result.itemType, "thesis");
    assert.equal(result.title, "Synthetic title");
  }
  assert.ok(!item.fieldsRead.includes("itemType"));
});

test("a native name survives a missing type registry entry", async () => {
  const item = makeItem(99, "book");
  assert.equal((await formatItem(item)).itemType, "book");
  assert.equal(formatItemBrief(item).itemType, "book");
});

test("unknown types carry a reason without exposing exception text", async () => {
  for (const [id, reason] of [
    [undefined, "missing_item_type"],
    [99, "unrecognized_item_type_id"],
    [500, "item_type_lookup_failed"],
  ]) {
    const item = makeItem(id);
    for (const row of [
      await formatItem(item, ["itemType", "itemTypeReason"]),
      formatItemBrief(item),
    ]) {
      assert.equal(row.itemType, "unknown");
      assert.equal(row.itemTypeReason, reason);
    }
  }
});
