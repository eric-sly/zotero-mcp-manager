import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/modules/apiHandlers.ts", import.meta.url)),
  ],
  platform: "node",
  bundle: true,
  write: false,
  format: "esm",
});
const { handleGetCollections, handleSearch } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const collections = Array.from({ length: 101 }, (_, i) => ({
  key: "C" + String(i).padStart(7, "0"),
  name: "Repeated",
  parentKey: i ? "C0000000" : false,
  libraryID: 1,
}));
const items = Array.from({ length: 2005 }, (_, i) => ({
  id: i + 1,
  key: "T" + String(i).padStart(7, "0"),
  itemType: "book",
  getCreators: () => [],
  getField: (k) => (k === "date" ? "2023-01-01" : "Repeated"),
  getAttachments: () => [],
}));
let reverse = false;
function shuffle(rows) {
  reverse = !reverse;
  return reverse ? [...rows].reverse() : rows;
}
globalThis.ztoolkit = { log() {} };
globalThis.Zotero = {
  debug() {},
  logError() {},
  Libraries: { userLibraryID: 1 },
  Collections: {
    getByLibrary: (_, all) =>
      all ? shuffle(collections) : collections.slice(0, 1),
    getByLibraryAndKey: () => collections[0],
  },
  Search: class {
    addCondition() {}
    async search() {
      return shuffle(items.map((x) => x.id));
    }
  },
  Items: { getAsync: async (ids) => ids.map((i) => items[i - 1]) },
};
test("flat collection pages cover 101 keys exactly once without changing top level defaults", async () => {
  const page = async (args) =>
    JSON.parse((await handleGetCollections(new URLSearchParams(args))).body);
  assert.equal((await page({})).length, 1);
  const opts = { allLevels: true, limit: 100 };
  const a = await page(opts),
    b = await page({ ...opts, offset: 100 });
  assert.deepEqual([a.length, b.length], [100, 1]);
  assert.deepEqual(
    [...a, ...b].map((v) => v.key),
    collections.map((v) => v.key),
  );
  assert.ok((await page({ allLevels: true, recursive: true })).error);
});
for (const sort of ["title", "year", "date", "creator"]) {
  test("stable page after 2000 equal " + sort + " values", async () => {
    const page = async (offset) =>
      JSON.parse(
        (
          await handleSearch(
            new URLSearchParams({ sort, direction: "asc", offset, limit: 5 }),
          )
        ).body,
      );
    const a = await page(1995),
      b = await page(2000);
    assert.equal(a.pagination?.total, 2005);
    assert.deepEqual(
      [...a.results, ...b.results].map((x) => x.key),
      items.slice(1995).map((x) => x.key),
    );
  });
}
