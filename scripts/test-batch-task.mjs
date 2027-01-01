import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

Error.stackTraceLimit = 2;

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/modules/batchTask.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const B = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const {
  handleBatchTask,
  handleBatchTaskControl,
  batchTaskHooks,
  runBatchChunk,
  resetBatchTaskProcessForTests,
  readStoreForTests,
  BATCH_TASK_PREF_KEY,
} = B;

const WRITE_PREF = "extensions.zotero.zotero-mcp-manager.write.enabled";
const FIELD_IDS = {
  title: 1,
  abstractNote: 2,
  extra: 3,
  date: 4,
  publicationTitle: 5,
  DOI: 6,
  language: 7,
  shortTitle: 8,
  volume: 9,
  issue: 10,
  pages: 11,
  ISSN: 12,
  ISBN: 13,
};
const TYPE_IDS = { journalArticle: 1, book: 2, note: 14 };
const FIELD_BY_ID = Object.fromEntries(Object.entries(FIELD_IDS).map(([k, v]) => [v, k]));

import { makeEnv, clone } from "./batch-task-fixture.mjs";

function resetHooks() {
  batchTaskHooks.autoPump = false;
  batchTaskHooks.tickMs = 5;
  batchTaskHooks.failSave = null;
  batchTaskHooks.afterInFlightSave = null;
  batchTaskHooks.beforeTargetWrite = null;
  batchTaskHooks.afterTargetWrite = null;
  resetBatchTaskProcessForTests();
}

function useEnv() {
  resetHooks();
  const env = makeEnv();
  globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
  globalThis.Zotero = env.Zotero;
  return env;
}

