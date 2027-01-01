// Regression tests for 2.2.1: start intent binding (preview digest reuse),
// explicit rebuild after cancellation, concurrency, in-flight read-back and
// legacy 2.2.0 stored-record compatibility. Offline mock only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { makeEnv, clone } from "./batch-task-fixture.mjs";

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
  runBatchChunk,
  resetBatchTaskProcessForTests,
  readStoreForTests,
  batchTaskHooks,
  BATCH_TASK_PREF_KEY,
} = B;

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
    if (stop) return chunks;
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

async function caught(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fix A: request intent binding for preview digest reuse
// ---------------------------------------------------------------------------

test("start replays only the same intent and rejects digest reuse for a different request", async () => {
  const env = useEnv();
  const k = keys(4);
  for (const key of k) env.addItem({ key });
  env.addItem({ key: "LIB20001", libraryID: 2 });
  const opA = { type: "add_tag", tags: ["alpha"] };
  const selA = { itemKeys: [k[0], k[1]] };
  const pA = await preview(env, opA, selA);
  const reqA = {
    action: "start",
    operation: opA,
    selection: selA,
    expectedDigest: pA.previewDigest,
    batchSize: 2,
    autoRun: false,
  };
  const first = await handleBatchTaskControl(reqA);
  assert.equal(first.success, true);
  assert.equal(first.alreadyExists, false);
  assert.equal(first.task.state, "pending");
  const taskId = first.task.taskId;
  const before = clone([...env.records.values()]);
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);

  // Equivalent key order and duplicates normalize to the same selection.
  const eq = await handleBatchTaskControl({
    action: "start",
    operation: { type: "add_tag", tags: ["alpha"] },
    selection: { itemKeys: [k[1], k[0], k[1]] },
    expectedDigest: pA.previewDigest,
    batchSize: 9,
    autoRun: true,
  });
  assert.equal(eq.success, true);
  assert.equal(eq.executed, false);
  assert.equal(eq.changed, false);
  assert.equal(eq.alreadyExists, true);
  assert.equal(eq.duplicatePrevented, true);
  assert.equal(eq.task.taskId, taskId);
  // Replay never starts a pending task and never changes its batchSize.
  assert.equal(eq.task.state, "pending");
  assert.equal(eq.task.batchSize, 2);
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);

  // Mismatched reuse of the old digest is rejected and never returns the old task.
  const bad = [
    [{ selection: { itemKeys: [k[2]] } }, "different targets"],
    [{ operation: { type: "remove_tag", tags: ["alpha"] } }, "different operation"],
    [{ operation: { type: "add_tag", tags: ["beta"] } }, "same operation different parameter"],
    [{ operation: { type: "add_tag", tags: ["alpha", "beta"] } }, "extra tag parameter"],
    [{ selection: { itemType: "journalArticle" } }, "filter change"],
    [{ selection: { itemKeys: [k[0]] } }, "subset selection"],
    [{ libraryID: 2, selection: { itemKeys: ["LIB20001"] } }, "different library"],
  ];
  for (const [patch, label] of bad) {
    const err = await caught(handleBatchTaskControl({ ...reqA, ...patch }));
    assert.ok(err, label);
    assert.equal(err.code, "preview_stale", label);
    assert.match(err.details.currentDigest, /^[0-9a-f]{32}$/, label);
    assert.notEqual(err.details.currentDigest, pA.previewDigest, label);
    assert.equal(JSON.stringify(err).includes(taskId), false, label);
  }
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);
  assert.equal(readStoreForTests(env.Zotero).tasks[0].state, "pending");
  assert.equal(readStoreForTests(env.Zotero).tasks[0].expectedCount, 2);
  assert.deepEqual(clone([...env.records.values()]), before);

  // Execute the pending task, then replay the original request: still recognized
  // even though target versions changed.
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  let st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 2);
  const replayAfterRun = await handleBatchTaskControl(reqA);
  assert.equal(replayAfterRun.alreadyExists, true);
  assert.equal(replayAfterRun.executed, false);
  assert.equal(replayAfterRun.task.taskId, taskId);
  assert.equal(replayAfterRun.task.state, "completed");
  assert.equal(env.rec(k[0]).tags.filter((t) => t.tag === "alpha").length, 1);

  // Same operation with different add_note content is rejected too.
  const noteOp1 = { type: "add_note", content: "<p>one</p>", contentFormat: "html" };
  const noteOp2 = { type: "add_note", content: "<p>two</p>", contentFormat: "html" };
  const pn = await preview(env, noteOp1, { itemKeys: [k[3]] });
  const nStart = await handleBatchTaskControl({
    action: "start",
    operation: noteOp1,
    selection: { itemKeys: [k[3]] },
    expectedDigest: pn.previewDigest,
    batchSize: 1,
    autoRun: false,
  });
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: noteOp2,
        selection: { itemKeys: [k[3]] },
        expectedDigest: pn.previewDigest,
        batchSize: 1,
        autoRun: true,
      }),
    ),
    "preview_stale",
  );
  assert.equal(env.notesOf(k[3]).length, 0);
  const nReplay = await handleBatchTaskControl({
    action: "start",
    operation: noteOp1,
    selection: { itemKeys: [k[3]] },
    expectedDigest: pn.previewDigest,
    batchSize: 1,
    autoRun: false,
  });
  assert.equal(nReplay.task.taskId, nStart.task.taskId);

  // A fresh request still requires a fresh preview digest after library changes.
  const pA2 = await preview(env, { type: "add_tag", tags: ["gamma"] }, { itemKeys: [k[0]] });
  env.touchItem(k[0], (rec) => {
    rec.tags.push({ tag: "manual", type: 0 });
  });
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: { type: "add_tag", tags: ["gamma"] },
        selection: { itemKeys: [k[0]] },
        expectedDigest: pA2.previewDigest,
        batchSize: 5,
        autoRun: true,
      }),
    ),
    "preview_stale",
  );

  // Existing permission and parameter error precedence is preserved.
  env.editable = false;
  assert.equal(await errorCode(handleBatchTaskControl(reqA)), "library_not_editable");
  env.editable = true;
  assert.equal(
    await errorCode(handleBatchTaskControl({ ...reqA, operation: { type: "delete" } })),
    "invalid_request",
  );
  assert.equal(
    await errorCode(handleBatchTaskControl({ ...reqA, batchSize: 0 })),
    "invalid_request",
  );
});

