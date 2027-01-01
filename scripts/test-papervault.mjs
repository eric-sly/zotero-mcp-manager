import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fsNode from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { loadServer, makeAnnotation, makeFs, makeItem, makeRpc, setupResearchEnv } from "./research-fixture.mjs";

const server = await loadServer();
const VAULTS_KEY = "extensions.zotero.zotero-mcp-manager.paperVault.vaults.v1";
const STATE_KEY = "extensions.zotero.zotero-mcp-manager.paperVault.state.v1";
const WRITE_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";

const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `第${i + 1}段：αβγ 漢字 🙂 line-${i} 「` + "``code``" + `」 "quote"`).join("\n") + "\n" + "x".repeat(900);
assert.ok(LONG_TEXT.length > 1076);
const TITLE = "研究：测试 / A*B? <第一> \"引号\" | 管道";
const TITLE2 = "同名文献：测试 / A*B? <第一> \"引号\" | 管道";

function buildFixture(options = {}) {
  const ann1 = makeAnnotation({ key: "ANN00001", id: 1001, type: "highlight", text: LONG_TEXT, comment: "独立评论一\n第二行 🙂", color: "#ffd400", pageLabel: "2", sortIndex: "00001|000100|100|00001", tags: ["重要", "方法"] });
  const ann2 = makeAnnotation({ key: "ANN00002", id: 1002, type: "highlight", text: "仅红色高亮原文", comment: "", color: "#ff6666", pageLabel: "3", sortIndex: "00002|000010|10|00001" });
  const ann3 = makeAnnotation({ key: "ANN00003", id: 1003, type: "highlight", text: "重复原文", comment: "评论三", color: "#ffd400", pageLabel: "4", sortIndex: "00003|000010|10|00001", tags: ["重复"] });
  const ann4 = makeAnnotation({ key: "ANN00004", id: 1004, type: "note", text: "便签不是高亮", comment: "便签评论", color: "#ffd400", pageLabel: "5", sortIndex: "00004|000010|10|00001" });
  const ann5 = makeAnnotation({ key: "ANN00005", id: 1006, type: "highlight", text: "重复原文", comment: "重复原文的评论", color: "#ffd400", pageLabel: "6", sortIndex: "00005|000010|10|00001" });
  const item1 = makeItem({ id: 1, key: "ITEM0001", kind: "regular", itemType: "journalArticle", fields: { title: options.title ?? TITLE, date: "2024-05-01", publicationTitle: "合成期刊", DOI: "10.5555/synth.1", url: "https://example.invalid/paper" }, creators: [{ firstName: "三", lastName: "张" }, { lastName: "Smith", firstName: "Ada" }], tags: ["文献标签"] });
  const pdf1 = makeItem({ id: 2, key: "PDFATT01", kind: "attachment", parentID: 1, parentKey: "ITEM0001", filename: "paper.pdf", contentType: "application/pdf", isPdf: true, annotations: options.annotations ?? [ann4, ann5, ann3, ann2, ann1] });
  const item2 = makeItem({ id: 3, key: "ITEM0002", kind: "regular", itemType: "journalArticle", fields: { title: TITLE2, date: "2023", publicationTitle: "合成期刊" } });
  const pdf2 = makeItem({ id: 4, key: "PDFATT02", kind: "attachment", parentID: 3, parentKey: "ITEM0002", filename: "paper2.pdf", contentType: "application/pdf", isPdf: true, annotations: [makeAnnotation({ key: "ANN00011", id: 1005, text: "第二篇高亮", comment: "第二篇评论", color: "#ffd400", pageLabel: "1", sortIndex: "00000|000010|10|00001" })] });
  const items = [item1, pdf1, item2, pdf2];
  const prefs = new Map();
  prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] }));
  if (options.writeEnabled !== false) prefs.set(WRITE_KEY, true);
  const fs = makeFs({ dirs: ["/", "/vault"], files: options.files ?? {}, autoEntityIds: Boolean(options.autoEntityIds ?? true) });
  const env = setupResearchEnv({ items, fs, prefs, win32: Boolean(options.win32) });
  return { env, fs, prefs, anns: { ann1, ann2, ann3, ann4 } };
}

function extractSection(doc, index) {
  const heading = `### 批注 ${index} `;
  const start = doc.indexOf(heading);
  assert.ok(start >= 0, "heading " + index);
  const next = doc.indexOf("\n### 批注 ", start + heading.length);
  return doc.slice(start, next < 0 ? doc.length : next);
}

