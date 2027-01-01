// In-memory mock tests for the read-only metadata audit. No Zotero profile,
// library database, network, or user data is accessed.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [join(root, "src/modules/auditMetadata.ts")], bundle: true,
  write: false, format: "esm", platform: "node",
});
const { auditMetadata } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

function item(key, type, fields = {}, creators = [{ creatorType: "author", name: "Test Group" }], opts = {}) {
  return {
    key, itemType: type, isRegularItem() { return true; },
    getField(name) { if (opts.throwFields?.includes(name)) throw new Error("secret native path"); return fields[name] ?? ""; },
    getCreators() { if (opts.throwCreators) throw new Error("secret creator data"); return creators; },
  };
}
function run(items, selected = new Set(items.map(x => x.key)), valid = ["title", "date", "abstractNote", "DOI", "extra"]) {
  const findings = [];
  const z = { ItemTypes: { getID: t => t === "journalArticle" ? 1 : t === "book" ? 2 : null },
    ItemFields: { getID: f => valid.includes(f) ? valid.indexOf(f) + 1 : null,
      isValidForType: (_f, type) => type === 1 || type === 2 } };
  auditMetadata(z, items, selected, (...args) => findings.push(args));
  return findings;
}

test("missing applicable fields and author; DOI optional for books", () => {
  const rows = [item("JOUR0001", "journalArticle", { title: "Paper", date: "2024", abstractNote: "", DOI: "" }, []),
    item("BOOK0001", "book", { title: "Book", date: "2020", abstractNote: "Text" }, [])];
  const out = run(rows);
  assert.deepEqual(out.find(x => x[0] === "JOUR0001" && x[1] === "metadata_missing")[2].fields, ["abstractNote", "DOI", "author"]);
  assert.deepEqual(out.find(x => x[0] === "BOOK0001" && x[1] === "metadata_missing")[2].fields, ["author"]);
});

test("unknown applicability and failed reads are unreadable, never missing", () => {
  const rows = [item("READ0001", "journalArticle", { title: "x" }, [], { throwFields: ["date"], throwCreators: true })];
  const out = run(rows, new Set(["READ0001"]), []);
  assert.equal(out.some(x => x[1] === "metadata_missing"), false);
  assert.deepEqual(out[0][2].fields, ["title", "date", "abstractNote", "DOI_applicability", "creators"]);
  assert.equal(JSON.stringify(out).includes("secret"), false);
});

test("institution author counts and only selected keys emit", () => {
  const rows = [item("SEL00001", "journalArticle", { title: "T", date: "2024", abstractNote: "A", DOI: "10.1234/a" }, [{ creatorType: "author", name: "Research Institute" }]),
    item("NOTSEL01", "journalArticle", { title: "", date: "", abstractNote: "", DOI: "" }, [])];
  const out = run(rows, new Set(["SEL00001"]));
  assert.equal(out.some(x => x[0] === "SEL00001" && x[1] === "metadata_missing"), false);
  assert.equal(out.some(x => x[0] === "NOTSEL01"), false);
});

test("DOI versus Extra and same DOI with different titles are conflicts", () => {
  const rows = [item("CONFL001", "journalArticle", { title: "Alpha", date: "2024", abstractNote: "A", DOI: "10.1234/a", extra: "DOI: 10.1234/b" }),
    item("CONFL002", "journalArticle", { title: "Different title", date: "2024", abstractNote: "B", DOI: "10.1234/a" })];
  const out = run(rows);
  assert.ok(out.some(x => x[0] === "CONFL001" && x[1] === "metadata_conflict_doi_extra"));
  assert.ok(out.some(x => x[0] === "CONFL001" && x[1] === "metadata_conflict_same_doi_title" && x[2].relatedKeys.includes("CONFL002")));
});

test("duplicate candidates require same DOI or exact normalized title plus year/author", () => {
  const rows = [item("DUPE0001", "journalArticle", { title: "A Distinctive Study", date: "2022", abstractNote: "A", DOI: "10.1234/shared" }),
    item("DUPE0002", "journalArticle", { title: "a distinctive study!", date: "2022", abstractNote: "B", DOI: "10.1234/shared" }),
    item("DUPE0003", "journalArticle", { title: "A Distinctive Study", date: "1999", abstractNote: "C", DOI: "10.1234/other" })];
  const out = run(rows);
  assert.ok(out.some(x => x[0] === "DUPE0001" && x[1] === "metadata_duplicate_doi_candidate"));
  assert.ok(out.some(x => x[0] === "DUPE0001" && x[1] === "metadata_duplicate_title_candidate" && x[2].relatedKeys.includes("DUPE0003")));
});

test("output evidence is bounded and contains no raw Extra payload", () => {
  const secret = "LOCAL_PATH_SENTINEL";
  const rows = [item("SAFE0001", "journalArticle", { title: "Alpha", date: "2024", abstractNote: "", DOI: "", extra: secret })];
  const out = run(rows);
  assert.equal(JSON.stringify(out).includes(secret), false);
  assert.equal(out.every(x => x[2] && typeof x[2] === "object"), true);
});
