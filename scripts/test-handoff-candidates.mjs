import test from "node:test";
import assert from "node:assert/strict";
import { loadServer, makeFs, makeItem, makeRpc, setupResearchEnv } from "./research-fixture.mjs";

const server = await loadServer();

function fixture() {
  const a = makeItem({ id: 1, key: "ITEM0001", kind: "regular", fields: { title: "Alpha Paper", date: "2020-03-01", DOI: "10.1000/ALPHA" }, creators: [{ lastName: "张三" }, { lastName: "Doe", firstName: "Jane" }], tags: ["#MinerU-Parsed", "主题"] });
  const pdfA = makeItem({ id: 2, key: "PDFA0001", kind: "attachment", parentID: 1, parentKey: "ITEM0001", filename: "a.pdf", contentType: "application/pdf", isPdf: true, tags: ["#MinerU-Parse"] });
  const noteA = makeItem({ id: 3, key: "NOTEA001", kind: "note", parentID: 1, parentKey: "ITEM0001", note: "<p>用户笔记原文 protected</p>" });
  const mdA = makeItem({ id: 4, key: "MDA00001", kind: "attachment", parentID: 1, parentKey: "ITEM0001", filename: "full.md", contentType: "text/markdown", tags: ["#MinerU-Parse"] });
  const b = makeItem({ id: 5, key: "ITEM0002", kind: "regular", fields: { title: "Beta Paper", date: "2021", DOI: "10.1000/beta" } });
  const c = makeItem({ id: 6, key: "ITEM0003", kind: "regular", fields: { title: "Alpha Paper!", date: "2020" } }); // duplicate by normalized title+year
  const d = makeItem({ id: 7, key: "ITEM0004", kind: "regular", fields: { title: "Duplicate DOI Paper", date: "2019", DOI: "10.1000/alpha" } }); // duplicate by DOI
  const trashed = makeItem({ id: 8, key: "TRASHED1", kind: "regular", fields: { title: "Trashed Paper" }, deleted: true });
  const note = makeItem({ id: 9, key: "NOTEONLY", kind: "note", parentID: 5, note: "<p>note</p>" });
  const items = [a, pdfA, noteA, mdA, b, c, d, trashed, note];
  return { items, env: setupResearchEnv({ items, fs: makeFs(), prefs: new Map() }) };
}

test("handoff_candidates returns minimal structured candidates, reasons, unavailable items and dedupe", async () => {
  const { env } = fixture();
  const { call } = makeRpc(server);
  const res = await call("handoff_candidates", {
    libraryID: 1,
    itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003", "ITEM0004", "NOPE0001", "TRASHED1", "NOTEA001", "ITEM0001", "PDFA0001"],
  });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  const d = res.data;
  assert.equal(d.readOnly, true);
  assert.equal(d.executed, false);
  assert.equal(d.networkUsed, false);
  assert.equal(d.externalCalls, 0);
  assert.equal(d.billingTasks, 0);
  assert.equal(d.ai4paperRequired, false);
  assert.equal(d.action, "candidates");
  assert.equal(d.requestedCount, 8);
  assert.equal(d.candidateCount, 2);
  assert.deepEqual(d.candidates.map((c) => c.itemKey), ["ITEM0001", "ITEM0002"]);
  const first = d.candidates[0];
  assert.equal(first.itemKey, "ITEM0001");
  assert.equal(first.itemType, "journalArticle");
  assert.equal(first.title, "Alpha Paper");
  assert.equal(first.firstCreator, "张三");
  assert.equal(first.year, "2020");
  assert.equal(first.doi, "10.1000/alpha");
  assert.equal(first.source.libraryID, 1);
  assert.equal(first.source.itemKey, "ITEM0001");
  assert.ok(first.reasonCodes.includes("explicit_key_request"));
  assert.ok(first.reasonCodes.includes("has_pdf_attachment"));
  assert.ok(first.reasonCodes.includes("has_markdown_attachment"));
  assert.ok(first.reasonCodes.includes("has_notes"));
  assert.ok(first.reasonCodes.includes("has_tags"));
  assert.equal(first.available, true);
  // Minimal handoff fields only: no full text, note content, or raw item arrays leak.
  assert.ok(!JSON.stringify(d.candidates).includes("protected"));
  assert.ok(!JSON.stringify(d).includes("<p>"));
  assert.deepEqual(Object.keys(d.candidates[1]).sort(), ["available", "firstCreator", "itemKey", "itemType", "reasonCodes", "source", "title", "year", "doi"].sort());
  // Dedupe by DOI and title+year.
  assert.deepEqual(d.deduplicated.map((x) => [x.itemKey, x.duplicateOf, x.reason]), [
    ["ITEM0003", "ITEM0001", "duplicate_candidate"],
    ["ITEM0004", "ITEM0001", "duplicate_candidate"],
  ]);
  const unavailable = Object.fromEntries(d.unavailable.map((x) => [x.itemKey, x.reason]));
  assert.equal(unavailable.NOPE0001, "not_found");
  assert.equal(unavailable.TRASHED1, "in_trash");
  assert.equal(unavailable.NOTEA001, "not_regular_item");
  assert.equal(unavailable.PDFA0001, "not_regular_item");
  assert.equal(env.fs.hooks.log.length, 0);
});

