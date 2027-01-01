// node --test scripts/test-fulltext.mjs. All library and file data are synthetic.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/modules/apiHandlers.ts", import.meta.url)),
  ],
  platform: "node",
  format: "esm",
  bundle: true,
  write: false,
});
const { handleSearch } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const items = new Map();
function item(id, itemType, parentItem, attrs = {}) {
  const obj = {
    id,
    itemType,
    parentItem,
    parentID: parentItem ? parentItem.id : false,
    parentItemID: parentItem ? parentItem.id : false,
    parentKey: parentItem ? parentItem.key : false,
    libraryID: 1,
    key: "TEST000" + id,
    deleted: false,
    getField: () => "",
    getTags: () => [{ tag: "sample" }],
    getCreators: () => [],
    getAttachments: () => [],
    isNote: () => itemType === "note",
    isAttachment: () => itemType === "attachment",
    isAnnotation: () => itemType === "annotation",
    isRegularItem: () => !["attachment", "note", "annotation"].includes(itemType),
    ...attrs,
  };
  items.set(id, obj);
  return obj;
}
const p = item(1, "book");
item(2, "note", p, {
  getNote: () => '<p title="Hidden">ZM-<b>RUN</b>-42AB &amp; test</p>',
});
item(3, "attachment", p, { attachmentContentType: "application/pdf" });
item(4, "note", null, {
  getNote: () => "<p>prefix ZM-RUN-42AB &amp; test suffix</p>",
});
item(5, "attachment", null, {
  attachmentContentType: "text/plain",
  getFilePathAsync: async () => "txt",
});
item(6, "attachment", null, { attachmentContentType: "application/pdf" });
item(7, "attachment", null, {
  attachmentContentType: "text/plain",
  getFilePathAsync: async () => "unindexed",
});
let reads = 0,
  searches = 0;
globalThis.ztoolkit = { log() {} };
const files = {
  3: "ZM-RUN-42AB \n & test",
  txt: "prefix ZM-RUN-42AB & test suffix",
};
globalThis.IOUtils = {
  async readUTF8(path) {
    reads++;
    if (!(path in files))
      throw Object.assign(new Error(), { name: "NotFoundError" });
    return files[path];
  },
};
globalThis.Components = {
  classes: {
    "@mozilla.org/parserutils;1": {
      getService: () => ({
        convertToPlainText: (html) =>
          html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&"),
      }),
    },
  },
  interfaces: { nsIDocumentEncoder: { OutputRaw: 1 } },
};
globalThis.Zotero = {
  debug() {},
  logError() {},
  Libraries: { userLibraryID: 1 },
  Collections: {
    getByLibraryAndKeyAsync: async (libraryID, key) => ({
      libraryID,
      key,
      id: 99,
    }),
  },
  Items: {
    get: (id) => items.get(id),
    getAsync: async (ids) => (Array.isArray(ids) ? ids : [ids]).map((id) => items.get(id)).filter(Boolean),
    getByLibraryAndKeyAsync: async (libraryID, key) =>
      [...items.values()].find((x) => x.libraryID === libraryID && x.key === key) || false,
  },
  ItemTypes: { getName: () => "" },
  FullText: {
    isCachedMIMEType: (type) => type === "application/pdf",
    getItemCacheFile: (a) => ({ path: String(a.id) }),
    findItemsWithContent: async () => [3, 5],
  },
  MIME: { isTextType: (type) => type === "text/plain" },
  File: { getContentsAsync: async (path) => IOUtils.readUTF8(path) },
  DB: {
    columnQueryAsync: async () => [3, 5],
    valueQueryAsync: async () => null,
  },
  Search: class {
    conditions = [];
    addCondition(...args) {
      this.conditions.push(args);
    }
    async search() {
      searches++;
      for (const [k, , v] of this.conditions) {
        if (k === "collection" && v !== "SAMPLE01") return [];
        if (k === "date" && v !== "2024") return [];
        if (k === "creator" && v !== "Author") return [];
      }
      const type = this.conditions.find(
        ([k, o]) => k === "itemType" && o === "is",
      )?.[2];
      if (
        this.conditions.some(([k]) => k === "note" || k === "fulltextContent")
      )
        return [];
      return [...items.values()]
        .filter((x) => !type || type === x.itemType)
        .map((x) => x.id);
    }
  },
};
async function search(fulltextMode, fulltextOperator, fulltext, extra = {}) {
  const r = await handleSearch(
    new URLSearchParams({ fulltextMode, fulltextOperator, fulltext, ...extra }),
  );
  return { status: r.status, ...JSON.parse(r.body) };
}
test("intersect full-text parents with native conditions before pagination", async () => {
  for (const mode of ["note", "attachment", "both"]) {
    const filters = {
      collection: "SAMPLE01",
      creator: "Author",
      year: "2024",
      itemType: "book",
      tags: "sample",
      limit: "1",
    };
    const run = (params) => search(mode, "contains", "un-42ab", params);
    const result = await run(filters);
    assert.deepEqual(
      result.results.map((r) => r.key),
      [p.key],
    );
    assert.equal(result.pagination.total, 1);
    assert.equal(result.pagination.hasMore, false);
    for (const [k, v] of Object.entries({
      collection: "OTHER001",
      creator: "Absent",
      year: "2021",
      itemType: "thesis",
      tags: "missing",
    })) {
      const miss = await run({ [k]: v });
      assert.equal(miss.pagination.total, 0, k);
    }
  }
});
for (const [mode, extra] of [
  ["note", 4],
  ["attachment", 5],
]) {
  test(
    mode + " distinguishes normalized equality, substring and regex",
    async () => {
      const exact = await search(mode, "exact", "  zm-run-42AB    & test ");
      assert.equal(exact.status, 200);
      assert.deepEqual(
        exact.results.map((x) => x.key),
        [p.key],
      );
      const contains = await search(mode, "contains", "un-42ab");
      assert.deepEqual(contains.results.map((x) => x.key).sort(), [
        p.key,
        items.get(extra).key,
      ]);
      const regex = await search(mode, "regex", "ZM-RUN-\\d+[A-Z]+");
      assert.deepEqual(regex.results.map((x) => x.key).sort(), [
        p.key,
        items.get(extra).key,
      ]);
      for (const row of regex.results)
        assert.match(row.fulltextMatch[mode + "s"][0].snippet, /ZM-RUN-42AB/);
    },
  );
}
test("both groups matches by parent, excludes markup and unindexed files", async () => {
  const result = await search("both", "regex", "^ZM-RUN-[0-9A-Z]{4}");
  assert.equal(result.results.length, 1);
  const match = result.results[0].fulltextMatch;
  assert.equal(match.attachments[0].attachmentID, 3);
  assert.equal(match.notes[0].noteID, 2);
  assert.equal((await search("note", "contains", "Hidden")).results.length, 0);
});
test("reject invalid, ambiguous and excessive regex before any search or I/O", async () => {
  const before = [searches, reads];
  for (const pattern of [
    "[",
    "(a+)+$",
    "a".repeat(257),
    "a{100000}",
    "a+a+$",
    "(a)\\1",
  ]) {
    const result = await search("both", "regex", pattern);
    assert.equal(result.status, 400);
    assert.match(result.error, /regex/i);
  }
  assert.deepEqual([searches, reads], before);
});
