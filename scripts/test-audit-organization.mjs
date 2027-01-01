// Synthetic organization audit tests. No Zotero profile, library, or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [join(root, "src/modules/auditOrganization.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { auditOrganization } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function item(id, key, options = {}) {
  return {
    id, key, libraryID: 1,
    kind: options.kind ?? "regular",
    parentID: options.parentID ?? null,
    parentKey: options.parentKey ?? null,
    collectionIDs: options.collectionIDs ?? [],
    tags: options.tags ?? [],
    isRegularItem() { return this.kind === "regular"; },
    isAttachment() { return this.kind === "attachment"; },
    isNote() { return this.kind === "note"; },
    isAnnotation() { return this.kind === "annotation"; },
    getCollections() { return [...this.collectionIDs]; },
    getTags() { return this.tags.map((tag) => ({ ...tag })); },
  };
}
function collection(id, key, name, parentKey = null) {
  return { id, key, libraryID: 1, name, parentKey };
}
function run(items, collections, selectedItems = items.map((x) => x.key), selectedCollections = collections.map((x) => x.key)) {
  const findings = [];
  const emit = (kind) => (key, code, evidence, suggestion) => findings.push({ kind, key, code, evidence, suggestion });
  auditOrganization({}, items, collections, new Set(selectedItems), new Set(selectedCollections), emit("item"), emit("collection"));
  return findings;
}

test("organization audit reports empty collections, same names on distinct parent paths, and duplicate memberships with keys", () => {
  const items = [item(1, "ITEM0001", { collectionIDs: [10, 20] })];
  const collections = [
    collection(10, "COLL0010", "Alpha", "PARENT01"),
    collection(20, "COLL0020", "alpha", "PARENT02"),
    collection(30, "COLL0030", "Empty"),
    collection(40, "PARENT01", "Group one"),
    collection(41, "PARENT02", "Group two"),
  ];
  const rows = run(items, collections);
  const membership = rows.find((x) => x.code === "duplicate_membership");
  assert.equal(membership.key, "ITEM0001");
  assert.deepEqual(membership.evidence.collectionKeys, ["COLL0010", "COLL0020"]);
  const empty = rows.find((x) => x.code === "empty_collection");
  assert.equal(empty.key, "COLL0030");
  const sameName = rows.filter((x) => x.code === "same_name_different_paths");
  assert.deepEqual(sameName.map((x) => x.key), ["COLL0010", "COLL0020"]);
  assert.ok(sameName.every((x) => x.evidence.peerKeys.includes(x.key)));
  assert.ok(sameName.every((x) => /matching names.*different parent paths/i.test(x.suggestion)));
  assert.ok(!JSON.stringify(rows).includes("Alpha"));
  assert.ok(sameName.every((x) => x.evidence.parentPaths.every((p) => p.collectionKeys.every((key) => /^[A-Z0-9]{8}$/.test(key)))));
});

test("organization audit summarizes manual, automatic, protected, and unknown tag types without treating tags as parse proof", () => {
  const row = item(1, "ITEM0001", { tags: [
    { tag: "manual" }, { tag: "auto", type: 1 },
    { tag: "#MinerU-Parse", type: 0 }, { tag: "#MinerU-Parsed", type: 1 },
    { tag: "unknown", type: 2 },
  ] });
  const finding = run([row], []).find((x) => x.code === "tag_summary");
  assert.equal(finding.key, "ITEM0001");
  assert.deepEqual(finding.evidence, { total: 5, manual: 2, automatic: 2, protected: 2, protectedParse: 1, protectedParsed: 1, unknownType: 1 });
  assert.match(finding.suggestion, /do not establish parsing success/);
});

test("organization audit identifies missing, mismatched, self, and invalid-kind item parent relationships", () => {
  const rows = [
    item(1, "CHILD001", { kind: "attachment", parentID: 99, parentKey: "MISSING1" }),
    item(2, "WRONG001", { kind: "attachment", parentID: 5, parentKey: "PARENT01" }),
    item(3, "SELF0001", { kind: "regular", parentID: 3, parentKey: "SELF0001" }),
    item(4, "PARENT01", { kind: "attachment" }),
    item(5, "OTHER001", { kind: "regular" }),
    item(6, "BADKIND1", { kind: "regular", parentID: 4 }),
  ];
  const findings = run(rows, []);
  assert.equal(findings.find((x) => x.key === "CHILD001" && x.code === "missing_parent")?.key, "CHILD001");
  assert.equal(findings.find((x) => x.key === "WRONG001" && x.code === "parent_reference_mismatch")?.key, "WRONG001");
  const invalid = findings.find((x) => x.key === "SELF0001" && x.code === "invalid_parent_relationship");
  assert.equal(invalid?.evidence.selfParent, true);
  assert.equal(findings.find((x) => x.key === "BADKIND1" && x.code === "invalid_parent_relationship")?.evidence.parentKind, "attachment");
});

test("organization audit reports missing collection parents and parent cycles; selection limits findings", () => {
  const collections = [
    collection(1, "CYCLE001", "Cycle", "CYCLE002"),
    collection(2, "CYCLE002", "Other", "CYCLE001"),
    collection(3, "BROKEN01", "Broken", "MISSING1"),
  ];
  const rows = run([], collections, [], ["CYCLE001", "BROKEN01"]);
  assert.ok(rows.some((x) => x.key === "CYCLE001" && x.code === "collection_parent_cycle"));
  assert.ok(rows.some((x) => x.key === "BROKEN01" && x.code === "missing_collection_parent" && x.evidence.parentKey === "MISSING1"));
  assert.equal(rows.filter((x) => x.key === "BROKEN01" && x.code === "missing_collection_parent").length, 1);
  assert.ok(!rows.some((x) => x.key === "CYCLE002"));
});

test("organization audit does not mutate input objects", () => {
  const items = [item(1, "ITEM0001", { collectionIDs: [10], tags: [{ tag: "x", type: 0 }] })];
  const collections = [collection(10, "COLL0010", "Named")];
  const before = JSON.stringify({ items, collections });
  run(items, collections);
  assert.equal(JSON.stringify({ items, collections }), before);
});