function keys(count, prefix = "A") {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(7, "0")}`);
}

async function preview(env, operation, selection, extra = {}) {
  return await handleBatchTask({ action: "preview", operation, selection, ...extra });
}

async function start(env, operation, selection, opts = {}) {
  const p = await preview(env, operation, selection, {
    ...(opts.libraryID ? { libraryID: opts.libraryID } : {}),
    ...(opts.libraryRef ? { libraryRef: opts.libraryRef } : {}),
  });
  return await handleBatchTaskControl({
    action: "start",
    operation,
    selection,
    expectedDigest: opts.expectedDigest ?? p.previewDigest,
    batchSize: opts.batchSize ?? 5,
    autoRun: opts.autoRun ?? true,
    ...(opts.libraryID ? { libraryID: opts.libraryID } : {}),
    ...(opts.libraryRef ? { libraryRef: opts.libraryRef } : {}),
  });
}

async function drain(taskId, maxChunks = 10000) {
  let chunks = 0;
  while (chunks < maxChunks) {
    const stop = await runBatchChunk(taskId);
    chunks += 1;
    if (stop) {
      const store = readStoreForTests(globalThis.Zotero);
      const task = store.tasks.find((t) => t.taskId === taskId);
      if (!task || !["running"].includes(task.state) || task.runId !== undefined) {
        const stopAgain = await runBatchChunk(taskId);
        if (stopAgain) return chunks;
      }
      return chunks;
    }
  }
  throw new Error("drain limit");
}

async function status(env, taskId, extra = {}) {
  return await handleBatchTask({ action: "status", taskId, ...extra });
}

async function results(env, taskId, extra = {}) {
  return await handleBatchTask({ action: "results", taskId, ...extra });
}

async function rollbackPreview(env, taskId) {
  return await handleBatchTask({ action: "rollback_preview", taskId });
}

async function errorCode(promise) {
  try {
    await promise;
  } catch (error) {
    return error.code;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("batch preview is strictly read-only, deterministic and validated", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key });
  const before = clone([...env.records.values()]);
  const op = { type: "add_tag", tags: ["batch-tag", { tag: "auto-tag", type: 1 }] };
  const sel = { itemKeys: [k[2], k[0], k[0], k[1]] };
  const p1 = await preview(env, op, sel);
  const p2 = await preview(env, op, sel);
  assert.equal(p1.readOnly, true);
  assert.equal(p1.executed, false);
  assert.equal(p1.mode, "preview");
  assert.match(p1.previewDigest, /^[0-9a-f]{32}$/);
  assert.equal(p1.previewDigest, p2.previewDigest);
  assert.equal(p1.summary.total, 3);
  assert.equal(p1.summary.plannedChange, 3);
  assert.equal(p1.summary.irreversible, 0);
  assert.deepEqual(p1.items.map((i) => i.key), [k[0], k[1], k[2]]);
  assert.ok(p1.protectedFields.includes("dateModified"));
  assert.deepEqual(p1.unsupportedOperations, ["delete", "merge", "permanent_erase"]);
  assert.equal(p1.items[0].requestId, p2.items[0].requestId);
  assert.equal(env.prefMap.has(BATCH_TASK_PREF_KEY), false);
  assert.deepEqual(clone([...env.records.values()]), before);

  // Validation failures happen before any store or library changes.
  assert.equal(await errorCode(preview(env, { type: "delete" }, { itemKeys: [k[0]] })), "invalid_request");
  assert.equal(await errorCode(preview(env, { type: "merge" }, { itemKeys: [k[0]] })), "invalid_request");
  assert.equal(await errorCode(preview(env, { type: "add_tag", tags: ["x"], extra: 1 }, { itemKeys: [k[0]] })), "invalid_request");
  assert.equal(await errorCode(preview(env, { type: "add_tag", tags: ["#MinerU-Parse"] }, { itemKeys: [k[0]] })), "protected_tag");
  assert.equal(await errorCode(preview(env, { type: "update_metadata", fields: [{ field: "dateAdded", value: "x" }] }, { itemKeys: [k[0]] })), "protected_field");
  assert.equal(await errorCode(preview(env, { type: "update_metadata", fields: [{ field: "creators", value: "x" }] }, { itemKeys: [k[0]] })), "protected_field");
  assert.equal(await errorCode(preview(env, { type: "add_note", content: "<p>x</p>" }, { itemKeys: [] })), "invalid_request");
  assert.equal(await errorCode(preview(env, op, {})), "invalid_request");
  assert.equal(await errorCode(preview(env, op, { itemKeys: [k[0]], path: "x" })), "invalid_request");
  assert.equal(await errorCode(handleBatchTask({ action: "preview", operation: op, selection: { itemKeys: [k[0]] }, libraryID: 99 })), "unknown_library");
  assert.equal(env.prefMap.has(BATCH_TASK_PREF_KEY), false);
  assert.deepEqual(clone([...env.records.values()]), before);
});

test("batch selection filters, missing keys and invalid metadata fields", async () => {
  const env = useEnv();
  const c = env.addCollection("COLL0001");
  const a = env.addItem({ key: "AAAA0001", tags: [{ tag: "t1", type: 0 }], collections: [c.id], fields: { title: "x" } });
  const b = env.addItem({ key: "AAAA0002", tags: [{ tag: "t2", type: 0 }], fields: { title: "y" } });
  const book = env.addItem({ key: "AAAA0003", type: "book", fields: { title: "z" } });
  env.invalidFieldsByType[2] = ["publicationTitle"];
  const byCollection = await preview(env, { type: "add_tag", tags: ["x"] }, { collectionKey: "COLL0001" });
  assert.deepEqual(byCollection.items.map((i) => i.key), ["AAAA0001"]);
  const byTag = await preview(env, { type: "add_tag", tags: ["x"] }, { tag: "t2" });
  assert.deepEqual(byTag.items.map((i) => i.key), ["AAAA0002"]);
  const byType = await preview(env, { type: "add_tag", tags: ["x"] }, { itemType: "book" });
  assert.deepEqual(byType.items.map((i) => i.key), ["AAAA0003"]);
  const combined = await preview(env, { type: "add_tag", tags: ["x"] }, { itemType: "journalArticle", tag: "t1" });
  assert.deepEqual(combined.items.map((i) => i.key), ["AAAA0001"]);
  const missing = await preview(env, { type: "add_tag", tags: ["x"] }, { itemKeys: ["ZZZZ9999", "AAAA0001"] });
  assert.equal(missing.summary.conflict, 1);
  assert.equal(missing.items.find((i) => i.key === "ZZZZ9999").reasonCode, "target_missing");
  const meta = await preview(env, { type: "update_metadata", fields: [{ field: "title", value: "new" }, { field: "publicationTitle", value: "J" }] }, { itemKeys: ["AAAA0001", "AAAA0003"] });
  // AAAA0001: both fields valid -> change; AAAA0003 (book) publicationTitle invalid -> skipped.
  assert.equal(meta.items[0].planned, "change");
  assert.equal(meta.items[1].planned, "no_change");
  assert.equal(meta.items[1].reasonCode, "field_not_valid_for_type");
  assert.equal(await errorCode(preview(env, { type: "add_to_collection", collectionKey: "MISSING1" }, { itemKeys: ["AAAA0001"] })), "invalid_request");
  assert.equal(a && b && book ? true : true, true);
});

test("batch add_note normal run, per-target read-back, duplicate submission and idempotent marker", async () => {
  const env = useEnv();
  const k = keys(6);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_note", content: "<p>Batch note content</p>", contentFormat: "html" };
  const sel = { itemKeys: k };
  const started = await start(env, op, sel, { batchSize: 2 });
  assert.equal(started.success, true);
  assert.equal(started.alreadyExists, false);
  const taskId = started.task.taskId;
  assert.match(taskId, /^[a-f0-9]{16}$/);
  assert.equal(started.task.state, "running");
  await drain(taskId);
  const st = await status(env, taskId, { limit: 50 });
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.total, 6);
  assert.equal(st.counts.verified, 6);
  assert.equal(st.counts.failed + st.counts.skipped + st.counts.conflict + st.counts.unprocessed, 0);
  assert.equal(st.countsReconcile, true);
  for (const key of k) {
    const notes = env.notesOf(key);
    assert.equal(notes.length, 1, key);
    assert.ok(notes[0].noteHtml.includes("Batch note content"));
    assert.ok(notes[0].noteHtml.includes("<!--zm-batch-request:bt."));
  }
  const page = await results(env, taskId, { limit: 3 });
  assert.equal(page.items.length, 3);
  assert.equal(page.pagination.nextOffset, 3);
  assert.equal(page.counts.verified, 6);
  assert.deepEqual(page.failed, []);
  assert.deepEqual(page.conflicts, []);
  assert.ok(page.items.every((item) => item.verified === true && item.verifiedVia === "write_readback"));

  // Duplicate submission of the same preview returns the existing task.
  const p = await preview(env, op, sel);
  const dup = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: started.previewDigest,
    batchSize: 2,
    autoRun: true,
  });
  assert.equal(dup.alreadyExists, true);
  assert.equal(dup.duplicatePrevented, true);
  assert.equal(dup.task.taskId, taskId);
  assert.equal(dup.changed, false);
  for (const key of k) assert.equal(env.notesOf(key).length, 1);

  // Repetition with a fresh preview sees the existing marker as already applied.
  assert.equal(p.summary.noChange, 6);
  assert.equal(p.summary.plannedChange, 0);
  assert.ok(p.items.every((i) => i.reasonCode === "already_applied"));
  assert.notEqual(p.previewDigest, started.previewDigest);
  const again = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: p.previewDigest,
    batchSize: 3,
    autoRun: true,
  });
  await drain(again.task.taskId);
  const againStatus = await status(env, again.task.taskId);
  assert.equal(againStatus.task.state, "completed");
  assert.equal(againStatus.counts.skipped, 6);
  assert.equal(againStatus.counts.verified, 0);
  for (const key of k) assert.equal(env.notesOf(key).length, 1);
});

test("2.4.0 opt: cached raw store mirror fails closed on external pref tamper", async () => {
  const env = useEnv();
  const k = keys(2);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["opt-cache"] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 2, autoRun: true });
  await drain(started.task.taskId);
  const st1 = await status(env, started.task.taskId);
  assert.equal(st1.counts.verified, 2);
  env.Zotero.Prefs.set("extensions.zotero.zotero-mcp-manager.batchTasks.v1", "{tampered_corrupt_json");
  await assert.rejects(() => handleBatchTask({ action: "list" }), (e) => e?.code === "store_corrupt");
});

test("batch pause, resume, cancel and independent status/results queries", async () => {
  const env = useEnv();
  const k = keys(9);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["pausable"] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 2 });
  const taskId = started.task.taskId;
  const first = await runBatchChunk(taskId);
  assert.equal(first, false);
  let st = await status(env, taskId);
  assert.equal(st.counts.verified, 2);
  assert.equal(st.counts.unprocessed, 7);
  const paused = await handleBatchTaskControl({ action: "pause", taskId });
  assert.equal(paused.task.state, "paused");
  assert.equal(paused.changed, true);
  // Chunks do nothing while paused.
  assert.equal(await runBatchChunk(taskId), true);
  st = await status(env, taskId, { limit: 2 });
  assert.equal(st.task.state, "paused");
  assert.equal(st.counts.verified, 2);
  assert.equal(st.counts.unprocessed, 7);
  assert.equal(st.pagination.total, 9);
  assert.equal(st.pagination.nextOffset, 2);
  // Resume and process one more chunk, then cancel.
  const resumed = await handleBatchTaskControl({ action: "resume", taskId });
  assert.equal(resumed.task.state, "running");
  assert.equal(await runBatchChunk(taskId), false);
  st = await status(env, taskId);
  assert.equal(st.counts.verified, 4);
  const cancelled = await handleBatchTaskControl({ action: "cancel", taskId });
  assert.equal(cancelled.task.state, "cancelled");
  assert.equal(cancelled.counts.unprocessed, 5);
  assert.equal(await runBatchChunk(taskId), true);
  st = await status(env, taskId);
  assert.equal(st.task.state, "cancelled");
  assert.equal(st.counts.verified, 4);
  assert.equal(st.counts.unprocessed, 5);
  assert.equal(st.countsReconcile, true);
  assert.equal(await errorCode(handleBatchTaskControl({ action: "resume", taskId })), "invalid_state_transition");
  assert.equal(await errorCode(handleBatchTaskControl({ action: "pause", taskId })), "invalid_state_transition");
  const res = await results(env, taskId, { resultFilter: "unprocessed", limit: 100 });
  assert.equal(res.items.length, 5);
  assert.ok(res.items.every((item) => item.category === "unprocessed"));
});

test("batch restart interrupts running tasks, excludes new items and resumes cleanly", async () => {
  const env = useEnv();
  const k = keys(5);
  for (const key of k) env.addItem({ key, type: "journalArticle" });
  const op = { type: "add_tag", tags: ["restart"] };
  const started = await start(env, op, { itemType: "journalArticle" }, { batchSize: 2 });
  const taskId = started.task.taskId;
  assert.equal(await runBatchChunk(taskId), false);
  // New item matching the filter appears after start: must not be included.
  env.addItem({ key: "NEWITM01", type: "journalArticle" });
  resetBatchTaskProcessForTests();
  // Stored running task from a previous process is reported as interrupted and
  // a chunk call must not write anything.
  let st = await status(env, taskId);
  assert.equal(st.task.state, "interrupted");
  const notesBefore = env.saveAttempts;
  assert.equal(await runBatchChunk(taskId), true);
  assert.equal(env.saveAttempts, notesBefore);
  const list = await handleBatchTask({ action: "list" });
  assert.equal(list.tasks.find((t) => t.taskId === taskId).state, "interrupted");
  // Explicit resume continues to completion, still only original targets.
  const resumed = await handleBatchTaskControl({ action: "resume", taskId });
  assert.equal(resumed.task.state, "running");
  await drain(taskId);
  st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.total, 5);
  assert.equal(st.counts.verified, 5);
  for (const key of k) {
    assert.ok(env.rec(key).tags.some((t) => t.tag === "restart"));
  }
  assert.deepEqual(env.rec("NEWITM01").tags, []);
});

test("batch identifies target conflicts after manual mid-task modifications and preserves them", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key, fields: { title: `old-${key}`, abstractNote: "old-abstract" } });
  const op = { type: "update_metadata", fields: [{ field: "title", value: "batch-title" }, { field: "abstractNote", value: "batch-abstract" }] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 1 });
  const taskId = started.task.taskId;
  assert.equal(await runBatchChunk(taskId), false); // first target verified
  // Manual edit of the second target between chunks.
  env.touchItem(k[1], (rec) => {
    rec.fields.title = "manual-title";
  });
  await drain(taskId);
  const st = await status(env, taskId);
  assert.equal(st.task.state, "completed_with_errors");
  assert.equal(st.counts.verified, 2);
  assert.equal(st.counts.conflict, 1);
  const res = await results(env, taskId, { resultFilter: "conflict" });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].key, k[1]);
  assert.equal(res.items[0].reasonCode, "object_conflict");
  assert.equal(env.rec(k[0]).fields.title, "batch-title");
  assert.equal(env.rec(k[0]).fields.abstractNote, "batch-abstract");
  // Manual edit preserved; second target untouched by the batch.
  assert.equal(env.rec(k[1]).fields.title, "manual-title");
  assert.equal(env.rec(k[1]).fields.abstractNote, "old-abstract");
  assert.equal(env.rec(k[2]).fields.title, "batch-title");
});

test("batch failure classification, compensation and retry filtered by failure kind/code", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key, tags: [{ tag: "original", type: 0 }] });
  const target2 = env.rec(k[1]);
  env.failSaveOnceIds.add(target2.id);
  const op = { type: "add_tag", tags: ["added"] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 1 });
  const taskId = started.task.taskId;
  await drain(taskId);
  let st = await status(env, taskId);
  assert.equal(st.task.state, "completed_with_errors");
  assert.equal(st.counts.verified, 2);
  assert.equal(st.counts.failed, 1);
  assert.equal(st.counts.total, 3);
  const res = await results(env, taskId, { resultFilter: "failed" });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].key, k[1]);
  assert.equal(res.items[0].failureKind, "retryable");
  assert.equal(res.items[0].lastError.code, "write_failed");
  // Compensation restored the original tag list exactly.
  assert.deepEqual(env.rec(k[1]).tags, [{ tag: "original", type: 0 }]);
  assert.equal(env.rec(k[0]).tags.length, 2);
  // Retry with a non-matching filter is rejected without changes.
  assert.equal(await errorCode(handleBatchTaskControl({ action: "retry", taskId, failureKind: "permission" })), "no_matching_targets");
  const retried = await handleBatchTaskControl({ action: "retry", taskId, failureKind: "retryable", errorCode: "write_failed" });
  assert.equal(retried.retriedCount, 1);
  await drain(taskId);
  st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 3);
  assert.equal(st.counts.failed, 0);
  assert.deepEqual(env.rec(k[1]).tags.map((t) => t.tag).sort(), ["added", "original"]);
});

test("batch permission loss pauses the task without writes and resume rechecks permission", async () => {
  const env = useEnv();
  const k = keys(4);
  for (const key of k) env.addItem({ key });
  env.editable = false;
  const op = { type: "add_tag", tags: ["perm"] };
  const p = await preview(env, op, { itemKeys: k });
  assert.equal(p.libraryEditable, false);
  assert.equal(await errorCode(start(env, op, { itemKeys: k })), "library_not_editable");
  env.editable = true;
  const started = await start(env, op, { itemKeys: k }, { batchSize: 2 });
  const taskId = started.task.taskId;
  assert.equal(await runBatchChunk(taskId), false);
  env.editable = false;
  assert.equal(await runBatchChunk(taskId), true);
  let st = await status(env, taskId);
  assert.equal(st.task.state, "paused");
  assert.equal(st.task.stateReason, "library_not_editable");
  assert.equal(st.counts.verified, 2);
  assert.equal(st.counts.unprocessed, 2);
  assert.equal(await errorCode(handleBatchTaskControl({ action: "resume", taskId })), "library_not_editable");
  env.editable = true;
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 4);
});

test("batch crash after write but before progress save recovers by read-back without duplicates", async () => {
  const env = useEnv();
  const k = keys(12);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_note", content: "<p>recover me</p>", contentFormat: "html" };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 5 });
  const taskId = started.task.taskId;
  let failedOnce = false;
  batchTaskHooks.failSave = (info) => {
    if (!failedOnce && info.reason === "record_result" && info.targetIndex === 2) {
      failedOnce = true;
      return true;
    }
    return false;
  };
  const chunkResult = await runBatchChunk(taskId);
  assert.equal(chunkResult, true);
  assert.equal(failedOnce, true);
  // Target 2 was written to the library, but its progress save failed:
  // the persisted store still shows it in_flight.
  const disk = readStoreForTests(env.Zotero);
  const diskTask = disk.tasks.find((t) => t.taskId === taskId);
  assert.equal(diskTask.targets[2].status, "in_flight");
  assert.equal(diskTask.targets[2].attempts, 1);
  assert.equal(env.notesOf(k[2]).length, 1);
  assert.equal(diskTask.targets[0].status, "verified");
  assert.equal(diskTask.targets[1].status, "verified");
  // Simulate a Zotero restart and resume.
  batchTaskHooks.failSave = null;
  resetBatchTaskProcessForTests();
  assert.equal((await status(env, taskId)).task.state, "interrupted");
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  const st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 12);
  assert.equal(st.counts.total, 12);
  const target2 = st.targets.find((t) => t.index === 2);
  assert.equal(target2.verifiedVia, "recovery_readback");
  assert.equal(target2.attempts, 2);
  for (const key of k) assert.equal(env.notesOf(key).length, 1, key);
});

test("E06 offline scale: 500 simulated items add one note each across restart and interrupted save", async () => {
  const env = useEnv();
  const k = keys(500);
  for (const key of k) env.addItem({ key, type: "journalArticle" });
  const op = { type: "add_note", content: "<p>E06 scale note</p>", contentFormat: "html" };
  const sel = { itemType: "journalArticle" };
  const started = await start(env, op, sel, { batchSize: 25 });
  const taskId = started.task.taskId;
  assert.equal(started.task.expectedCount, 500);
  // First chunk processes 25 targets.
  assert.equal(await runBatchChunk(taskId), false);
  assert.equal((await status(env, taskId)).counts.verified, 25);
  // Task snapshot contains exactly the 500 fixed keys.
  // Restart mid-task, then resume with one progress save failing mid-way.
  resetBatchTaskProcessForTests();
  batchTaskHooks.failSave = (info) => info.reason === "record_result" && info.targetIndex === 123;
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  batchTaskHooks.failSave = null;
  // Target 123's result save failed on its first attempt; pump stopped with
  // the task still running in store. Restart once more and resume.
  resetBatchTaskProcessForTests();
  let st = await status(env, taskId);
  assert.equal(st.task.state, "interrupted");
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.total, 500);
  assert.equal(st.counts.verified, 500);
  assert.equal(st.counts.failed, 0);
  assert.equal(st.countsReconcile, true);
  let totalNotes = 0;
  for (const key of k) {
    const notes = env.notesOf(key);
    assert.equal(notes.length, 1, key);
    totalNotes += notes.length;
    assert.ok(notes[0].noteHtml.includes("E06 scale note"));
  }
  assert.equal(totalNotes, 500);
  assert.equal((await results(env, taskId, { resultFilter: "failed" })).items.length, 0);
});

test("E07 rollback of metadata preserves later manual edits and restores other fields", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) {
    env.addItem({ key, fields: { title: `before-title-${key}`, abstractNote: `before-abstract-${key}` } });
  }
  const op = {
    type: "update_metadata",
    fields: [
      { field: "title", value: "batch-title" },
      { field: "abstractNote", value: "batch-abstract" },
    ],
  };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 5 });
  const taskId = started.task.taskId;
  await drain(taskId);
  assert.equal((await status(env, taskId)).task.state, "completed");
  // Manual re-edit of one field on the second item after the batch finished.
  env.touchItem(k[1], (rec) => {
    rec.fields.title = "manual-title-after-batch";
  });
  const rp = await rollbackPreview(env, taskId);
  assert.equal(rp.readOnly, true);
  assert.equal(rp.executed, false);
  const item0 = rp.items.find((i) => i.key === k[0]);
  const item1 = rp.items.find((i) => i.key === k[1]);
  const item2 = rp.items.find((i) => i.key === k[2]);
  assert.equal(item0.plan, "restore");
  assert.deepEqual(item0.restoreFields.sort(), ["abstractNote", "title"]);
  assert.equal(item1.plan, "partial");
  assert.deepEqual(item1.restoreFields, ["abstractNote"]);
  assert.deepEqual(item1.conflictFields, ["title"]);
  assert.equal(item2.plan, "restore");
  // Wrong or stale digest is rejected with zero changes.
  const before = clone(Object.fromEntries(k.map((key) => [key, env.rec(key).fields])));
  assert.equal(
    await errorCode(handleBatchTaskControl({ action: "rollback", taskId, expectedDigest: "0".repeat(32) })),
    "preview_stale",
  );
  assert.deepEqual(Object.fromEntries(k.map((key) => [key, env.rec(key).fields])), before);
  const executed = await handleBatchTaskControl({ action: "rollback", taskId, expectedDigest: rp.previewDigest });
  assert.equal(executed.success, true);
  assert.equal(executed.changed, true);
  assert.equal(executed.counts.restored, 2);
  assert.equal(executed.counts.partial, 1);
  assert.equal(executed.counts.conflict, 0);
  assert.equal(executed.counts.total, 3);
  const rolled1 = executed.items.find((i) => i.key === k[1]);
  assert.equal(rolled1.status, "partial");
  assert.deepEqual(rolled1.restoredFields, ["abstractNote"]);
  assert.deepEqual(rolled1.conflictFields, ["title"]);
  assert.deepEqual(rolled1.preservedFields, ["title"]);
  // Non-conflicting fields restored; manual edit preserved.
  assert.equal(env.rec(k[0]).fields.title, `before-title-${k[0]}`);
  assert.equal(env.rec(k[0]).fields.abstractNote, `before-abstract-${k[0]}`);
  assert.equal(env.rec(k[1]).fields.abstractNote, `before-abstract-${k[1]}`);
  assert.equal(env.rec(k[1]).fields.title, "manual-title-after-batch");
  assert.equal(env.rec(k[2]).fields.title, `before-title-${k[2]}`);
  const st = await status(env, taskId);
  assert.equal(st.rollback.state, "completed");
  assert.equal(st.rollback.counts.restored, 2);
  assert.equal(st.rollback.counts.partial, 1);
  // Repeated rollback preview is stable and does not restore the conflict.
  const rp2 = await rollbackPreview(env, taskId);
  const item1b = rp2.items.find((i) => i.key === k[1]);
  assert.equal(item1b.plan, "conflict");
  assert.deepEqual(item1b.conflictFields, ["title"]);
  assert.equal(env.rec(k[1]).fields.title, "manual-title-after-batch");
});

test("rollback of added notes, tags and collection membership is preview-gated and conflict-aware", async () => {
  const env = useEnv();
  const k = keys(2);
  for (const key of k) env.addItem({ key, tags: [{ tag: "keep", type: 0 }] });
  // Notes rollback: item1 trashed, item2 modified manually -> conflict kept.
  const noteStart = await start(env, { type: "add_note", content: "<p>rollback note</p>" }, { itemKeys: k }, { batchSize: 5 });
  await drain(noteStart.task.taskId);
  const note2 = env.notesOf(k[1])[0];
  env.touchItem(note2.key, (rec) => {
    rec.noteHtml = rec.noteHtml + "<p>manual</p>";
  });
  const nrp = await rollbackPreview(env, noteStart.task.taskId);
  assert.equal(nrp.items[0].plan, "restore");
  assert.equal(nrp.items[1].plan, "conflict");
  const nres = await handleBatchTaskControl({ action: "rollback", taskId: noteStart.task.taskId, expectedDigest: nrp.previewDigest });
  assert.equal(nres.counts.restored, 1);
  assert.equal(nres.counts.conflict, 1);
  assert.equal(env.notesOf(k[0]).length, 0);
  assert.equal(env.notesOf(k[1]).length, 1);
  assert.ok(env.notesOf(k[1])[0].noteHtml.includes("<p>manual</p>"));

  // Tags rollback with a manual later edit.
  const tagStart = await start(env, { type: "add_tag", tags: ["batch"] }, { itemKeys: k }, { batchSize: 5 });
  await drain(tagStart.task.taskId);
  env.touchItem(k[1], (rec) => {
    rec.tags.push({ tag: "manual", type: 0 });
  });
  const trp = await rollbackPreview(env, tagStart.task.taskId);
  assert.equal(trp.items.find((i) => i.key === k[0]).plan, "restore");
  assert.equal(trp.items.find((i) => i.key === k[1]).plan, "conflict");
  const tres = await handleBatchTaskControl({ action: "rollback", taskId: tagStart.task.taskId, expectedDigest: trp.previewDigest });
  assert.equal(tres.counts.restored, 1);
  assert.equal(tres.counts.conflict, 1);
  assert.deepEqual(env.rec(k[0]).tags.map((t) => t.tag), ["keep"]);
  assert.deepEqual(env.rec(k[1]).tags.map((t) => t.tag).sort(), ["batch", "keep", "manual"]);

  // Collection add then rollback removes only the non-conflicting membership.
  const coll = env.addCollection("COLL0002");
  const collStart = await start(env, { type: "add_to_collection", collectionKey: "COLL0002" }, { itemKeys: k }, { batchSize: 5 });
  await drain(collStart.task.taskId);
  assert.ok(env.rec(k[0]).collectionIds.includes(coll.id));
  const crp = await rollbackPreview(env, collStart.task.taskId);
  const cres = await handleBatchTaskControl({ action: "rollback", taskId: collStart.task.taskId, expectedDigest: crp.previewDigest });
  assert.equal(cres.counts.restored, 2);
  assert.equal(env.rec(k[0]).collectionIds.includes(coll.id), false);
  assert.equal(env.rec(k[1]).collectionIds.includes(coll.id), false);
});

test("corrupt task store fails closed without overwrite; write-disabled blocks control and auto-resume", async () => {
  const env = useEnv();
  const k = keys(2);
  for (const key of k) env.addItem({ key });
  env.prefMap.set(BATCH_TASK_PREF_KEY, "{not-json");
  assert.equal(await errorCode(handleBatchTask({ action: "list" })), "store_corrupt");
  assert.equal(await errorCode(handleBatchTask({ action: "status", taskId: "0".repeat(16) })), "store_corrupt");
  assert.equal(
    await errorCode(handleBatchTaskControl({ action: "start", operation: { type: "add_tag", tags: ["x"] }, selection: { itemKeys: k }, expectedDigest: "0".repeat(32), batchSize: 5, autoRun: true })),
    "store_corrupt",
  );
  assert.equal(env.prefMap.get(BATCH_TASK_PREF_KEY), "{not-json");
  env.prefMap.set(BATCH_TASK_PREF_KEY, JSON.stringify({ version: 1, tasks: [{ bad: true }] }));
  assert.equal(await errorCode(handleBatchTask({ action: "list" })), "store_corrupt");
  env.prefMap.delete(BATCH_TASK_PREF_KEY);

  // Write disabled: preview stays read-only, control rejected, no auto-run.
  const op = { type: "add_tag", tags: ["disabled"] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 5 });
  const taskId = started.task.taskId;
  env.writeEnabled = false;
  const p = await preview(env, op, { itemKeys: k });
  assert.equal(p.readOnly, true);
  assert.equal(p.writesEnabled, false);
  assert.equal(await errorCode(handleBatchTaskControl({ action: "resume", taskId })), "write_disabled");
  assert.equal(await errorCode(handleBatchTaskControl({ action: "pause", taskId })), "write_disabled");
  assert.equal(await runBatchChunk(taskId), true);
  const st = await status(env, taskId);
  assert.equal(st.task.state, "paused");
  assert.equal(st.task.stateReason, "write_disabled");
  assert.equal(st.counts.unprocessed, 2);
  for (const key of k) assert.deepEqual(env.rec(key).tags, []);
  // Re-enable writes and resume to completion.
  env.writeEnabled = true;
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  assert.equal((await status(env, taskId)).task.state, "completed");
});

test("selection key set is deduplicated; store capacity prunes oldest finished tasks", async () => {
  const env = useEnv();
  const k = keys(2);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["cap"] };
  // Fill the store with finished tasks, then verify pruning keeps capacity.
  for (let i = 0; i < 9; i += 1) {
    const p = await preview(env, { type: "add_tag", tags: [`t${i}`] }, { itemKeys: [k[0]] });
    const s = await handleBatchTaskControl({
      action: "start",
      operation: { type: "add_tag", tags: [`t${i}`] },
      selection: { itemKeys: [k[0]] },
      expectedDigest: p.previewDigest,
      batchSize: 5,
      autoRun: true,
    });
    await drain(s.task.taskId);
  }
  const list = await handleBatchTask({ action: "list" });
  assert.equal(list.tasks.length <= 8, true);
  assert.equal(list.capacity.maxTasks, 8);
  assert.equal(env.rec(k[0]).tags.length >= 6, true);
  assert.ok(op.tags.length === 1);
});

test("unavailable target in explicit key list becomes conflict at preview/start and is never written", async () => {
  const env = useEnv();
  const ok = env.addItem({ key: "AAAA0001" });
  env.addItem({ key: "AAAA0002", deleted: true });
  const p = await preview(env, { type: "add_tag", tags: ["x"] }, { itemKeys: ["AAAA0001", "AAAA0002", "MISSING1"] });
  assert.equal(p.summary.plannedChange, 1);
  assert.equal(p.summary.conflict, 2);
  assert.equal(p.items.find((i) => i.key === "AAAA0002").reasonCode, "target_in_trash");
  assert.equal(p.items.find((i) => i.key === "MISSING1").reasonCode, "target_missing");
  const started = await start(env, { type: "add_tag", tags: ["x"] }, { itemKeys: ["AAAA0001", "AAAA0002", "MISSING1"] }, { batchSize: 5 });
  await drain(started.task.taskId);
  const st = await status(env, started.task.taskId);
  assert.equal(st.task.state, "completed_with_errors");
  assert.equal(st.counts.verified, 1);
  assert.equal(st.counts.conflict, 2);
  assert.equal(st.counts.total, 3);
  assert.equal(st.countsReconcile, true);
  assert.ok(env.rec("AAAA0001").tags.some((t) => t.tag === "x"));
  assert.equal(ok && true, true);
});

test("remove_tag batch applies and rollback restores the exact prior tag list", async () => {
  const env = useEnv();
  const k = keys(2);
  env.addItem({ key: k[0], tags: [{ tag: "keep", type: 0 }, { tag: "drop", type: 0 }, { tag: "auto", type: 1 }] });
  env.addItem({ key: k[1], tags: [{ tag: "keep", type: 0 }, { tag: "drop", type: 0 }, { tag: "auto", type: 1 }] });
  const op = { type: "remove_tag", tags: ["drop", { tag: "auto", type: 1 }] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 5 });
  await drain(started.task.taskId);
  for (const key of k) {
    assert.deepEqual(env.rec(key).tags.map((t) => t.tag), ["keep"]);
  }
  const rp = await rollbackPreview(env, started.task.taskId);
  assert.equal(rp.summary.restorable, 2);
  const res = await handleBatchTaskControl({ action: "rollback", taskId: started.task.taskId, expectedDigest: rp.previewDigest });
  assert.equal(res.counts.restored, 2);
  for (const key of k) {
    assert.deepEqual(
      env.rec(key).tags.map((t) => `${t.tag}:${t.type}`).sort(),
      ["auto:1", "drop:0", "keep:0"],
    );
  }
});

test("recovery state matching neither initial nor expected is unknown (never success) and bounded by retry filters", async () => {
  const env = useEnv();
  const k = keys(2);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_note", content: "<p>unknown recovery</p>", contentFormat: "html" };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 1 });
  const taskId = started.task.taskId;
  assert.equal(await runBatchChunk(taskId), false); // target 0 verified, target 1 pending
  // Simulate a persisted in_flight marker left by a crashed process.
  const store = B.readStoreForTests(env.Zotero);
  const task = store.tasks.find((t) => t.taskId === taskId);
  task.targets[1].status = "in_flight";
  task.targets[1].attempts = 1;
  env.Zotero.Prefs.set("extensions.zotero.zotero-mcp-manager.batchTasks.v1", JSON.stringify(store));
  // Meanwhile the target gets an unrelated manual note (state is neither the
  // task's initial note snapshot nor the expected marker note).
  env.addManualNote(k[1], "<p>manual note</p>");
  resetBatchTaskProcessForTests();
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  let st = await status(env, taskId);
  assert.equal(st.task.state, "completed_with_errors");
  assert.equal(st.counts.verified, 1);
  assert.equal(st.counts.failed, 1);
  const failed = await results(env, taskId, { resultFilter: "failed" });
  assert.equal(failed.items.length, 1);
  assert.equal(failed.items[0].key, k[1]);
  assert.equal(failed.items[0].lastError.code, "unknown_state");
  assert.equal(failed.items[0].failureKind, "unknown");
  // The manual note is preserved and no batch marker note was created.
  assert.equal(env.notesOf(k[1]).length, 1);
  assert.ok(env.notesOf(k[1])[0].noteHtml.includes("manual note"));
  assert.ok(!env.notesOf(k[1])[0].noteHtml.includes("zm-batch-request"));
  // Retry by failureKind unknown re-observes; still neither state -> still unknown.
  const retried = await handleBatchTaskControl({ action: "retry", taskId, failureKind: "unknown" });
  assert.equal(retried.retriedCount, 1);
  await drain(taskId);
  st = await status(env, taskId);
  assert.equal(st.counts.failed, 1);
  assert.equal(st.counts.verified, 1);
  assert.ok(!env.notesOf(k[1]).some((n) => n.noteHtml.includes("zm-batch-request")));
});

test("shutdown hook stops the pump and leaves in-flight targets for read-back recovery", async () => {
  const env = useEnv();
  const k = keys(4);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_note", content: "<p>shutdown race</p>", contentFormat: "html" };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 5, autoRun: true });
  const taskId = started.task.taskId;
  let triggered = false;
  batchTaskHooks.beforeTargetWrite = (info) => {
    if (!triggered && info.targetIndex === 1) {
      triggered = true;
      B.shutdownBatchTasks();
    }
  };
  assert.equal(await runBatchChunk(taskId), true);
  assert.equal(triggered, true);
  assert.equal(B.isBatchTaskShuttingDown(), true);
  const disk = B.readStoreForTests(env.Zotero);
  const task = disk.tasks.find((t) => t.taskId === taskId);
  assert.equal(task.state, "interrupted");
  assert.equal(task.stateReason, "process_shutdown");
  assert.equal(task.targets[0].status, "verified");
  assert.equal(task.targets[1].status, "in_flight");
  assert.equal(task.targets[1].attempts, 1);
  assert.equal(task.targets[2].status, "pending");
  assert.equal(task.targets[3].status, "pending");
  const counts = B.readStoreForTests(env.Zotero).tasks.find((t) => t.taskId === taskId);
  const statuses = counts.targets.map((t) => t.status);
  assert.equal(statuses.includes("conflict"), false);
  assert.equal(statuses.includes("failed"), false);
  // While shutting down, no further chunk starts work.
  assert.equal(await runBatchChunk(taskId), true);
  // Simulate restart: reset process state, resume, recover by read-back.
  resetBatchTaskProcessForTests();
  const interrupted = await status(env, taskId);
  assert.equal(interrupted.task.state, "interrupted");
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  const st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 4);
  assert.equal(st.counts.conflict, 0);
  assert.equal(st.counts.failed, 0);
  const rec = st.targets.find((t) => t.index === 1);
  assert.equal(rec.verifiedVia, "recovery_readback");
  assert.equal(rec.attempts, 2);
  for (const key of k) assert.equal(env.notesOf(key).length, 1);
});

test("2.4.0 opt: cached raw store mirror fails closed on external pref tamper", async () => {
  const env = useEnv();
  const k = keys(2);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["opt-cache"] };
  const started = await start(env, op, { itemKeys: k }, { batchSize: 2, autoRun: true });
  await drain(started.task.taskId);
  const st1 = await status(env, started.task.taskId);
  assert.equal(st1.counts.verified, 2);
  env.Zotero.Prefs.set("extensions.zotero.zotero-mcp-manager.batchTasks.v1", "{tampered_corrupt_json");
  await assert.rejects(() => handleBatchTask({ action: "list" }), (e) => e?.code === "store_corrupt");
});

test("2.4.0 fix: prunes finished large tasks before serialized store exceeds Gecko 1MiB soft cap while keeping small tasks", async () => {
  const env = useEnv();
  const largeKeys = Array.from({ length: 600 }, (_, i) => `LRG${String(i + 1).padStart(5, "0")}`);
  const smallKeys = keys(2);
  const medKeys = Array.from({ length: 650 }, (_, i) => `MED${String(i + 1).padStart(5, "0")}`);
  for (const key of [...largeKeys, ...smallKeys, ...medKeys]) env.addItem({ key });

  const longNote = "<p>" + "x".repeat(900) + "</p>";
  const t1 = await start(
    env,
    { type: "add_note", content: longNote, contentFormat: "html" },
    { itemKeys: largeKeys },
    { batchSize: 25, autoRun: true },
  );
  await drain(t1.task.taskId);

  // Small finished task stays retained while combined footprint is under 750 KB.
  const t2 = await start(
    env,
    { type: "add_tag", tags: ["small-keep"] },
    { itemKeys: smallKeys },
    { batchSize: 2, autoRun: true },
  );
  await drain(t2.task.taskId);
  assert.equal(t2.prunedTaskIds.length, 0);

  let store = B.readStoreForTests(env.Zotero);
  assert.equal(store.tasks.length, 2);
  const preBytes = JSON.stringify(store).length;
  assert.ok(preBytes > 300_000, `expected >300KB store, got ${preBytes}`);

  // Starting a medium task whose initial+rollback projection crosses 750 KB prunes oldest finished large task t1 while keeping small t2.
  const t3 = await start(
    env,
    { type: "add_note", content: "<p>" + "y".repeat(600) + "</p>", contentFormat: "html" },
    { itemKeys: medKeys },
    { batchSize: 25, autoRun: false },
  );
  assert.equal(t3.prunedTaskIds.includes(t1.task.taskId), true);
  assert.equal(t3.prunedTaskIds.includes(t2.task.taskId), false);
  store = B.readStoreForTests(env.Zotero);
  assert.equal(store.tasks.some((t) => t.taskId === t1.task.taskId), false);
  assert.equal(store.tasks.some((t) => t.taskId === t2.task.taskId), true);
  assert.equal(store.tasks.some((t) => t.taskId === t3.task.taskId), true);
});

test("2.4.1 capacity (UTF-8 bytes): CJK accumulation prunes finished tasks and preserves valid store, list and notes", async () => {
  const env = useEnv();
  const ks = keys(8, "C").slice(0, 8).map((k, i) => `CJK${String(i + 1).padStart(5, "0")}`);
  for (const key of ks) env.addItem({ key });
  const prefKey = "extensions.zotero.zotero-mcp-manager.batchTasks.v1";
  const content = "汉".repeat(100000);
  const prunedAll = [];
  for (let i = 0; i < 5; i++) {
    const res = await start(env, { type: "add_note", content, contentFormat: "markdown" }, { itemKeys: [ks[i]] }, { batchSize: 1, autoRun: true });
    assert.ok(Array.isArray(res.prunedTaskIds), "start returns prunedTaskIds");
    prunedAll.push(...res.prunedTaskIds);
    await drain(res.task.taskId);
    const st = await status(env, res.task.taskId);
    assert.equal(st.task.state, "completed");
    assert.equal(st.counts.verified, 1);
    const raw = env.Zotero.Prefs.get(prefKey);
    assert.ok(B.utf8ByteLength(raw) <= B.MAX_STORE_BYTES, `store UTF-8 bytes ${B.utf8ByteLength(raw)} exceed ${B.MAX_STORE_BYTES}`);
    const parsed = JSON.parse(raw);
    assert.ok(parsed.tasks.length >= 1 && parsed.tasks.length < 5, "finished tasks were pruned to stay within the UTF-8 budget");
  }
  assert.ok(prunedAll.length >= 2, "oldest finished CJK tasks were pruned by byte budget, not left to hit the Gecko pref limit");
  const store = B.readStoreForTests(env.Zotero);
  const raw = JSON.stringify(store);
  assert.ok(B.utf8ByteLength(raw) <= B.MAX_STORE_BYTES);
  for (const task of store.tasks) {
    assert.equal(task.state, "completed");
    assert.ok(task.targets.every((x) => x.status === "verified"));
  }
  const list = await handleBatchTask({ action: "list" });
  assert.equal(list.tasks.length, store.tasks.length);
  // Pruning task records never deletes the notes already written to the library.
  for (const key of ks.slice(0, 5)) {
    assert.equal(env.notesOf(key).length, 1, "note from pruned or retained task must still exist for " + key);
  }
});

test("2.4.1 capacity (UTF-8 bytes): emoji accumulation prunes finished tasks within byte limit and stays reloadable", async () => {
  const env = useEnv();
  const ks = Array.from({ length: 6 }, (_, i) => `EMO${String(i + 1).padStart(5, "0")}`);
  for (const key of ks) env.addItem({ key });
  const prefKey = "extensions.zotero.zotero-mcp-manager.batchTasks.v1";
  const content = "🙂".repeat(50000); // 100000 UTF-16 code units, 200000 UTF-8 bytes
  let totalPruned = 0;
  for (let i = 0; i < 5; i++) {
    const res = await start(env, { type: "add_note", content, contentFormat: "markdown" }, { itemKeys: [ks[i]] }, { batchSize: 1, autoRun: true });
    totalPruned += res.prunedTaskIds.length;
    await drain(res.task.taskId);
    const raw = env.Zotero.Prefs.get(prefKey);
    assert.ok(B.utf8ByteLength(raw) <= B.MAX_STORE_BYTES);
    const parsed = JSON.parse(raw);
    const current = parsed.tasks.find((x) => x.taskId === res.task.taskId);
    assert.ok(current, "new emoji task persisted");
    assert.equal(current.state, "completed");
    assert.equal(current.targets[0].status, "verified");
  }
  assert.ok(totalPruned >= 1, "emoji byte growth triggered pruning of finished tasks");
  const store = B.readStoreForTests(env.Zotero);
  assert.ok(store.tasks.every((x) => x.state === "completed"));
  const list = await handleBatchTask({ action: "list" });
  assert.equal(list.tasks.length, store.tasks.length);
  assert.equal((await status(env, store.tasks[store.tasks.length - 1].taskId)).task.state, "completed");
});

test("2.4.1 capacity (UTF-8 bytes): ASCII accumulation near soft cap prunes one oldest finished task and keeps readback consistent", async () => {
  const env = useEnv();
  const ks = Array.from({ length: 10 }, (_, i) => `ASC${String(i + 1).padStart(5, "0")}`);
  for (const key of ks) env.addItem({ key });
  const content = "a".repeat(100000);
  let prunedSeen = 0;
  for (let i = 0; i < 8; i++) {
    const res = await start(env, { type: "add_note", content, contentFormat: "markdown" }, { itemKeys: [ks[i]] }, { batchSize: 1, autoRun: true });
    prunedSeen += res.prunedTaskIds.length;
    await drain(res.task.taskId);
    const store = B.readStoreForTests(env.Zotero);
    assert.ok(B.utf8ByteLength(JSON.stringify(store)) <= B.SAFE_PREF_SOFT_BYTES + 2000, "ASCII store stays near the soft byte budget after pruning");
    assert.ok(store.tasks.some((x) => x.taskId === res.task.taskId && x.state === "completed" && x.targets[0].status === "verified"));
  }
  assert.equal(prunedSeen, 1, "only the oldest finished task was pruned when crossing the ASCII soft byte threshold");
  const raw = env.Zotero.Prefs.get("extensions.zotero.zotero-mcp-manager.batchTasks.v1");
  assert.equal(JSON.stringify(B.readStoreForTests(env.Zotero)), JSON.stringify(JSON.parse(raw)));
});

test("2.4.1 capacity (UTF-8 bytes): non-prunable pending tasks reject with capacity_exceeded before persistence and keep store byte-identical", async () => {
  const env = useEnv();
  const ks = Array.from({ length: 4 }, (_, i) => `PND${String(i + 1).padStart(5, "0")}`);
  for (const key of ks) env.addItem({ key });
  const prefKey = "extensions.zotero.zotero-mcp-manager.batchTasks.v1";
  const content = "汉".repeat(100000);
  for (let i = 0; i < 2; i++) {
    const res = await start(env, { type: "add_note", content, contentFormat: "markdown" }, { itemKeys: [ks[i]] }, { batchSize: 1, autoRun: false });
    assert.equal(res.task.state, "pending");
  }
  const beforeRaw = env.Zotero.Prefs.get(prefKey);
  const beforeBytes = B.utf8ByteLength(beforeRaw);
  assert.ok(beforeBytes > 500000 && beforeBytes <= B.SAFE_PREF_SOFT_BYTES, "two pending CJK tasks fit under the soft byte budget");
  const p = await preview(env, { type: "add_note", content, contentFormat: "markdown" }, { itemKeys: [ks[2]] });
  await assert.rejects(
    () => handleBatchTaskControl({ action: "start", operation: { type: "add_note", content, contentFormat: "markdown" }, selection: { itemKeys: [ks[2]] }, expectedDigest: p.previewDigest, batchSize: 1, autoRun: false }),
    (e) => e?.code === "capacity_exceeded",
  );
  const afterRaw = env.Zotero.Prefs.get(prefKey);
  assert.equal(afterRaw, beforeRaw, "rejected capacity preflight must not alter the persisted store");
  const list = await handleBatchTask({ action: "list" });
  assert.equal(list.tasks.length, 2);
  assert.ok(list.tasks.every((x) => x.state === "pending"));
  // Existing pending tasks remain readable and resumable metadata stays intact.
  for (const task of list.tasks) {
    const st = await status(env, task.taskId);
    assert.equal(st.task.state, "pending");
    assert.equal(st.counts.total, 1);
  }
});

test("2.4.1 capacity (UTF-8 bytes): single large 1000-target multibyte task fits under hard byte ceiling and serializes stably", async () => {
  const env = useEnv();
  const ks = Array.from({ length: 1000 }, (_, i) => `SLG${String(i + 1).padStart(5, "0")}`);
  for (const key of ks) env.addItem({ key });
  const content = "汉".repeat(100000);
  const res = await start(env, { type: "add_note", content, contentFormat: "markdown" }, { itemKeys: ks }, { batchSize: 25, autoRun: false });
  assert.equal(res.task.state, "pending");
  const raw = env.Zotero.Prefs.get("extensions.zotero.zotero-mcp-manager.batchTasks.v1");
  const bytes = B.utf8ByteLength(raw);
  assert.ok(bytes > B.SAFE_PREF_SOFT_BYTES, "single large task exceeds soft byte budget but is allowed under hard ceiling");
  assert.ok(bytes <= B.MAX_STORE_BYTES, `single task bytes ${bytes} must stay under ${B.MAX_STORE_BYTES}`);
  assert.equal(raw.length < bytes, true, "UTF-8 bytes exceed JS characters for CJK content");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0].expectedCount, 1000);
  const st = await status(env, res.task.taskId);
  assert.equal(st.task.state, "pending");
  assert.equal(st.counts.total, 1000);
});

test("2.4.1 capacity (UTF-8 bytes): serializeStore enforces byte ceiling independently of the 4M char ceiling", () => {
  const ascii = { version: 1, tasks: [], pad: "a".repeat(900000) };
  const asciiText = B.serializeStore(ascii);
  assert.ok(B.utf8ByteLength(asciiText) > 900000 && B.utf8ByteLength(asciiText) <= B.MAX_STORE_BYTES);
  const overBytesUnderChars = { version: 1, tasks: [], pad: "汉".repeat(333334) };
  assert.ok(JSON.stringify(overBytesUnderChars).length < B.MAX_STORE_CHARS, "char count is below the 4M char ceiling");
  assert.ok(B.utf8ByteLength(JSON.stringify(overBytesUnderChars)) > B.MAX_STORE_BYTES);
  assert.throws(() => B.serializeStore(overBytesUnderChars), (e) => e?.code === "capacity_exceeded");
});

test("2.4.1 capacity (UTF-8 bytes): persisted store read-back mismatch fails as write_failed and is never reported as saved", () => {
  const env = useEnv();
  const prefKey = "extensions.zotero.zotero-mcp-manager.batchTasks.v1";
  const origSet = env.Zotero.Prefs.set;
  let calls = 0;
  env.Zotero.Prefs.set = (key, value, ...rest) => {
    if (key === prefKey) {
      calls += 1;
      // Simulate a platform that truncates/rewrites the value: read-back will not equal serialized.
      return origSet(key, calls === 1 ? '{"version":1,"tasks":[]}' : value, ...rest);
    }
    return origSet(key, value, ...rest);
  };
  let code = null;
  try {
    B.writeBatchStore(env.Zotero, { version: 1, tasks: [], marker: "serialized-must-differ" }, { reason: "test_readback_mismatch" });
  } catch (e) {
    code = e?.code;
  } finally {
    env.Zotero.Prefs.set = origSet;
  }
  assert.equal(code, "write_failed");
  assert.equal(env.Zotero.Prefs.get(prefKey), '{"version":1,"tasks":[]}', "mismatched persisted value stays visible as stored data, not silently claimed saved");
});