function extractFenced(section, label) {
  const marker = `**${label}**\n\n`;
  const at = section.indexOf(marker);
  assert.ok(at >= 0, label);
  const rest = section.slice(at + marker.length);
  const firstNl = rest.indexOf("\n");
  const fenceLine = rest.slice(0, firstNl);
  assert.match(fenceLine, /^`{3,}text$/);
  const fence = fenceLine.slice(0, -4);
  const bodyStart = firstNl + 1;
  const end = rest.indexOf("\n" + fence + "\n", bodyStart);
  assert.ok(end >= 0, "fence end");
  return rest.slice(bodyStart, end);
}

test("papervault read tool is appended and write tool stays hidden and rejected while writes are disabled", async () => {
  let created = 0;
  const { fs } = buildFixture({ writeEnabled: false });
  fs.dirs.delete("/vault");
  const { call, list } = makeRpc(server);
  const tools = await list();
  assert.equal(tools.length, 30);
  assert.ok(tools.some((t) => t.name === "papervault"));
  assert.ok(!tools.some((t) => t.name === "papervault_export"));
  const res = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: "0".repeat(32) });
  assert.equal(res.ok, false);
  assert.match(res.rpc.message, /Write operations are currently disabled/);
  assert.equal(fs.existsSync("/vault"), false);
  assert.equal(fs.hooks.log.length, 0);
  created++;
  // Preview and vaults are readable without creating anything.
  const vaults = await call("papervault", { action: "vaults" });
  assert.equal(vaults.ok, true);
  assert.equal(vaults.data.vaults[0].name, "testvault");
  assert.ok(!JSON.stringify(vaults.data).includes("/vault"));
  const preview = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"] });
  assert.equal(preview.ok, true);
  assert.equal(preview.data.readOnly, true);
  assert.equal(preview.data.executed, false);
  assert.equal(preview.data.previewDigest.length, 32);
  assert.equal(fs.existsSync("/vault"), false);
  assert.equal(fs.hooks.log.length, 0);
  assert.equal(created, 1);
});

test("papervault validates vault configuration, paths, scope and unknown fields", async () => {
  const { prefs } = buildFixture();
  const { call } = makeRpc(server);
  // Path parameter is rejected; only configured names are accepted.
  for (const args of [
    { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], path: "/etc" },
    { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], root: "C:/Windows" },
    { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["pink"] },
    { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], annotationTypes: ["bogus"] },
    { action: "preview", vault: "testvault", libraryID: 1, itemKeys: [] },
    { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], offset: 0 },
    { action: "status" },
    { action: "results", jobId: "zz" },
  ]) {
    const res = await call("papervault", args);
    assert.equal(res.ok, false, JSON.stringify(args));
    assert.equal(res.rpc.data.code, "invalid_request");
  }
  const notFound = await call("papervault", { action: "preview", vault: "nosuchvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(notFound.rpc.data.code, "vault_not_found");
  const mixed = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, libraryRef: "group/9", itemKeys: ["ITEM0001"] });
  assert.equal(mixed.rpc.data.code, "conflicting_library");
  prefs.delete(VAULTS_KEY);
  const unconfigured = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(unconfigured.rpc.data.code, "vault_not_configured");
  for (const root of ["relative/vault", "//server/share", "C:/ok/../escape", "/vault/../escape", "C:/vault/ trailing."]) {
    prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root }] }));
    const bad = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
    assert.equal(bad.rpc.data.code, "vault_config_invalid", root);
  }
  prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "bad name", root: "/vault" }] }));
  assert.equal((await call("papervault", { action: "vaults" })).rpc.data.code, "vault_config_invalid");
  prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/missing-parent/vault" }] }));
  const invalidRoot = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(invalidRoot.rpc.data.code, "vault_root_invalid");
});

test("papervault rejects symlinked vault roots and never leaks roots or titles in errors", async () => {
  const { env } = buildFixture();
  env.fs.symlinks.add("/vault");
  const { call } = makeRpc(server);
  const res = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(res.ok, false);
  assert.equal(res.rpc.data.code, "vault_root_invalid");
  assert.ok(!JSON.stringify(res).includes("/vault"));
  env.fs.symlinks.delete("/vault");
  const res2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(res2.ok, true);
});

test("E04: yellow highlight export preserves full original, comments, links, color tags and Unicode; repeat export is a no-op", async () => {
  const { fs, env, anns } = buildFixture();
  const { call } = makeRpc(server);
  const preview = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"] });
  assert.equal(preview.ok, true);
  const p = preview.data;
  assert.equal(p.fileCount, 1);
  assert.equal(p.counts.create, 1);
  assert.equal(p.files[0].annotationCount, 3);
  assert.equal(p.files[0].action, "create");
  assert.equal(fs.hooks.log.length, 0);
  const executed = await call("papervault_export", {
    action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"],
    expectedDigest: p.previewDigest, idempotencyKey: "e04-export-run-0001",
  });
  assert.equal(executed.ok, true, JSON.stringify(executed.rpc));
  const e = executed.data;
  assert.equal(e.executed, true);
  assert.equal(e.changed, true);
  assert.equal(e.counts.verified, 1);
  assert.equal(e.total, 1);
  assert.equal(e.counts.verified + e.counts.skipped + e.counts.conflict + e.counts.failed + e.counts.pending, e.total);
  const rel = e.files[0].relativePath;
  assert.match(rel, /^ZoteroManager\/ITEM0001 - .+\.md$/);
  assert.equal(e.files[0].status, "verified");
  assert.equal(e.files[0].readbackVerified, true);
  assert.ok(!fs.listFiles().some((f) => f.endsWith(".tmp")));
  const doc = fs.text("/vault/" + rel.replaceAll("/", "/"));
  assert.ok(doc, "exported file exists");
  // Links and metadata.
  assert.ok(doc.includes("zotero://select/library/items/ITEM0001"));
  assert.ok(doc.includes("zotero://open-pdf/library/items/PDFATT01?page=2&annotation=ANN00001"));
  assert.ok(doc.includes("zotero://open-pdf/library/items/PDFATT01?page=4&annotation=ANN00003"));
  assert.ok(doc.includes("zotero://open-pdf/library/items/PDFATT01?page=6&annotation=ANN00005"));
  assert.ok(doc.includes("DOI：10.5555/synth.1"));
  assert.ok(doc.includes("张, 三") || doc.includes("三 张"));
  assert.ok(doc.includes("文献链接"));
  assert.ok(doc.includes("## 文献信息"));
  // Only yellow highlights: red ANN00002 and note ANN00004 excluded.
  assert.ok(!doc.includes("ANN00002"));
  assert.ok(!doc.includes("ANN00004"));
  assert.ok(!doc.includes("仅红色高亮原文"), "red-only text absent");
  assert.ok(!doc.includes("便签不是高亮"), "note annotation absent");
  assert.equal(doc.split("### 批注 ").length - 1, 3);
  const s1 = extractSection(doc, 1);
  const s2 = extractSection(doc, 2);
  const s3 = extractSection(doc, 3);
  assert.equal(extractFenced(s1, "原文"), anns.ann1.annotationText);
  assert.equal(extractFenced(s1, "评论"), anns.ann1.annotationComment);
  assert.equal(extractFenced(s2, "原文"), "重复原文");
  assert.equal(extractFenced(s2, "评论"), "评论三");
  assert.equal(extractFenced(s3, "原文"), "重复原文");
  assert.equal(extractFenced(s3, "评论"), "重复原文的评论");
  assert.ok(s1.includes("颜色：yellow（#ffd400）"));
  assert.ok(s1.includes("页码：2"));
  assert.ok(s1.includes("标签：方法、重要"));
  assert.ok(s1.includes("批注 Key：`ANN00001`"));
  assert.ok(s2.includes("第 4 页"));
  assert.ok(s3.includes("第 6 页"));
  assert.ok(s1.indexOf("ANN00001") < doc.indexOf("ANN00003") && doc.indexOf("ANN00003") < doc.indexOf("ANN00005"));
  assert.ok(extractFenced(s1, "原文").length > 1076);
  // Original is not replaced by a summary.
  assert.ok(!doc.includes("摘要"));
  // Repeat export with same idempotency key returns existing job and writes nothing new.
  const logBefore = fs.hooks.log.length;
  const replay = await call("papervault_export", {
    action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"],
    expectedDigest: p.previewDigest, idempotencyKey: "e04-export-run-0001",
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(replay.data.alreadyReplay === true || replay.data.idempotentReplay === true, true);
  assert.equal(fs.hooks.log.length, logBefore);
  // Fresh preview now yields no_change and identical content; no duplicate annotations appended.
  const preview2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"] });
  assert.equal(preview2.data.counts.no_change, 1);
  assert.notEqual(preview2.data.previewDigest, p.previewDigest);
  const exec2 = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], expectedDigest: preview2.data.previewDigest });
  assert.equal(exec2.ok, true);
  assert.equal(exec2.data.counts.skipped, 1);
  assert.equal(exec2.data.counts.verified, 0);
  for (let i = 0; i < 2; i++) {
    const again = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"] });
    assert.equal(again.data.previewDigest, preview2.data.previewDigest);
  }
  const doc2 = fs.text("/vault/" + rel);
  assert.equal(doc2, doc);
  assert.equal(doc2.split("### 批注 ").length - 1, 3);
  // Old digest is rejected after state changed.
  const stale = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], expectedDigest: p.previewDigest });
  assert.equal(stale.ok, false);
  assert.equal(stale.rpc.data.code, "preview_stale");
  assert.equal(stale.rpc.data.retryable, true);
  assert.match(stale.rpc.data.currentDigest, /^[0-9a-f]{32}$/);
  // Job status and results readback.
  const status = await call("papervault", { action: "status", jobId: e.jobId });
  assert.equal(status.data.job.state, "completed");
  assert.equal(status.data.job.total, 1);
  const results = await call("papervault", { action: "results", jobId: e.jobId });
  assert.equal(results.data.files[0].status, "verified");
  const jobs = await call("papervault", { action: "jobs" });
  assert.ok(jobs.data.jobCount >= 2);
  void env;
});

test("papervault handles same-name items, illegal filename characters, Unicode and duplicate originals", async () => {
  const { fs } = buildFixture();
  const { call } = makeRpc(server);
  const preview = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  assert.equal(preview.ok, true);
  assert.equal(preview.data.counts.create, 2);
  const paths = preview.data.files.map((f) => f.relativePath);
  assert.notEqual(paths[0], paths[1]);
  assert.ok(paths.every((p) => /^ZoteroManager\/ITEM000[12] - .+\.md$/.test(p)));
  assert.ok(paths.every((p) => !/[\\:*?"<>|]/.test(p.split(" - ")[1].slice(0, -3))));
  assert.ok(paths[0].includes("研究：测试"));
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: preview.data.previewDigest });
  assert.equal(ex.ok, true, JSON.stringify(ex.rpc));
  assert.equal(ex.data.counts.verified, 2);
  const doc1 = fs.text("/vault/" + ex.data.files.find((f) => f.itemKey === "ITEM0001").relativePath);
  const doc2 = fs.text("/vault/" + ex.data.files.find((f) => f.itemKey === "ITEM0002").relativePath);
  assert.ok(doc1.includes("ANN00001") && doc1.includes("ANN00002") && doc1.includes("ANN00003") && doc1.includes("ANN00005"));
  assert.ok(doc2.includes("ANN00011") && !doc2.includes("ANN00001"));
  // Duplicate original text appears twice with distinct keys.
  assert.equal(doc1.split("```text\n重复原文\n```").length - 1, 2);
});

test("papervault preserves human edits and unknown files as conflicts with intact bytes", async () => {
  const { fs } = buildFixture();
  const { call } = makeRpc(server);
  const target = "ZoteroManager/ITEM0002 - 同名文献 测试 A B 第一 引号 管道.md";
  // Unknown existing file at a planned path.
  const pv0 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  const planned2 = pv0.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  fs.files.set("/vault/" + planned2, new TextEncoder().encode("用户自己的文件内容\n"));
  const pv = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  assert.equal(pv.data.counts.conflict, 1);
  assert.equal(pv.data.counts.create, 1);
  const c2 = pv.data.files.find((f) => f.itemKey === "ITEM0002");
  assert.equal(c2.action, "conflict");
  assert.equal(c2.conflictType, "unknown_file");
  const unknownBytes = fs.snapshot().find(([p]) => p === "/vault/" + planned2)[1];
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: pv.data.previewDigest });
  assert.equal(ex.data.counts.verified, 1);
  assert.equal(ex.data.counts.conflict, 1);
  assert.equal(fs.snapshot().find(([p]) => p === "/vault/" + planned2)[1], unknownBytes);
  // Now export ITEM0001, manually edit it, then re-export.
  const rel1 = ex.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const original = fs.text("/vault/" + rel1);
  fs.files.set("/vault/" + rel1, new TextEncoder().encode(original + "\n用户手工追加的一行\n"));
  const editedBytes = fs.snapshot().find(([p]) => p === "/vault/" + rel1)[1];
  const pv2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(pv2.data.counts.conflict, 1);
  const conf = pv2.data.files[0];
  assert.equal(conf.conflictType, "human_modified");
  assert.equal(pv2.data.conflicts[0].type, "human_modified");
  assert.equal(conf.conflict.diff.comparable, true);
  assert.ok(conf.conflict.diff.firstDifferentLine > 0);
  const ex2 = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv2.data.previewDigest });
  assert.equal(ex2.data.counts.conflict, 1);
  assert.equal(ex2.data.counts.verified, 0);
  assert.equal(fs.snapshot().find(([p]) => p === "/vault/" + rel1)[1], editedBytes);
  void target;
});

test("papervault updates exported files when sources change, but not when both sides changed", async () => {
  const { fs, anns } = buildFixture({ win32: true });
  const { call } = makeRpc(server);
  const pv = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv.data.previewDigest });
  const rel = ex.data.files[0].relativePath;
  const firstDoc = fs.text("/vault/" + rel);
  // Source changes: add a new yellow annotation and edit a comment.
  anns.ann1.annotationComment = "修改后的评论 ✨";
  anns.ann3.annotationText = "新增的原文行\n第二行";
  const pv2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(pv2.data.counts.update, 1);
  const ex2 = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv2.data.previewDigest });
  assert.equal(ex2.data.counts.verified, 1);
  const secondDoc = fs.text("/vault/" + rel);
  assert.notEqual(secondDoc, firstDoc);
  assert.ok(secondDoc.includes("修改后的评论 ✨"));
  assert.ok(secondDoc.includes("新增的原文行\n第二行"));
  assert.equal(secondDoc.split("### 批注 ").length - 1, 4);
  // Both sides modified: source changes again and user edits the file.
  anns.ann1.annotationComment = "再次修改";
  fs.files.set("/vault/" + rel, new TextEncoder().encode(secondDoc + "\n手工修改\n"));
  const edited = fs.snapshot().find(([p]) => p === "/vault/" + rel)[1];
  const pv3 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(pv3.data.counts.conflict, 1);
  assert.equal(pv3.data.files[0].conflictType, "human_modified");
  const ex3 = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv3.data.previewDigest });
  assert.equal(ex3.data.counts.conflict, 1);
  assert.equal(fs.snapshot().find(([p]) => p === "/vault/" + rel)[1], edited);
});

test("papervault covers idempotency, write failure and response loss recovery", async () => {
  const { fs } = buildFixture();
  const { call } = makeRpc(server);
  const pv = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  // Response lost after first rename: readback marks the file verified.
  fs.hooks.throwAfterMove = true;
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: pv.data.previewDigest, idempotencyKey: "recover-key-0001" });
  fs.hooks.throwAfterMove = false;
  assert.equal(ex.ok, true);
  assert.equal(ex.data.counts.verified, 2);
  assert.equal(ex.data.files.every((f) => f.status === "verified" && f.readbackVerified === true), true);
  assert.ok(!fs.listFiles().some((f) => f.endsWith(".tmp")));
  // Idempotent replay with the same key and digest.
  const replay = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: pv.data.previewDigest, idempotencyKey: "recover-key-0001" });
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(replay.data.executed, false);
  assert.equal(replay.data.changed, false);
  assert.equal(replay.data.jobId, ex.data.jobId);
  // Changing only the idempotency key with a stale digest is rejected.
  const stale = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: pv.data.previewDigest, idempotencyKey: "another-key-0002" });
  assert.equal(stale.ok, false);
  assert.equal(stale.rpc.data.code, "preview_stale");
  // Same key with a different digest conflicts.
  const pv2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  const conflict = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: pv2.data.previewDigest, idempotencyKey: "recover-key-0001" });
  assert.equal(conflict.rpc.data.code, "idempotency_conflict");
  void pv2;
});

test("papervault resumes interrupted jobs by read-back without duplicate writes, and fails closed on corrupt store", async () => {
  const { fs, prefs } = buildFixture();
  const { call } = makeRpc(server);
  const pv = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], expectedDigest: pv.data.previewDigest });
  assert.equal(ex.data.counts.verified, 2);
  // Simulate a crash mid-job: second target pending, its file removed, job interrupted.
  const state = JSON.parse(prefs.get(STATE_KEY));
  const job = state.jobs.find((j) => j.jobId === ex.data.jobId);
  const [first, second] = job.files;
  second.status = "pending";
  second.written = false;
  job.state = "interrupted";
  const secondPath = "/vault/" + second.relativePath;
  fs.files.delete(secondPath);
  // Manifest still knows about first; second manifest entry removed to simulate not-yet-recorded target.
  const vaultFiles = state.vaults.testvault.files;
  delete vaultFiles["item:" + second.itemKey];
  prefs.set(STATE_KEY, JSON.stringify(state));
  const before = fs.snapshot();
  // Resume reconciles: first already verified stays, second is written once and read back.
  const resumed = await call("papervault_export", { action: "resume", jobId: ex.data.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.job.state, "completed");
  assert.equal(resumed.data.counts.verified, 2);
  assert.equal(resumed.data.counts.skipped, 0);
  assert.ok(fs.existsSync(secondPath));
  assert.notDeepEqual(fs.snapshot(), before);
  // Only the pending target was written during resume; the already verified one was not rewritten.
  assert.equal(fs.hooks.log.filter((row) => row.op === "write").length, 3);
  assert.ok(!fs.listFiles().some((f) => f.endsWith(".tmp")));
  const again = await call("papervault_export", { action: "resume", jobId: ex.data.jobId });
  assert.equal(again.data.alreadyExists, true);
  assert.equal(again.data.executed, false);
  // Corrupt store fails closed.
  prefs.set(STATE_KEY, "{not json");
  const pv2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(pv2.rpc.data.code, "store_corrupt");
  const snap = fs.snapshot();
  const ex2 = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: "f".repeat(32) });
  assert.equal(ex2.rpc.data.code, "store_corrupt");
  assert.deepEqual(fs.snapshot(), snap);
  void first;
});

test("papervault write failure is reported honestly and temporary files are cleaned", async () => {
  const { fs, anns } = buildFixture({ win32: true });
  const { call } = makeRpc(server);
  const pv = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv.data.previewDigest });
  assert.equal(ex.data.counts.verified, 1);
  anns.ann1.annotationComment = "触发更新";
  const pv2 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(pv2.data.counts.update, 1);
  fs.hooks.failWriteTimes = 1;
  const failed = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv2.data.previewDigest });
  assert.equal(failed.ok, true);
  assert.equal(failed.data.job.state, "completed_with_errors");
  assert.equal(failed.data.counts.failed, 1);
  assert.equal(failed.data.counts.verified, 0);
  assert.equal(failed.data.files[0].status, "failed");
  assert.equal(failed.data.files[0].readbackVerified, false);
  assert.ok(!fs.listFiles().some((f) => f.endsWith(".tmp")));
  // The original file keeps the previous verified export bytes.
  const rel = ex.data.files[0].relativePath;
  assert.ok(!fs.text("/vault/" + rel).includes("触发更新"));
  // Retrying via a fresh preview now succeeds.
  const pv3 = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(pv3.data.counts.update, 1);
  const ok = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], expectedDigest: pv3.data.previewDigest });
  assert.equal(ok.data.counts.verified, 1);
  assert.ok(fs.text("/vault/" + rel).includes("触发更新"));
});

test("papervault resume preserves color/type filters, cleans stale temp files, uses group URIs, and returns locatable conflict hunks", async () => {
  const { fs, prefs, anns } = buildFixture({ win32: true });
  const { call } = makeRpc(server);
  // 1. Interrupted yellow-only job: capture genuine Win32 activeTemp via failMove+failDispose, then resume cleanly without red leakage.
  const pv = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] });
  let capturedWrittenSnap = null;
  const origSet = prefs.set.bind(prefs);
  prefs.set = (k, v) => {
    if (k === STATE_KEY && !capturedWrittenSnap) {
      const parsed = JSON.parse(v);
      const j = parsed.jobs.at(-1);
      if (j?.activeTemp?.state === "written" && j.files?.[0]?.status === "pending") {
        capturedWrittenSnap = v;
      }
    }
    return origSet(k, v);
  };
  fs.hooks.failMoveTimes = 1;
  fs.hooks.failDispose = true;
  const ex = await call("papervault_export", { action: "execute", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"], expectedDigest: pv.data.previewDigest });
  prefs.set = origSet;
  fs.hooks.failDispose = false;
  assert.ok(capturedWrittenSnap);
  const state = JSON.parse(capturedWrittenSnap);
  const job = state.jobs.find((j) => j.jobId === ex.data.jobId);
  const firstRel = job.files[0].relativePath;
  const staleTmp = job.activeTemp.path;
  assert.equal(fs.existsSync(staleTmp), true, "failed dispose left owned Win32 activeTemp on disk");
  job.state = "interrupted";
  prefs.set(STATE_KEY, JSON.stringify(state));
  const resumed = await call("papervault_export", { action: "resume", jobId: ex.data.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(fs.existsSync(staleTmp), false, "verified owned activeTemp must be removed on resume");
  const doc1 = fs.text("/vault/" + firstRel);
  assert.ok(!doc1.includes("ANN00002"), "red annotation must stay excluded after resume");
  assert.ok(!doc1.includes("仅红色高亮原文"), "red text must stay excluded after resume");
  assert.ok(doc1.includes('color_filter: ["yellow"]'), "frontmatter color_filter must remain yellow after resume");

  // 2. Multi-hunk / both-sides / CRLF conflict diff must locate all conflicting hunks and sections.
  anns.ann1.annotationComment = "源评论更新";
  const crlfEdited = doc1.replace("独立评论一\n第二行 🙂", "独立评论一\n第二行 🙂").replaceAll("\n", "\r\n") + "\r\n用户末尾追加行\r\n";
  fs.files.set("/vault/" + firstRel, new TextEncoder().encode(crlfEdited));
  const pvConflict = await call("papervault", { action: "preview", vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"] });
  assert.equal(pvConflict.data.counts.conflict, 1);
  const diff = pvConflict.data.files[0].conflict.diff;
  assert.equal(diff.comparable, true);
  assert.equal(diff.lineEndingMismatch, true);
  assert.ok(Array.isArray(diff.hunks) && diff.hunks.length >= 2, "must report multiple hunks for both-sides edits");
  assert.ok(diff.affectedSections.includes("annotation:ANN00001"), "must identify affected annotation section");
  assert.ok(diff.affectedSections.includes("trailing"), "must identify trailing edit section");
  assert.ok(diff.hunks.some((h) => h.proposedLines.some((l) => l.includes("源评论更新"))));
  assert.ok(diff.hunks.some((h) => h.existingLines.some((l) => l.includes("用户末尾追加行"))));
  assert.ok(pvConflict.data.conflicts[0].diff && pvConflict.data.conflicts[0].diff.hunks.length >= 2, "conflicts[] must include diff");

  // 3. Group library items must emit zotero://select/groups/<groupID>/... and zotero://open-pdf/groups/<groupID>/...
  const gItem = makeItem({ id: 201, key: "GRPITEM1", libraryID: 2, kind: "regular", fields: { title: "Group Paper", date: "2025" } });
  const gPdf = makeItem({ id: 202, key: "GRPPDF01", libraryID: 2, kind: "attachment", parentID: 201, parentKey: "GRPITEM1", filename: "g.pdf", contentType: "application/pdf", isPdf: true, annotations: [makeAnnotation({ key: "GRPANN01", id: 2001, text: "group hl", comment: "c", color: "#ffd400", pageLabel: "1", sortIndex: "00000|000010|10|00001" })] });
  const gPrefs = new Map([[VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })], [WRITE_KEY, true]]);
  const gFs = makeFs({ dirs: ["/", "/vault"], autoEntityIds: true });
  const gEnv = setupResearchEnv({ items: [gItem, gPdf], fs: gFs, prefs: gPrefs });
  gEnv.Zotero.Groups = { getLibraryIDFromGroupID: (gid) => (gid === 9 ? 2 : false), getGroupIDFromLibraryID: (lid) => (lid === 2 ? 9 : false) };
  gEnv.Zotero.Libraries.get = (id) => (id === 2 ? { libraryID: 2, libraryType: "group", groupID: 9, name: "Group Library" } : { libraryID: 1, libraryType: "user", name: "User Library" });
  const pvGrp = await call("papervault", { action: "preview", vault: "testvault", libraryRef: "group/9", itemKeys: ["GRPITEM1"] });
  const exGrp = await call("papervault_export", { action: "execute", vault: "testvault", libraryRef: "group/9", itemKeys: ["GRPITEM1"], expectedDigest: pvGrp.data.previewDigest });
  assert.equal(exGrp.data.counts.verified, 1);
  const gDoc = gFs.text("/vault/" + exGrp.data.files[0].relativePath);
  assert.ok(gDoc.includes("zotero://select/groups/9/items/GRPITEM1"), "group item link must use groups/9/items");
  assert.ok(gDoc.includes("zotero://open-pdf/groups/9/items/GRPPDF01?page=1&annotation=GRPANN01"), "group annotation link must use groups/9/items");
});

const AdmZip = createRequire(import.meta.url)("adm-zip");

function loadHistoricalHandler(version) {
  const xpiUrl = new URL(`../../lab/packages/Manager-${version}.xpi`, import.meta.url);
  assert.ok(fsNode.existsSync(xpiUrl), `Historical XPI missing: ${xpiUrl}`);
  const code = new AdmZip(xpiUrl.pathname.replace(/^\/([A-Za-z]:)/, "$1")).readAsText("content/scripts/zotero-mcp-manager.js");
  const idx = code.lastIndexOf("  // src/index.ts");
  assert.ok(idx > 0);
  return vm.runInThisContext(
    "(function(setInterval){" +
      code.slice(0, idx) +
      " init_streamableMCPServer();globalThis.__server=StreamableMCPServer.prototype;})();return globalThis.__server;})(()=>0)",
  );
}

function buildUpgradeItems() {
  const item1 = makeItem({
    id: 1,
    key: "ITEM0001",
    kind: "regular",
    itemType: "journalArticle",
    fields: { title: "Cross-Version Paper One", date: "2024" },
  });
  const pdf1 = makeItem({
    id: 2,
    key: "PDFATT01",
    kind: "attachment",
    parentID: 1,
    parentKey: "ITEM0001",
    filename: "p1.pdf",
    contentType: "application/pdf",
    isPdf: true,
    annotations: [
      makeAnnotation({ key: "ANN00001", id: 1001, type: "highlight", text: "yellow original one", color: "#ffd400", pageLabel: "1", sortIndex: "00000|000010" }),
      makeAnnotation({ key: "ANN00002", id: 1002, type: "highlight", text: "red excluded highlight", color: "#ff6666", pageLabel: "2", sortIndex: "00001|000010" }),
      makeAnnotation({ key: "ANN00003", id: 1003, type: "note", text: "yellow note annotation", color: "#ffd400", pageLabel: "3", sortIndex: "00002|000010" }),
    ],
  });
  const item2 = makeItem({
    id: 3,
    key: "ITEM0002",
    kind: "regular",
    itemType: "journalArticle",
    fields: { title: "Cross-Version Paper Two", date: "2025" },
  });
  const pdf2 = makeItem({
    id: 4,
    key: "PDFATT02",
    kind: "attachment",
    parentID: 3,
    parentKey: "ITEM0002",
    filename: "p2.pdf",
    contentType: "application/pdf",
    isPdf: true,
    annotations: [
      makeAnnotation({ key: "ANN00011", id: 1011, type: "highlight", text: "yellow two", color: "#ffd400", pageLabel: "1", sortIndex: "00000|000010" }),
      makeAnnotation({ key: "ANN00012", id: 1012, type: "highlight", text: "red two", color: "#ff6666", pageLabel: "2", sortIndex: "00001|000010" }),
    ],
  });
  const item3 = makeItem({
    id: 5,
    key: "ITEM0003",
    kind: "regular",
    itemType: "journalArticle",
    fields: { title: "Cross-Version Paper Three", date: "2025" },
  });
  const pdf3 = makeItem({
    id: 6,
    key: "PDFATT03",
    kind: "attachment",
    parentID: 5,
    parentKey: "ITEM0003",
    filename: "p3.pdf",
    contentType: "application/pdf",
    isPdf: true,
    annotations: [
      makeAnnotation({ key: "ANN00021", id: 1021, type: "highlight", text: "yellow three", color: "#ffd400", pageLabel: "1", sortIndex: "00000|000010" }),
      makeAnnotation({ key: "ANN00022", id: 1022, type: "highlight", text: "blue three", color: "#2ea8e5", pageLabel: "2", sortIndex: "00001|000010" }),
    ],
  });
  return { items: [item1, pdf1, item2, pdf2, item3, pdf3], pdf1, pdf2, pdf3 };
}

async function captureInterruptedSnapshot(version, args, options = {}) {
  const { items, pdf1, pdf2, pdf3 } = options.fixture ?? buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items, fs, prefs });
  const creator = makeRpc(version === "current" ? server : loadHistoricalHandler(version));
  const pv = await creator.call("papervault", { action: "preview", ...args });
  assert.equal(pv.ok, true, JSON.stringify(pv));

  const snapshots = [];
  const origSet = prefs.set.bind(prefs);
  prefs.set = (k, v) => {
    if (k === STATE_KEY) {
      if (options.stripFilters) {
        const parsed = JSON.parse(v);
        for (const j of parsed.jobs) {
          delete j.colors;
          delete j.colorHexes;
          delete j.annotationTypes;
          delete j.itemKeys;
        }
        snapshots.push(JSON.stringify(parsed));
      } else {
        snapshots.push(v);
      }
    }
    return origSet(k, v);
  };
  const ex = await creator.call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv.data.previewDigest,
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  });
  assert.equal(ex.ok, true, JSON.stringify(ex));
  return { snapshots, ex, pv, fs, prefs, items, pdf1, pdf2, pdf3 };
}

test("root-bound stripped-filter job recovers without leaking red annotations via resume AND idempotencyKey", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { idempotencyKey: "upgrade-230-yellow-01", stripFilters: true });
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  assert.ok(preWriteSnap);
  const job = JSON.parse(preWriteSnap).jobs[0];
  assert.equal(Object.prototype.hasOwnProperty.call(job, "colors"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(job, "annotationTypes"), false);
  const rel = job.files[0].relativePath;
  const expectedText = cap.fs.text("/vault/" + rel);
  assert.ok(expectedText.includes("ANN00001"));
  assert.ok(!expectedText.includes("ANN00002"));

  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
    setupResearchEnv({ items, fs, prefs });
    const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
    assert.equal(res.ok, true, JSON.stringify(res));
    const after = fs.text("/vault/" + rel);
    assert.equal(after, expectedText);
    assert.ok(!after.includes("ANN00002"));
    assert.ok(!after.includes("ANN00003"));
  }

  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    const widened = await call("papervault_export", {
      action: "execute",
      vault: "testvault",
      libraryID: 1,
      itemKeys: ["ITEM0001"],
      colors: ["red"],
      annotationTypes: ["highlight"],
      expectedDigest: cap.pv.data.previewDigest,
      idempotencyKey: "upgrade-230-yellow-01",
    });
    assert.equal(widened.ok, false);
    assert.equal(widened.rpc.data.code, "idempotency_conflict");
    assert.equal(fs.existsSync("/vault/" + rel), false);

    const retried = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: cap.pv.data.previewDigest,
      idempotencyKey: "upgrade-230-yellow-01",
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(fs.text("/vault/" + rel), expectedText);
  }
});

test("root-bound stripped-filter job recovers exact non-highlight annotationTypes and explicit unrestricted colors cleanly", async () => {
  for (const variant of [
    { name: "note-only", args: { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["note"] }, mustInclude: "ANN00003", mustExclude: "ANN00001" },
    { name: "no-color-filter", args: { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], annotationTypes: ["highlight"] }, mustInclude: "ANN00002", mustExclude: "ANN00003" },
  ]) {
    const cap = await captureInterruptedSnapshot("current", variant.args, { idempotencyKey: "var-" + variant.name, stripFilters: true });
    const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
    const job = JSON.parse(preWriteSnap).jobs[0];
    const rel = job.files[0].relativePath;
    const expectedText = cap.fs.text("/vault/" + rel);
    assert.ok(expectedText.includes(variant.mustInclude));
    assert.ok(!expectedText.includes(variant.mustExclude));

    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
    setupResearchEnv({ items, fs, prefs });
    const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
    assert.equal(res.ok, true, variant.name + ": " + JSON.stringify(res));
    assert.equal(fs.text("/vault/" + rel), expectedText, variant.name);
  }
});

test("root-bound partial success + disk-written-before-progress-saved read-back without duplicate writes", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { stripFilters: true });
  const midSnap = cap.snapshots.find((s) => {
    const files = JSON.parse(s).jobs[0].files;
    return files[0].status === "verified" && files[1].status === "pending" && files[2].status === "pending";
  });
  assert.ok(midSnap);
  const midState = JSON.parse(midSnap);
  const job = midState.jobs[0];
  const rel0 = job.files[0].relativePath;
  const rel1 = job.files[1].relativePath;
  const rel2 = job.files[2].relativePath;
  const doc0 = cap.fs.text("/vault/" + rel0);
  const doc1 = cap.fs.text("/vault/" + rel1);
  const doc2 = cap.fs.text("/vault/" + rel2);

  const { items } = buildUpgradeItems();
  const fs = makeFs({
    dirs: ["/", "/vault", "/vault/ZoteroManager"],
    files: {
      ["/vault/" + rel0]: new TextEncoder().encode(doc0),
      ["/vault/" + rel1]: new TextEncoder().encode(doc1),
    },
    autoEntityIds: true,
  });
  const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, midSnap]]);
  setupResearchEnv({ items, fs, prefs });
  const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(res.ok, true, JSON.stringify(res));
  // 2.4.3 ownership contract: file 0 was already verified (trusted, not rewritten);
  // file 1 matches planned bytes on disk but has no persisted completion proof, so it must
  // not be claimed; the hard ownership anomaly stops file 2 from being written.
  assert.equal(res.data.counts.verified, 1);
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.pending, 1);
  assert.equal(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason, "unverified_existing_target");
  assert.equal(res.data.files[1].status, "conflict");
  assert.equal(res.data.files[1].reason, "unverified_existing_target");
  assert.equal(res.data.files[1].written, false);
  assert.equal(res.data.files[1].readbackVerified, false);
  assert.equal(res.data.files[1].requiresPreview, true);
  assert.equal(res.data.files[2].status, "pending");
  assert.equal(res.data.files[2].reason, "unverified_existing_target");
  assert.equal(res.data.files[2].requiresPreview, true);
  assert.equal(fs.text("/vault/" + rel1), doc1);
  assert.equal(fs.existsSync("/vault/" + rel2), false);
  assert.ok(!JSON.stringify(res).includes("ANN00022"));
  assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 0);
  const manifestAfter = JSON.parse(prefs.get(STATE_KEY));
  assert.equal(manifestAfter.vaults.testvault?.files?.["item:ITEM0002"] ?? null, null);
});

test("rejects partial missing, corrupt, and unverifiable filter jobs cleanly without touching vault or mutating job state, and allows fresh preview", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { idempotencyKey: "corrupt-test-0001", stripFilters: true });
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  const baseState = JSON.parse(preWriteSnap);
  const jobId = baseState.jobs[0].jobId;

  const badMutations = [
    { name: "partial-colors-only", expectedCode: "job_filter_corrupt", mutate: (j) => { j.colors = ["yellow"]; delete j.annotationTypes; } },
    { name: "partial-types-only", expectedCode: "job_filter_corrupt", mutate: (j) => { delete j.colors; j.annotationTypes = ["highlight"]; } },
    { name: "corrupt-colors-empty", expectedCode: "job_filter_corrupt", mutate: (j) => { j.colors = []; j.annotationTypes = ["highlight"]; } },
    { name: "corrupt-types-null", expectedCode: "job_filter_corrupt", mutate: (j) => { j.colors = null; j.annotationTypes = null; } },
    { name: "tampered-colors-mismatch-digest", expectedCode: "job_filter_corrupt", mutate: (j) => { j.colors = ["red"]; j.annotationTypes = ["highlight"]; } },
    { name: "unverifiable-230-digest", expectedCode: "resume_filter_unverified", mutate: (j) => { j.planDigest = "a".repeat(32); } },
  ];

  for (const m of badMutations) {
    const mutatedState = structuredClone(baseState);
    m.mutate(mutatedState.jobs[0]);
    const serializedBefore = JSON.stringify(mutatedState);

    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, serializedBefore]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    const res = await call("papervault_export", { action: "resume", jobId });
    assert.equal(res.ok, false, m.name);
    assert.equal(res.rpc.data.code, m.expectedCode, m.name);
    assert.equal(res.rpc.data.retryable, true, m.name);
    assert.equal(fs.existsSync("/vault/ZoteroManager"), false, m.name);
    assert.equal(fs.listFiles().length, 0, m.name);
    assert.equal(prefs.get(STATE_KEY), serializedBefore, m.name);

    const freshPv = await call("papervault", { action: "preview", ...args });
    if (freshPv.data.previewDigest !== mutatedState.jobs[0].planDigest) {
      const blockedReusedKey = await call("papervault_export", {
        action: "execute",
        ...args,
        expectedDigest: freshPv.data.previewDigest,
        idempotencyKey: "corrupt-test-0001",
      });
      assert.equal(blockedReusedKey.rpc.data.code, "idempotency_conflict");
    }
    const unblockedNewRun = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: freshPv.data.previewDigest,
      idempotencyKey: "fresh-run-" + m.name,
    });
    assert.equal(unblockedNewRun.ok, true, JSON.stringify(unblockedNewRun));
    assert.equal(unblockedNewRun.data.counts.verified, 1);
    assert.equal(JSON.parse(prefs.get(STATE_KEY)).jobs.some((j) => j.jobId === jobId), true);
  }
});

test("source annotation drift before resume blocks unpreviewed write, keeps original sourceDigest, and unblocks after re-preview", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { stripFilters: true });
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  const state = JSON.parse(preWriteSnap);
  const job = state.jobs[0];
  const origDigest0 = job.files[0].sourceDigest;
  const origDigest1 = job.files[1].sourceDigest;

  const { items, pdf1 } = buildUpgradeItems();
  pdf1.getAnnotations()[0].annotationText = "modified source text after preview";

  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);

  const res = await call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.data.job.state, "completed_with_errors");
  assert.equal(res.data.requiresPreview, true);
  assert.equal(res.data.counts.verified, 1);
  assert.equal(res.data.counts.failed, 1);
  const f0 = res.data.files.find((f) => f.itemKey === "ITEM0001");
  const f1 = res.data.files.find((f) => f.itemKey === "ITEM0002");
  assert.equal(f0.status, "failed");
  assert.equal(f0.reason, "source_changed_requires_preview");
  assert.equal(f0.requiresPreview, true);
  assert.equal(f0.sourceDigest, origDigest0);
  assert.equal(fs.existsSync("/vault/" + job.files[0].relativePath), false);
  assert.equal(f1.status, "verified");
  assert.equal(f1.sourceDigest, origDigest1);
  assert.equal(fs.existsSync("/vault/" + job.files[1].relativePath), true);

  const pv2 = await call("papervault", { action: "preview", ...args });
  const ex2 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv2.data.previewDigest });
  assert.equal(ex2.ok, true);
  assert.equal(ex2.data.counts.verified, 1);
  assert.equal(ex2.data.counts.skipped, 1);
  assert.ok(fs.text("/vault/" + job.files[0].relativePath).includes("modified source text after preview"));
});

test("resume removes only owned temp file matching jobId and filename, never foreign tmp files", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args);
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  const state = JSON.parse(preWriteSnap);
  const job = state.jobs[0];
  const rel = job.files[0].relativePath;
  const baseName = rel.split("/").pop();
  const ownedTmp = `/vault/ZoteroManager/.${baseName}.${job.jobId}.1a2b3c4d.tmp`;
  const foreignTmp = `/vault/ZoteroManager/.other.${"0".repeat(16)}.1a2b3c4d.tmp`;
  const genericTmp = `/vault/ZoteroManager/keep-me.tmp`;

  {
    const { items } = buildUpgradeItems();
    const cfgVault = JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] });
    const fs = makeFs({
      dirs: ["/", "/vault", "/vault/ZoteroManager"],
      files: {
        [foreignTmp]: new TextEncoder().encode("foreign"),
        [genericTmp]: new TextEncoder().encode("keep"),
      },
      autoEntityIds: true,
    });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfgVault]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    let preMoveSnap = null;
    let ownedTmpPath = null;
    const origSet = prefs.set.bind(prefs);
    prefs.set = (k, v) => {
      if (k === STATE_KEY && !preMoveSnap) {
        const j = JSON.parse(v).jobs.at(-1);
        if (j?.activeTemp?.state === "written" && j.files?.[0]?.status === "pending") {
          preMoveSnap = v;
          ownedTmpPath = j.activeTemp.path;
        }
      }
      return origSet(k, v);
    };
    const pv0 = await makeRpc(server).call("papervault", { action: "preview", ...args });
    fs.hooks.failMoveTimes = 1;
    fs.hooks.failDispose = true;
    await makeRpc(server).call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
    prefs.set = origSet;
    fs.hooks.failDispose = false;
    assert.ok(preMoveSnap && ownedTmpPath && fs.existsSync(ownedTmpPath));
    const st = JSON.parse(preMoveSnap);
    st.jobs.at(-1).state = "interrupted";
    prefs.set(STATE_KEY, JSON.stringify(st));
    const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: st.jobs.at(-1).jobId });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.existsSync(ownedTmpPath), false);
    assert.equal(fs.existsSync(foreignTmp), true);
    assert.equal(fs.existsSync(genericTmp), true);
  }

  // Unauthenticated bare activeTempPath or tampered content MUST be conservatively preserved!
  {
    const st = structuredClone(state);
    st.jobs[0].activeTempPath = ownedTmp;
    delete st.jobs[0].activeTemp;
    const { items } = buildUpgradeItems();
    const fs = makeFs({
      dirs: ["/", "/vault", "/vault/ZoteroManager"],
      files: { [ownedTmp]: new TextEncoder().encode("unverified-or-tampered") },
      autoEntityIds: true,
    });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, JSON.stringify(st)]]);
    setupResearchEnv({ items, fs, prefs });
    const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.existsSync(ownedTmp), true, "bare activeTempPath lacking ownership identity must be preserved");
    assert.ok((res.data.leftoverTempCount ?? 0) >= 1);
  }

  {
    const st = structuredClone(state);
    st.jobs[0].activeTempPath = foreignTmp;
    const { items } = buildUpgradeItems();
    const fs = makeFs({
      dirs: ["/", "/vault", "/vault/ZoteroManager"],
      files: { [foreignTmp]: new TextEncoder().encode("foreign") },
      autoEntityIds: true,
    });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, JSON.stringify(st)]]);
    setupResearchEnv({ items, fs, prefs });
    const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.existsSync(foreignTmp), true);
  }
});

test("2.3.3 -> 2.3.3 and write-disabled guard preserve full compatibility and read-only safety", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { idempotencyKey: "upgrade-231-0001" });
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  const job = JSON.parse(preWriteSnap).jobs[0];
  const expected0 = cap.fs.text("/vault/" + job.files[0].relativePath);
  const expected1 = cap.fs.text("/vault/" + job.files[1].relativePath);

  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, false], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
    setupResearchEnv({ items, fs, prefs });
    const blocked = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
    assert.equal(blocked.ok, false);
    assert.match(blocked.rpc.message, /Write operations are currently disabled/);
    assert.equal(fs.existsSync("/vault/ZoteroManager"), false);
  }

  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const res = await call("papervault_export", { action: "resume", jobId: job.jobId });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.text("/vault/" + job.files[0].relativePath), expected0);
    assert.equal(fs.text("/vault/" + job.files[1].relativePath), expected1);

    const replay = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: cap.pv.data.previewDigest,
      idempotencyKey: "upgrade-231-0001",
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.data.alreadyExists, true);
    assert.equal(replay.data.changed, false);
  }
});

test("root-bound stripped-filter readback-only recovery when all pending files already match sourceDigest on disk", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { stripFilters: true });
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  const job = JSON.parse(preWriteSnap).jobs[0];
  const rel0 = job.files[0].relativePath;
  const rel1 = job.files[1].relativePath;
  const doc0 = cap.fs.text("/vault/" + rel0);
  const doc1 = cap.fs.text("/vault/" + rel1);

  const { items, pdf1 } = buildUpgradeItems();
  pdf1.getAnnotations()[0].annotationText = "changed later";
  const fs = makeFs({
    dirs: ["/", "/vault", "/vault/ZoteroManager"],
    files: {
      ["/vault/" + rel0]: new TextEncoder().encode(doc0),
      ["/vault/" + rel1]: new TextEncoder().encode(doc1),
    },
    autoEntityIds: true,
  });
  const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
  setupResearchEnv({ items, fs, prefs });
  const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(res.ok, true, JSON.stringify(res));
  // 2.4.3: legacy stripped-filter readback-only jobs have no trusted ownership proof;
  // disk matches are never silently claimed or registered.
  assert.equal(res.data.counts.verified, 0);
  assert.equal(res.data.counts.failed, 2);
  for (const f of res.data.files) {
    assert.equal(f.status, "failed");
    assert.equal(f.reason, "legacy_filter_unverifiable");
    assert.equal(f.requiresPreview, true);
    assert.equal(f.written, false);
    assert.equal(f.readbackVerified, false);
  }
  assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(fs.text("/vault/" + rel0), doc0);
  assert.equal(fs.text("/vault/" + rel1), doc1);
  const stateAfter = JSON.parse(prefs.get(STATE_KEY));
  assert.equal(stateAfter.vaults.testvault?.files?.["item:ITEM0001"] ?? null, null);
  assert.equal(stateAfter.vaults.testvault?.files?.["item:ITEM0002"] ?? null, null);
});

test("root-bound resume hard unknown_file conflict stops subsequent writes and preserves foreign target", async () => {
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const cap = await captureInterruptedSnapshot("current", args, { stripFilters: true });
  const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
  const job = JSON.parse(preWriteSnap).jobs[0];
  const rel0 = job.files[0].relativePath;
  const rel1 = job.files[1].relativePath;
  const target0 = "/vault/" + rel0;
  const target1 = "/vault/" + rel1;
  const foreignBytes = new TextEncoder().encode("manual user file\n");

  const { items } = buildUpgradeItems();
  const fs = makeFs({
    dirs: ["/", "/vault", "/vault/ZoteroManager"],
    files: { [target0]: foreignBytes },
    autoEntityIds: true,
  });
  const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
  setupResearchEnv({ items, fs, prefs });
  const entity0Before = fs.fileMeta.get(target0)?.entityId ?? null;
  fs.hooks.log.length = 0;
  const res = await makeRpc(server).call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(res.ok, true, JSON.stringify(res));
  // 2.4.3 asserted conflict 1 + verified 1 and wrote rel1 after this unknown_file conflict.
  // 2.4.4 unifies hard-ownership stopping: unknown_file is hard, so later pending files stop.
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.verified, 0);
  assert.equal(res.data.counts.pending, 1);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.counts.skipped, 0);
  assert.equal(res.data.total, 2);
  assert.equal(res.data.state, "completed_with_errors");
  assert.equal(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason, "unknown_file");
  assert.equal(res.data.files[0].status, "conflict");
  assert.equal(res.data.files[0].reason, "unknown_file");
  assert.equal(res.data.files[0].requiresPreview, true);
  assert.equal(res.data.files[0].written, false);
  assert.equal(res.data.files[0].readbackVerified, false);
  assert.equal(res.data.files[1].status, "pending");
  assert.equal(res.data.files[1].reason, "unknown_file");
  assert.equal(res.data.files[1].requiresPreview, true);
  assert.equal(res.data.files[1].written === true, false);
  assert.equal(res.data.files[1].readbackVerified === true, false);
  assert.equal(fs.text(target0), "manual user file\n");
  assert.equal(fs.fileMeta.get(target0)?.entityId ?? null, entity0Before);
  assert.equal(fs.existsSync(target1), false);
  assert.equal(fs.hooks.log.filter((l) => l.op === "write" || l.op === "move" || l.op === "remove").length, 0);
  assert.equal(p242ManifestItem(prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(prefs, "ITEM0002"), null);
  const persisted = JSON.parse(prefs.get(STATE_KEY)).jobs.find((j) => j.jobId === job.jobId);
  assert.equal(persisted.state, "completed_with_errors");
  assert.equal(persisted.stoppedEarly, true);
  assert.equal(persisted.stopReason, "unknown_file");
  assert.equal(persisted.files[1].status, "pending");
  assert.equal(persisted.files[1].reason, "unknown_file");
  assert.equal(persisted.files[1].requiresPreview, true);
});

test("2.3.2 -> 2.3.2: saves explicit colors/null/annotationTypes, survives restart, rejects idempotency filter swap, and prevents red leakage", async () => {
  const { items } = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);

  const argsNullColors = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], annotationTypes: ["highlight", "note"] };
  const pv = await call("papervault", { action: "preview", ...argsNullColors });
  assert.equal(pv.data.colorFilter, null);
  const ex = await call("papervault_export", {
    action: "execute",
    ...argsNullColors,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "cur-232-null-0001",
  });
  assert.equal(ex.ok, true);
  const storedState = JSON.parse(prefs.get(STATE_KEY));
  const storedJob = storedState.jobs[0];
  assert.equal(storedJob.colors, null);
  assert.deepEqual(storedJob.annotationTypes, ["highlight", "note"]);

  for (const badRetry of [
    { ...argsNullColors, colors: ["yellow"] },
    { ...argsNullColors, annotationTypes: ["highlight"] },
    { ...argsNullColors, itemKeys: ["ITEM0001", "ITEM0002"] },
  ]) {
    const conflict = await call("papervault_export", {
      action: "execute",
      ...badRetry,
      expectedDigest: pv.data.previewDigest,
      idempotencyKey: "cur-232-null-0001",
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.rpc.data.code, "idempotency_conflict");
  }

  const rel = storedJob.files[0].relativePath;
  const expectedDoc = fs.text("/vault/" + rel);
  storedJob.state = "interrupted";
  storedJob.files[0].status = "pending";
  storedJob.files[0].written = false;
  fs.files.delete("/vault/" + rel);
  delete storedState.vaults.testvault.files["item:ITEM0001"];
  prefs.set(STATE_KEY, JSON.stringify(storedState));

  const resumed = await call("papervault_export", { action: "resume", jobId: storedJob.jobId });
  assert.equal(resumed.ok, true);
  assert.equal(fs.text("/vault/" + rel), expectedDoc);

  const logLen = fs.hooks.log.length;
  const replayed = await call("papervault_export", {
    action: "execute",
    ...argsNullColors,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "cur-232-null-0001",
  });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.data.alreadyExists, true);
  assert.equal(replayed.data.changed, false);
  assert.equal(fs.hooks.log.length, logLen);
});

test("2.3.3: binds previewDigest, execute, resume, idempotency, manifest, and status relation to canonical vault root identity", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // 1. Preview on A (/vaultA), then re-point testvault -> B (/vaultB): first execute must reject preview_stale with zero writes!
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vaultA", "/vaultB"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vaultA")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const pvA = await call("papervault", { action: "preview", ...args });
    assert.equal(pvA.ok, true);
    assert.equal(JSON.stringify(pvA).includes("/vaultA"), false);

    prefs.set(VAULTS_KEY, cfg("/vaultB"));
    const exB = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: pvA.data.previewDigest,
      idempotencyKey: "switch-before-exec-01",
    });
    assert.equal(exB.ok, false);
    assert.equal(exB.rpc.data.code, "preview_stale");
    assert.equal(exB.rpc.data.retryable, true);
    assert.equal(fs.existsSync("/vaultA/ZoteroManager"), false);
    assert.equal(fs.existsSync("/vaultB/ZoteroManager"), false);
    assert.equal(fs.hooks.log.length, 0);
  }

  // 2. Execute on A, then switch testvault -> B: BOTH resume AND idempotencyKey replay (completed AND interrupted) reject with vault_root_changed!
  // Also B pre-existing identical bytes or human bytes are NEVER covered by A's manifest, and switching back to A keeps A intact!
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vaultA", "/vaultB"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vaultA")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    const pvA = await call("papervault", { action: "preview", ...args });
    const exA = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: pvA.data.previewDigest,
      idempotencyKey: "bound-root-a-0001",
    });
    assert.equal(exA.ok, true);
    const rel = exA.data.files[0].relativePath;
    const bytesA = fs.text("/vaultA/" + rel);
    assert.ok(bytesA);

    // Put IDENTICAL exported bytes into B BEFORE switching — B must STILL never be treated as authorized by A!
    fs.dirs.add("/vaultB/ZoteroManager");
    fs.files.set("/vaultB/" + rel, new TextEncoder().encode(bytesA));
    prefs.set(VAULTS_KEY, cfg("/vaultB"));

    // Read-only status/jobs report targetRelation === "vault_root_changed" with no path leak
    const stOnB = await call("papervault", { action: "status", jobId: exA.data.jobId });
    assert.equal(stOnB.data.job.targetRelation, "vault_root_changed");
    assert.equal(stOnB.data.job.targetMatchesCurrent, false);
    assert.equal(JSON.stringify(stOnB).includes("/vaultA"), false);
    assert.equal(JSON.stringify(stOnB).includes("/vaultB"), false);

    // Completed idempotency replay against B must reject with vault_root_changed (NOT alreadyExists:true!)
    const replayB = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: pvA.data.previewDigest,
      idempotencyKey: "bound-root-a-0001",
    });
    assert.equal(replayB.ok, false);
    assert.equal(replayB.rpc.data.code, "vault_root_changed");

    // Interrupted job resume against B must ALSO reject BEFORE temp cleanup or writes
    const stObj = JSON.parse(prefs.get(STATE_KEY));
    stObj.jobs[0].state = "interrupted";
    stObj.jobs[0].files[0].status = "pending";
    const tmpInB = `/vaultB/ZoteroManager/.${rel.split("/").pop()}.${exA.data.jobId}.12345678.tmp`;
    fs.files.set(tmpInB, new TextEncoder().encode("b-tmp"));
    stObj.jobs[0].activeTempPath = tmpInB;
    const stateBeforeReject = JSON.stringify(stObj);
    prefs.set(STATE_KEY, stateBeforeReject);

    const resB = await call("papervault_export", { action: "resume", jobId: exA.data.jobId });
    assert.equal(resB.ok, false);
    assert.equal(resB.rpc.data.code, "vault_root_changed");
    assert.equal(fs.existsSync(tmpInB), true, "refused resume must NOT clean temp file after root changed");
    assert.equal(prefs.get(STATE_KEY), stateBeforeReject, "old job state must stay untouched on refusal");

    // Re-preview on B sees B's pre-existing identical-byte file as unknown_file conflict (never inherits A's manifest!)
    const pvB = await call("papervault", { action: "preview", ...args });
    assert.equal(pvB.data.counts.conflict, 1);
    assert.equal(pvB.data.files[0].conflictType, "unknown_file");
    assert.notEqual(pvB.data.previewDigest, pvA.data.previewDigest);

    // Executing on B preserves B's existing file as conflict and uses a NEW idempotencyKey cleanly (old key remains bound to A)
    const oldKeyWithNewDigest = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: pvB.data.previewDigest,
      idempotencyKey: "bound-root-a-0001",
    });
    assert.equal(oldKeyWithNewDigest.rpc.data.code, "idempotency_conflict");
    const exBNew = await call("papervault_export", {
      action: "execute",
      ...args,
      expectedDigest: pvB.data.previewDigest,
      idempotencyKey: "bound-root-b-0001",
    });
    assert.equal(exBNew.ok, true);
    assert.equal(exBNew.data.counts.conflict, 1);
    assert.equal(fs.text("/vaultB/" + rel), bytesA);

    // Switch BACK to A -> A's manifest & job resume still work seamlessly!
    fs.files.delete(tmpInB);
    stObj.jobs[0].activeTempPath = null;
    fs.files.delete("/vaultA/" + rel);
    prefs.set(VAULTS_KEY, cfg("/vaultA"));
    const resBackA = await call("papervault_export", { action: "resume", jobId: exA.data.jobId });
    assert.equal(resBackA.ok, true, JSON.stringify(resBackA));
    assert.equal(fs.text("/vaultA/" + rel), bytesA);
  }
});

test("2.3.3: mid-execution vault root change stops remaining files safely, and writeOneFile re-checks symlinks before move", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const { items } = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vaultA", "/vaultB"], files: {}, autoEntityIds: true });
  const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vaultA")]]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);

  const pv = await call("papervault", { action: "preview", ...args });
  assert.equal(pv.data.counts.create, 2);

  // 2.4.1 fallback writes directly to the target (no .tmp/move). Switch the Vault root
  // immediately before the second target write; the post-write re-proof must detect it.
  let targetWrites = 0;
  fs.hooks.beforeWrite = async (p) => {
    if (!p.endsWith(".md")) return;
    targetWrites++;
    if (targetWrites === 2) {
      prefs.set(VAULTS_KEY, cfg("/vaultB"));
    }
  };
  const origIoWrite = fs.io.write;
  fs.io.write = async (p, d, o) => {
    if (p.endsWith(".md")) {
      assert.equal(o && o.mode, "create", "fallback create must use exclusive create mode on the final target");
      assert.equal(p.endsWith(".tmp"), false, "fallback create must not write a temp path");
    }
    return origIoWrite(p, d, o);
  };
  fs.hooks.log.length = 0;
  const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
  assert.equal(ex.ok, true, JSON.stringify(ex));
  assert.equal(targetWrites, 2);
  assert.equal(ex.data.job.state, "completed_with_errors");
  assert.equal(ex.data.counts.verified, 1);
  assert.equal(ex.data.counts.failed, 1);
  assert.equal(ex.data.counts.failed + ex.data.counts.pending, 1);
  assert.equal(ex.data.stoppedEarly, true);
  assert.equal(ex.data.stopReason, "vault_root_changed");
  assert.equal(ex.data.files[0].status, "verified");
  assert.equal(ex.data.files[1].status, "failed");
  assert.equal(ex.data.files[1].reason, "vault_root_changed");
  assert.equal(ex.data.files[1].written, false);
  assert.equal(ex.data.files[1].readbackVerified, false);
  // The disputed second file exists in the old Vault but must NOT be claimed in the manifest.
  const manifestAfterStop = JSON.parse(prefs.get(STATE_KEY));
  assert.equal(manifestAfterStop.vaults.testvault.files["item:ITEM0002"] ?? null, null);
  assert.ok(manifestAfterStop.vaults.testvault.files["item:ITEM0001"]);
  assert.equal(fs.hooks.log.some((l) => l.op === "move" || l.op === "remove"), false);
  assert.equal(fs.listFiles().some((p) => p.endsWith(".tmp")), false);
  assert.equal(ex.data.hasLeftoverTemp ?? false, false);
  assert.equal((ex.data.leftoverTempCount ?? 0), 0);
  assert.equal(fs.existsSync("/vaultB/ZoteroManager"), false, "B must NEVER be written or created mid-run");
  assert.equal(fs.listFiles().filter((p) => p.startsWith("/vaultB/")).length, 0);
});

test("2.3.4: FS-verified Windows equivalence vs case-sensitive distinction, similar prefix isolation, and legacy unverified root blocking", async () => {
  // 1. Case-insensitive Windows NTFS equivalence (verified by shared FS entityId + finalPath) succeeds;
  //    case-sensitive directories (distinct entityId / finalPath) and similar prefixes reject cleanly!
  {
    const { items } = buildUpgradeItems();
    const sharedMeta = {
      "C:\\Vault": { entityId: "win32:c001:1001", finalPath: "C:\\Vault" },
      "C:/Vault": { entityId: "win32:c001:1001", finalPath: "C:\\Vault" },
      "C:/vault": { entityId: "win32:c001:1001", finalPath: "C:\\Vault" },
      "C:\\Vault\\ZoteroManager": { entityId: "win32:c001:1002", finalPath: "C:\\Vault\\ZoteroManager" },
      "C:/Vault/ZoteroManager": { entityId: "win32:c001:1002", finalPath: "C:\\Vault\\ZoteroManager" },
      "C:/vault/ZoteroManager": { entityId: "win32:c001:1002", finalPath: "C:\\Vault\\ZoteroManager" },
      "C:\\Vault2": { entityId: "win32:c001:2001", finalPath: "C:\\Vault2" },
      "C:\\CaseSens\\Vault": { entityId: "win32:c001:3001", finalPath: "C:\\CaseSens\\Vault" },
      "C:\\CaseSens\\vault": { entityId: "win32:c001:3002", finalPath: "C:\\CaseSens\\vault" },
    };
    const fs = makeFs({
      dirs: ["C:", "C:\\Vault", "C:/Vault", "C:\\Vault2", "C:\\Vault\\ZoteroManager", "C:/Vault/ZoteroManager", "C:/vault", "C:/vault/ZoteroManager", "C:\\CaseSens", "C:\\CaseSens\\Vault", "C:\\CaseSens\\vault"],
      files: {},
      dirMeta: sharedMeta,
      autoEntityIds: true,
    });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: "C:\\Vault" }] })]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const args = { vault: "winvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
    const pv1 = await call("papervault", { action: "preview", ...args });
    assert.equal(pv1.ok, true);
    const ex1 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest, idempotencyKey: "win-equiv-0001" });
    assert.equal(ex1.ok, true);

    // Similar prefix C:\Vault2 MUST reject as vault_root_changed!
    prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: "C:\\Vault2" }] }));
    const replaySimilarPrefix = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest, idempotencyKey: "win-equiv-0001" });
    assert.equal(replaySimilarPrefix.ok, false);
    assert.equal(replaySimilarPrefix.rpc.data.code, "vault_root_changed");

    // FS-verified equivalent spelling C:/vault/ (same entityId + OS finalPath C:\Vault) matches!
    prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: "C:/vault/" }] }));
    const replayEquiv = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest, idempotencyKey: "win-equiv-0001" });
    assert.equal(replayEquiv.ok, true, JSON.stringify(replayEquiv.rpc));
    assert.equal(replayEquiv.data.alreadyExists, true);

    // Pure separator change C:/Vault/ with identical case also matches!
    prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: "C:/Vault/" }] }));
    const replaySlash = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest, idempotencyKey: "win-equiv-0001" });
    assert.equal(replaySlash.ok, true);
    assert.equal(replaySlash.data.alreadyExists, true);

    // Case-sensitive dirs C:\CaseSens\Vault -> C:\CaseSens\vault MUST reject!
    prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: "C:\\CaseSens\\Vault" }] }));
    const pvCase = await call("papervault", { action: "preview", ...args });
    const exCase = await call("papervault_export", { action: "execute", ...args, expectedDigest: pvCase.data.previewDigest, idempotencyKey: "win-casesens-01" });
    assert.equal(exCase.ok, true);
    prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: "C:\\CaseSens\\vault" }] }));
    const replayCaseDiff = await call("papervault_export", { action: "execute", ...args, expectedDigest: pvCase.data.previewDigest, idempotencyKey: "win-casesens-01" });
    assert.equal(replayCaseDiff.ok, false);
    assert.equal(replayCaseDiff.rpc.data.code, "vault_root_changed");

    // Rejected alternate data streams, traversal, UNC, device paths, reserved DOS names, leading/trailing spaces
    for (const badRoot of ["C:\\Vault:ads", "\\\\server\\share", "\\\\?\\C:\\Vault", "\\??\\C:\\Vault", "C:\\Vault\\..\\Escape", "C:\\Vault\\CON", "C:\\nul\\Vault", " /vault ", "C:\\"]) {
      prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "winvault", root: badRoot }] }));
      const badRes = await call("papervault", { action: "preview", ...args });
      assert.equal(badRes.ok, false, badRoot);
      assert.equal(badRes.rpc.data.code, "vault_config_invalid", badRoot);
    }
  }

  // 2. Legacy 2.3.0 / 2.3.1 / 2.3.2 XPI snapshots (missing vaultRootDigest) AND 2.3.3 XPI snapshots (v1 fingerprint only)
  //    MUST refuse unsafe direct resume, preserve historical state, and unblock cleanly after fresh preview.
  for (const oldVer of ["2.3.0", "2.3.1", "2.3.2", "2.3.3"]) {
    const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
    const cap = await captureInterruptedSnapshot(oldVer, args, { idempotencyKey: "legacy-root-" + oldVer });
    const preWriteSnap = cap.snapshots.find((s) => JSON.parse(s).jobs[0].files.every((f) => f.status === "pending"));
    const oldJobId = JSON.parse(preWriteSnap).jobs[0].jobId;
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cap.prefs.get(VAULTS_KEY)], [STATE_KEY, preWriteSnap]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    const r1 = await call("papervault_export", { action: "resume", jobId: oldJobId });
    assert.equal(r1.ok, false, oldVer + " resume should reject vault_root_unverified");
    assert.equal(r1.rpc.data.code, "vault_root_unverified");
    assert.equal(fs.existsSync("/vault/ZoteroManager"), false);

    const r2 = await call("papervault_export", { action: "execute", ...args, expectedDigest: cap.pv.data.previewDigest, idempotencyKey: "legacy-root-" + oldVer });
    assert.equal(r2.ok, false, oldVer + " idempotency retry should reject vault_root_unverified");
    assert.equal(r2.rpc.data.code, "vault_root_unverified");

    const st = await call("papervault", { action: "status", jobId: oldJobId });
    assert.equal(st.data.job.targetRelation, oldVer === "2.3.3" ? "legacy_v1_unverified" : "legacy_unverified");
    assert.equal(st.data.job.targetMatchesCurrent, false);
    assert.equal(prefs.get(STATE_KEY), preWriteSnap, "legacy job state must NOT be backfilled or mutated");

    const freshPv = await call("papervault", { action: "preview", ...args });
    const freshEx = await call("papervault_export", { action: "execute", ...args, expectedDigest: freshPv.data.previewDigest, idempotencyKey: "fresh-234-" + oldVer });
    assert.equal(freshEx.ok, true);
    assert.equal(freshEx.data.counts.verified, 1);
    assert.equal(JSON.parse(prefs.get(STATE_KEY)).jobs.some((j) => j.jobId === oldJobId), true);
  }
});

test("2.3.4: blocks NFC/NFD Unicode lookalike switches across preview, execute, resume, idempotency, completed replay, and 2.3.3->2.3.4 upgrade", async () => {
  const dirNfc = "D:/Caf\u00e9";
  const dirNfd = "D:/Cafe\u0301";
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // 1. 2.3.4 created on NFC, switched to NFD: preview->execute, completed replay, interrupted resume, same-key execute ALL refuse!
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({
      dirs: ["/", "D:", dirNfc, dirNfd],
      files: {},
      autoEntityIds: true,
      dirMeta: {
        [dirNfc]: { entityId: "win32:d001:aaa1", finalPath: "D:\\Caf\u00e9" },
        [dirNfd]: { entityId: "win32:d001:bbb2", finalPath: "D:\\Cafe\u0301" },
      },
    });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg(dirNfc)]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    const pvNfc = await call("papervault", { action: "preview", ...args });
    assert.equal(pvNfc.ok, true);

    // Pre-execute switch A -> B
    prefs.set(VAULTS_KEY, cfg(dirNfd));
    const preSwitchExec = await call("papervault_export", {
      action: "execute", ...args, expectedDigest: pvNfc.data.previewDigest, idempotencyKey: "unicode-pre-01",
    });
    assert.equal(preSwitchExec.ok, false);
    assert.equal(preSwitchExec.rpc.data.code, "preview_stale");
    assert.equal(fs.existsSync(dirNfd + "/ZoteroManager"), false);

    // Restore NFC and execute cleanly
    prefs.set(VAULTS_KEY, cfg(dirNfc));
    const exNfc = await call("papervault_export", {
      action: "execute", ...args, expectedDigest: pvNfc.data.previewDigest, idempotencyKey: "unicode-run-01",
    });
    assert.equal(exNfc.ok, true);
    const rel = exNfc.data.files[0].relativePath;
    const nfcBytes = fs.text(dirNfc + "/" + rel);
    assert.ok(nfcBytes);

    // Pre-seed identical bytes at NFD + stale tmp at NFD, then switch to NFD
    fs.dirs.add(dirNfd + "/ZoteroManager");
    fs.files.set(dirNfd + "/" + rel, new TextEncoder().encode(nfcBytes));
    const nfdTmp = `${dirNfd}/ZoteroManager/.${rel.split("/").pop()}.${exNfc.data.jobId}.12345678.tmp`;
    fs.files.set(nfdTmp, new TextEncoder().encode("nfd-tmp"));
    prefs.set(VAULTS_KEY, cfg(dirNfd));

    const stOnNfd = await call("papervault", { action: "status", jobId: exNfc.data.jobId });
    assert.equal(stOnNfd.data.job.targetRelation, "vault_root_changed");
    assert.equal(stOnNfd.data.job.targetMatchesCurrent, false);

    // Completed replay must reject vault_root_changed
    const completedReplay = await call("papervault_export", {
      action: "execute", ...args, expectedDigest: pvNfc.data.previewDigest, idempotencyKey: "unicode-run-01",
    });
    assert.equal(completedReplay.ok, false);
    assert.equal(completedReplay.rpc.data.code, "vault_root_changed");

    // Interrupted resume & idempotency retry must reject vault_root_changed WITHOUT touching NFD or cleaning NFD tmp
    const stObj = JSON.parse(prefs.get(STATE_KEY));
    stObj.jobs[0].state = "interrupted";
    stObj.jobs[0].files[0].status = "pending";
    stObj.jobs[0].activeTempPath = nfdTmp;
    const beforeRefuse = JSON.stringify(stObj);
    prefs.set(STATE_KEY, beforeRefuse);

    const resNfd = await call("papervault_export", { action: "resume", jobId: exNfc.data.jobId });
    assert.equal(resNfd.ok, false);
    assert.equal(resNfd.rpc.data.code, "vault_root_changed");
    assert.equal(fs.existsSync(nfdTmp), true);
    assert.equal(prefs.get(STATE_KEY), beforeRefuse);

    const retryNfd = await call("papervault_export", {
      action: "execute", ...args, expectedDigest: pvNfc.data.previewDigest, idempotencyKey: "unicode-run-01",
    });
    assert.equal(retryNfd.ok, false);
    assert.equal(retryNfd.rpc.data.code, "vault_root_changed");

    // Re-preview on NFD treats pre-existing identical bytes in NFD as unknown_file conflict
    const pvNfd = await call("papervault", { action: "preview", ...args });
    assert.equal(pvNfd.data.counts.conflict, 1);
    assert.equal(pvNfd.data.files[0].conflictType, "unknown_file");
  }

  // 2. 2.3.3 XPI snapshot on Caf\u00e9 switched to Cafe\u0301 -> 2.3.4 refuses vault_root_unverified even though v1 digest collides!
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "D:", dirNfc, dirNfd], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg(dirNfc)]]);
    setupResearchEnv({ items, fs, prefs });
    const creator = makeRpc(loadHistoricalHandler("2.3.3"));
    const pv233 = await creator.call("papervault", { action: "preview", ...args });
    let snap233 = null;
    const origSet = prefs.set.bind(prefs);
    prefs.set = (k, v) => {
      if (k === STATE_KEY && !snap233 && JSON.parse(v).jobs[0].files.every((f) => f.status === "pending")) snap233 = v;
      return origSet(k, v);
    };
    await creator.call("papervault_export", { action: "execute", ...args, expectedDigest: pv233.data.previewDigest, idempotencyKey: "u233-nfc-01" });
    const job233 = JSON.parse(snap233).jobs[0];

    // Replay onto 2.3.4 with config switched to NFD (where 2.3.3's v1 digest would match!)
    fs.files.clear();
    prefs.set(STATE_KEY, snap233);
    prefs.set(VAULTS_KEY, cfg(dirNfd));
    const cur = makeRpc(server);
    const res = await cur.call("papervault_export", { action: "resume", jobId: job233.jobId });
    assert.equal(res.ok, false);
    assert.equal(res.rpc.data.code, "vault_root_unverified");
    assert.equal(fs.existsSync(dirNfd + "/ZoteroManager"), false);

    const retry = await cur.call("papervault_export", { action: "execute", ...args, expectedDigest: pv233.data.previewDigest, idempotencyKey: "u233-nfc-01" });
    assert.equal(retry.ok, false);
    assert.equal(retry.rpc.data.code, "vault_root_unverified");
  }
});

test("2.3.4: detects same-path dir delete/recreate, missing root, subdir/parent replacement, reparse points, and corrupt v2 identity", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // 1. Delete & recreate vault root at identical path, or delete vault root cleanly, or replace ZoteroManager subdir
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/parent", "/parent/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/parent/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    const pv = await call("papervault", { action: "preview", ...args });
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest, idempotencyKey: "entity-repl-01" });
    assert.equal(ex.ok, true);
    const rel = ex.data.files[0].relativePath;

    // Case A: ZoteroManager subdir deleted and recreated -> new entityId!
    fs.files.delete("/parent/vault/" + rel);
    await fs.io.remove("/parent/vault/ZoteroManager");
    await fs.io.makeDirectory("/parent/vault/ZoteroManager");
    const stSub = await call("papervault", { action: "status", jobId: ex.data.jobId });
    assert.equal(stSub.data.job.targetRelation, "vault_root_changed");
    assert.equal(stSub.data.job.targetMatchesCurrent, false);
    const replaySub = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest, idempotencyKey: "entity-repl-01" });
    assert.equal(replaySub.ok, false);
    assert.equal(replaySub.rpc.data.code, "vault_root_changed");

    // Pre-existing file inside swapped ZoteroManager -> fresh preview must mark unknown_file conflict!
    fs.files.set("/parent/vault/" + rel, new TextEncoder().encode("new dir user note"));
    const pvSub = await call("papervault", { action: "preview", ...args });
    assert.equal(pvSub.data.counts.conflict, 1);
    assert.equal(pvSub.data.files[0].conflictType, "unknown_file");
    fs.files.delete("/parent/vault/" + rel);

    // Case B: Delete vault root completely -> resume must REFUSE vault_root_changed (never recreate vanished dir!)
    await fs.io.remove("/parent/vault/ZoteroManager");
    await fs.io.remove("/parent/vault");
    const stObj = JSON.parse(prefs.get(STATE_KEY));
    stObj.jobs[0].state = "interrupted";
    stObj.jobs[0].files[0].status = "pending";
    prefs.set(STATE_KEY, JSON.stringify(stObj));
    const resMissing = await call("papervault_export", { action: "resume", jobId: ex.data.jobId });
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.rpc.data.code, "vault_root_changed");
    assert.equal(fs.existsSync("/parent/vault"), false);

    // Case C: Recreate brand new dir at identical path "/parent/vault" -> entityId changed -> STILL rejected!
    await fs.io.makeDirectory("/parent/vault");
    const resRecreated = await call("papervault_export", { action: "resume", jobId: ex.data.jobId });
    assert.equal(resRecreated.ok, false);
    assert.equal(resRecreated.rpc.data.code, "vault_root_changed");

    // Case D: Tampering with stored v2 vaultIdentity -> store_corrupt
    stObj.jobs[0].vaultIdentity.rootEntityId = fs.dirMeta.get("/parent/vault").entityId;
    prefs.set(STATE_KEY, JSON.stringify(stObj));
    const resTampered = await call("papervault_export", { action: "resume", jobId: ex.data.jobId });
    assert.equal(resTampered.ok, false);
    assert.equal(resTampered.rpc.data.code, "store_corrupt");
  }

  // 2. Junction / reparse point mid-execution right before move & on ZoteroManager subdir
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);

    // Reparse point on ZoteroManager blocks vaults & preview
    fs.dirs.add("/vault/ZoteroManager");
    fs.reparsePoints.add("/vault/ZoteroManager");
    const vaultsInfo = await call("papervault", { action: "vaults" });
    assert.equal(vaultsInfo.data.vaults[0].rootIsDirectory, true);
    const pvJunc = await call("papervault", { action: "preview", ...args });
    assert.equal(pvJunc.ok, false);
    assert.equal(pvJunc.rpc.data.code, "vault_root_invalid");
    fs.reparsePoints.delete("/vault/ZoteroManager");
    await fs.io.remove("/vault/ZoteroManager");

    // 2.4.1 fallback has no temp path: reparse introduced during the direct target write is
    // detected by the post-write re-proof; the write is never reported verified or registered.
    const pvOk = await call("papervault", { action: "preview", ...args });
    let injectedReparse = false;
    const origWrite = fs.io.write.bind(fs.io);
    fs.io.write = async (p, d, o) => {
      const out = await origWrite(p, d, o);
      if (!injectedReparse && p.endsWith(".md")) {
        injectedReparse = true;
        fs.reparsePoints.add("/vault/ZoteroManager");
      }
      return out;
    };
    fs.hooks.log.length = 0;
    const exStop = await call("papervault_export", { action: "execute", ...args, expectedDigest: pvOk.data.previewDigest });
    assert.equal(injectedReparse, true);
    assert.equal(exStop.ok, true);
    assert.equal(exStop.data.stoppedEarly, true);
    assert.equal(exStop.data.stopReason, "vault_root_invalid");
    assert.equal(exStop.data.counts.verified, 0);
    assert.equal(exStop.data.counts.failed, 1);
    assert.equal(exStop.data.files[0].reason, "vault_root_invalid");
    assert.equal(exStop.data.files[0].written, false);
    assert.equal(exStop.data.files[0].readbackVerified, false);
    assert.equal(fs.hooks.log.some((l) => l.op === "move" || l.op === "remove"), false);
    const stateAfterReparse = JSON.parse(prefs.get(STATE_KEY));
    assert.equal(stateAfterReparse.vaults.testvault?.files?.["item:ITEM0001"] ?? null, null);
  }
});

test("2.3.5: preserves human edits, same-length, CRLF, deleted targets, entity swaps, and unreadable targets before move", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args1 = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
  const args2 = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // Helper using buildUpgradeItems directly
  async function initUpdateEnv(keys = args1) {
    const { items, pdf1, pdf2 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    const rpc = makeRpc(server);
    const pv0 = await rpc.call("papervault", { action: "preview", ...keys });
    const ex0 = await rpc.call("papervault_export", { action: "execute", ...keys, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, keys.itemKeys.length);
    pdf1.getAnnotations()[0].annotationComment = "source update v2";
    pdf2.getAnnotations()[0].annotationComment = "source update two v2";
    const pv = await rpc.call("papervault", { action: "preview", ...keys });
    return { items, pdf1, pdf2, fs, prefs, rpc, ex0, pv };
  }

  // A1: Human edit during api.write(temp), same-length edit, CRLF edit, edit after temp readback
  for (const mode of ["append", "sameLength", "crlf", "afterTempRead", "entitySwapSameBytes", "targetDeleted", "targetSymlink", "targetUnreadable"]) {
    const { fs, prefs, rpc, ex0, pv } = await initUpdateEnv(args1);
    const rel = ex0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const origText = fs.text(target);
    const manifestBefore = JSON.parse(prefs.get(STATE_KEY)).vaults.testvault.files["item:ITEM0001"].exportedSha256;
    let replacement = origText + "\nHUMAN_EDIT\n";
    if (mode === "sameLength") replacement = origText.replace("Cross-Version", "Manual-Edited");
    if (mode === "crlf") replacement = origText.replaceAll("\n", "\r\n");
    assert.equal(replacement.length === origText.length, mode === "sameLength");

    let injected = false;
    const inject = (tempPath) => {
      if (injected) return;
      injected = true;
      if (mode === "entitySwapSameBytes") {
        fs.fileMeta.set(target, { entityId: "swapped-human-entity", finalPath: target });
      } else if (mode === "targetDeleted") {
        fs.files.delete(target);
        fs.fileMeta.delete(target);
      } else if (mode === "targetSymlink") {
        fs.symlinks.add(target);
        fs.reparsePoints.add(target);
      } else if (mode === "targetUnreadable") {
        fs.unreadable.add(target);
      } else {
        fs.files.set(target, new TextEncoder().encode(replacement));
      }
      void tempPath;
    };

    if (mode === "afterTempRead") {
      fs.hooks.beforeWrite = async (temp) => {
        if (temp.endsWith(".tmp")) inject(temp);
      };
    } else {
      fs.hooks.beforeWrite = async (temp) => {
        if (temp.endsWith(".tmp")) inject(temp);
      };
    }

    const res = await rpc.call("papervault_export", { action: "execute", ...args1, expectedDigest: pv.data.previewDigest });
    assert.equal(injected, true, mode);
    assert.equal(res.ok, true, mode);
    assert.equal(res.data.counts.verified, 0, mode + ": must NOT count overwritten as verified");
    if (mode === "targetUnreadable") {
      assert.equal(res.data.counts.failed, 1, mode);
      assert.equal(res.data.files[0].reason, "target_unverifiable_before_write", mode);
    } else {
      assert.equal(res.data.counts.conflict, 1, mode);
      assert.equal(res.data.files[0].written, false, mode);
      assert.equal(res.data.files[0].readbackVerified, false, mode);
      if (mode === "targetDeleted") {
        assert.equal(fs.existsSync(target), false, "deleted update target must NOT be recreated");
        assert.equal(res.data.files[0].reason, "target_removed_before_write");
      } else if (mode === "targetSymlink") {
        assert.equal(res.data.files[0].reason, "target_not_regular_file");
        assert.equal(fs.text(target), origText);
      } else if (mode === "entitySwapSameBytes") {
        assert.equal(res.data.files[0].reason, "target_replaced_before_write");
        assert.equal(fs.fileMeta.get(target)?.entityId, "swapped-human-entity");
      } else {
        assert.equal(fs.text(target), replacement, mode + " human bytes must be intact");
      }
    }
    const manifestAfter = JSON.parse(prefs.get(STATE_KEY)).vaults.testvault.files["item:ITEM0001"].exportedSha256;
    assert.equal(manifestAfter, manifestBefore, mode + " manifest must NOT claim human content");
    assert.equal(fs.listFiles().filter((p) => p.endsWith(".tmp")).length, 0, mode + " owned temp cleaned");
  }

  // A2: Multi-file between two files + create target appearing mid-write
  {
    const { fs, rpc, ex0, pv } = await initUpdateEnv(args2);
    const t2 = "/vault/" + ex0.data.files[1].relativePath;
    const human2 = fs.text(t2) + "\nBETWEEN_FILES_EDIT\n";
    let writes = 0;
    fs.hooks.beforeWrite = async (temp) => {
      if (temp.endsWith(".tmp")) {
        writes++;
        if (writes === 2) fs.files.set(t2, new TextEncoder().encode(human2));
      }
    };
    const res = await rpc.call("papervault_export", { action: "execute", ...args2, expectedDigest: pv.data.previewDigest });
    assert.equal(res.data.counts.verified, 1);
    assert.equal(res.data.counts.conflict, 1);
    assert.equal(fs.text(t2), human2);
    assert.equal(fs.text("/vault/" + ex0.data.files[0].relativePath).includes("source update v2"), true);
  }
});

test("2.3.5: protects foreign/swapped/tampered/unverified temp files from cleanup across error paths & resume while cleaning owned temps", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // B1 (2.4.1 fallback migrated): direct target writes have no temp file; inject at target
  // write / read-back / re-proof phases. Foreign .tmp and disputed content are never deleted,
  // and an unverified write is never claimed verified or registered in the manifest.
  for (const variant of ["replaceSubdir", "swapTargetDuringReadback", "tamperTargetDuringReadback", "reparseSubdir"]) {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const pv = await call("papervault", { action: "preview", ...args });
    const rel = pv.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const foreignTmp = "/vault/ZoteroManager/.foreign-leftover.tmp";
    let injected = false;
    const origWrite = fs.io.write;
    fs.io.write = async (p, d, o) => {
      const out = await origWrite(p, d, o);
      if (!injected && p === target) {
        // Plant a foreign leftover temp in the export directory created by the write.
        fs.files.set(foreignTmp, new TextEncoder().encode("FOREIGN_LEFTOVER"));
        fs.fileMeta.set(foreignTmp, { entityId: "foreign-leftover-ent", finalPath: foreignTmp });
        if (variant === "replaceSubdir") {
          injected = true;
          fs.dirMeta.set("/vault/ZoteroManager", { entityId: "replaced-subdir-entity", finalPath: "/vault/ZoteroManager" });
          fs.files.set(p, new TextEncoder().encode("FOREIGN_NEW_DIR_TARGET"));
          fs.fileMeta.set(p, { entityId: "foreign-target-ent", finalPath: p });
        } else if (variant === "reparseSubdir") {
          injected = true;
          fs.reparsePoints.add("/vault/ZoteroManager");
        }
      }
      return out;
    };
    const origRead = fs.io.read;
    fs.io.read = async (p, ...rest) => {
      const out = await origRead(p, ...rest);
      if (p === target && variant === "swapTargetDuringReadback" && !injected) {
        injected = true;
        fs.fileMeta.set(target, { entityId: "swapped-target-entity", finalPath: target });
      }
      if (p === target && variant === "tamperTargetDuringReadback" && !injected) {
        injected = true;
        fs.files.set(target, new TextEncoder().encode("TAMPERED_TARGET_BYTES"));
      }
      return out;
    };
    fs.hooks.log.length = 0;
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(injected, true, variant);
    assert.equal(fs.hooks.log.filter((l) => l.op === "remove").length, 0, variant + ": MUST NEVER delete disputed/foreign files");
    assert.equal(fs.hooks.log.filter((l) => l.op === "move").length, 0, variant);
    assert.equal(fs.text(foreignTmp), "FOREIGN_LEFTOVER", variant + ": foreign leftover temp must survive");
    assert.equal(ex.data.counts.verified, 0, variant);
    if (variant === "swapTargetDuringReadback") {
      assert.equal(ex.data.counts.conflict, 1, variant);
      assert.equal(ex.data.counts.failed, 0, variant);
    } else {
      assert.equal(ex.data.counts.failed, 1, variant);
    }
    assert.equal(ex.data.files[0].written, false, variant);
    assert.equal(ex.data.files[0].readbackVerified, false, variant);
    if (variant === "replaceSubdir") {
      assert.equal(fs.text(target), "FOREIGN_NEW_DIR_TARGET");
      assert.equal(ex.data.stopReason, "vault_root_changed");
    } else if (variant === "reparseSubdir") {
      assert.equal(ex.data.stopReason, "vault_root_invalid");
    } else if (variant === "swapTargetDuringReadback") {
      assert.equal(ex.data.stopReason, "target_replaced_before_write");
      assert.equal(ex.data.files[0].status, "conflict");
    } else if (variant === "tamperTargetDuringReadback") {
      assert.equal(ex.data.stopReason, "readback_mismatch");
      assert.equal(fs.text(target), "TAMPERED_TARGET_BYTES");
    }
    assert.equal((ex.data.leftoverTempCount ?? 0), 0, variant);
    assert.equal(JSON.stringify(ex).includes("/vault/"), false, variant + ": no local root leak");
    const manifestAfterVariant = JSON.parse(prefs.get(STATE_KEY));
    assert.equal(manifestAfterVariant.vaults.testvault?.files?.["item:ITEM0001"] ?? null, null, variant + ": unverified file must not be registered");
  }

  // B2: Concurrent file appears at the final target path right before the exclusive create
  // call -> refuses overwrite, preserves foreign bytes, reports conflict, zero remove.
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const pv = await call("papervault", { action: "preview", ...args });
    const target = "/vault/" + pv.data.files[0].relativePath;
    let collided = false;
    const origW = fs.io.write;
    fs.io.write = async (p, d, o) => {
      if (!collided && p === target) {
        collided = true;
        fs.files.set(p, new TextEncoder().encode("PREEXISTING_FOREIGN_FILE"));
        fs.fileMeta.set(p, { entityId: "preexisting-ent", finalPath: p });
      }
      return origW(p, d, o);
    };
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(collided, true);
    assert.equal(ex.data.counts.verified, 0);
    assert.equal(ex.data.counts.conflict, 1);
    assert.equal(ex.data.files[0].reason, "target_appeared_before_write");
    assert.equal(fs.text(target), "PREEXISTING_FOREIGN_FILE");
    assert.equal(fs.hooks.log.filter((l) => l.op === "remove").length, 0);
  }
});

test("2.3.5: resume and idempotencyKey retry never overwrite human edits or recreate deleted update targets, and preserve legacy bare activeTempPath", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // C1: Interrupted update job -> human edits OR deletes target before resume / idempotency retry
  for (const kind of ["edited_resume", "deleted_resume", "edited_idempotency_retry", "deleted_idempotency_retry"]) {
    const { items, pdf1 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    const { call } = makeRpc(server);
    const pv0 = await call("papervault", { action: "preview", ...args });
    const ex0 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
    const rel = ex0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    pdf1.getAnnotations()[0].annotationComment = "update v2";
    const pv1 = await call("papervault", { action: "preview", ...args });

    let preWriteSnap = null;
    const origSet = prefs.set.bind(prefs);
    prefs.set = (k, v) => {
      if (k === STATE_KEY && !preWriteSnap) {
        const j = JSON.parse(v).jobs.at(-1);
        if (j?.files?.[0]?.status === "pending" && j?.files?.[0]?.action === "update") preWriteSnap = v;
      }
      return origSet(k, v);
    };
    const exArgs = { action: "execute", ...args, expectedDigest: pv1.data.previewDigest, idempotencyKey: "res-upd-" + kind };
    const ex1 = await call("papervault_export", exArgs);
    prefs.set = origSet;
    assert.ok(preWriteSnap);

    // Restore pre-write interrupted snapshot
    const stObj = JSON.parse(preWriteSnap);
    stObj.jobs.at(-1).state = "interrupted";
    prefs.set(STATE_KEY, JSON.stringify(stObj));
    if (kind.startsWith("edited")) {
      fs.files.set(target, new TextEncoder().encode("HUMAN_OFFLINE_EDIT\n"));
    } else {
      fs.files.delete(target);
      fs.fileMeta.delete(target);
    }
    const res = await call(
      "papervault_export",
      kind.endsWith("resume") ? { action: "resume", jobId: ex1.data.jobId } : exArgs,
    );
    assert.equal(res.ok, true, kind);
    assert.equal(res.data.counts.verified, 0, kind);
    assert.equal(res.data.counts.conflict, 1, kind);
    if (kind.startsWith("edited")) {
      assert.equal(fs.text(target), "HUMAN_OFFLINE_EDIT\n", kind);
    } else {
      assert.equal(fs.existsSync(target), false, kind + ": deleted target must stay deleted");
      assert.equal(res.data.files[0].reason, "target_removed_before_write", kind);
    }
  }

  // C2: Real 2.3.4 XPI snapshot with bare activeTempPath (missing temp ownership identity) -> 2.3.5 finishes export AND preserves temp!
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const creator = makeRpc(loadHistoricalHandler("2.3.4"));
    const pv234 = await creator.call("papervault", { action: "preview", ...args });
    let preWriteSnap = null;
    const origSet = prefs.set.bind(prefs);
    prefs.set = (k, v) => {
      if (k === STATE_KEY && !preWriteSnap && JSON.parse(v).jobs[0]?.files?.every((f) => f.status === "pending")) preWriteSnap = v;
      return origSet(k, v);
    };
    const ex234 = await creator.call("papervault_export", { action: "execute", ...args, expectedDigest: pv234.data.previewDigest, idempotencyKey: "up-234-bare-tmp" });
    prefs.set = origSet;
    const rel = ex234.data.files[0].relativePath;
    const baseName = rel.split("/").pop();
    const bareTmp = `/vault/ZoteroManager/.${baseName}.${ex234.data.jobId}.abcdef12.tmp`;
    const stObj = JSON.parse(preWriteSnap);
    stObj.jobs[0].state = "interrupted";
    stObj.jobs[0].activeTempPath = bareTmp;

    fs.files.clear();
    fs.fileMeta.clear();
    fs.dirs.add("/vault/ZoteroManager");
    fs.files.set(bareTmp, new TextEncoder().encode("234_UNVERIFIED_TMP"));
    fs.fileMeta.set(bareTmp, { entityId: "234-tmp-ent", finalPath: bareTmp });
    prefs.set(STATE_KEY, JSON.stringify(stObj));
    fs.hooks.log.length = 0;

    const resumed = await makeRpc(server).call("papervault_export", { action: "resume", jobId: ex234.data.jobId });
    assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
    assert.equal(resumed.data.counts.verified, 1);
    assert.equal(fs.hooks.log.filter((l) => l.op === "remove" && l.path === bareTmp).length, 0);
    assert.equal(fs.text(bareTmp), "234_UNVERIFIED_TMP");
    assert.ok((resumed.data.leftoverTempCount ?? 0) >= 1);
  }

  // C3: Multi-file update interrupted after file 1 verified -> file 1 existingEntityId stays immutable so planDigest verifies cleanly!
  {
    const args2 = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
    const { items, pdf1, pdf2 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    const { call } = makeRpc(server);
    const pv0 = await call("papervault", { action: "preview", ...args2 });
    await call("papervault_export", { action: "execute", ...args2, expectedDigest: pv0.data.previewDigest });
    pdf1.getAnnotations()[0].annotationComment = "c3 after 1";
    pdf2.getAnnotations()[0].annotationComment = "c3 after 2";
    const pv1 = await call("papervault", { action: "preview", ...args2 });

    let midSnap = null;
    const origSet = prefs.set.bind(prefs);
    prefs.set = (k, v) => {
      if (k === STATE_KEY && !midSnap) {
        const j = JSON.parse(v).jobs.at(-1);
        if (j?.files?.[0]?.status === "verified" && j?.files?.[1]?.status === "pending") midSnap = v;
      }
      return origSet(k, v);
    };
    const ex1 = await call("papervault_export", { action: "execute", ...args2, expectedDigest: pv1.data.previewDigest, idempotencyKey: "c3-multi-upd-01" });
    prefs.set = origSet;
    assert.ok(midSnap);
    const stMid = JSON.parse(midSnap);
    stMid.jobs.at(-1).state = "interrupted";
    prefs.set(STATE_KEY, JSON.stringify(stMid));
    const target2 = "/vault/" + ex1.data.files[1].relativePath;
    fs.files.delete(target2);
    fs.fileMeta.delete(target2);
    const res = await call("papervault_export", { action: "resume", jobId: ex1.data.jobId });
    assert.equal(res.ok, true, JSON.stringify(res.rpc));
    assert.equal(res.data.counts.verified, 1);
    assert.equal(res.data.counts.conflict, 1);
    assert.equal(res.data.files[1].reason, "target_removed_before_write");
    assert.equal(fs.existsSync(target2), false);
  }
});

test("2.3.6/2.4.0: Win32 native handle lock protects update/cleanup while concurrent target overlap rejects cleanly", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // 1-3. Win32 exclusive temp handle (dwShareMode=0) + target FILE_SHARE_READ protects update against late target/temp races
  for (const symMode of ["sameLength", "differentBytes", "entitySwapSameBytes", "deleteTarget"]) {
    const { items, pdf1 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    const { call } = makeRpc(server);
    const pv0 = await call("papervault", { action: "preview", ...args });
    const ex0 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
    const target = "/vault/" + ex0.data.files[0].relativePath;
    const origText = fs.text(target);
    const origBytes = fs.bytes(target);
    const sameLenHuman = origText.replace("Cross-Version", "Manual-Edited");
    assert.notEqual(sameLenHuman, origText);
    assert.equal(sameLenHuman.length, origText.length);

    pdf1.getAnnotations()[0].annotationComment = "symmetric edit v2 " + symMode;
    const pv1 = await call("papervault", { action: "preview", ...args });
    let injectedSym = false;
    fs.hooks.beforeWrite = async (p) => {
      if (!injectedSym && p.endsWith(".tmp")) {
        injectedSym = true;
        if (symMode === "sameLength") {
          fs.files.set(target, new TextEncoder().encode(sameLenHuman));
        } else if (symMode === "differentBytes") {
          fs.files.set(target, new TextEncoder().encode(origText + "\nLATE_HUMAN_EDIT\n"));
        } else if (symMode === "entitySwapSameBytes") {
          fs.files.set(target, new Uint8Array(origBytes));
          fs.fileMeta.set(target, { entityId: "swapped-sym-entity", finalPath: target });
        } else if (symMode === "deleteTarget") {
          fs.files.delete(target);
          fs.fileMeta.delete(target);
        }
      }
    };
    const ex1 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest });
    assert.equal(injectedSym, true, symMode + ": Win32 handle test must trigger injection");
    assert.equal(ex1.data.counts.verified, 0, symMode);
    assert.equal(ex1.data.counts.conflict, 1, symMode);
    if (symMode === "sameLength") {
      assert.equal(ex1.data.files[0].reason, "target_changed_before_write");
      assert.equal(fs.text(target), sameLenHuman);
    } else if (symMode === "differentBytes") {
      assert.equal(ex1.data.files[0].reason, "target_changed_before_write");
      assert.equal(fs.text(target), origText + "\nLATE_HUMAN_EDIT\n");
    } else if (symMode === "entitySwapSameBytes") {
      assert.equal(ex1.data.files[0].reason, "target_replaced_before_write");
      assert.equal(fs.fileMeta.get(target)?.entityId, "swapped-sym-entity");
    } else if (symMode === "deleteTarget") {
      assert.equal(ex1.data.files[0].reason, "target_removed_before_write");
      assert.equal(fs.existsSync(target), false);
    }
    assert.equal(fs.listFiles().filter((p) => p.endsWith(".tmp")).length, 0, symMode + ": Win32 disposes temp");
  }

  // 4. Overlapping concurrent execute requests targeting the same target file must serialize/reject safely
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault", "/vault/ZoteroManager"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const pv = await call("papervault", { action: "preview", ...args });

    let releaseFirst = null;
    const firstEnteredWrite = new Promise((resolve) => {
      fs.hooks.beforeWrite = async (p) => {
        if (p.endsWith(".md")) {
          resolve();
          await new Promise((r) => { releaseFirst = r; });
        }
      };
    });
    const p1 = call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest, idempotencyKey: "overlap-key-01" });
    await firstEnteredWrite;
    const p2 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest, idempotencyKey: "overlap-key-02" });
    assert.equal(p2.ok, false);
    assert.equal(p2.rpc.data.code, "target_busy");
    assert.equal(p2.rpc.data.retryable, true);
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.equal(r1.data.counts.verified, 1);

    // Retrying p2 later with its expired previewDigest MUST still fail preview_stale
    const p2After = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest, idempotencyKey: "overlap-key-02" });
    assert.equal(p2After.ok, false);
    assert.equal(p2After.rpc.data.code, "preview_stale");
  }

  // 5. Same-directory concurrent non-overlapping targets must preserve BOTH manifest entries cleanly without clobbering
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault", "/vault/ZoteroManager"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const argsA = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };
    const argsB = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0002"], colors: ["yellow"], annotationTypes: ["highlight"] };
    const pvA = await call("papervault", { action: "preview", ...argsA });
    const pvB = await call("papervault", { action: "preview", ...argsB });
    let releaseA = null;
    const enteredA = new Promise((resolve) => {
      fs.hooks.beforeWrite = async (p) => {
        if (p.includes("ITEM0001")) {
          resolve();
          await new Promise((r) => { releaseA = r; });
        }
      };
    });
    const runA = call("papervault_export", { action: "execute", ...argsA, expectedDigest: pvA.data.previewDigest, idempotencyKey: "concurrent-item1" });
    await enteredA;
    const runB = await call("papervault_export", { action: "execute", ...argsB, expectedDigest: pvB.data.previewDigest, idempotencyKey: "concurrent-item2" });
    const resB = await runB;
    assert.equal(resB.ok, true);
    assert.equal(resB.data.counts.verified, 1);
    releaseA();
    const resA = await runA;
    assert.equal(resA.ok, true);
    assert.equal(resA.data.counts.verified, 1);

    const manifest = JSON.parse(prefs.get(STATE_KEY)).vaults.testvault.files;
    assert.ok(manifest["item:ITEM0001"], "ITEM0001 manifest entry must not be lost");
    assert.ok(manifest["item:ITEM0002"], "ITEM0002 manifest entry must not be lost");
  }
});

test("2.3.6: covers symmetric dir/reparse/create/temp-tamper timing, cleanup failure preservation, and interrupted foreign-temp resume", async () => {
  const cfg = (root) => JSON.stringify({ vaults: [{ name: "testvault", root }] });
  const args = { vault: "testvault", libraryID: 1, itemKeys: ["ITEM0001"], colors: ["yellow"], annotationTypes: ["highlight"] };

  // 1. Target appearing right before the exclusive create syscall for action="create" MUST conflict without overwriting
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const pv = await call("papervault", { action: "preview", ...args });
    const target = "/vault/" + pv.data.files[0].relativePath;
    let injectedAppear = false;
    const origWrite = fs.io.write;
    fs.io.write = async (p, d, o) => {
      if (!injectedAppear && p === target) {
        injectedAppear = true;
        fs.files.set(target, new TextEncoder().encode("APPEARED_AT_STAGE2_OR_4"));
        fs.fileMeta.set(target, { entityId: "appeared-create-ent", finalPath: target });
      }
      return origWrite(p, d, o);
    };
    fs.hooks.log.length = 0;
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(injectedAppear, true);
    assert.equal(ex.data.counts.verified, 0);
    assert.equal(ex.data.counts.conflict, 1);
    assert.equal(ex.data.files[0].reason, "target_appeared_before_write");
    assert.equal(fs.text(target), "APPEARED_AT_STAGE2_OR_4");
    assert.equal(fs.hooks.log.filter((l) => l.op === "move").length, 0);
  }

  // 2. Win32 directory entity replacement & cleanup failure preservation + 2.4.0 IOUtils safe degradation
  {
    const { items, pdf1 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    const { call } = makeRpc(server);
    const pv0 = await call("papervault", { action: "preview", ...args });
    const ex0 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
    const target = "/vault/" + ex0.data.files[0].relativePath;
    const human = fs.text(target) + "\nHUMAN_LOCK\n";
    pdf1.getAnnotations()[0].annotationComment = "cleanup fail test";
    const pv1 = await call("papervault", { action: "preview", ...args });
    fs.hooks.beforeWrite = async (p) => {
      if (p.endsWith(".tmp")) fs.files.set(target, new TextEncoder().encode(human));
    };
    fs.hooks.failDispose = true;
    const ex1 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest });
    fs.hooks.failDispose = false;
    assert.equal(ex1.data.counts.conflict, 1);
    assert.equal(ex1.data.files[0].reason, "target_changed_before_write");
    assert.equal(ex1.data.leftoverTempCount, 1);
    assert.equal(ex1.data.preservedTemps[0].reason, "cleanup_failed");
    assert.equal(fs.text(target), human);
  }

  // 3. 2.4.0 IOUtils safe degradation: refuses unguarded in-place overwrite & unguarded temp remove (eliminates all 4 Codex TOCTOU risks)
  {
    const { items, pdf1 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: false });
    const { call } = makeRpc(server);
    const pv0 = await call("papervault", { action: "preview", ...args });
    const ex0 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, 1);
    const target = "/vault/" + ex0.data.files[0].relativePath;
    const v1Bytes = fs.text(target);

    pdf1.getAnnotations()[0].annotationComment = "ioutils degraded update";
    const pv1 = await call("papervault", { action: "preview", ...args });
    assert.equal(pv1.data.counts.update, 0);
    assert.equal(pv1.data.counts.conflict, 1);
    assert.equal(pv1.data.files[0].conflictType, "overwrite_requires_native_lock");
    fs.hooks.log.length = 0;
    const ex1 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv1.data.previewDigest });
    assert.equal(ex1.data.counts.verified, 0);
    assert.equal(ex1.data.counts.conflict, 1);
    assert.equal(ex1.data.files[0].reason, "overwrite_requires_native_lock");
    assert.equal(fs.text(target), v1Bytes);
    assert.equal(fs.hooks.log.filter((l) => l.op === "write" || l.op === "move" || l.op === "remove").length, 0);
  }

  // 4. A concurrent creator with identical bytes still owns its own file.
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: false });
    const { call } = makeRpc(server);
    const pv = await call("papervault", { action: "preview", ...args });
    const target = "/vault/" + pv.data.files[0].relativePath;
    let raced = false;
    const write = fs.io.write;
    fs.io.write = async (dest, bytes, options) => {
      if (!raced && dest === target) {
        raced = true;
        fs.files.set(target, new Uint8Array(bytes));
        fs.fileMeta.set(target, { entityId: "raced-identical-ent", finalPath: target });
      }
      return write(dest, bytes, options);
    };
    fs.hooks.log.length = 0;
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(raced, true);
    assert.equal(ex.data.counts.verified, 0);
    assert.equal(ex.data.counts.conflict, 1);
    assert.equal(ex.data.files[0].reason, "target_appeared_before_write");
    assert.equal(ex.data.files[0].written, false);
    assert.equal(fs.hooks.log.filter((l) => l.op === "remove").length, 0);
    assert.equal(ex.data.leftoverTempCount ?? 0, 0);
  }

  // 5. 2.4.0 Win32 missing file index (FAT32/exFAT entityId: null) refuses unguarded overwrite with entity_identity_unavailable
  {
    const { items, pdf1 } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([[WRITE_KEY, true], [VAULTS_KEY, cfg("/vault")]]);
    setupResearchEnv({ items, fs, prefs, win32: true });
    const { call } = makeRpc(server);
    const pv0 = await call("papervault", { action: "preview", ...args });
    const ex0 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
    const target = "/vault/" + ex0.data.files[0].relativePath;
    fs.fileMeta.set(target, { entityId: null, finalPath: target });
    pdf1.getAnnotations()[0].annotationComment = "fat32 zero index";
    const pv1 = await call("papervault", { action: "preview", ...args });
    assert.equal(pv1.data.counts.conflict, 1);
    assert.equal(pv1.data.files[0].conflictType, "entity_identity_unavailable");
  }
});

// ---------------------------------------------------------------------------
// 2.4.2 PaperVault fallback identity/path proof regressions
// ---------------------------------------------------------------------------

function p242Args(itemKeys = ["ITEM0001"]) {
  return { vault: "testvault", libraryID: 1, itemKeys, colors: ["yellow"], annotationTypes: ["highlight"] };
}

function p242ManifestItem(prefs, itemKey = "ITEM0001") {
  const raw = prefs.get(STATE_KEY);
  if (!raw) return null;
  const state = JSON.parse(raw);
  for (const slot of Object.values(state.vaults ?? {})) {
    if (slot && slot.files && slot.files["item:" + itemKey]) return slot.files["item:" + itemKey];
  }
  return null;
}

async function p242ExpectedDocBytes(itemKey, args = p242Args([itemKey])) {
  const { items } = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);
  const pv = await call("papervault", { action: "preview", ...args });
  const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
  assert.equal(ex.data.counts.verified, 1, "fixture expected doc generation");
  const row = ex.data.files.find((f) => f.itemKey === itemKey);
  return fs.text("/vault/" + row.relativePath);
}

test("2.4.2: fallback preview rejects missing directory identity/finalPath with recovery guidance and zero writes", async () => {
  const cases = [
    {
      name: "host-never-provides-capability",
      makeFs: () => makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: false }),
      subdirInitiallyExists: false,
    },
    {
      name: "parent-never-provides-capability",
      makeFs: () => makeFs({ dirs: ["/"], files: {}, autoEntityIds: false }),
      subdirInitiallyExists: false,
    },
    {
      name: "root-entity-missing",
      makeFs: () => {
        const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
        fs.dirMeta.set("/vault", { finalPath: "/vault" });
        return fs;
      },
      subdirInitiallyExists: false,
    },
    {
      name: "root-finalpath-missing",
      makeFs: () => {
        const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
        fs.dirMeta.set("/vault", { entityId: "root-without-finalpath" });
        return fs;
      },
      subdirInitiallyExists: false,
    },
    {
      name: "subdir-entity-missing",
      makeFs: () => {
        const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
        fs.dirs.add("/vault/ZoteroManager");
        fs.dirMeta.set("/vault/ZoteroManager", { finalPath: "/vault/ZoteroManager" });
        return fs;
      },
      subdirInitiallyExists: true,
    },
    {
      name: "subdir-finalpath-missing",
      makeFs: () => {
        const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
        fs.dirs.add("/vault/ZoteroManager");
        fs.dirMeta.set("/vault/ZoteroManager", { entityId: "subdir-without-finalpath" });
        return fs;
      },
      subdirInitiallyExists: true,
    },
  ];
  for (const c of cases) {
    const { items } = buildUpgradeItems();
    const fs = c.makeFs();
    const prefs = new Map([
      [WRITE_KEY, true],
      [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    ]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const args = p242Args();
    const pv = await call("papervault", { action: "preview", ...args });
    assert.equal(pv.ok, true, c.name);
    assert.equal(pv.data.counts.create, 0, c.name);
    assert.equal(pv.data.counts.conflict, 1, c.name);
    assert.equal(pv.data.files[0].action, "conflict", c.name);
    assert.equal(pv.data.files[0].conflictType, "entity_identity_unavailable", c.name);
    assert.equal(pv.data.capability.fallbackSafeCreate, false, c.name);
    assert.equal(pv.data.capability.reason, "entity_identity_unavailable", c.name);
    assert.match(String(pv.data.capability.recoveryAction), /preview_again/, c.name);
    assert.equal(fs.hooks.log.length, 0, c.name);
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(ex.ok, true, c.name + " " + JSON.stringify(ex.rpc));
    assert.equal(ex.data.counts.verified, 0, c.name);
    assert.equal(ex.data.counts.conflict, 1, c.name);
    assert.equal(ex.data.files[0].status, "conflict", c.name);
    assert.equal(ex.data.files[0].reason, "entity_identity_unavailable", c.name);
    assert.equal(ex.data.files[0].written, false, c.name);
    assert.equal(ex.data.files[0].readbackVerified, false, c.name);
    assert.equal(fs.hooks.log.filter((l) => ["write", "mkdir", "move", "remove"].includes(l.op)).length, 0, c.name);
    assert.equal(fs.listFiles().length, 0, c.name);
    assert.equal(fs.existsSync("/vault/ZoteroManager"), c.subdirInitiallyExists, c.name);
    assert.equal(p242ManifestItem(prefs), null, c.name);
  }
  {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const origStat = fs.io.stat;
    fs.io.stat = async (p) => {
      if (p === "/vault") throw new Error("probe boom");
      return origStat(p);
    };
    const prefs = new Map([
      [WRITE_KEY, true],
      [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    ]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const pv = await call("papervault", { action: "preview", ...p242Args() });
    assert.equal(pv.ok, false);
    assert.equal(pv.rpc.data.code, "vault_root_invalid");
    assert.equal(fs.hooks.log.filter((l) => ["write", "mkdir", "move", "remove"].includes(l.op)).length, 0);
    assert.equal(fs.listFiles().length, 0);
  }
});

test("2.4.2: fallback write precheck rejects lost identity or failed probes before any write", async () => {
  const variants = [
    {
      name: "root-entity-lost",
      expected: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirMeta.set("/vault", { finalPath: "/vault" });
      },
    },
    {
      name: "root-finalpath-lost",
      expected: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirMeta.set("/vault", { entityId: "root-only" });
      },
    },
    {
      name: "subdir-entity-lost",
      expected: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirs.add("/vault/ZoteroManager");
        fs.dirMeta.set("/vault/ZoteroManager", { finalPath: "/vault/ZoteroManager" });
      },
    },
    {
      name: "subdir-finalpath-lost",
      expected: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirs.add("/vault/ZoteroManager");
        fs.dirMeta.set("/vault/ZoteroManager", { entityId: "subdir-only" });
      },
    },
    {
      name: "root-probe-throws",
      expected: "vault_root_invalid",
      mutate(fs) {
        const origStat = fs.io.stat;
        fs.io.stat = async (p) => {
          if (p === "/vault") throw new Error("probe boom");
          return origStat(p);
        };
      },
    },
  ];
  for (const v of variants) {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([
      [WRITE_KEY, true],
      [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    ]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const args = p242Args();
    const pv = await call("papervault", { action: "preview", ...args });
    assert.equal(pv.ok, true, v.name);
    assert.equal(pv.data.counts.create, 1, v.name);
    const target = "/vault/" + pv.data.files[0].relativePath;
    let injected = false;
    const origStat = fs.io.stat;
    fs.io.stat = async (p) => {
      if (!injected && p === target) {
        injected = true;
        v.mutate(fs, target);
      }
      return origStat(p);
    };
    fs.hooks.log.length = 0;
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(injected, true, v.name + ": injection must hit write precheck phase");
    assert.equal(ex.ok, true, v.name + " " + JSON.stringify(ex.rpc));
    assert.equal(ex.data.counts.verified, 0, v.name);
    const expectStatus = v.name === "root-probe-throws" ? "pending" : "failed";
    assert.equal(ex.data.counts.failed, expectStatus === "failed" ? 1 : 0, v.name);
    assert.equal(ex.data.counts.pending, expectStatus === "pending" ? 1 : 0, v.name);
    assert.equal(ex.data.files[0].status, expectStatus, v.name);
    assert.equal(ex.data.files[0].reason, v.expected, v.name);
    assert.equal(ex.data.files[0].written, false, v.name);
    assert.equal(ex.data.files[0].readbackVerified, false, v.name);
    assert.equal(ex.data.files[0].requiresPreview, true, v.name);
    assert.equal(ex.data.stoppedEarly, true, v.name);
    assert.equal(ex.data.stopReason, v.expected, v.name);
    assert.equal(ex.data.requiresPreview, true, v.name);
    assert.equal(ex.data.actionRequired, "preview", v.name);
    assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 0, v.name);
    if (v.name !== "root-probe-throws") {
      assert.equal(fs.hooks.log.filter((l) => l.op === "mkdir").length, 0, v.name);
    }
    assert.equal(fs.listFiles().length, 0, v.name);
    assert.equal(p242ManifestItem(prefs), null, v.name);
    assert.equal(JSON.stringify(ex).includes("/vault/"), false, v.name);
  }
});

test("2.4.2: fallback post-write and final-readback injections are detected without claiming or advancing manifest", async () => {
  const scenarios = [
    {
      name: "post-write-target-entity-missing",
      apply: "writeAfter",
      status: "failed",
      reason: "entity_identity_unavailable",
      mutate(fs, target) {
        fs.fileMeta.set(target, { finalPath: target });
      },
    },
    {
      name: "post-write-target-finalpath-missing",
      apply: "writeAfter",
      status: "failed",
      reason: "entity_identity_unavailable",
      mutate(fs, target) {
        fs.fileMeta.set(target, { entityId: "target-without-finalpath" });
      },
    },
    {
      name: "post-write-root-entity-missing",
      apply: "writeAfter",
      status: "failed",
      reason: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirMeta.set("/vault", { finalPath: "/vault" });
      },
    },
    {
      name: "post-write-subdir-entity-missing",
      apply: "writeAfter",
      status: "failed",
      reason: "entity_identity_unavailable",
      mutate(fs, target, subdir) {
        fs.dirMeta.set(subdir, { finalPath: subdir });
      },
    },
    {
      name: "post-write-subdir-finalpath-missing",
      apply: "writeAfter",
      status: "failed",
      reason: "entity_identity_unavailable",
      mutate(fs, target, subdir) {
        fs.dirMeta.set(subdir, { entityId: "post-write-subdir-only" });
      },
    },
    {
      name: "post-write-subdir-entity-swapped",
      apply: "writeAfter",
      status: "failed",
      reason: "vault_root_changed",
      mutate(fs, target, subdir) {
        fs.dirMeta.set(subdir, { entityId: "post-write-new-subdir", finalPath: subdir });
      },
    },
    {
      name: "last-read-target-entity-swapped",
      apply: "read2",
      status: "conflict",
      reason: "target_replaced_before_write",
      mutate(fs, target) {
        fs.fileMeta.set(target, { entityId: "last-read-swapped-target", finalPath: target });
      },
    },
    {
      name: "last-read-config-switched",
      apply: "read2",
      status: "failed",
      reason: "vault_root_changed",
      mutate(fs, target, subdir, prefs) {
        prefs.set(VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vaultB" }] }));
      },
    },
    {
      name: "last-read-subdir-entity-swapped",
      apply: "read2",
      status: "failed",
      reason: "vault_root_changed",
      mutate(fs, target, subdir) {
        fs.dirMeta.set(subdir, { entityId: "last-read-new-subdir", finalPath: subdir });
      },
    },
    {
      name: "last-read-subdir-reparse-added",
      apply: "read2",
      status: "failed",
      reason: "vault_root_invalid",
      mutate(fs, target, subdir) {
        fs.reparsePoints.add(subdir);
      },
    },
    {
      name: "last-read-subdir-deleted",
      apply: "read2",
      status: "failed",
      reason: "vault_root_changed",
      mutate(fs, target, subdir) {
        fs.dirs.delete(subdir);
        fs.dirMeta.delete(subdir);
      },
    },
    {
      name: "last-read-target-deleted",
      apply: "read2",
      status: "failed",
      reason: "readback_mismatch",
      mutate(fs, target) {
        fs.files.delete(target);
        fs.fileMeta.delete(target);
      },
    },
    {
      name: "last-read-target-entity-missing",
      apply: "read2",
      status: "failed",
      reason: "entity_identity_unavailable",
      mutate(fs, target) {
        fs.fileMeta.set(target, { finalPath: target });
      },
    },
    {
      name: "first-read-same-entity-content-tampered",
      apply: "read1",
      status: "failed",
      reason: "readback_mismatch",
      mutate(fs, target) {
        fs.files.set(target, new TextEncoder().encode("TAMPERED_SAME_ENTITY_BYTES"));
      },
    },
  ];
  for (const s of scenarios) {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([
      [WRITE_KEY, true],
      [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    ]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const args = p242Args();
    const pv = await call("papervault", { action: "preview", ...args });
    assert.equal(pv.ok, true, s.name);
    const rel = pv.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const subdir = "/vault/ZoteroManager";
    let injected = false;
    let injectedAt = "";
    let targetReads = 0;
    let targetWrites = 0;
    const origRead = fs.io.read;
    fs.io.read = async (p, ...rest) => {
      const out = await origRead(p, ...rest);
      if (p === target) {
        targetReads++;
        if (!injected && s.apply === "read" + targetReads) {
          injected = true;
          injectedAt = "read:" + targetReads;
          s.mutate(fs, target, subdir, prefs);
        }
      }
      return out;
    };
    const origWrite = fs.io.write;
    fs.io.write = async (p, d, o) => {
      const out = await origWrite(p, d, o);
      if (p === target) {
        targetWrites++;
        if (!injected && s.apply === "writeAfter") {
          injected = true;
          injectedAt = "write:" + targetWrites;
          s.mutate(fs, target, subdir, prefs);
        }
      }
      return out;
    };
    fs.hooks.log.length = 0;
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(ex.ok, true, s.name + " " + JSON.stringify(ex.rpc));
    assert.equal(injected, true, s.name);
    assert.equal(targetWrites, 1, s.name);
    if (s.apply === "writeAfter") {
      assert.equal(injectedAt, "write:1", s.name);
    } else {
      assert.equal(injectedAt, s.apply === "read1" ? "read:1" : "read:2", s.name);
    }
    assert.equal(ex.data.counts.verified, 0, s.name);
    assert.equal(ex.data.files[0].status, s.status, s.name);
    assert.equal(ex.data.files[0].reason, s.reason, s.name);
    assert.equal(ex.data.files[0].written, false, s.name);
    assert.equal(ex.data.files[0].readbackVerified, false, s.name);
    assert.equal(ex.data.files[0].requiresPreview, true, s.name);
    assert.equal(ex.data.stoppedEarly, true, s.name);
    assert.equal(ex.data.stopReason, s.reason, s.name);
    assert.equal(ex.data.requiresPreview, true, s.name);
    assert.equal(ex.data.actionRequired, "preview", s.name);
    assert.equal(p242ManifestItem(prefs), null, s.name);
    assert.equal(fs.hooks.log.filter((l) => l.op === "remove" || l.op === "move").length, 0, s.name);
    assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 1, s.name);
    if (s.name === "last-read-target-entity-swapped") {
      assert.equal(ex.data.files[0].existingSha256, pv.data.files[0].sourceDigest, s.name);
      assert.ok(fs.bytes(target), s.name + ": displaced target bytes must remain on disk");
    }
    if (s.name === "first-read-same-entity-content-tampered") {
      assert.equal(fs.text(target), "TAMPERED_SAME_ENTITY_BYTES", s.name);
      assert.ok(targetReads >= 2, s.name);
    }
    if (s.name === "last-read-config-switched") {
      assert.equal(fs.existsSync("/vaultB/ZoteroManager"), false, s.name);
      assert.ok(fs.bytes(target), s.name);
    }
    assert.equal(JSON.stringify(ex).includes("/vault/"), false, s.name);
  }
});

test("2.4.2: multi-file stop preserves first outcome, blocks same-key replay writes, and blocks resume claiming requiresPreview targets", async () => {
  const expectedDoc2 = await p242ExpectedDocBytes("ITEM0002", p242Args(["ITEM0002"]));
  const { items } = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);
  const args = p242Args(["ITEM0001", "ITEM0002"]);
  const pv = await call("papervault", { action: "preview", ...args });
  assert.equal(pv.ok, true);
  assert.equal(pv.data.counts.create, 2);
  const rel1 = pv.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = pv.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  let reads1 = 0;
  let injected = false;
  const origRead = fs.io.read;
  fs.io.read = async (p, ...rest) => {
    const out = await origRead(p, ...rest);
    if (p === target1) {
      reads1++;
      if (!injected && reads1 === 2) {
        injected = true;
        fs.fileMeta.set(target1, { entityId: "multi-stop-swapped", finalPath: target1 });
      }
    }
    return out;
  };
  fs.hooks.log.length = 0;
  const ex = await call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "p242-multi-stop-01",
  });
  assert.equal(ex.ok, true, JSON.stringify(ex.rpc));
  assert.equal(injected, true);
  assert.equal(ex.data.counts.verified, 0);
  assert.equal(ex.data.counts.conflict, 1);
  assert.equal(ex.data.counts.pending, 1);
  assert.equal(ex.data.counts.failed, 0);
  assert.equal(ex.data.stoppedEarly, true);
  assert.equal(ex.data.stopReason, "target_replaced_before_write");
  assert.equal(ex.data.files[0].status, "conflict");
  assert.equal(ex.data.files[0].reason, "target_replaced_before_write");
  assert.equal(ex.data.files[0].written, false);
  assert.equal(ex.data.files[1].status, "pending");
  assert.equal(ex.data.files[1].reason, "target_replaced_before_write");
  assert.equal(ex.data.files[1].requiresPreview, true);
  assert.equal(ex.data.files[1].written, false);
  assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 1);
  assert.equal(fs.existsSync(target2), false);
  assert.equal(p242ManifestItem(prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(prefs, "ITEM0002"), null);

  const logAfterFirst = fs.hooks.log.length;
  const replay = await call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "p242-multi-stop-01",
  });
  assert.equal(replay.ok, true, JSON.stringify(replay.rpc));
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(replay.data.executed, false);
  assert.equal(fs.hooks.log.length, logAfterFirst, "replay must not write anything");
  assert.equal(p242ManifestItem(prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(prefs, "ITEM0002"), null);

  fs.files.set(target2, new TextEncoder().encode(expectedDoc2));
  fs.fileMeta.set(target2, { entityId: "preseeded-identical-target2", finalPath: target2 });
  const persisted = JSON.parse(prefs.get(STATE_KEY));
  const job = persisted.jobs.find((j) => j.idempotencyKey === "p242-multi-stop-01");
  job.state = "interrupted";
  prefs.set(STATE_KEY, JSON.stringify(persisted));
  fs.hooks.log.length = 0;
  setupResearchEnv({ items, fs, prefs });
  const restarted = makeRpc(server);
  const resumed = await restarted.call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  assert.equal(resumed.data.counts.failed, 1);
  assert.equal(resumed.data.files[1].status, "failed");
  assert.equal(resumed.data.files[1].reason, "target_replaced_before_write");
  assert.equal(resumed.data.files[1].requiresPreview, true);
  assert.equal(resumed.data.files[1].written, false);
  assert.equal(resumed.data.files[1].readbackVerified, false);
  assert.equal(resumed.data.stoppedEarly, true);
  assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(fs.text(target2), expectedDoc2);
  assert.equal(p242ManifestItem(prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(prefs, "ITEM0002"), null);
});

test("2.4.2: interrupted disputed written target is never reclaimed by resume or a fresh preview", async () => {
  const { items } = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);
  const args = p242Args();
  const pv = await call("papervault", { action: "preview", ...args });
  assert.equal(pv.ok, true);
  const rel = pv.data.files[0].relativePath;
  const target = "/vault/" + rel;
  let injected = false;
  const origWrite = fs.io.write;
  fs.io.write = async (p, d, o) => {
    const out = await origWrite(p, d, o);
    if (!injected && p === target) {
      injected = true;
      fs.fileMeta.set(target, { finalPath: target });
    }
    return out;
  };
  const ex = await call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "p242-disputed-resume-01",
  });
  assert.equal(ex.ok, true, JSON.stringify(ex.rpc));
  assert.equal(injected, true);
  assert.equal(ex.data.files[0].status, "failed");
  assert.equal(ex.data.files[0].reason, "entity_identity_unavailable");
  assert.equal(ex.data.files[0].requiresPreview, true);
  assert.equal(ex.data.stoppedEarly, true);
  assert.ok(fs.bytes(target));
  const bytesAfterFailure = new Uint8Array(fs.bytes(target));
  assert.equal(p242ManifestItem(prefs), null);

  const logAfterFailure = fs.hooks.log.length;
  const replay = await call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "p242-disputed-resume-01",
  });
  assert.equal(replay.ok, true, JSON.stringify(replay.rpc));
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(fs.hooks.log.length, logAfterFailure);
  assert.equal(p242ManifestItem(prefs), null);

  fs.fileMeta.set(target, { entityId: "restored-after-failure", finalPath: target });
  const persisted = JSON.parse(prefs.get(STATE_KEY));
  const job = persisted.jobs.find((j) => j.idempotencyKey === "p242-disputed-resume-01");
  job.state = "interrupted";
  prefs.set(STATE_KEY, JSON.stringify(persisted));
  fs.hooks.log.length = 0;
  setupResearchEnv({ items, fs, prefs });
  const restarted = makeRpc(server);
  const resumed = await restarted.call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.failed, 1);
  assert.equal(resumed.data.files[0].status, "failed");
  assert.equal(resumed.data.files[0].reason, "entity_identity_unavailable");
  assert.equal(resumed.data.files[0].requiresPreview, true);
  assert.equal(resumed.data.files[0].written, false);
  assert.equal(resumed.data.files[0].readbackVerified, false);
  assert.equal(resumed.data.stoppedEarly, true);
  assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.deepEqual(new Uint8Array(fs.bytes(target)), bytesAfterFailure);
  assert.equal(p242ManifestItem(prefs), null);

  const freshPv = await restarted.call("papervault", { action: "preview", ...args });
  assert.equal(freshPv.ok, true);
  assert.equal(freshPv.data.counts.no_change, 0);
  assert.equal(freshPv.data.counts.conflict, 1);
  assert.equal(freshPv.data.files[0].conflictType, "unknown_file");
});

test("2.4.2: no_change requires matching manifest/current entity and rejects legacy unverifiable manifests", async () => {
  const { items } = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items, fs, prefs });
  const { call } = makeRpc(server);
  const args = p242Args();
  const pv = await call("papervault", { action: "preview", ...args });
  assert.equal(pv.ok, true);
  assert.equal(pv.data.counts.create, 1);
  assert.equal(pv.data.capability ?? null, null);
  const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
  assert.equal(ex.ok, true, JSON.stringify(ex.rpc));
  assert.equal(ex.data.counts.verified, 1);
  assert.equal(ex.data.files[0].readbackVerified, true);
  const rel = ex.data.files[0].relativePath;
  const target = "/vault/" + rel;
  const entity = fs.fileMeta.get(target).entityId;
  const entry = p242ManifestItem(prefs);
  assert.equal(entry.targetEntityId, entity);
  const bytes = new Uint8Array(fs.bytes(target));

  const pv2 = await call("papervault", { action: "preview", ...args });
  assert.equal(pv2.data.counts.no_change, 1);
  assert.equal(pv2.data.files[0].action, "no_change");
  const logBeforeNoChange = fs.hooks.log.length;
  const ex2 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv2.data.previewDigest });
  assert.equal(ex2.ok, true);
  assert.equal(ex2.data.counts.skipped, 1);
  assert.equal(ex2.data.counts.verified, 0);
  assert.equal(fs.hooks.log.length, logBeforeNoChange);

  fs.files.set(target, new Uint8Array(bytes));
  fs.fileMeta.set(target, { entityId: "same-bytes-new-entity", finalPath: target });
  const pv3 = await call("papervault", { action: "preview", ...args });
  assert.equal(pv3.ok, true);
  assert.equal(pv3.data.counts.no_change, 0);
  assert.equal(pv3.data.counts.conflict, 1);
  assert.equal(pv3.data.files[0].conflictType, "target_replaced_before_write");
  const logBeforeReplaceExec = fs.hooks.log.length;
  const ex3 = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv3.data.previewDigest });
  assert.equal(ex3.ok, true);
  assert.equal(ex3.data.counts.verified, 0);
  assert.equal(ex3.data.counts.conflict, 1);
  assert.equal(fs.hooks.log.length, logBeforeReplaceExec);
  assert.deepEqual(new Uint8Array(fs.bytes(target)), bytes);
  assert.equal(p242ManifestItem(prefs).targetEntityId, entity);

  fs.fileMeta.set(target, { finalPath: target });
  const pv4 = await call("papervault", { action: "preview", ...args });
  assert.equal(pv4.data.counts.no_change, 0);
  assert.equal(pv4.data.counts.conflict, 1);
  assert.equal(pv4.data.files[0].conflictType, "entity_identity_unavailable");

  fs.fileMeta.set(target, { entityId: entity, finalPath: target });
  const legacyState = JSON.parse(prefs.get(STATE_KEY));
  for (const slot of Object.values(legacyState.vaults)) {
    if (slot && slot.files && slot.files["item:ITEM0001"]) {
      slot.files["item:ITEM0001"].targetEntityId = null;
    }
  }
  prefs.set(STATE_KEY, JSON.stringify(legacyState));
  const pv5 = await call("papervault", { action: "preview", ...args });
  assert.equal(pv5.data.counts.no_change, 0);
  assert.equal(pv5.data.counts.conflict, 1);
  assert.equal(pv5.data.files[0].conflictType, "entity_identity_unavailable");
  assert.equal(pv5.data.capability.fallbackSafeCreate, false);
});

test("2.4.2: fallback writeOneFile inner precheck catches capability loss after directory setup", async () => {
  const variants = [
    {
      name: "root-entity-lost-after-mkdir",
      expected: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirMeta.set("/vault", { finalPath: "/vault" });
      },
    },
    {
      name: "subdir-entity-lost-after-mkdir",
      expected: "entity_identity_unavailable",
      mutate(fs) {
        fs.dirMeta.set("/vault/ZoteroManager", { finalPath: "/vault/ZoteroManager" });
      },
    },
    {
      name: "root-probe-throws-after-mkdir",
      expected: "vault_root_invalid",
      mutate(fs) {
        const prev = fs.io.stat;
        fs.io.stat = async (p) => {
          if (p === "/vault") throw new Error("probe boom after mkdir");
          return prev(p);
        };
      },
    },
  ];
  for (const v of variants) {
    const { items } = buildUpgradeItems();
    const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
    const prefs = new Map([
      [WRITE_KEY, true],
      [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    ]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const args = p242Args();
    const pv = await call("papervault", { action: "preview", ...args });
    assert.equal(pv.ok, true, v.name);
    let injected = false;
    const origMkdir = fs.io.makeDirectory;
    fs.io.makeDirectory = async (p, o) => {
      const out = await origMkdir(p, o);
      if (!injected && p === "/vault/ZoteroManager") {
        injected = true;
        v.mutate(fs);
      }
      return out;
    };
    fs.hooks.log.length = 0;
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(injected, true, v.name);
    assert.equal(ex.ok, true, v.name + " " + JSON.stringify(ex.rpc));
    assert.equal(ex.data.counts.verified, 0, v.name);
    assert.equal(ex.data.counts.failed, 1, v.name);
    assert.equal(ex.data.files[0].status, "failed", v.name);
    assert.equal(ex.data.files[0].reason, v.expected, v.name);
    assert.equal(ex.data.files[0].written, false, v.name);
    assert.equal(ex.data.files[0].readbackVerified, false, v.name);
    assert.equal(ex.data.files[0].requiresPreview, true, v.name);
    assert.equal(ex.data.stoppedEarly, true, v.name);
    assert.equal(ex.data.stopReason, v.expected, v.name);
    assert.equal(fs.hooks.log.filter((l) => l.op === "write").length, 0, v.name);
    assert.equal(fs.listFiles().length, 0, v.name);
    assert.equal(p242ManifestItem(prefs), null, v.name);
  }
});

test("2.4.2: reliable fallback host still creates into existing or absent vault roots and records verifiable manifest", async () => {
  for (const rootExists of [true, false]) {
    const name = rootExists ? "existing-root" : "absent-root";
    const { items } = buildUpgradeItems();
    const fs = makeFs({
      dirs: rootExists ? ["/", "/vault"] : ["/"],
      files: {},
      autoEntityIds: true,
    });
    const prefs = new Map([
      [WRITE_KEY, true],
      [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    ]);
    setupResearchEnv({ items, fs, prefs });
    const { call } = makeRpc(server);
    const args = p242Args();
    const pv = await call("papervault", { action: "preview", ...args });
    assert.equal(pv.ok, true, name);
    assert.equal(pv.data.counts.create, 1, name);
    assert.equal(pv.data.capability ?? null, null, name);
    const ex = await call("papervault_export", { action: "execute", ...args, expectedDigest: pv.data.previewDigest });
    assert.equal(ex.ok, true, name + " " + JSON.stringify(ex.rpc));
    assert.equal(ex.data.counts.verified, 1, name);
    assert.equal(ex.data.files[0].status, "verified", name);
    assert.equal(ex.data.files[0].written, true, name);
    assert.equal(ex.data.files[0].readbackVerified, true, name);
    assert.equal(ex.data.files[0].reason, null, name);
    const target = "/vault/" + ex.data.files[0].relativePath;
    const bytes = fs.bytes(target);
    assert.ok(bytes, name);
    const entity = fs.fileMeta.get(target)?.entityId ?? null;
    assert.ok(typeof entity === "string" && entity.length > 0, name);
    const rootId = fs.dirMeta.get("/vault")?.entityId ?? null;
    const subId = fs.dirMeta.get("/vault/ZoteroManager")?.entityId ?? null;
    assert.ok(typeof rootId === "string" && rootId.length > 0, name);
    assert.ok(typeof subId === "string" && subId.length > 0, name);
    const entry = p242ManifestItem(prefs);
    assert.equal(entry.targetEntityId, entity, name);
    assert.equal(entry.vaultRootEntityId, rootId, name);
    assert.equal(entry.subdirEntityId, subId, name);
    assert.equal(entry.exportedSha256, pv.data.files[0].sourceDigest, name);
    assert.equal(fs.hooks.log.filter((l) => l.op === "write" && l.path === target).length, 1, name);
    assert.equal(fs.listFiles().filter((p) => p.endsWith(".tmp")).length, 0, name);
    const again = await call("papervault", { action: "preview", ...args });
    assert.equal(again.ok, true, name);
    assert.equal(again.data.counts.no_change, 1, name);
  }
});

// ---------------------------------------------------------------------------
// 2.4.3 file ownership and recovery consistency regressions
// ---------------------------------------------------------------------------

const p243Sha = (text) => createHash("sha256").update(new TextEncoder().encode(text)).digest("hex");

function p243Args(itemKeys = ["ITEM0001"]) {
  return { vault: "testvault", libraryID: 1, itemKeys, colors: ["yellow"], annotationTypes: ["highlight"] };
}

function p243Env(options = {}) {
  const built = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files: {}, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
  ]);
  setupResearchEnv({ items: built.items, fs, prefs, win32: options.win32 !== false });
  const { call } = makeRpc(server);
  return { ...built, fs, prefs, call, args: p243Args(options.itemKeys ?? ["ITEM0001"]) };
}

async function p243CapturePendingSnapshot(env, args, extra = {}) {
  const pv = await env.call("papervault", { action: "preview", ...args });
  assert.equal(pv.ok, true, JSON.stringify(pv.rpc));
  let snap = null;
  const origSet = env.prefs.set.bind(env.prefs);
  env.prefs.set = (k, v) => {
    if (k === STATE_KEY && !snap) {
      try {
        const st = JSON.parse(v);
        const job = st.jobs?.at(-1);
        if (
          job &&
          Array.isArray(job.files) &&
          job.files.some((f) => f.status === "pending") &&
          job.files.every((f) => f.status !== "verified")
        ) {
          snap = v;
        }
      } catch { /* ignore */ }
    }
    return origSet(k, v);
  };
  const ex = await env.call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv.data.previewDigest,
    ...extra,
  });
  env.prefs.set = origSet;
  assert.ok(snap, "pending job snapshot must be captured");
  const parsed = JSON.parse(snap);
  return { pv, ex, snap, jobId: parsed.jobs.at(-1).jobId };
}

function p243EnvFromSnapshot(snapshotRaw, files, options = {}) {
  const built = buildUpgradeItems();
  const fs = makeFs({ dirs: ["/", "/vault"], files, autoEntityIds: true });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    [STATE_KEY, snapshotRaw],
  ]);
  setupResearchEnv({ items: built.items, fs, prefs, win32: options.win32 !== false });
  const { call } = makeRpc(server);
  return { ...built, fs, prefs, call, args: p243Args(options.itemKeys ?? ["ITEM0001"]) };
}

function p243JobFile(prefs, itemKey = "ITEM0001") {
  const st = JSON.parse(prefs.get(STATE_KEY));
  const job = st.jobs.at(-1);
  return job?.files?.find((f) => f.itemKey === itemKey) ?? null;
}

test("2.4.3 A: pending initial snapshot with independently created identical bytes is never auto-claimed", async () => {
  const capEnv = p243Env({ win32: true });
  const cap = await p243CapturePendingSnapshot(capEnv, p243Args(), { idempotencyKey: "p243-pending-a1" });
  const rel = cap.pv.data.files[0].relativePath;
  const expectedText = capEnv.fs.text("/vault/" + rel);
  const target = "/vault/" + rel;
  const fx = p243EnvFromSnapshot(cap.snap, { [target]: new TextEncoder().encode(expectedText) });
  const entityBefore = fx.fs.fileMeta.get(target)?.entityId ?? null;
  fx.fs.hooks.log.length = 0;
  const resumed = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  assert.equal(resumed.data.stoppedEarly, true);
  assert.equal(resumed.data.stopReason, "unverified_existing_target");
  const f = p243JobFile(fx.prefs);
  assert.equal(f.status, "conflict");
  assert.equal(f.reason, "unverified_existing_target");
  assert.equal(f.written, false);
  assert.equal(f.readbackVerified, false);
  assert.equal(f.requiresPreview, true);
  assert.equal(f.sha256 ?? null, null);
  assert.equal(p242ManifestItem(fx.prefs), null);
  assert.equal(fx.fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(fx.fs.text(target), expectedText);
  assert.equal(p243Sha(expectedText), cap.pv.data.files[0].sourceDigest);
  assert.equal(fx.fs.fileMeta.get(target)?.entityId ?? null, entityBefore);

  const again = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(again.ok, true);
  assert.equal(again.data.counts.verified, 0);
  assert.equal(p242ManifestItem(fx.prefs), null);
  const pv2 = await fx.call("papervault", { action: "preview", ...fx.args });
  assert.equal(pv2.ok, true);
  assert.equal(pv2.data.counts.conflict, 1);
  assert.equal(pv2.data.files[0].conflictType, "unknown_file");
  const ex2 = await fx.call("papervault_export", { action: "execute", ...fx.args, expectedDigest: pv2.data.previewDigest });
  assert.equal(ex2.ok, true);
  assert.equal(ex2.data.counts.verified, 0);
  assert.equal(ex2.data.counts.conflict, 1);
  assert.equal(fx.fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(p242ManifestItem(fx.prefs), null);
  assert.equal(fx.fs.text(target), expectedText);
  assert.equal(fx.fs.fileMeta.get(target)?.entityId ?? null, entityBefore);
});

test("2.4.3 A: same idempotencyKey retry on pending snapshot does not claim independently created identical bytes", async () => {
  const capEnv = p243Env({ win32: true });
  const cap = await p243CapturePendingSnapshot(capEnv, p243Args(), { idempotencyKey: "p243-pending-a2" });
  const rel = cap.pv.data.files[0].relativePath;
  const expectedText = capEnv.fs.text("/vault/" + rel);
  const target = "/vault/" + rel;
  const fx = p243EnvFromSnapshot(cap.snap, { [target]: new TextEncoder().encode(expectedText) });
  const entityBefore = fx.fs.fileMeta.get(target)?.entityId ?? null;
  fx.fs.hooks.log.length = 0;
  const retried = await fx.call("papervault_export", {
    action: "execute",
    ...fx.args,
    expectedDigest: cap.pv.data.previewDigest,
    idempotencyKey: "p243-pending-a2",
  });
  assert.equal(retried.ok, true, JSON.stringify(retried.rpc));
  assert.equal(retried.data.counts.verified, 0);
  assert.equal(retried.data.counts.conflict, 1);
  assert.equal(retried.data.resumed, true);
  const f = p243JobFile(fx.prefs);
  assert.equal(f.status, "conflict");
  assert.equal(f.reason, "unverified_existing_target");
  assert.equal(f.written, false);
  assert.equal(f.readbackVerified, false);
  assert.equal(p242ManifestItem(fx.prefs), null);
  assert.equal(fx.fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(fx.fs.text(target), expectedText);
  assert.equal(fx.fs.fileMeta.get(target)?.entityId ?? null, entityBefore);
});

test("2.4.3 A: multi-file pending snapshot stops later absent target when first target is unverified existing file", async () => {
  const capEnv = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const cap = await p243CapturePendingSnapshot(capEnv, p243Args(["ITEM0001", "ITEM0002"]), { idempotencyKey: "p243-pending-a3" });
  const rel1 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const expected1 = capEnv.fs.text(target1);
  const fx = p243EnvFromSnapshot(cap.snap, { [target1]: new TextEncoder().encode(expected1) }, { itemKeys: ["ITEM0001", "ITEM0002"] });
  fx.fs.hooks.log.length = 0;
  const resumed = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  assert.equal(resumed.data.counts.pending, 1);
  assert.equal(resumed.data.stoppedEarly, true);
  assert.equal(resumed.data.stopReason, "unverified_existing_target");
  const f1 = p243JobFile(fx.prefs, "ITEM0001");
  const f2 = p243JobFile(fx.prefs, "ITEM0002");
  assert.equal(f1.status, "conflict");
  assert.equal(f1.reason, "unverified_existing_target");
  assert.equal(f2.status, "pending");
  assert.equal(f2.reason, "unverified_existing_target");
  assert.equal(f2.requiresPreview, true);
  assert.equal(fx.fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(fx.fs.existsSync(target2), false);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0002"), null);
});

test("2.4.3 A: native landed-write window (activeTemp written, pending file, landed target) is not auto-claimed on resume", async () => {
  const env = p243Env({ win32: true });
  const pv = await env.call("papervault", { action: "preview", ...env.args });
  assert.equal(pv.ok, true);
  let writtenSnap = null;
  const origSet = env.prefs.set.bind(env.prefs);
  env.prefs.set = (k, v) => {
    if (k === STATE_KEY && !writtenSnap) {
      try {
        const st = JSON.parse(v);
        const job = st.jobs?.at(-1);
        if (
          job?.activeTemp?.state === "written" &&
          job.files?.[0]?.status === "pending" &&
          job.files?.[0]?.written !== true
        ) {
          writtenSnap = v;
        }
      } catch { /* ignore */ }
    }
    return origSet(k, v);
  };
  const ex = await env.call("papervault_export", {
    action: "execute",
    ...env.args,
    expectedDigest: pv.data.previewDigest,
    idempotencyKey: "p243-landed-a4",
  });
  env.prefs.set = origSet;
  assert.equal(ex.ok, true);
  assert.equal(ex.data.counts.verified, 1);
  assert.ok(writtenSnap, "activeTemp written snapshot must be captured");
  const rel = pv.data.files[0].relativePath;
  const target = "/vault/" + rel;
  const landedText = env.fs.text(target);
  assert.equal(p243Sha(landedText), pv.data.files[0].sourceDigest);
  const snap = JSON.parse(writtenSnap);
  const job = snap.jobs.at(-1);
  assert.equal(job.files[0].status, "pending");
  assert.equal(job.files[0].written, false);
  assert.equal(job.activeTemp.state, "written");
  env.prefs.set(STATE_KEY, writtenSnap);
  env.fs.hooks.log.length = 0;
  const resumed = await env.call("papervault_export", { action: "resume", jobId: job.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  const f = p243JobFile(env.prefs);
  assert.equal(f.status, "conflict");
  assert.equal(f.reason, "unverified_existing_target");
  assert.equal(f.written, false);
  assert.equal(f.readbackVerified, false);
  assert.equal(f.requiresPreview, true);
  assert.equal(p242ManifestItem(env.prefs), null);
  assert.equal(env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, 0);
  assert.equal(env.fs.text(target), landedText);
});

test("2.4.3 A: legitimate pending create with absent target still resumes and verified already-done files are not rewritten", async () => {
  const capEnv = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const cap = await p243CapturePendingSnapshot(capEnv, p243Args(["ITEM0001", "ITEM0002"]));
  const rel1 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const fx = p243EnvFromSnapshot(cap.snap, {}, { itemKeys: ["ITEM0001", "ITEM0002"] });
  fx.fs.hooks.log.length = 0;
  const resumed = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 2);
  assert.equal(resumed.data.counts.conflict, 0);
  assert.equal(fx.fs.existsSync(target1), true);
  assert.equal(fx.fs.existsSync(target2), true);
  assert.ok(p242ManifestItem(fx.prefs, "ITEM0001"));
  assert.ok(p242ManifestItem(fx.prefs, "ITEM0002"));
  const logAfter = fx.fs.hooks.log.length;
  const reopened = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.data.counts.verified, 2);
  assert.equal(fx.fs.hooks.log.length, logAfter, "verified files must not be rewritten on repeated resume");
});

test("2.4.3 B: Windows native update rejects same-bytes different-entity target and missing manifest entity", async () => {
  {
    const env = p243Env({ win32: true });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    const ex0 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, 1);
    const rel = pv0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const manifestBefore = p242ManifestItem(env.prefs);
    const bytesBefore = new Uint8Array(env.fs.bytes(target));
    env.fs.files.set(target, new Uint8Array(bytesBefore));
    env.fs.fileMeta.set(target, { entityId: "entity-B-p243-test", finalPath: target });
    env.pdf1.getAnnotations()[0].annotationComment = "p243 source changed after entity replacement";
    const pv1 = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pv1.ok, true);
    assert.equal(pv1.data.counts.conflict, 1);
    assert.equal(pv1.data.files[0].action, "conflict");
    assert.equal(pv1.data.files[0].conflictType, "target_replaced_before_write");
    const writesBefore = env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length;
    const ex1 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv1.data.previewDigest });
    assert.equal(ex1.ok, true);
    assert.equal(ex1.data.counts.verified, 0);
    assert.equal(ex1.data.counts.conflict, 1);
    const writesAfter = env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length;
    assert.equal(writesAfter, writesBefore);
    assert.equal(new TextDecoder().decode(env.fs.bytes(target)), new TextDecoder().decode(bytesBefore));
    assert.equal(p242ManifestItem(env.prefs)?.targetEntityId, manifestBefore.targetEntityId);
  }
  {
    const env = p243Env({ win32: true });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    const ex0 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, 1);
    const rel = pv0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const bytesBefore = new Uint8Array(env.fs.bytes(target));
    const st = JSON.parse(env.prefs.get(STATE_KEY));
    for (const slot of Object.values(st.vaults)) {
      if (slot && slot.files && slot.files["item:ITEM0001"]) slot.files["item:ITEM0001"].targetEntityId = null;
    }
    env.prefs.set(STATE_KEY, JSON.stringify(st));
    env.pdf1.getAnnotations()[0].annotationComment = "p243 source changed with missing manifest entity";
    const pv1 = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pv1.ok, true);
    assert.equal(pv1.data.counts.conflict, 1);
    assert.equal(pv1.data.files[0].conflictType, "entity_identity_unavailable");
    const writesBefore = env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length;
    const ex1 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv1.data.previewDigest });
    assert.equal(ex1.ok, true);
    assert.equal(ex1.data.counts.verified, 0);
    assert.equal(ex1.data.files[0].reason, "entity_identity_unavailable");
    assert.equal(env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, writesBefore);
    assert.equal(new TextDecoder().decode(env.fs.bytes(target)), new TextDecoder().decode(bytesBefore));
    assert.equal(p242ManifestItem(env.prefs)?.targetEntityId, null);
  }
});

test("2.4.3 B: manifest directory proof missing or mismatched rejects update; human modification still conflicts", async () => {
  for (const variant of ["subdir-entity-missing", "root-entity-mismatch", "human-modified"]) {
    const env = p243Env({ win32: true });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    const rel = pv0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const bytesBefore = new Uint8Array(env.fs.bytes(target));
    const st = JSON.parse(env.prefs.get(STATE_KEY));
    for (const slot of Object.values(st.vaults)) {
      const entry = slot && slot.files ? slot.files["item:ITEM0001"] : null;
      if (!entry) continue;
      if (variant === "subdir-entity-missing") entry.subdirEntityId = null;
      if (variant === "root-entity-mismatch") entry.vaultRootEntityId = "win32:different-root-entity";
    }
    env.prefs.set(STATE_KEY, JSON.stringify(st));
    if (variant === "human-modified") {
      env.fs.files.set(target, new TextEncoder().encode(new TextDecoder().decode(bytesBefore) + "\nHUMAN_EDIT_P243\n"));
      env.fs.fileMeta.set(target, { entityId: "human-entity-p243", finalPath: target });
    }
    env.pdf1.getAnnotations()[0].annotationComment = "p243 source changed directory proof " + variant;
    const pv1 = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pv1.ok, true, variant);
    assert.equal(pv1.data.counts.conflict, 1, variant);
    const expectedConflict =
      variant === "subdir-entity-missing"
        ? "entity_identity_unavailable"
        : variant === "root-entity-mismatch"
          ? "vault_root_changed"
          : "human_modified";
    assert.equal(pv1.data.files[0].conflictType, expectedConflict, variant);
    const writesBefore = env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length;
    const ex1 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv1.data.previewDigest });
    assert.equal(ex1.ok, true, variant);
    assert.equal(ex1.data.counts.verified, 0, variant);
    assert.equal(ex1.data.counts.conflict, 1, variant);
    assert.equal(env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, writesBefore, variant);
  }
});

test("2.4.3 B: resume update checks historical manifest ownership and keeps normal double update/no_change working", async () => {
  {
    const capEnv = p243Env({ win32: true });
    const pv0 = await capEnv.call("papervault", { action: "preview", ...capEnv.args });
    const ex0 = await capEnv.call("papervault_export", { action: "execute", ...capEnv.args, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, 1);
    capEnv.pdf1.getAnnotations()[0].annotationComment = "p243 pending update resume";
    capEnv.fs.hooks.failWriteTimes = 1;
    const cap = await p243CapturePendingSnapshot(capEnv, p242Args());
    capEnv.fs.hooks.failWriteTimes = 0;
    assert.equal(cap.pv.data.files[0].action, "update");
    const rel = cap.pv.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const baselineText = capEnv.fs.text(target);
    capEnv.prefs.set(STATE_KEY, cap.snap);
    capEnv.fs.hooks.log.length = 0;
    const resumed = await capEnv.call("papervault_export", { action: "resume", jobId: cap.jobId });
    assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
    assert.equal(resumed.data.counts.verified, 1);
    assert.equal(resumed.data.counts.conflict, 0);
    assert.ok(p242ManifestItem(capEnv.prefs, "ITEM0001"));
    assert.notEqual(capEnv.fs.text(target), baselineText);
    assert.ok(capEnv.fs.text(target).includes("p243 pending update resume"));
  }
  {
    const env = p243Env({ win32: true });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    const rel = pv0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    env.pdf1.getAnnotations()[0].annotationComment = "p243 update before replace";
    const pv1 = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pv1.data.files[0].action, "update");
    env.fs.files.set(target, new Uint8Array(env.fs.bytes(target)));
    env.fs.fileMeta.set(target, { entityId: "entity-B-after-preview", finalPath: target });
    const writesBeforeReplace = env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length;
    const exReplace = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv1.data.previewDigest });
    if (exReplace.ok) {
      assert.equal(exReplace.data.counts.verified, 0);
      assert.equal(exReplace.data.files[0].status, "conflict");
      assert.equal(exReplace.data.files[0].reason, "target_replaced_before_write");
    } else {
      assert.equal(exReplace.rpc.data.code, "preview_stale");
    }
    assert.equal(env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, writesBeforeReplace);
  }
  {
    const env = p243Env({ win32: true });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    const ex0 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, 1);
    const rel = pv0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const pvNo = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pvNo.data.counts.no_change, 1);
    const exNo = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pvNo.data.previewDigest });
    assert.equal(exNo.data.counts.skipped, 1);
    for (const marker of ["p243 update one", "p243 update two"]) {
      env.pdf1.getAnnotations()[0].annotationComment = marker;
      const pvN = await env.call("papervault", { action: "preview", ...env.args });
      assert.equal(pvN.data.files[0].action, "update");
      const exN = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pvN.data.previewDigest });
      assert.equal(exN.ok, true, JSON.stringify(exN.rpc));
      assert.equal(exN.data.counts.verified, 1);
      assert.equal(exN.data.counts.conflict, 0);
      assert.ok(env.fs.text(target).includes(marker));
      const pvAfter = await env.call("papervault", { action: "preview", ...env.args });
      assert.equal(pvAfter.data.counts.no_change, 1);
    }
    const entry = p242ManifestItem(env.prefs);
    assert.ok(entry && typeof entry.targetEntityId === "string" && entry.targetEntityId.length > 0);
    assert.equal(entry.exportedSha256, p243Sha(env.fs.text(target)));
  }
});


test("2.4.3 A: fallback no-handle pending snapshot does not claim independently created identical bytes", async () => {
  const capEnv = p243Env({ win32: false });
  const cap = await p243CapturePendingSnapshot(capEnv, p242Args(), { idempotencyKey: "p243-pending-a5" });
  const rel = cap.pv.data.files[0].relativePath;
  const expectedText = capEnv.fs.text("/vault/" + rel);
  const target = "/vault/" + rel;
  const fx = p243EnvFromSnapshot(cap.snap, { [target]: new TextEncoder().encode(expectedText) }, { win32: false });
  const entityBefore = fx.fs.fileMeta.get(target)?.entityId ?? null;
  fx.fs.hooks.log.length = 0;
  const resumed = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  const f = p243JobFile(fx.prefs);
  assert.equal(f.reason, "unverified_existing_target");
  assert.equal(f.written, false);
  assert.equal(f.readbackVerified, false);
  assert.equal(p242ManifestItem(fx.prefs), null);
  assert.equal(fx.fs.hooks.log.filter((l) => l.op === "write").length, 0);
  assert.equal(fx.fs.text(target), expectedText);
  assert.equal(fx.fs.fileMeta.get(target)?.entityId ?? null, entityBefore);
});

test("2.4.3 B: fallback update with replaced entity is rejected while valid fallback update stays overwrite_requires_native_lock", async () => {
  {
    const env = p243Env({ win32: false });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    const ex0 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    assert.equal(ex0.data.counts.verified, 1);
    const rel = pv0.data.files[0].relativePath;
    const target = "/vault/" + rel;
    const bytesBefore = new Uint8Array(env.fs.bytes(target));
    env.fs.fileMeta.set(target, { entityId: "fallback-entity-B", finalPath: target });
    env.pdf1.getAnnotations()[0].annotationComment = "p243 fallback replaced entity";
    const pv1 = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pv1.data.counts.conflict, 1);
    assert.equal(pv1.data.files[0].conflictType, "target_replaced_before_write");
    const writesBefore = env.fs.hooks.log.filter((l) => l.op === "write").length;
    const ex1 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv1.data.previewDigest });
    assert.equal(ex1.data.counts.verified, 0);
    assert.equal(ex1.data.counts.conflict, 1);
    assert.equal(env.fs.hooks.log.filter((l) => l.op === "write").length, writesBefore);
    assert.equal(new TextDecoder().decode(env.fs.bytes(target)), new TextDecoder().decode(bytesBefore));
  }
  {
    const env = p243Env({ win32: false });
    const pv0 = await env.call("papervault", { action: "preview", ...env.args });
    await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
    env.pdf1.getAnnotations()[0].annotationComment = "p243 fallback valid entity update";
    const pv1 = await env.call("papervault", { action: "preview", ...env.args });
    assert.equal(pv1.data.counts.update, 0);
    assert.equal(pv1.data.counts.conflict, 1);
    assert.equal(pv1.data.files[0].conflictType, "overwrite_requires_native_lock");
    const writesBefore = env.fs.hooks.log.filter((l) => l.op === "write").length;
    const ex1 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv1.data.previewDigest });
    assert.equal(ex1.data.counts.verified, 0);
    assert.equal(ex1.data.counts.conflict, 1);
    assert.equal(env.fs.hooks.log.filter((l) => l.op === "write").length, writesBefore);
  }
});

test("2.4.3 B: multi-file resume hard ownership anomaly stops later update and preserves both baselines", async () => {
  const capEnv = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const pv0 = await capEnv.call("papervault", { action: "preview", ...capEnv.args });
  const ex0 = await capEnv.call("papervault_export", { action: "execute", ...capEnv.args, expectedDigest: pv0.data.previewDigest });
  assert.equal(ex0.data.counts.verified, 2);
  const rel1 = pv0.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = pv0.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const baseline1 = capEnv.fs.text(target1);
  const baseline2 = capEnv.fs.text(target2);
  const baselineBytes1 = new Uint8Array(capEnv.fs.bytes(target1));
  const baselineBytes2 = new Uint8Array(capEnv.fs.bytes(target2));
  const manifestBefore = JSON.parse(capEnv.prefs.get(STATE_KEY));
  capEnv.items[1].getAnnotations()[0].annotationComment = "p243 multi update one";
  capEnv.items[3].getAnnotations()[0].annotationComment = "p243 multi update two";
  capEnv.fs.hooks.failWriteTimes = 1;
  const cap = await p243CapturePendingSnapshot(capEnv, p242Args(["ITEM0001", "ITEM0002"]));
  capEnv.fs.hooks.failWriteTimes = 0;
  assert.equal(cap.pv.data.files[0].action, "update");
  assert.equal(cap.pv.data.files[1].action, "update");
  capEnv.prefs.set(STATE_KEY, cap.snap);
  const manifestAtSnap = JSON.parse(cap.snap);
  const slotAtSnap = Object.values(manifestAtSnap.vaults).find((s) => s && s.files && s.files["item:ITEM0001"]);
  const entity1Before = slotAtSnap.files["item:ITEM0001"].targetEntityId;
  const entity2Before = slotAtSnap.files["item:ITEM0002"].targetEntityId;
  // The capture run may have updated the second target after the first write failed;
  // restore both baselines before simulating resume with a replaced first target.
  capEnv.fs.files.set(target1, new Uint8Array(baselineBytes1));
  capEnv.fs.files.set(target2, new Uint8Array(baselineBytes2));
  capEnv.fs.fileMeta.set(target1, { entityId: "multi-update-entity-B", finalPath: target1 });
  capEnv.fs.hooks.log.length = 0;
  const resumed = await capEnv.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  assert.equal(resumed.data.counts.pending, 1);
  assert.equal(resumed.data.stoppedEarly, true);
  assert.equal(resumed.data.stopReason, "target_replaced_before_write");
  const f1 = p243JobFile(capEnv.prefs, "ITEM0001");
  const f2 = p243JobFile(capEnv.prefs, "ITEM0002");
  assert.equal(f1.status, "conflict");
  assert.equal(f1.reason, "target_replaced_before_write");
  assert.equal(f2.status, "pending");
  assert.equal(f2.reason, "target_replaced_before_write");
  assert.equal(f2.requiresPreview, true);
  assert.equal(capEnv.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, 0);
  assert.equal(capEnv.fs.text(target1), baseline1);
  assert.equal(capEnv.fs.text(target2), baseline2);
  const slotAfter = JSON.parse(capEnv.prefs.get(STATE_KEY)).vaults.testvault;
  assert.equal(slotAfter.files["item:ITEM0001"].targetEntityId, entity1Before);
  assert.equal(slotAfter.files["item:ITEM0002"].targetEntityId, entity2Before);
  assert.ok(manifestBefore.vaults.testvault.files["item:ITEM0001"]);
});

test("2.4.3 A/B: update target already equal to planned new content is not auto-claimed without persisted proof", async () => {
  const env = p243Env({ win32: true });
  const pv0 = await env.call("papervault", { action: "preview", ...env.args });
  const ex0 = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: pv0.data.previewDigest });
  assert.equal(ex0.data.counts.verified, 1);
  const rel = pv0.data.files[0].relativePath;
  const target = "/vault/" + rel;
  const baselineText = env.fs.text(target);
  const manifestBefore = p242ManifestItem(env.prefs);
  env.pdf1.getAnnotations()[0].annotationComment = "p243 update landed no proof";
  const pv1 = await env.call("papervault", { action: "preview", ...env.args });
  assert.equal(pv1.data.files[0].action, "update");
  let writtenSnap = null;
  const origSet = env.prefs.set.bind(env.prefs);
  env.prefs.set = (k, v) => {
    if (k === STATE_KEY && !writtenSnap) {
      try {
        const st = JSON.parse(v);
        const job = st.jobs?.at(-1);
        if (
          job?.activeTemp?.state === "written" &&
          job.files?.[0]?.status === "pending" &&
          job.files?.[0]?.action === "update" &&
          job.files?.[0]?.written !== true
        ) {
          writtenSnap = v;
        }
      } catch { /* ignore */ }
    }
    return origSet(k, v);
  };
  const ex1 = await env.call("papervault_export", {
    action: "execute",
    ...env.args,
    expectedDigest: pv1.data.previewDigest,
    idempotencyKey: "p243-update-landed-a6",
  });
  env.prefs.set = origSet;
  assert.equal(ex1.ok, true);
  assert.equal(ex1.data.counts.verified, 1);
  assert.ok(writtenSnap, "update activeTemp written snapshot must be captured");
  const landedText = env.fs.text(target);
  assert.notEqual(landedText, baselineText);
  assert.equal(p243Sha(landedText), pv1.data.files[0].sourceDigest);
  const snapObj = JSON.parse(writtenSnap);
  const jobId = snapObj.jobs.at(-1).jobId;
  assert.equal(snapObj.jobs.at(-1).files[0].action, "update");
  env.prefs.set(STATE_KEY, writtenSnap);
  env.fs.hooks.log.length = 0;
  const resumed = await env.call("papervault_export", { action: "resume", jobId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.rpc));
  assert.equal(resumed.data.counts.verified, 0);
  assert.equal(resumed.data.counts.conflict, 1);
  assert.equal(resumed.data.stopReason, "unverified_existing_target");
  const f = p243JobFile(env.prefs);
  assert.equal(f.status, "conflict");
  assert.equal(f.reason, "unverified_existing_target");
  assert.equal(f.written, false);
  assert.equal(f.readbackVerified, false);
  assert.equal(p242ManifestItem(env.prefs)?.targetEntityId, manifestBefore.targetEntityId);
  assert.equal(env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, 0);
  assert.equal(env.fs.text(target), landedText);
  const freshPv = await env.call("papervault", { action: "preview", ...env.args });
  assert.equal(freshPv.ok, true);
  assert.equal(freshPv.data.counts.conflict, 1);
  assert.equal(freshPv.data.files[0].conflictType, "human_modified");
  const writesBefore = env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length;
  const freshEx = await env.call("papervault_export", { action: "execute", ...env.args, expectedDigest: freshPv.data.previewDigest });
  assert.equal(freshEx.ok, true);
  assert.equal(freshEx.data.counts.verified, 0);
  assert.equal(freshEx.data.counts.conflict, 1);
  assert.equal(env.fs.hooks.log.filter((l) => l.op === "write" || l.op === "move").length, writesBefore);
  assert.equal(env.fs.text(target), landedText);
});

// ---------------------------------------------------------------------------
// 2.4.4 multi-file resume hard ownership stop consistency regressions
// ---------------------------------------------------------------------------

function p244Args(itemKeys = ["ITEM0001"]) { return p243Args(itemKeys); }
function p244Ops(fs) {
  const collect = (op) => fs.hooks.log.filter((l) => l.op === op);
  return {
    write: collect("write").map((l) => l.path),
    move: collect("move").map((l) => ({ src: l.src, dest: l.dest })),
    remove: collect("remove").map((l) => l.path),
    mkdir: collect("mkdir").map((l) => l.path),
  };
}
function p244NoWriteOps(ops) { return ops.write.length === 0 && ops.move.length === 0 && ops.remove.length === 0; }
function p244Fp(fs, path) {
  if (fs.dirs.has(path)) return { exists: true, type: "directory", entityId: fs.dirMeta.get(path)?.entityId ?? null };
  if (fs.files.has(path)) {
    const b = fs.bytes(path);
    return { exists: true, type: "regular", size: b.length, sha256: p243Sha(new TextDecoder().decode(b)), entityId: fs.fileMeta.get(path)?.entityId ?? null };
  }
  return { exists: false, type: null, sha256: null, entityId: null };
}
function p244Job(prefs, jobId) {
  const st = JSON.parse(prefs.get(STATE_KEY));
  return st.jobs.find((j) => j.jobId === jobId) ?? null;
}
function p244JobFile(prefs, jobId, itemKey) {
  const job = p244Job(prefs, jobId);
  return job?.files?.find((f) => f.itemKey === itemKey) ?? null;
}
function p244ManifestCopy(prefs, itemKey) {
  const entry = p242ManifestItem(prefs, itemKey);
  return entry ? JSON.parse(JSON.stringify(entry)) : null;
}
function p244ClearVaultFiles(fs) {
  for (const p of Array.from(fs.files.keys())) {
    if (p.startsWith("/vault/ZoteroManager/")) { fs.files.delete(p); fs.fileMeta.delete(p); }
  }
}
function p244RestoreFile(fs, path, text, meta) {
  fs.files.set(path, new TextEncoder().encode(text));
  if (meta) fs.fileMeta.set(path, { ...meta });
  else fs.fileMeta.delete(path);
}
function p244PutForeignFile(fs, path, text, entityId) {
  fs.files.set(path, new TextEncoder().encode(text));
  fs.fileMeta.set(path, { entityId, finalPath: path });
}

test("2.4.4: multi-file resume explicit unknown_file at first stops later create and restart replay cannot bypass", async () => {
  const args = p244Args(["ITEM0001", "ITEM0002"]);
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const cap = await p243CapturePendingSnapshot(env, args, { idempotencyKey: "p244-t1-key" });
  const rel1 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const unknownText = "p244 foreign unknown file one\n";
  const fx = p243EnvFromSnapshot(cap.snap, { [target1]: new TextEncoder().encode(unknownText) }, { itemKeys: ["ITEM0001", "ITEM0002"] });
  const before1 = p244Fp(fx.fs, target1);
  assert.equal(before1.exists, true);
  assert.equal(before1.type, "regular");
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0002"), null);
  fx.fs.hooks.log.length = 0;
  const res = await fx.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.counts.verified, 0);
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.pending, 1);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.counts.skipped, 0);
  assert.equal(res.data.total, 2);
  assert.equal(res.data.state, "completed_with_errors");
  assert.equal(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason, "unknown_file");
  const f1 = p244JobFile(fx.prefs, cap.jobId, "ITEM0001");
  const f2 = p244JobFile(fx.prefs, cap.jobId, "ITEM0002");
  assert.equal(f1.status, "conflict");
  assert.equal(f1.reason, "unknown_file");
  assert.equal(f1.requiresPreview, true);
  assert.equal(f1.written, false);
  assert.equal(f1.readbackVerified, false);
  assert.equal(f1.existingSha256, before1.sha256);
  assert.equal(f2.status, "pending");
  assert.equal(f2.reason, "unknown_file");
  assert.equal(f2.requiresPreview, true);
  assert.equal(f2.written === true, false);
  assert.equal(f2.readbackVerified === true, false);
  const ops = p244Ops(fx.fs);
  assert.equal(p244NoWriteOps(ops), true, JSON.stringify(ops));
  assert.equal(fx.fs.text(target1), unknownText);
  assert.equal(p244Fp(fx.fs, target1).sha256, before1.sha256);
  assert.equal(p244Fp(fx.fs, target1).entityId, before1.entityId);
  assert.equal(fx.fs.existsSync(target2), false);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0002"), null);
  const job = p244Job(fx.prefs, cap.jobId);
  assert.equal(job.state, "completed_with_errors");
  assert.equal(job.stopReason, "unknown_file");
  assert.equal(job.files[1].status, "pending");
  assert.equal(job.files[1].reason, "unknown_file");
  assert.equal(job.files[1].requiresPreview, true);

  // Restart replay from persisted stopped state must not skip the conflict and write the later file.
  const stateAfterStop = fx.prefs.get(STATE_KEY);
  const fr = p243EnvFromSnapshot(stateAfterStop, { [target1]: new TextEncoder().encode(unknownText) }, { itemKeys: ["ITEM0001", "ITEM0002"] });
  fr.fs.hooks.log.length = 0;
  const replay = await fr.call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(replay.ok, true, JSON.stringify(replay.rpc));
  assert.equal(replay.data.executed, false);
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(replay.data.changed, false);
  assert.equal(replay.data.counts.verified, 0);
  assert.equal(replay.data.counts.conflict, 1);
  assert.equal(replay.data.counts.pending, 1);
  assert.equal(p244NoWriteOps(p244Ops(fr.fs)), true);
  assert.equal(fr.fs.text(target1), unknownText);
  assert.equal(fr.fs.existsSync(target2), false);
  const f2r = p244JobFile(fr.prefs, cap.jobId, "ITEM0002");
  assert.equal(f2r.status, "pending");
  assert.equal(f2r.reason, "unknown_file");
  assert.equal(f2r.requiresPreview, true);
  assert.equal(p242ManifestItem(fr.prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(fr.prefs, "ITEM0002"), null);
});

test("2.4.4: multi-file resume same idempotencyKey retry unknown_file stops later create and replay cannot bypass", async () => {
  const args = p244Args(["ITEM0001", "ITEM0002"]);
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const cap = await p243CapturePendingSnapshot(env, args, { idempotencyKey: "p244-t2-key" });
  const rel1 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const unknownText = "p244 foreign unknown file retry\n";
  const fx = p243EnvFromSnapshot(cap.snap, { [target1]: new TextEncoder().encode(unknownText) }, { itemKeys: ["ITEM0001", "ITEM0002"] });
  const before1 = p244Fp(fx.fs, target1);
  fx.fs.hooks.log.length = 0;
  const retried = await fx.call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: cap.pv.data.previewDigest,
    idempotencyKey: "p244-t2-key",
  });
  assert.equal(retried.ok, true, JSON.stringify(retried.rpc));
  assert.equal(retried.data.resumed, true);
  assert.equal(retried.data.counts.verified, 0);
  assert.equal(retried.data.counts.conflict, 1);
  assert.equal(retried.data.counts.pending, 1);
  assert.equal(retried.data.counts.failed, 0);
  assert.equal(retried.data.total, 2);
  assert.equal(retried.data.state, "completed_with_errors");
  assert.equal(retried.data.stoppedEarly, true);
  assert.equal(retried.data.stopReason, "unknown_file");
  const f1 = p244JobFile(fx.prefs, cap.jobId, "ITEM0001");
  const f2 = p244JobFile(fx.prefs, cap.jobId, "ITEM0002");
  assert.equal(f1.status, "conflict");
  assert.equal(f1.reason, "unknown_file");
  assert.equal(f1.requiresPreview, true);
  assert.equal(f1.written, false);
  assert.equal(f1.readbackVerified, false);
  assert.equal(f2.status, "pending");
  assert.equal(f2.reason, "unknown_file");
  assert.equal(f2.requiresPreview, true);
  assert.equal(f2.written === true, false);
  const ops = p244Ops(fx.fs);
  assert.equal(p244NoWriteOps(ops), true, JSON.stringify(ops));
  assert.equal(fx.fs.text(target1), unknownText);
  assert.equal(p244Fp(fx.fs, target1).sha256, before1.sha256);
  assert.equal(p244Fp(fx.fs, target1).entityId, before1.entityId);
  assert.equal(fx.fs.existsSync(target2), false);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(fx.prefs, "ITEM0002"), null);

  const stateAfterStop = fx.prefs.get(STATE_KEY);
  const fr = p243EnvFromSnapshot(stateAfterStop, { [target1]: new TextEncoder().encode(unknownText) }, { itemKeys: ["ITEM0001", "ITEM0002"] });
  fr.fs.hooks.log.length = 0;
  const replay = await fr.call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: cap.pv.data.previewDigest,
    idempotencyKey: "p244-t2-key",
  });
  assert.equal(replay.ok, true, JSON.stringify(replay.rpc));
  assert.equal(replay.data.executed, false);
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.changed, false);
  assert.equal(replay.data.counts.verified, 0);
  assert.equal(replay.data.counts.conflict, 1);
  assert.equal(replay.data.counts.pending, 1);
  assert.equal(p244NoWriteOps(p244Ops(fr.fs)), true);
  assert.equal(fr.fs.existsSync(target2), false);
  assert.equal(fr.fs.text(target1), unknownText);
  assert.equal(p242ManifestItem(fr.prefs, "ITEM0001"), null);
  assert.equal(p242ManifestItem(fr.prefs, "ITEM0002"), null);
});

test("2.4.4: multi-file resume unknown_file at middle preserves verified first and stops later create", async () => {
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  const args = p244Args(["ITEM0001", "ITEM0002", "ITEM0003"]);
  const pv0 = await env.call("papervault", { action: "preview", ...args });
  assert.equal(pv0.ok, true, JSON.stringify(pv0.rpc));
  let snap = null;
  const origSet = env.prefs.set.bind(env.prefs);
  env.prefs.set = (k, v) => {
    if (k === STATE_KEY && !snap) {
      try {
        const st = JSON.parse(v);
        const job = st.jobs?.at(-1);
        if (
          job &&
          Array.isArray(job.files) &&
          job.files.length === 3 &&
          job.files.some((f) => f.status === "verified") &&
          job.files.some((f) => f.status === "pending")
        ) {
          const hasManifest = Object.values(st.vaults || {}).some((slot) => slot && slot.files && slot.files["item:ITEM0001"]);
          if (hasManifest) snap = v;
        }
      } catch { /* ignore */ }
    }
    return origSet(k, v);
  };
  const exCap = await env.call("papervault_export", {
    action: "execute",
    ...args,
    expectedDigest: pv0.data.previewDigest,
    idempotencyKey: "p244-t3-key",
  });
  env.prefs.set = origSet;
  assert.equal(exCap.ok, true, JSON.stringify(exCap.rpc));
  assert.ok(snap, "mid-verified snapshot with manifest must be captured");
  const snapObj = JSON.parse(snap);
  const jobSnap = snapObj.jobs.at(-1);
  const rels = {};
  for (const f of jobSnap.files) rels[f.itemKey] = f.relativePath;
  const target1 = "/vault/" + rels["ITEM0001"];
  const target2 = "/vault/" + rels["ITEM0002"];
  const target3 = "/vault/" + rels["ITEM0003"];
  const planned1 = env.fs.text(target1);
  const unknownText = "p244 middle foreign file\n";
  const dirs = ["/", "/vault"].concat(env.fs.dirs.has("/vault/ZoteroManager") ? ["/vault/ZoteroManager"] : []);
  const dirMeta = {};
  for (const d of dirs) if (env.fs.dirMeta.has(d)) dirMeta[d] = { ...env.fs.dirMeta.get(d) };
  const fileMeta = {};
  if (env.fs.fileMeta.has(target1)) fileMeta[target1] = { ...env.fs.fileMeta.get(target1) };
  const fs = makeFs({
    dirs,
    dirMeta,
    fileMeta,
    files: {
      [target1]: new TextEncoder().encode(planned1),
      [target2]: new TextEncoder().encode(unknownText),
    },
    autoEntityIds: true,
  });
  const prefs = new Map([
    [WRITE_KEY, true],
    [VAULTS_KEY, JSON.stringify({ vaults: [{ name: "testvault", root: "/vault" }] })],
    [STATE_KEY, snap],
  ]);
  setupResearchEnv({ items: buildUpgradeItems().items, fs, prefs, win32: true });
  const { call } = makeRpc(server);
  const manifest1Before = p244ManifestCopy(prefs, "ITEM0001");
  assert.ok(manifest1Before, "verified first file manifest entry must exist in snapshot");
  assert.equal(p242ManifestItem(prefs, "ITEM0002"), null);
  assert.equal(p242ManifestItem(prefs, "ITEM0003"), null);
  const before1 = p244Fp(fs, target1);
  const before2 = p244Fp(fs, target2);
  fs.hooks.log.length = 0;
  const res = await call("papervault_export", { action: "resume", jobId: jobSnap.jobId });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.counts.verified, 1);
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.pending, 1);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.total, 3);
  assert.equal(res.data.state, "completed_with_errors");
  assert.equal(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason, "unknown_file");
  const f1 = p244JobFile(prefs, jobSnap.jobId, "ITEM0001");
  const f2 = p244JobFile(prefs, jobSnap.jobId, "ITEM0002");
  const f3 = p244JobFile(prefs, jobSnap.jobId, "ITEM0003");
  assert.equal(f1.status, "verified");
  assert.equal(f2.status, "conflict");
  assert.equal(f2.reason, "unknown_file");
  assert.equal(f2.requiresPreview, true);
  assert.equal(f2.written, false);
  assert.equal(f2.readbackVerified, false);
  assert.equal(f3.status, "pending");
  assert.equal(f3.reason, "unknown_file");
  assert.equal(f3.requiresPreview, true);
  assert.equal(f3.written === true, false);
  const ops = p244Ops(fs);
  assert.equal(p244NoWriteOps(ops), true, JSON.stringify(ops));
  assert.equal(fs.text(target1), planned1);
  assert.equal(p244Fp(fs, target1).sha256, before1.sha256);
  assert.equal(p244Fp(fs, target1).entityId, before1.entityId);
  assert.equal(fs.text(target2), unknownText);
  assert.equal(p244Fp(fs, target2).sha256, before2.sha256);
  assert.equal(p244Fp(fs, target2).entityId, before2.entityId);
  assert.equal(fs.existsSync(target3), false);
  assert.deepEqual(p244ManifestCopy(prefs, "ITEM0001"), manifest1Before);
  assert.equal(p242ManifestItem(prefs, "ITEM0002"), null);
  assert.equal(p242ManifestItem(prefs, "ITEM0003"), null);
  const persisted = p244Job(prefs, jobSnap.jobId);
  assert.equal(persisted.state, "completed_with_errors");
  assert.equal(persisted.stoppedEarly, true);
  assert.equal(persisted.stopReason, "unknown_file");
  assert.equal(persisted.files[2].status, "pending");
  assert.equal(persisted.files[2].reason, "unknown_file");
  assert.equal(persisted.files[2].requiresPreview, true);
});

test("2.4.4: multi-file resume unknown_file at first stops later create and pending update chain", async () => {
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  const args1 = p244Args(["ITEM0003"]);
  const args3 = p244Args(["ITEM0001", "ITEM0002", "ITEM0003"]);
  const pv0 = await env.call("papervault", { action: "preview", ...args1 });
  const ex0 = await env.call("papervault_export", { action: "execute", ...args1, expectedDigest: pv0.data.previewDigest });
  assert.equal(ex0.ok, true, JSON.stringify(ex0.rpc));
  assert.equal(ex0.data.counts.verified, 1);
  const rel3 = ex0.data.files.find((f) => f.itemKey === "ITEM0003").relativePath;
  const target3 = "/vault/" + rel3;
  const base3 = env.fs.text(target3);
  const meta3 = env.fs.fileMeta.has(target3) ? { ...env.fs.fileMeta.get(target3) } : null;
  const man3Before = p244ManifestCopy(env.prefs, "ITEM0003");
  assert.ok(man3Before);
  env.pdf3.getAnnotations()[0].annotationComment = "p244 t4 update chain";
  const cap = await p243CapturePendingSnapshot(env, args3, { idempotencyKey: "p244-t4-key" });
  assert.deepEqual(cap.pv.data.files.map((f) => f.itemKey + ":" + f.action), ["ITEM0001:create", "ITEM0002:create", "ITEM0003:update"]);
  const jobSnap = JSON.parse(cap.snap).jobs.find((j) => j.jobId === cap.jobId);
  const rels = {};
  for (const f of jobSnap.files) rels[f.itemKey] = f.relativePath;
  const target1 = "/vault/" + rels["ITEM0001"];
  const target2 = "/vault/" + rels["ITEM0002"];
  p244ClearVaultFiles(env.fs);
  p244RestoreFile(env.fs, target3, base3, meta3);
  const unknownText = "p244 first unknown before update chain\n";
  p244PutForeignFile(env.fs, target1, unknownText, "p244-t4-foreign-1");
  assert.equal(env.fs.existsSync(target2), false);
  env.prefs.set(STATE_KEY, cap.snap);
  const manBefore = { i1: p244ManifestCopy(env.prefs, "ITEM0001"), i2: p244ManifestCopy(env.prefs, "ITEM0002"), i3: p244ManifestCopy(env.prefs, "ITEM0003") };
  assert.equal(manBefore.i1, null);
  assert.equal(manBefore.i2, null);
  assert.deepEqual(manBefore.i3, man3Before);
  const before1 = p244Fp(env.fs, target1);
  const before3 = p244Fp(env.fs, target3);
  const before3Sha = p243Sha(base3);
  env.fs.hooks.log.length = 0;
  const { call } = makeRpc(server);
  const res = await call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.counts.verified, 0);
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.pending, 2);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.total, 3);
  assert.equal(res.data.state, "completed_with_errors");
  assert.equal(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason, "unknown_file");
  const f1 = p244JobFile(env.prefs, cap.jobId, "ITEM0001");
  const f2 = p244JobFile(env.prefs, cap.jobId, "ITEM0002");
  const f3 = p244JobFile(env.prefs, cap.jobId, "ITEM0003");
  assert.equal(f1.status, "conflict");
  assert.equal(f1.reason, "unknown_file");
  assert.equal(f1.requiresPreview, true);
  assert.equal(f1.written, false);
  assert.equal(f1.readbackVerified, false);
  assert.equal(f2.status, "pending");
  assert.equal(f2.reason, "unknown_file");
  assert.equal(f2.requiresPreview, true);
  assert.equal(f2.written === true, false);
  assert.equal(f3.status, "pending");
  assert.equal(f3.reason, "unknown_file");
  assert.equal(f3.requiresPreview, true);
  assert.equal(f3.written === true, false);
  const ops = p244Ops(env.fs);
  assert.equal(p244NoWriteOps(ops), true, JSON.stringify(ops));
  assert.equal(env.fs.text(target1), unknownText);
  assert.equal(p244Fp(env.fs, target1).sha256, before1.sha256);
  assert.equal(p244Fp(env.fs, target1).entityId, before1.entityId);
  assert.equal(env.fs.existsSync(target2), false);
  assert.equal(env.fs.text(target3), base3);
  assert.equal(p244Fp(env.fs, target3).sha256, before3Sha);
  assert.equal(p244Fp(env.fs, target3).entityId, before3.entityId);
  const manAfter = { i1: p244ManifestCopy(env.prefs, "ITEM0001"), i2: p244ManifestCopy(env.prefs, "ITEM0002"), i3: p244ManifestCopy(env.prefs, "ITEM0003") };
  assert.equal(manAfter.i1, null);
  assert.equal(manAfter.i2, null);
  assert.deepEqual(manAfter.i3, man3Before);
  const persisted = p244Job(env.prefs, cap.jobId);
  assert.equal(persisted.state, "completed_with_errors");
  assert.equal(persisted.stoppedEarly, true);
  assert.equal(persisted.stopReason, "unknown_file");
  assert.equal(persisted.files[1].status, "pending");
  assert.equal(persisted.files[2].status, "pending");
  assert.equal(persisted.files[2].reason, "unknown_file");
  assert.equal(persisted.files[2].requiresPreview, true);
});

test("2.4.4: multi-file resume same-byte unverified at middle writes valid first and stops later update", async () => {
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  const args1 = p244Args(["ITEM0003"]);
  const args3 = p244Args(["ITEM0001", "ITEM0002", "ITEM0003"]);
  const pv0 = await env.call("papervault", { action: "preview", ...args1 });
  const ex0 = await env.call("papervault_export", { action: "execute", ...args1, expectedDigest: pv0.data.previewDigest });
  assert.equal(ex0.ok, true, JSON.stringify(ex0.rpc));
  const rel3 = ex0.data.files.find((f) => f.itemKey === "ITEM0003").relativePath;
  const target3 = "/vault/" + rel3;
  const base3 = env.fs.text(target3);
  const meta3 = env.fs.fileMeta.has(target3) ? { ...env.fs.fileMeta.get(target3) } : null;
  const man3Before = p244ManifestCopy(env.prefs, "ITEM0003");
  assert.ok(man3Before);
  env.pdf3.getAnnotations()[0].annotationComment = "p244 t5 same-byte chain update";
  const cap = await p243CapturePendingSnapshot(env, args3, { idempotencyKey: "p244-t5-key" });
  assert.deepEqual(cap.pv.data.files.map((f) => f.itemKey + ":" + f.action), ["ITEM0001:create", "ITEM0002:create", "ITEM0003:update"]);
  const jobSnap = JSON.parse(cap.snap).jobs.find((j) => j.jobId === cap.jobId);
  const rels = {};
  for (const f of jobSnap.files) rels[f.itemKey] = f.relativePath;
  const target1 = "/vault/" + rels["ITEM0001"];
  const target2 = "/vault/" + rels["ITEM0002"];
  const planned1 = env.fs.text(target1);
  const planned2 = env.fs.text(target2);
  p244ClearVaultFiles(env.fs);
  p244RestoreFile(env.fs, target3, base3, meta3);
  p244PutForeignFile(env.fs, target2, planned2, "p244-t5-samebytes-2");
  assert.equal(env.fs.existsSync(target1), false);
  env.prefs.set(STATE_KEY, cap.snap);
  const manBefore = { i1: p244ManifestCopy(env.prefs, "ITEM0001"), i2: p244ManifestCopy(env.prefs, "ITEM0002"), i3: p244ManifestCopy(env.prefs, "ITEM0003") };
  assert.equal(manBefore.i1, null);
  assert.equal(manBefore.i2, null);
  assert.deepEqual(manBefore.i3, man3Before);
  const before2 = p244Fp(env.fs, target2);
  const before3 = p244Fp(env.fs, target3);
  const before3Sha = p243Sha(base3);
  const planned2Sha = p243Sha(planned2);
  env.fs.hooks.log.length = 0;
  const { call } = makeRpc(server);
  const res = await call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.counts.verified, 1);
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.pending, 1);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.total, 3);
  assert.equal(res.data.state, "completed_with_errors");
  assert.equal(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason, "unverified_existing_target");
  const f1 = p244JobFile(env.prefs, cap.jobId, "ITEM0001");
  const f2 = p244JobFile(env.prefs, cap.jobId, "ITEM0002");
  const f3 = p244JobFile(env.prefs, cap.jobId, "ITEM0003");
  assert.equal(f1.status, "verified");
  assert.equal(f2.status, "conflict");
  assert.equal(f2.reason, "unverified_existing_target");
  assert.equal(f2.requiresPreview, true);
  assert.equal(f2.written, false);
  assert.equal(f2.readbackVerified, false);
  assert.equal(f2.existingSha256, planned2Sha);
  assert.equal(f3.status, "pending");
  assert.equal(f3.reason, "unverified_existing_target");
  assert.equal(f3.requiresPreview, true);
  assert.equal(f3.written === true, false);
  assert.equal(env.fs.text(target1), planned1);
  assert.equal(p244Fp(env.fs, target1).exists, true);
  assert.equal(env.fs.text(target2), planned2);
  assert.equal(p244Fp(env.fs, target2).sha256, before2.sha256);
  assert.equal(p244Fp(env.fs, target2).sha256, planned2Sha);
  assert.equal(p244Fp(env.fs, target2).entityId, before2.entityId);
  assert.equal(env.fs.text(target3), base3);
  assert.equal(p244Fp(env.fs, target3).sha256, before3Sha);
  assert.equal(p244Fp(env.fs, target3).entityId, before3.entityId);
  const ops = p244Ops(env.fs);
  assert.equal(ops.write.includes(target2), false, JSON.stringify(ops));
  assert.equal(ops.write.includes(target3), false, JSON.stringify(ops));
  assert.equal(ops.move.some((m) => m.src === target2 || m.dest === target2 || m.src === target3 || m.dest === target3), false, JSON.stringify(ops));
  assert.equal(ops.remove.includes(target2), false, JSON.stringify(ops));
  assert.equal(ops.remove.includes(target3), false, JSON.stringify(ops));
  assert.ok(ops.write.length > 0 && ops.move.some((m) => m.dest === target1), JSON.stringify(ops));
  const manAfter = { i1: p244ManifestCopy(env.prefs, "ITEM0001"), i2: p244ManifestCopy(env.prefs, "ITEM0002"), i3: p244ManifestCopy(env.prefs, "ITEM0003") };
  assert.ok(manAfter.i1);
  assert.equal(manAfter.i1.exportedSha256, p243Sha(planned1));
  assert.equal(manAfter.i2, null);
  assert.deepEqual(manAfter.i3, man3Before);
  const persisted = p244Job(env.prefs, cap.jobId);
  assert.equal(persisted.state, "completed_with_errors");
  assert.equal(persisted.stoppedEarly, true);
  assert.equal(persisted.stopReason, "unverified_existing_target");
  assert.equal(persisted.files[0].status, "verified");
  assert.equal(persisted.files[1].status, "conflict");
  assert.equal(persisted.files[1].reason, "unverified_existing_target");
  assert.equal(persisted.files[2].status, "pending");
  assert.equal(persisted.files[2].reason, "unverified_existing_target");
  assert.equal(persisted.files[2].requiresPreview, true);
});

test("2.4.4: multi-file resume without conflict still completes normally (positive control)", async () => {
  const args = p244Args(["ITEM0001", "ITEM0002"]);
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const cap = await p243CapturePendingSnapshot(env, args, { idempotencyKey: "p244-t6-key" });
  const rel1 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = cap.pv.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const planned1 = env.fs.text(target1);
  const planned2 = env.fs.text(target2);
  p244ClearVaultFiles(env.fs);
  assert.equal(env.fs.existsSync(target1), false);
  assert.equal(env.fs.existsSync(target2), false);
  env.prefs.set(STATE_KEY, cap.snap);
  env.fs.hooks.log.length = 0;
  const { call } = makeRpc(server);
  const res = await call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.counts.verified, 2);
  assert.equal(res.data.counts.conflict, 0);
  assert.equal(res.data.counts.pending, 0);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.total, 2);
  assert.equal(res.data.state, "completed");
  assert.notEqual(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason ?? null, null);
  assert.equal(env.fs.text(target1), planned1);
  assert.equal(env.fs.text(target2), planned2);
  const ops = p244Ops(env.fs);
  assert.ok(ops.write.length > 0 && ops.move.length > 0, JSON.stringify(ops));
  const man1 = p244ManifestCopy(env.prefs, "ITEM0001");
  const man2 = p244ManifestCopy(env.prefs, "ITEM0002");
  assert.ok(man1 && man2);
  assert.equal(man1.exportedSha256, p243Sha(planned1));
  assert.equal(man2.exportedSha256, p243Sha(planned2));
  const job = p244Job(env.prefs, cap.jobId);
  assert.equal(job.state, "completed");
  assert.equal(job.files.every((f) => f.status === "verified"), true);
});

test("2.4.4: non-hard update target_removed conflict still continues later update", async () => {
  const env = p243Env({ win32: true, itemKeys: ["ITEM0001", "ITEM0002"] });
  const args = p244Args(["ITEM0001", "ITEM0002"]);
  const pv0 = await env.call("papervault", { action: "preview", ...args });
  const ex0 = await env.call("papervault_export", { action: "execute", ...args, expectedDigest: pv0.data.previewDigest });
  assert.equal(ex0.data.counts.verified, 2);
  const rel1 = ex0.data.files.find((f) => f.itemKey === "ITEM0001").relativePath;
  const rel2 = ex0.data.files.find((f) => f.itemKey === "ITEM0002").relativePath;
  const target1 = "/vault/" + rel1;
  const target2 = "/vault/" + rel2;
  const base2 = env.fs.text(target2);
  const meta2 = env.fs.fileMeta.has(target2) ? { ...env.fs.fileMeta.get(target2) } : null;
  env.pdf1.getAnnotations()[0].annotationComment = "p244 t7 update one removed target";
  env.pdf2.getAnnotations()[0].annotationComment = "p244 t7 update two continues";
  const cap = await p243CapturePendingSnapshot(env, args, { idempotencyKey: "p244-t7-key" });
  assert.deepEqual(cap.pv.data.files.map((f) => f.action), ["update", "update"]);
  const jobSnap = JSON.parse(cap.snap).jobs.find((j) => j.jobId === cap.jobId);
  p244ClearVaultFiles(env.fs);
  p244RestoreFile(env.fs, target2, base2, meta2);
  assert.equal(env.fs.existsSync(target1), false);
  env.prefs.set(STATE_KEY, cap.snap);
  const manBefore = { i1: p244ManifestCopy(env.prefs, "ITEM0001"), i2: p244ManifestCopy(env.prefs, "ITEM0002") };
  assert.ok(manBefore.i1 && manBefore.i2);
  env.fs.hooks.log.length = 0;
  const { call } = makeRpc(server);
  const res = await call("papervault_export", { action: "resume", jobId: cap.jobId });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.counts.conflict, 1);
  assert.equal(res.data.counts.verified, 1);
  assert.equal(res.data.counts.pending, 0);
  assert.equal(res.data.counts.failed, 0);
  assert.equal(res.data.total, 2);
  assert.notEqual(res.data.stoppedEarly, true);
  assert.equal(res.data.stopReason ?? null, null);
  const f1 = p244JobFile(env.prefs, cap.jobId, "ITEM0001");
  const f2 = p244JobFile(env.prefs, cap.jobId, "ITEM0002");
  assert.equal(f1.status, "conflict");
  assert.equal(f1.reason, "target_removed_before_write");
  assert.equal(f1.requiresPreview, true);
  assert.equal(f1.written, false);
  assert.equal(f1.readbackVerified, false);
  assert.equal(f2.status, "verified");
  assert.equal(env.fs.existsSync(target1), false);
  const target2Text = env.fs.text(target2);
  assert.notEqual(target2Text, base2);
  assert.equal(p243Sha(target2Text), jobSnap.files.find((f) => f.itemKey === "ITEM0002").sourceDigest);
  const ops = p244Ops(env.fs);
  assert.equal(ops.write.includes(target1), false, JSON.stringify(ops));
  assert.equal(ops.move.some((m) => m.src === target1 || m.dest === target1), false, JSON.stringify(ops));
  assert.equal(ops.remove.includes(target1), false, JSON.stringify(ops));
  assert.ok(ops.move.some((m) => m.dest === target2), JSON.stringify(ops));
  const manAfter = { i1: p244ManifestCopy(env.prefs, "ITEM0001"), i2: p244ManifestCopy(env.prefs, "ITEM0002") };
  assert.deepEqual(manAfter.i1, manBefore.i1);
  assert.ok(manAfter.i2);
  const job = p244Job(env.prefs, cap.jobId);
  assert.equal(job.state, "completed");
  assert.notEqual(job.stoppedEarly, true);
  assert.equal(job.files[0].reason, "target_removed_before_write");
  assert.equal(job.files[1].status, "verified");
});
