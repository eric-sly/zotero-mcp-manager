// Run with node --test scripts/test-tags.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const prefs = new Map();
function setPref(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}

const libs = new Map([
  [1, { libraryID: 1, libraryType: "user", name: "Synthetic User", editable: true, filesEditable: true }],
  [9, { libraryID: 9, libraryType: "group", name: "Synthetic Group", editable: false, filesEditable: false }],
]);
const libData = {
  1: [
    { tag: "中文标签", type: 0 },
    { tag: "中文标签", type: 1 },
    { tag: "A&B <tag> \"q\"", type: 0 },
    { tag: "emoji 🧪 tag", type: 1 },
    { tag: "alpha", type: 0 },
    { tag: "Alpha", type: 1 },
    { tag: "beta", type: 0 },
    { tag: "gamma", type: 0 },
    { tag: "delta", type: 0 },
    { tag: "#MinerU-Parse", type: 0 },
    { tag: "#MinerU-Parsed", type: 1 },
  ],
  9: [{ tag: "群组标签", type: 0 }],
};
const colors = {
  1: new Map([
    ["beta", { color: "#112233", position: 0 }],
    ["ColorOnly", { color: "#445566", position: 1 }],
  ]),
  9: new Map(),
};
const counts = new Map([
  ["1|中文标签|0", 3],
  ["1|中文标签|1", 2],
  ["1|A&B <tag> \"q\"|0", 1],
  ["1|emoji 🧪 tag|1", 4],
  ["1|alpha|0", 5],
  ["1|Alpha|1", 1],
  ["1|beta|0", 0],
  ["9|群组标签|0", 7],
  ["1|#MinerU-Parse|0", 1],
  ["1|#MinerU-Parsed|1", 2],
]);
const calls = [];
globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
globalThis.Zotero = {
  Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
  Libraries: {
    userLibraryID: 1,
    getAll: () => [...libs.values()],
    get: (id) => libs.get(id) || false,
  },
  Groups: {
    getGroupIDFromLibraryID: (id) => (id === 9 ? 44 : false),
    getLibraryIDFromGroupID: (id) => (id === 44 ? 9 : false),
  },
  Tags: {
    async getAll(libraryID, types) {
      calls.push(["getAll", libraryID, types]);
      const rows = libData[libraryID] || [];
      return types?.length ? rows.filter((r) => types.includes(r.type)) : rows;
    },
    async toResponseJSON(libraryID, tags) {
      calls.push(["toResponseJSON", libraryID, tags.length]);
      return tags.map((tag) => ({
        tag: tag.tag,
        meta: {
          type: tag.type,
          numItems: counts.get(libraryID + "|" + tag.tag + "|" + tag.type) ?? 0,
        },
      }));
    },
    getColors(libraryID) {
      calls.push(["getColors", libraryID]);
      return new Map(colors[libraryID] || []);
    },
  },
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
  const text = response.result.content[0].text;
  return { channel: "ok", data: JSON.parse(text) };
}
async function callTags(args = {}) {
  const r = await rawCall("get_tags", args);
  assert.equal(r.channel, "ok", JSON.stringify(r.error));
  return r.data;
}

test("tags are listed per native (tag, type) pair with stable sorting and native counts", async () => {
  setPref(false);
  calls.length = 0;
  const first = await callTags();
  assert.equal(first.libraryID, 1);
  assert.equal(first.tags.length, 11, "no truncation at default limit");
  assert.deepEqual(first.pagination, { limit: 100, offset: 0, total: 11, hasMore: false });
  assert.deepEqual(first.coloredTags, [
    { tag: "beta", color: "#112233", position: 0, protected: false },
    { tag: "ColorOnly", color: "#445566", position: 1, protected: false },
  ]);
  assert.equal(first.tags.some((t) => t.tag === "ColorOnly"), false);
  assert.deepEqual(
    first.tags.filter((t) => t.tag === "beta" || t.tag === "ColorOnly").map((t) => [t.tag, t.color, t.position]),
    [["beta", "#112233", 0]],
  );
  const protectedRows = first.tags.filter((t) => t.tag.startsWith("#MinerU-"));
  assert.deepEqual(
    protectedRows.map((t) => [t.tag, t.protected, t.color, t.position]),
    [
      ["#MinerU-Parse", true, null, null],
      ["#MinerU-Parsed", true, null, null],
    ],
  );
  assert.equal(first.tags.filter((t) => !t.tag.startsWith("#MinerU-")).every((t) => t.protected === false), true);
  assert.match(first.itemCountScope, /including trashed/i);
  assert.match(first.itemCountScope, /all taggable item types/i);
  const sorted = [...first.tags].sort((a, b) => {
    if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
    return a.type - b.type;
  });
  assert.deepEqual(first.tags, sorted, "deterministic UTF-16 tag then type order");
  const duplicate = first.tags.filter((t) => t.tag === "中文标签");
  assert.deepEqual(
    duplicate.map((t) => [t.type, t.typeLabel, t.itemCount]),
    [
      [0, "manual", 3],
      [1, "automatic", 2],
    ],
  );
  for (const row of first.tags) {
    assert.equal(typeof row.tag, "string");
    assert.ok(row.type === 0 || row.type === 1);
    assert.equal(row.typeLabel, row.type === 1 ? "automatic" : "manual");
    assert.equal(typeof row.itemCount, "number");
    assert.ok(row.itemCount >= 0);
  }
  assert.ok(first.tags.some((t) => t.itemCount === 0));
  assert.ok(calls.every(([fn]) => fn === "getAll" || fn === "toResponseJSON" || fn === "getColors"));
});

