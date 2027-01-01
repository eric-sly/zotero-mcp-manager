// Run with node --test scripts/test-item-type-discovery.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const prefs = new Map();
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };

const types = [
  { id: 1, name: "journalArticle", custom: false },
  { id: 2, name: "book", custom: false },
  { id: 3, name: "thesis", custom: false },
  { id: 4, name: "attachment", custom: false },
  { id: 5, name: "note", custom: false },
  { id: 6, name: "annotation", custom: false },
  { id: 7, name: "webpage", custom: false },
  { id: 10001, name: "customReport", custom: true },
];
const labels = {
  journalArticle: "Journal Article",
  book: "Book",
  thesis: "Thesis",
  attachment: "Attachment",
  note: "Note",
  annotation: "Annotation",
  webpage: "Web Page",
};
const fieldDefs = [
  { id: 1, name: "title", label: "Title" },
  { id: 2, name: "publicationTitle", label: "Publication" },
  { id: 3, name: "publisher", label: "Publisher" },
  { id: 4, name: "DOI", label: "DOI" },
  { id: 5, name: "university", label: "University" },
  { id: 6, name: "thesisType", label: "Type" },
];
const fieldIdsByType = {
  1: [1, 2, 3, 4],
  2: [1, 3, 4],
  3: [1, 5, 6],
  4: [1],
  5: [],
  6: [],
  7: [1, 4],
  10001: [1, 3],
};
const creatorDefs = {
  1: [{ id: 1, name: "author" }, { id: 2, name: "editor" }],
  2: [{ id: 2, name: "editor" }, { id: 1, name: "author" }],
  3: [{ id: 1, name: "author" }],
  4: [],
  5: [],
  6: [],
  7: [{ id: 1, name: "author" }],
  10001: [{ id: 1, name: "author" }],
};
const primaryByType = { 1: 1, 2: 1, 3: 1, 7: 1, 10001: 1 };
const creatorLabels = { author: "Author", editor: "Editor" };
let calls = [];

globalThis.Zotero = {
  Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
  Libraries: { userLibraryID: 1 },
  ItemTypes: {
    getTypes: () => {
      calls.push("getTypes");
      return types.map((t) => ({ ...t }));
    },
    getID(name) {
      calls.push("getID");
      return types.find((t) => t.name === name)?.id || false;
    },
    getName(id) {
      return types.find((t) => t.id === id)?.name || "";
    },
    getLocalizedString(idOrName) {
      calls.push("getLocalizedString");
      const name = typeof idOrName === "number" ? this.getName(idOrName) : idOrName;
      if (name === "customReport") return "Custom Report Label";
      return labels[name] || "";
    },
    getHiddenTypes: () => [
      { id: 4, name: "attachment" },
      { id: 5, name: "note" },
      { id: 6, name: "annotation" },
      { id: 7, name: "webpage" },
    ],
  },
  ItemFields: {
    getItemTypeFields(id) {
      if (!(id in fieldIdsByType)) throw new Error("missing type field data");
      return [...fieldIdsByType[id]];
    },
    getName(id) {
      return fieldDefs.find((f) => f.id === id)?.name || false;
    },
    getLocalizedString(id) {
      return fieldDefs.find((f) => f.id === id)?.label || "";
    },
  },
  CreatorTypes: {
    getTypesForItemType(id) {
      return (creatorDefs[id] || []).map((c) => ({ ...c }));
    },
    getPrimaryIDForType(id) {
      return primaryByType[id] || false;
    },
    itemTypeHasCreators(id) {
      return (creatorDefs[id] || []).length > 0;
    },
    getLocalizedString(idOrName) {
      const name = typeof idOrName === "number"
        ? (Object.values(creatorDefs).flat().find((c) => c.id === idOrName)?.name || "")
        : idOrName;
      return creatorLabels[name] || "";
    },
  },
  CreatorTypesFallback: {},
};