test("handoff_candidates respects maxCandidates and reports truncation", async () => {
  fixture();
  const { call } = makeRpc(server);
  const res = await call("handoff_candidates", { libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], maxCandidates: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.data.candidateCount, 1);
  assert.equal(res.data.candidates[0].itemKey, "ITEM0001");
  assert.equal(res.data.truncatedCount, 1);
  const protect = await call("handoff_candidates", { action: "protect", libraryID: 1 });
  assert.equal(protect.ok, true);
  assert.equal(protect.data.action, "protect");
  assert.equal(protect.data.candidates, undefined);
  assert.ok(protect.data.protected.itemCount >= 4);
});

test("handoff_candidates protected snapshot covers notes, attachments and status tags and does not mutate them", async () => {
  const { items, env } = fixture();
  const { call } = makeRpc(server);
  const before = await call("handoff_candidates", { action: "protect", libraryID: 1 });
  assert.equal(before.ok, true);
  const p = before.data.protected;
  assert.equal(p.mode, "read_only_snapshot");
  assert.deepEqual(p.statusTagNames, ["#MinerU-Parse", "#MinerU-Parsed"]);
  const alpha = p.items.find((row) => row.itemKey === "ITEM0001");
  assert.equal(alpha.notes, 1);
  assert.equal(alpha.attachments, 2);
  assert.equal(alpha.statusTags, 3);
  assert.ok(p.notes >= 2);
  assert.ok(p.attachments >= 2);
  assert.ok(p.statusTags >= 3);
  assert.match(p.digest, /^[0-9a-f]{32}$/);
  // Run handoff candidates; the protected snapshot for the same keys must be identical afterwards.
  const scope = await call("handoff_candidates", { action: "protect", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  const handoff = await call("handoff_candidates", { libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  assert.equal(handoff.data.protected.digest, scope.data.protected.digest);
  const after = await call("handoff_candidates", { action: "protect", libraryID: 1 });
  assert.equal(after.data.protected.digest, p.digest);
  assert.deepEqual(after.data.protected.items, p.items);
  assert.equal(handoff.data.notesModified, 0);
  assert.equal(handoff.data.attachmentsModified, 0);
  assert.equal(handoff.data.tagsModified, 0);
  // Existing objects untouched.
  const noteItem = items.find((i) => i.key === "NOTEA001");
  assert.equal(noteItem.getNote(), "<p>用户笔记原文 protected</p>");
  assert.deepEqual(noteItem.getTags(), []);
  // Snapshot digest changes when protected content changes (proves it is sensitive).
  noteItem.getNote = () => "<p>changed</p>";
  const changed = await call("handoff_candidates", { action: "protect", libraryID: 1 });
  assert.notEqual(changed.data.protected.digest, p.digest);
  assert.equal(env.fs.hooks.log.length, 0);
});

test("handoff_candidates validates parameters and unknown fields without side effects", async () => {
  fixture();
  const { call } = makeRpc(server);
  for (const args of [
    { libraryID: 1 }, { action: "candidates" }, { action: "other", itemKeys: ["ITEM0001"] },
    { itemKeys: [] }, { itemKeys: ["bad"] }, { itemKeys: ["ITEM0001"], maxCandidates: 0 },
    { itemKeys: ["ITEM0001"], maxCandidates: 101 }, { itemKeys: ["ITEM0001"], network: true },
    { itemKeys: ["ITEM0001"], ai4paper: "https://example.invalid" },
  ]) {
    const res = await call("handoff_candidates", args);
    assert.equal(res.ok, false, JSON.stringify(args));
    assert.equal(res.rpc.data.code, "invalid_request");
  }
  const conflict = await call("handoff_candidates", { libraryID: 1, libraryRef: "group/9", itemKeys: ["ITEM0001"] });
  assert.equal(conflict.rpc.data.code, "conflicting_library");
  const unknown = await call("handoff_candidates", { libraryID: 99, itemKeys: ["ITEM0001"] });
  assert.equal(unknown.rpc.data.code, "unknown_library");
});