test("keyword filtering handles Chinese, special characters and empty results", async () => {
  const zh = await callTags({ q: "中文" });
  assert.deepEqual(zh.tags.map((t) => [t.type, t.itemCount]), [[0, 3], [1, 2]]);
  assert.equal(zh.pagination.total, 2);
  const special = await callTags({ q: "&B <tag> \"q\"" });
  assert.equal(special.tags.length, 1);
  assert.equal(special.tags[0].itemCount, 1);
  const emoji = await callTags({ q: "🧪" });
  assert.equal(emoji.tags.length, 1);
  assert.equal(emoji.tags[0].typeLabel, "automatic");
  const caseFold = await callTags({ q: "ALPHA" });
  assert.deepEqual(caseFold.tags.map((t) => t.type), [1, 0]);
  const none = await callTags({ q: "ZM-synthetic-no-such-tag" });
  assert.deepEqual(none.tags, []);
  assert.deepEqual(none.pagination, { limit: 100, offset: 0, total: 0, hasMore: false });
});

test("pagination is stable and pages combine without overlap or loss", async () => {
  const all = await callTags();
  const pages = [];
  const limit = 2;
  for (let offset = 0, done = false; !done; offset += limit) {
    const page = await callTags({ limit, offset });
    assert.equal(page.pagination.total, all.pagination.total);
    assert.equal(page.pagination.limit, limit);
    assert.equal(page.pagination.offset, offset);
    assert.equal(page.pagination.hasMore, offset + limit < all.pagination.total);
    pages.push(...page.tags);
    done = !page.pagination.hasMore;
  }
  assert.deepEqual(pages, all.tags);
  assert.equal(new Set(pages.map((t) => t.type + "|" + t.tag)).size, pages.length);
  const filtered = await callTags({ q: "a", limit: 3, offset: 3 });
  const filteredAll = await callTags({ q: "a", limit: 100, offset: 0 });
  assert.deepEqual(filtered.tags, filteredAll.tags.slice(3, 6));
  const beyond = await callTags({ limit: 2, offset: 50 });
  assert.deepEqual(beyond.tags, []);
  assert.equal(beyond.pagination.total, all.pagination.total);
  assert.equal(beyond.pagination.hasMore, false);
});

test("library scoping uses libraryRef and rejects unknown or conflicting libraries", async () => {
  const group = await callTags({ libraryRef: "group/44" });
  assert.equal(group.libraryID, 9);
  assert.equal(group.tags.length, 1);
  assert.equal(group.tags[0].itemCount, 7);
  const conflict = await rawCall("get_tags", { libraryRef: "group/44", libraryID: 1 });
  assert.equal(conflict.channel, "rpc");
  assert.equal(conflict.error.code, -32603);
  assert.match(conflict.error.message, /Conflicting libraryRef and libraryID/);
  const missing = await rawCall("get_tags", { libraryID: 999 });
  assert.equal(missing.channel, "rpc");
  assert.match(missing.error.message, /Unknown library/i);
  const unknownGroup = await rawCall("get_tags", { libraryRef: "group/404" });
  assert.match(unknownGroup.error.message, /Unknown group library/);
});

test("invalid limit, offset and q types are rejected without calling native tag APIs", async () => {
  calls.length = 0;
  for (const args of [
    { limit: 0 },
    { limit: -1 },
    { limit: 1.5 },
    { limit: "10" },
    { offset: -1 },
    { offset: 1.2 },
    { offset: "0" },
    { q: 123 },
    { q: null },
  ]) {
    const r = await rawCall("get_tags", args);
    assert.equal(r.channel, "rpc", JSON.stringify(args));
    assert.equal(r.error.code, -32603);
  }
  assert.equal(calls.length, 0);
  const capped = await callTags({ limit: 1000 });
  assert.equal(capped.pagination.limit, 500);
});

test("native color registry failures fail safely without exposing tag names", async () => {
  const original = Zotero.Tags.getColors;
  const logs = [];
  const originalLog = globalThis.ztoolkit.log;
  globalThis.ztoolkit.log = (...args) => logs.push(args.join(" "));
  try {
    Zotero.Tags.getColors = undefined;
    let r = await rawCall("get_tags", {});
    assert.equal(r.channel, "rpc");
    assert.equal(r.error.code, -32603);
    assert.match(r.error.message, /Tag colors unavailable/);
    assert.equal(JSON.stringify(r.error).includes("alpha"), false);

    Zotero.Tags.getColors = () => {
      throw new Error("SECRET_COLOR_NATIVE_FAILURE");
    };
    r = await rawCall("get_tags", {});
    assert.equal(r.channel, "rpc");
    assert.match(r.error.message, /Tag colors unavailable/);
    assert.equal(JSON.stringify(r.error).includes("SECRET_COLOR"), false);
    assert.equal(logs.join("\n").includes("SECRET_COLOR"), false);

    Zotero.Tags.getColors = () => new Map([["bad", { color: "#111111", position: 3 }]]);
    r = await rawCall("get_tags", {});
    assert.equal(r.channel, "rpc");
    assert.match(r.error.message, /Tag colors unavailable/);
  } finally {
    Zotero.Tags.getColors = original;
    globalThis.ztoolkit.log = originalLog;
  }
});