const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url)),
  ],
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const { StreamableMCPServer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const server = new StreamableMCPServer();
async function rawCall(name, args = {}) {
  const response = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}
async function callTypes(args = {}) {
  const r = await rawCall("get_item_types", args);
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  return r.data;
}

test("item types enumerate native ids, names, localized names and special kinds", async () => {
  const data = await callTypes();
  assert.equal(data.total, 8);
  assert.deepEqual(data.itemTypes.map((t) => t.id), [...data.itemTypes.map((t) => t.id)].sort((a, b) => a - b));
  const byName = new Map(data.itemTypes.map((t) => [t.name, t]));
  for (const name of ["journalArticle", "book", "thesis"]) {
    const row = byName.get(name);
    assert.equal(row.kind, "regular");
    assert.equal(row.hidden, false);
    assert.equal(row.hasCreators, true);
    assert.equal(typeof row.localizedName, "string");
    assert.ok(row.localizedName.length > 0);
    assert.equal(row.fields, undefined, "list mode is compact by default");
    assert.equal(row.creatorTypes, undefined, "list mode is compact by default");
    assert.ok(row.fieldCount > 0);
    assert.ok(row.creatorTypeCount > 0);
  }
  assert.equal(byName.get("attachment").kind, "attachment");
  assert.equal(byName.get("note").kind, "note");
  assert.equal(byName.get("annotation").kind, "annotation");
  assert.equal(byName.get("webpage").kind, "regular");
  assert.equal(byName.get("webpage").hidden, true);
  for (const special of ["attachment", "note", "annotation"]) {
    assert.equal(byName.get(special).hidden, true);
    assert.equal(byName.get(special).hasCreators, false);
    assert.equal(byName.get(special).creatorTypeCount, 0);
  }
  assert.equal(byName.get("customReport").custom, true);
  assert.equal(byName.get("customReport").localizedName, "Custom Report Label");
});

test("list flags include fields and creator roles for all types", async () => {
  const data = await callTypes({ includeFields: true, includeCreatorTypes: true });
  assert.equal(data.itemTypes.length, 8);
  const journal = data.itemTypes.find((t) => t.name === "journalArticle");
  assert.deepEqual(journal.fields.map((f) => f.name), ["title", "publicationTitle", "publisher", "DOI"]);
  assert.match(journal.fields[0].localizedName, /Title/);
  assert.deepEqual(
    journal.creatorTypes.map((c) => [c.name, c.primary, c.localizedName]),
    [
      ["author", true, "Author"],
      ["editor", false, "Editor"],
    ],
  );
  const attachment = data.itemTypes.find((t) => t.name === "attachment");
  assert.deepEqual(attachment.fields.map((f) => f.name), ["title"]);
  assert.deepEqual(attachment.creatorTypes, []);
});

test("single type detail defaults to including valid fields and creator roles", async () => {
  for (const [name, expectedFields, expectedCreators] of [
    ["journalArticle", ["title", "publicationTitle", "publisher", "DOI"], ["author", "editor"]],
    ["book", ["title", "publisher", "DOI"], ["editor", "author"]],
    ["thesis", ["title", "university", "thesisType"], ["author"]],
  ]) {
    const data = await callTypes({ itemType: name });
    assert.equal(data.total, 1);
    const row = data.itemTypes[0];
    assert.equal(row.name, name);
    assert.equal(row.kind, "regular");
    assert.deepEqual(row.fields.map((f) => f.name), expectedFields);
    assert.deepEqual(row.creatorTypes.map((c) => c.name), expectedCreators);
    assert.ok(row.creatorTypes.some((c) => c.primary === true));
    const byId = await callTypes({ itemTypeID: row.id });
    assert.deepEqual(byId, data);
    const both = await callTypes({ itemType: name, itemTypeID: row.id });
    assert.deepEqual(both, data);
  }
  const compact = await callTypes({ itemType: "thesis", includeFields: false, includeCreatorTypes: false });
  assert.equal(compact.itemTypes[0].fields, undefined);
  assert.equal(compact.itemTypes[0].creatorTypes, undefined);
});

test("invalid item types, ids, conflicts and flag types are rejected", async () => {
  const badName = await rawCall("get_item_types", { itemType: "notARealZoteroType" });
  assert.equal(badName.channel, "rpc");
  assert.equal(badName.error.code, -32603);
  assert.match(badName.error.message, /Unknown item type/);
  const badId = await rawCall("get_item_types", { itemTypeID: 999999 });
  assert.equal(badId.channel, "rpc");
  assert.match(badId.error.message, /Unknown item type ID/);
  for (const id of [0, -1, 1.5, "2", null]) {
    const r = await rawCall("get_item_types", { itemTypeID: id });
    assert.equal(r.channel, "rpc", String(id));
  }
  const conflict = await rawCall("get_item_types", { itemType: "book", itemTypeID: 1 });
  assert.equal(conflict.channel, "rpc");
  assert.match(conflict.error.message, /Conflicting itemType and itemTypeID/);
  for (const args of [
    { itemType: "" },
    { itemType: 5 },
    { itemType: null },
    { includeFields: "yes" },
    { includeCreatorTypes: 1 },
  ]) {
    const r = await rawCall("get_item_types", args);
    assert.equal(r.channel, "rpc", JSON.stringify(args));
  }
});

test("get_item_types is a read-only tool available without enabling writes and has no libraryRef", async () => {
  prefs.set(PREF_KEY, false);
  const response = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const tool = response.result.tools.find((t) => t.name === "get_item_types");
  assert.ok(tool);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, "libraryRef"), false);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, "libraryID"), false);
  const data = await callTypes();
  assert.equal(data.total, 8);
});

test("missing item type registry fails closed with a stable tool error", async () => {
  const original = Zotero.ItemTypes.getTypes;
  try {
    Zotero.ItemTypes.getTypes = undefined;
    const missing = await rawCall("get_item_types", {});
    assert.equal(missing.channel, "rpc");
    assert.equal(missing.error.code, -32603);
    assert.match(missing.error.message, /Item type registry unavailable/);
    Zotero.ItemTypes.getTypes = () => null;
    const malformed = await rawCall("get_item_types", {});
    assert.equal(malformed.channel, "rpc");
    assert.equal(malformed.error.code, -32603);
    assert.match(malformed.error.message, /Item type registry unavailable/);
    Zotero.ItemTypes.getTypes = () => {
      throw new Error("synthetic registry failure");
    };
    const thrown = await rawCall("get_item_types", {});
    assert.equal(thrown.channel, "rpc");
    assert.equal(thrown.error.code, -32603);
    assert.match(thrown.error.message, /synthetic registry failure/);
  } finally {
    Zotero.ItemTypes.getTypes = original;
  }
  const restored = await callTypes();
  assert.equal(restored.total, 8);
});