test("concurrent start submissions of the same intent create exactly one task; mismatched ones are rejected", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["concurrent"] };
  const sel = { itemKeys: [k[0], k[1]] };
  const p = await preview(env, op, sel);
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      handleBatchTaskControl({
        action: "start",
        operation: { type: "add_tag", tags: ["concurrent"] },
        selection: { itemKeys: [k[0], k[1]] },
        expectedDigest: p.previewDigest,
        batchSize: 1,
        autoRun: true,
      }),
    ),
  );
  const ids = new Set(results.map((r) => r.task.taskId));
  assert.equal(ids.size, 1);
  assert.equal(results.filter((r) => r.alreadyExists === false).length, 1);
  assert.equal(results.filter((r) => r.alreadyExists === true).length, 5);
  let store = readStoreForTests(env.Zotero);
  assert.equal(store.tasks.length, 1);
  const taskId = [...ids][0];

  const mixed = await Promise.allSettled([
    handleBatchTaskControl({
      action: "start",
      operation: op,
      selection: { itemKeys: [k[2]] },
      expectedDigest: p.previewDigest,
      batchSize: 1,
      autoRun: true,
    }),
    handleBatchTaskControl({
      action: "start",
      operation: { type: "remove_tag", tags: ["concurrent"] },
      selection: sel,
      expectedDigest: p.previewDigest,
      batchSize: 1,
      autoRun: true,
    }),
    handleBatchTaskControl({
      action: "start",
      operation: op,
      selection: sel,
      expectedDigest: p.previewDigest,
      batchSize: 1,
      autoRun: true,
    }),
  ]);
  assert.equal(mixed[0].status, "rejected");
  assert.equal(mixed[0].reason.code, "preview_stale");
  assert.equal(mixed[1].status, "rejected");
  assert.equal(mixed[1].reason.code, "preview_stale");
  assert.equal(mixed[2].status, "fulfilled");
  assert.equal(mixed[2].value.task.taskId, taskId);
  store = readStoreForTests(env.Zotero);
  assert.equal(store.tasks.length, 1);
  await drain(taskId);
  assert.equal(env.rec(k[2]).tags.length, 0);
  for (const key of [k[0], k[1]]) {
    assert.equal(env.rec(key).tags.filter((t) => t.tag === "concurrent").length, 1);
  }
});

// ---------------------------------------------------------------------------
// Fix B: explicit rebuild after cancellation
// ---------------------------------------------------------------------------

test("cancelled task: plain replay stays cancelled, explicit rebuild starts a new task that completes", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["rebuilt"] };
  const sel = { itemKeys: k };
  const p = await preview(env, op, sel);
  const started = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: p.previewDigest,
    batchSize: 2,
    autoRun: false,
  });
  const sourceId = started.task.taskId;
  const cancelled = await handleBatchTaskControl({ action: "cancel", taskId: sourceId });
  assert.equal(cancelled.task.state, "cancelled");
  assert.equal(cancelled.counts.verified, 0);

  // Fresh preview of the identical request yields the same digest (nothing changed).
  const pAgain = await preview(env, op, sel);
  assert.equal(pAgain.previewDigest, p.previewDigest);

  // Plain replay does not revive or duplicate the cancelled task.
  const plain = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: pAgain.previewDigest,
    batchSize: 2,
    autoRun: true,
  });
  assert.equal(plain.alreadyExists, true);
  assert.equal(plain.executed, false);
  assert.equal(plain.changed, false);
  assert.equal(plain.task.taskId, sourceId);
  assert.equal(plain.task.state, "cancelled");
  assert.equal(plain.rebuildRequired, true);
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);
  for (const key of k) assert.deepEqual(env.rec(key).tags, []);
  assert.equal(
    await errorCode(handleBatchTaskControl({ action: "resume", taskId: sourceId })),
    "invalid_state_transition",
  );
  assert.equal(
    await errorCode(
      handleBatchTaskControl({ action: "retry", taskId: sourceId, failureKind: "retryable" }),
    ),
    "invalid_state_transition",
  );

  // Read-only rebuild preview describes the explicit rebuild scope.
  const rp = await handleBatchTask({
    action: "preview",
    operation: op,
    selection: sel,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rp.readOnly, true);
  assert.equal(rp.executed, false);
  assert.equal(rp.writesEnabled, true);
  assert.equal(rp.rebuild.sourceTaskId, sourceId);
  assert.equal(rp.rebuild.sourceState, "cancelled");
  assert.equal(rp.rebuild.remainingTargets, 3);
  assert.equal(rp.rebuild.excludedCompletedTargets, 0);
  assert.equal(rp.summary.total, 3);
  assert.equal(rp.summary.plannedChange, 3);
  assert.match(rp.previewDigest, /^[0-9a-f]{32}$/);
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);
  for (const key of k) assert.deepEqual(env.rec(key).tags, []);

  // Reusing the plain preview digest for the rebuild is rejected (stale).
  const wrongDigest = await caught(
    handleBatchTaskControl({
      action: "start",
      operation: op,
      selection: sel,
      expectedDigest: pAgain.previewDigest,
      batchSize: 2,
      autoRun: true,
      rebuildFromTaskId: sourceId,
    }),
  );
  assert.equal(wrongDigest.code, "preview_stale");
  assert.equal(wrongDigest.details.currentDigest, rp.previewDigest);
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);

  // Explicit rebuild creates a different task and executes to completion.
  const rebuilt = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: rp.previewDigest,
    batchSize: 2,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  const rebuiltId = rebuilt.task.taskId;
  assert.notEqual(rebuiltId, sourceId);
  assert.equal(rebuilt.success, true);
  assert.equal(rebuilt.alreadyExists, false);
  assert.equal(rebuilt.executed, true);
  assert.equal(rebuilt.task.rebuildOfTaskId, sourceId);
  assert.equal(rebuilt.task.state, "running");
  assert.equal(rebuilt.task.expectedCount, 3);
  assert.equal(rebuilt.rebuild.sourceTaskId, sourceId);
  assert.equal(rebuilt.rebuild.remainingTargets, 3);
  await drain(rebuiltId);
  const st = await status(env, rebuiltId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 3);
  assert.equal(st.countsReconcile, true);
  for (const key of k) {
    assert.equal(env.rec(key).tags.filter((t) => t.tag === "rebuilt").length, 1);
  }
  const src = await status(env, sourceId);
  assert.equal(src.task.state, "cancelled");
  assert.equal(src.counts.verified, 0);
  assert.equal(src.counts.unprocessed, 3);

  // Replaying the rebuild request after completion returns the same rebuilt task.
  const replay = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: rp.previewDigest,
    batchSize: 2,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(replay.alreadyExists, true);
  assert.equal(replay.duplicatePrevented, true);
  assert.equal(replay.task.taskId, rebuiltId);
  assert.equal(replay.task.state, "completed");
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 2);
  for (const key of k) {
    assert.equal(env.rec(key).tags.filter((t) => t.tag === "rebuilt").length, 1);
  }

  // Old plain request arriving late still returns the original cancelled task.
  const late = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: p.previewDigest,
    batchSize: 2,
    autoRun: true,
  });
  assert.equal(late.task.taskId, sourceId);
  assert.equal(late.task.state, "cancelled");
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 2);

  // A completed task cannot be used as a rebuild source.
  assert.equal(
    await errorCode(
      handleBatchTask({
        action: "preview",
        operation: op,
        selection: sel,
        rebuildFromTaskId: rebuiltId,
      }),
    ),
    "invalid_state_transition",
  );
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op,
        selection: sel,
        expectedDigest: "0".repeat(32),
        batchSize: 2,
        autoRun: true,
        rebuildFromTaskId: rebuiltId,
      }),
    ),
    "invalid_state_transition",
  );

  // The original source stays queryable with its rollback preview available.
  const sourceRp = await rollbackPreview(env, sourceId);
  assert.equal(sourceRp.success, true);
  assert.equal(sourceRp.readOnly, true);
  assert.equal(sourceRp.taskId, sourceId);
});

test("rebuild requests validate source identity/state and stay gated when writes are disabled", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["src"] };
  const sel = { itemKeys: k };
  const p = await preview(env, op, sel);
  const started = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: p.previewDigest,
    batchSize: 5,
    autoRun: false,
  });
  const sourceId = started.task.taskId;

  // pending/running tasks are not rebuild sources
  assert.equal(
    await errorCode(
      handleBatchTask({ action: "preview", operation: op, selection: sel, rebuildFromTaskId: sourceId }),
    ),
    "invalid_state_transition",
  );
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op,
        selection: sel,
        expectedDigest: "0".repeat(32),
        batchSize: 5,
        autoRun: true,
        rebuildFromTaskId: sourceId,
      }),
    ),
    "invalid_state_transition",
  );
  // unknown source
  assert.equal(
    await errorCode(
      handleBatchTask({
        action: "preview",
        operation: op,
        selection: sel,
        rebuildFromTaskId: "f".repeat(16),
      }),
    ),
    "task_not_found",
  );
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op,
        selection: sel,
        expectedDigest: "0".repeat(32),
        batchSize: 5,
        autoRun: true,
        rebuildFromTaskId: "f".repeat(16),
      }),
    ),
    "task_not_found",
  );
  // invalid rebuild id format
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op,
        selection: sel,
        expectedDigest: p.previewDigest,
        batchSize: 5,
        autoRun: true,
        rebuildFromTaskId: "nothex",
      }),
    ),
    "invalid_request",
  );
  await handleBatchTaskControl({ action: "cancel", taskId: sourceId });

  // intent mismatch (parameters / targets / filters / library) is rejected without new tasks
  const mismatches = [
    [{ type: "add_tag", tags: ["other"] }, sel, {}],
    [{ type: "remove_tag", tags: ["src"] }, sel, {}],
    [op, { itemKeys: [k[0]] }, {}],
    [op, { itemKeys: k, itemType: "journalArticle" }, {}],
    [op, sel, { libraryID: 2 }],
  ];
  for (const [opPatch, selPatch, libPatch] of mismatches) {
    assert.equal(
      await errorCode(
        handleBatchTaskControl({
          action: "start",
          operation: opPatch,
          selection: selPatch,
          expectedDigest: "0".repeat(32),
          batchSize: 5,
          autoRun: true,
          rebuildFromTaskId: sourceId,
          ...libPatch,
        }),
      ),
      "rebuild_source_mismatch",
    );
    assert.equal(
      await errorCode(
        handleBatchTask({
          action: "preview",
          operation: opPatch,
          selection: selPatch,
          rebuildFromTaskId: sourceId,
          ...libPatch,
        }),
      ),
      "rebuild_source_mismatch",
    );
  }
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);
  for (const key of k) assert.deepEqual(env.rec(key).tags, []);

  // Write-disabled gate blocks every rebuild write path before processing;
  // the read-only rebuild preview still works.
  env.writeEnabled = false;
  const roPreview = await handleBatchTask({
    action: "preview",
    operation: op,
    selection: sel,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(roPreview.readOnly, true);
  assert.equal(roPreview.executed, false);
  assert.equal(roPreview.writesEnabled, false);
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op,
        selection: sel,
        expectedDigest: roPreview.previewDigest,
        batchSize: 5,
        autoRun: true,
        rebuildFromTaskId: sourceId,
      }),
    ),
    "write_disabled",
  );
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op,
        selection: sel,
        expectedDigest: roPreview.previewDigest,
        batchSize: 5,
        autoRun: true,
        rebuildFromTaskId: "nothex",
      }),
    ),
    "write_disabled",
  );
  assert.equal(readStoreForTests(env.Zotero).tasks.length, 1);
  for (const key of k) assert.deepEqual(env.rec(key).tags, []);
  env.writeEnabled = true;
});

test("rebuild after partial cancellation continues remaining targets without duplicate notes", async () => {
  const env = useEnv();
  const k = keys(6);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_note", content: "<p>partial rebuild</p>", contentFormat: "html" };
  const sel = { itemKeys: k };
  const started = await start(env, op, sel, { batchSize: 2 });
  const sourceId = started.task.taskId;
  assert.equal(await runBatchChunk(sourceId), false);
  const mid = await status(env, sourceId);
  assert.equal(mid.counts.verified, 2);
  assert.equal(mid.counts.unprocessed, 4);
  assert.equal(mid.countsReconcile, true);
  const cancelled = await handleBatchTaskControl({ action: "cancel", taskId: sourceId });
  assert.equal(cancelled.task.state, "cancelled");
  assert.equal(cancelled.counts.verified, 2);
  assert.equal(cancelled.counts.unprocessed, 4);
  for (const key of k.slice(0, 2)) assert.equal(env.notesOf(key).length, 1);

  // Manual edit of an already verified target after cancel: excluded from rebuild.
  const firstNote = env.notesOf(k[0])[0];
  env.touchItem(firstNote.key, (rec) => {
    rec.noteHtml += "<p>manual-after-cancel</p>";
  });
  // Manual note on a still-unprocessed target after cancel: reported as conflict.
  env.addManualNote(k[4], "<p>manual note on pending</p>");

  const rp = await handleBatchTask({
    action: "preview",
    operation: op,
    selection: sel,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rp.rebuild.remainingTargets, 4);
  assert.equal(rp.rebuild.excludedCompletedTargets, 2);
  assert.equal(rp.summary.total, 4);
  assert.equal(rp.summary.plannedChange, 3);
  assert.equal(rp.summary.conflict, 1);
  assert.deepEqual(rp.items.map((i) => i.key), k.slice(2));
  const conflictItem = rp.items.find((i) => i.key === k[4]);
  assert.equal(conflictItem.planned, "conflict");
  assert.equal(conflictItem.reasonCode, "object_conflict");
  const rebuilt = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: rp.previewDigest,
    batchSize: 2,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  const rebuiltId = rebuilt.task.taskId;
  assert.notEqual(rebuiltId, sourceId);
  assert.equal(rebuilt.task.rebuildOfTaskId, sourceId);
  assert.equal(rebuilt.task.expectedCount, 4);
  await drain(rebuiltId);
  const st = await status(env, rebuiltId, { limit: 10 });
  assert.equal(st.task.state, "completed_with_errors");
  assert.equal(st.counts.total, 4);
  assert.equal(st.counts.verified, 3);
  assert.equal(st.counts.conflict, 1);
  assert.equal(st.countsReconcile, true);
  assert.deepEqual(st.targets.map((t) => t.key), k.slice(2));
  const conflictTarget = st.targets.find((t) => t.key === k[4]);
  assert.equal(conflictTarget.reasonCode, "object_conflict");
  // Every originally targeted item still has exactly one note; the manual note is preserved.
  for (const key of [k[0], k[1], k[2], k[3], k[5]]) {
    assert.equal(env.notesOf(key).length, 1, key);
    assert.ok(env.notesOf(key)[0].noteHtml.includes("partial rebuild"), key);
  }
  assert.equal(env.notesOf(k[4]).length, 1);
  assert.ok(env.notesOf(k[4])[0].noteHtml.includes("manual note on pending"));
  assert.equal(env.notesOf(k[4])[0].noteHtml.includes("zm-batch-request"), false);
  // The rebuild reuses the original request ids (stable markers) for remaining targets.
  const srcStatus = await status(env, sourceId, { limit: 10 });
  for (let i = 0; i < 4; i++) {
    assert.equal(st.targets[i].requestId, srcStatus.targets[i + 2].requestId);
  }
  assert.ok(env.notesOf(k[2])[0].noteHtml.includes(`zm-batch-request:${srcStatus.targets[2].requestId}`));
  // The source task stays cancelled, its history and rollback preview remain available.
  assert.equal(srcStatus.task.state, "cancelled");
  assert.equal(srcStatus.counts.verified, 2);
  assert.equal(srcStatus.counts.unprocessed, 4);
  const srcRp = await rollbackPreview(env, sourceId);
  assert.equal(srcRp.success, true);
  assert.equal(srcRp.summary.restorable, 1); // k[1] note restorable; k[0] note manually edited -> conflict

  // Rolling back the rebuild restores only the notes it created and keeps the conflict.
  const rbp = await rollbackPreview(env, rebuiltId);
  const rbres = await handleBatchTaskControl({
    action: "rollback",
    taskId: rebuiltId,
    expectedDigest: rbp.previewDigest,
  });
  assert.equal(rbres.counts.restored, 3);
  assert.equal(rbres.counts.conflict, 0);
  const unchangedConflict = rbres.items.find((i) => i.key === k[4]);
  assert.equal(unchangedConflict.status, "unchanged");
  assert.equal(unchangedConflict.reasonCode, "not_verified");
  assert.equal(env.notesOf(k[2]).length, 0);
  assert.equal(env.notesOf(k[3]).length, 0);
  assert.equal(env.notesOf(k[5]).length, 0);
  assert.equal(env.notesOf(k[4]).length, 1);
  assert.equal(env.notesOf(k[0]).length, 1);
});

test("rebuild keeps the source snapshot, excludes new matching items and detects manual changes", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key, type: "journalArticle" });
  const op = { type: "add_tag", tags: ["snapshot"] };
  const sel = { itemType: "journalArticle" };

  // Unrun cancel: unprocessed targets only, new matching item excluded.
  const p = await preview(env, op, sel);
  const started = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: p.previewDigest,
    batchSize: 5,
    autoRun: false,
  });
  const sourceId = started.task.taskId;
  await handleBatchTaskControl({ action: "cancel", taskId: sourceId });
  env.addItem({ key: "NEWITEM1", type: "journalArticle" });
  env.addItem({ key: "BOOK0001", type: "book" });
  const rp = await handleBatchTask({
    action: "preview",
    operation: op,
    selection: sel,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rp.summary.total, 3);
  assert.deepEqual(rp.items.map((i) => i.key), k);
  assert.equal(rp.items.some((i) => i.key === "NEWITEM1"), false);
  const rebuilt = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: rp.previewDigest,
    batchSize: 5,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rebuilt.task.expectedCount, 3);
  await drain(rebuilt.task.taskId);
  const st = await status(env, rebuilt.task.taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 3);
  for (const key of k) assert.ok(env.rec(key).tags.some((t) => t.tag === "snapshot"));
  assert.deepEqual(env.rec("NEWITEM1").tags, []);
  assert.deepEqual(env.rec("BOOK0001").tags, []);
  // Replaying the rebuild request after state changes returns the existing task.
  const replay = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: rp.previewDigest,
    batchSize: 5,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(replay.alreadyExists, true);
  assert.equal(replay.task.taskId, rebuilt.task.taskId);

  // Partial cancel with manual modification on a remaining target -> conflict, preserved.
  const k2 = keys(2, "B");
  for (const key of k2) env.addItem({ key, tags: [{ tag: "base", type: 0 }] });
  const op2 = { type: "add_tag", tags: ["manualcheck"] };
  const sel2 = { itemKeys: k2 };
  const p2 = await preview(env, op2, sel2);
  const s2 = await handleBatchTaskControl({
    action: "start",
    operation: op2,
    selection: sel2,
    expectedDigest: p2.previewDigest,
    batchSize: 1,
    autoRun: true,
  });
  const s2id = s2.task.taskId;
  assert.equal(await runBatchChunk(s2id), false); // first target verified
  await handleBatchTaskControl({ action: "cancel", taskId: s2id });
  env.touchItem(k2[1], (rec) => {
    rec.tags.push({ tag: "user-edit", type: 0 });
  });
  const rp2 = await handleBatchTask({
    action: "preview",
    operation: op2,
    selection: sel2,
    rebuildFromTaskId: s2id,
  });
  assert.equal(rp2.summary.total, 1);
  assert.equal(rp2.items[0].key, k2[1]);
  assert.equal(rp2.items[0].planned, "conflict");
  assert.equal(rp2.items[0].reasonCode, "object_conflict");
  const rb2 = await handleBatchTaskControl({
    action: "start",
    operation: op2,
    selection: sel2,
    expectedDigest: rp2.previewDigest,
    batchSize: 5,
    autoRun: true,
    rebuildFromTaskId: s2id,
  });
  await drain(rb2.task.taskId);
  const st2 = await status(env, rb2.task.taskId);
  assert.equal(st2.task.state, "completed_with_errors");
  assert.equal(st2.counts.conflict, 1);
  assert.equal(st2.counts.verified, 0);
  assert.deepEqual(env.rec(k2[1]).tags.map((t) => t.tag).sort(), ["base", "user-edit"]);
  // A stale rebuild preview is rejected when the library changes after preview.
  const p3 = await preview(env, op2, sel2);
  assert.equal(p3.success, true);
  const op3 = { type: "add_tag", tags: ["stalecheck"] };
  const p4 = await preview(env, op3, sel2);
  const s3 = await handleBatchTaskControl({
    action: "start",
    operation: op3,
    selection: sel2,
    expectedDigest: p4.previewDigest,
    batchSize: 5,
    autoRun: false,
  });
  await handleBatchTaskControl({ action: "cancel", taskId: s3.task.taskId });
  const rp3 = await handleBatchTask({
    action: "preview",
    operation: op3,
    selection: sel2,
    rebuildFromTaskId: s3.task.taskId,
  });
  env.touchItem(k2[0], (rec) => {
    rec.tags.push({ tag: "manual-change", type: 0 });
  });
  const staleErr = await caught(
    handleBatchTaskControl({
      action: "start",
      operation: op3,
      selection: sel2,
      expectedDigest: rp3.previewDigest,
      batchSize: 5,
      autoRun: true,
      rebuildFromTaskId: s3.task.taskId,
    }),
  );
  assert.equal(staleErr.code, "preview_stale");
  assert.match(staleErr.details.currentDigest, /^[0-9a-f]{32}$/);
  assert.notEqual(staleErr.details.currentDigest, rp3.previewDigest);
  assert.equal(env.rec(k2[0]).tags.some((t) => t.tag === "stalecheck"), false);
});

test("rebuild of a cancelled task with an in-flight target reads back before writing", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_note", content: "<p>inflight rebuild</p>", contentFormat: "html" };
  const sel = { itemKeys: k };
  const started = await start(env, op, sel, { batchSize: 1, autoRun: true });
  const sourceId = started.task.taskId;
  assert.equal(await runBatchChunk(sourceId), false); // target 0 verified
  // Simulate target 1 written to the library but its result not saved, then cancel.
  const store = readStoreForTests(env.Zotero);
  const task = store.tasks.find((t) => t.taskId === sourceId);
  const rid = task.targets[1].requestId;
  env.addItem({
    type: "note",
    parentKey: k[1],
    noteHtml: `<!--zm-batch-request:${rid}--><p>inflight rebuild</p>`,
  });
  task.targets[1].status = "in_flight";
  task.targets[1].attempts = 1;
  task.state = "cancelled";
  task.stateReason = "cancelled_by_user";
  task.runId = null;
  env.Zotero.Prefs.set(BATCH_TASK_PREF_KEY, JSON.stringify(store));

  const rp = await handleBatchTask({
    action: "preview",
    operation: op,
    selection: sel,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rp.rebuild.remainingTargets, 2);
  assert.equal(rp.rebuild.excludedCompletedTargets, 1);
  assert.equal(rp.summary.total, 2);
  const item0 = rp.items.find((i) => i.key === k[1]);
  const item1 = rp.items.find((i) => i.key === k[2]);
  assert.equal(item0.planned, "no_change");
  assert.equal(item0.reasonCode, "already_applied");
  assert.equal(item1.planned, "change");
  const rebuilt = await handleBatchTaskControl({
    action: "start",
    operation: op,
    selection: sel,
    expectedDigest: rp.previewDigest,
    batchSize: 5,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rebuilt.task.expectedCount, 2);
  await drain(rebuilt.task.taskId);
  const st = await status(env, rebuilt.task.taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.skipped, 1);
  assert.equal(st.counts.verified, 1);
  assert.equal(st.countsReconcile, true);
  assert.equal(env.notesOf(k[0]).length, 1); // verified source target excluded
  assert.equal(env.notesOf(k[1]).length, 1); // in-flight note detected and not duplicated
  assert.equal(env.notesOf(k[2]).length, 1);
});

test("legacy 2.2.0 task records remain readable, resumable, conflict-aware, rebuildable and rollback-able", async () => {
  const env = useEnv();
  const k = keys(3);
  for (const key of k) env.addItem({ key });
  const op = { type: "add_tag", tags: ["legacy"] };
  const sel = { itemKeys: k };
  const started = await start(env, op, sel, { batchSize: 1 });
  const taskId = started.task.taskId;
  assert.equal(await runBatchChunk(taskId), false); // target 0 verified
  // Simulate a 2.2.0 store: no rebuildOfTaskId field at all.
  let store = readStoreForTests(env.Zotero);
  for (const t of store.tasks) delete t.rebuildOfTaskId;
  env.Zotero.Prefs.set(BATCH_TASK_PREF_KEY, JSON.stringify(store));

  // Restart: running task becomes interrupted and resume works on the legacy shape.
  resetBatchTaskProcessForTests();
  const interrupted = await status(env, taskId);
  assert.equal(interrupted.task.state, "interrupted");
  assert.equal(interrupted.task.rebuildOfTaskId, null);
  await handleBatchTaskControl({ action: "resume", taskId });
  await drain(taskId);
  let st = await status(env, taskId);
  assert.equal(st.task.state, "completed");
  assert.equal(st.counts.verified, 3);
  // Rollback preview still works on the legacy-shaped record.
  const rp = await rollbackPreview(env, taskId);
  assert.equal(rp.summary.restorable, 3);
  const rb = await handleBatchTaskControl({
    action: "rollback",
    taskId,
    expectedDigest: rp.previewDigest,
  });
  assert.equal(rb.counts.restored, 3);

  // Legacy-shaped cancelled record can be explicitly rebuilt.
  const op2 = { type: "add_tag", tags: ["legacy-rebuild"] };
  const p2 = await preview(env, op2, sel);
  const s2 = await handleBatchTaskControl({
    action: "start",
    operation: op2,
    selection: sel,
    expectedDigest: p2.previewDigest,
    batchSize: 5,
    autoRun: false,
  });
  const legacySource = s2.task.taskId;
  await handleBatchTaskControl({ action: "cancel", taskId: legacySource });
  store = readStoreForTests(env.Zotero);
  for (const t of store.tasks) delete t.rebuildOfTaskId;
  env.Zotero.Prefs.set(BATCH_TASK_PREF_KEY, JSON.stringify(store));
  resetBatchTaskProcessForTests();
  const rp2 = await handleBatchTask({
    action: "preview",
    operation: op2,
    selection: sel,
    rebuildFromTaskId: legacySource,
  });
  assert.equal(rp2.summary.total, 3);
  assert.equal(rp2.rebuild.sourceTaskId, legacySource);
  const rebuilt = await handleBatchTaskControl({
    action: "start",
    operation: op2,
    selection: sel,
    expectedDigest: rp2.previewDigest,
    batchSize: 5,
    autoRun: true,
    rebuildFromTaskId: legacySource,
  });
  assert.notEqual(rebuilt.task.taskId, legacySource);
  await drain(rebuilt.task.taskId);
  assert.equal((await status(env, rebuilt.task.taskId)).counts.verified, 3);

  // Legacy record with mid-task conflict still resolves conflicts after upgrade.
  const k2 = keys(2, "C");
  for (const key of k2) env.addItem({ key, tags: [{ tag: "orig", type: 0 }] });
  const op3 = { type: "add_tag", tags: ["conflictlegacy"] };
  const sel3 = { itemKeys: k2 };
  const p3 = await preview(env, op3, sel3);
  const s3 = await handleBatchTaskControl({
    action: "start",
    operation: op3,
    selection: sel3,
    expectedDigest: p3.previewDigest,
    batchSize: 1,
    autoRun: true,
  });
  assert.equal(await runBatchChunk(s3.task.taskId), false);
  env.touchItem(k2[1], (rec) => {
    rec.tags.push({ tag: "manual", type: 0 });
  });
  store = readStoreForTests(env.Zotero);
  for (const t of store.tasks) delete t.rebuildOfTaskId;
  env.Zotero.Prefs.set(BATCH_TASK_PREF_KEY, JSON.stringify(store));
  resetBatchTaskProcessForTests();
  assert.equal((await status(env, s3.task.taskId)).task.state, "interrupted");
  await handleBatchTaskControl({ action: "resume", taskId: s3.task.taskId });
  await drain(s3.task.taskId);
  const st3 = await status(env, s3.task.taskId);
  assert.equal(st3.task.state, "completed_with_errors");
  assert.equal(st3.counts.verified, 1);
  assert.equal(st3.counts.conflict, 1);
  assert.ok(env.rec(k2[1]).tags.some((t) => t.tag === "manual"));
  assert.equal(env.rec(k2[1]).tags.some((t) => t.tag === "conflictlegacy"), false);

  // A legacy record whose stored operation cannot be normalized is refused safely
  // for replay and rebuild, without clearing or overwriting the store.
  store = readStoreForTests(env.Zotero);
  const broken = store.tasks.find((t) => t.taskId === legacySource);
  broken.operation = { type: "add_tag", tags: [{ tag: "legacy-rebuild" }] }; // malformed stored shape
  const brokenRaw = JSON.stringify(store);
  env.Zotero.Prefs.set(BATCH_TASK_PREF_KEY, brokenRaw);
  const brokenDigest = broken.previewDigest;
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op2,
        selection: sel,
        expectedDigest: brokenDigest,
        batchSize: 5,
        autoRun: true,
      }),
    ),
    "task_record_incompatible",
  );
  assert.equal(
    await errorCode(
      handleBatchTask({
        action: "preview",
        operation: op2,
        selection: sel,
        rebuildFromTaskId: legacySource,
      }),
    ),
    "task_record_incompatible",
  );
  assert.equal(
    await errorCode(
      handleBatchTaskControl({
        action: "start",
        operation: op2,
        selection: sel,
        expectedDigest: "0".repeat(32),
        batchSize: 5,
        autoRun: true,
        rebuildFromTaskId: legacySource,
      }),
    ),
    "task_record_incompatible",
  );
  assert.equal(env.Zotero.Prefs.get(BATCH_TASK_PREF_KEY, true), brokenRaw);
  // The malformed record is still read-only queryable (never silently dropped).
  const brokenStatus = await status(env, legacySource);
  assert.equal(brokenStatus.task.taskId, legacySource);
  assert.equal(brokenStatus.task.state, "cancelled");
});
