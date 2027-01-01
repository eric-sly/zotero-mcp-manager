import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { makeEnv } from "./batch-task-fixture.mjs";

Error.stackTraceLimit = 2;

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { StreamableMCPServer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const server = StreamableMCPServer.prototype;

function setup() {
  const env = makeEnv();
  globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };
  globalThis.Zotero = env.Zotero;
  globalThis.Zotero.debug = () => {};
  globalThis.Zotero.log = () => {};
  globalThis.Zotero.logError = () => {};
  env.writeEnabled = false;
  return env;
}

let seq = 0;
async function rpc(method, params) {
  seq += 1;
  return await server.processRequest({
    jsonrpc: "2.0",
    id: seq,
    method,
    params,
  });
}

async function listTools() {
  const response = await rpc("tools/list", {});
  return response.result.tools;
}

async function callTool(name, args) {
  const response = await rpc("tools/call", { name, arguments: args });
  if (response.error) return { ok: false, error: response.error, data: null };
  const text = response.result.content[0].text;
  return { ok: true, error: null, data: JSON.parse(text) };
}

async function waitState(taskId, state, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await callTool("batch_task", { action: "status", taskId });
    if (res.ok && res.data.task.state === state) return res.data;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout waiting for " + state);
}

test("batch_task is the appended 25th read tool and batch_task_control is the appended 20th hidden write tool", async () => {
  setup();
  const disabled = await listTools();
  assert.equal(disabled.length, 30);
  assert.equal(disabled[24].name, "batch_task");
  assert.equal(disabled.some((t) => t.name === "batch_task_control"), false);
  assert.equal(disabled[23].name, "audit_library");
  assert.deepEqual(
    disabled.slice(-5).map((t) => t.name),
    ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"],
  );
  globalThis.Zotero.Prefs.set(
    "extensions.zotero.zotero-mcp-manager.write.enabled",
    true,
  );
  const enabled = await listTools();
  assert.equal(enabled.length, 51);
  assert.equal(enabled[43].name, "batch_task");
  assert.equal(enabled[44].name, "batch_task_control");
  assert.equal(enabled.at(-1).name, "papervault_export");
  assert.equal(enabled.at(-2).name, "research_status");
  assert.equal(enabled[0].name, "get_libraries");
  const readTool = enabled.find((t) => t.name === "batch_task");
  const controlTool = enabled.find((t) => t.name === "batch_task_control");
  assert.equal(readTool.inputSchema.additionalProperties, false);
  assert.equal(controlTool.inputSchema.additionalProperties, false);
  assert.ok(readTool.inputSchema.properties.rebuildFromTaskId);
  assert.ok(controlTool.inputSchema.properties.rebuildFromTaskId);
  assert.equal(readTool.inputSchema.properties.rebuildFromTaskId.pattern, "^[a-f0-9]{16}$");
  assert.equal(controlTool.inputSchema.properties.rebuildFromTaskId.pattern, "^[a-f0-9]{16}$");
});

test("write-disabled default: read preview works, control is rejected before validation with no side effects", async () => {
  const env = setup();
  const key = "AAAA0001";
  env.addItem({ key });
  const before = JSON.stringify([...env.records.values()]);
  const previewArgs = {
    action: "preview",
    operation: { type: "add_tag", tags: ["disabled-test"] },
    selection: { itemKeys: [key] },
  };
  const p = await callTool("batch_task", previewArgs);
  assert.equal(p.ok, true);
  assert.equal(p.data.readOnly, true);
  assert.equal(p.data.executed, false);
  assert.equal(p.data.writesEnabled, false);
  assert.equal(p.data.summary.plannedChange, 1);
  assert.match(p.data.previewDigest, /^[0-9a-f]{32}$/);

  const rejected = await callTool("batch_task_control", {
    action: "start",
    operation: { type: "add_tag", tags: ["disabled-test"] },
    selection: { itemKeys: [key] },
    expectedDigest: p.data.previewDigest,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, -32603);
  assert.match(rejected.error.message, /Write operations are currently disabled/);
  // Invalid request shape is also rejected by the permission gate first.
  const invalid = await callTool("batch_task_control", { action: "bogus" });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error.message, /Write operations are currently disabled/);
  // Explicit rebuild control is also rejected by the permission gate first.
  const rejectedRebuild = await callTool("batch_task_control", {
    action: "start",
    operation: { type: "add_tag", tags: ["disabled-test"] },
    selection: { itemKeys: [key] },
    expectedDigest: p.data.previewDigest,
    rebuildFromTaskId: "0123456789abcdef",
  });
  assert.equal(rejectedRebuild.ok, false);
  assert.equal(rejectedRebuild.error.code, -32603);
  assert.match(rejectedRebuild.error.message, /Write operations are currently disabled/);
  // No library record or task store change.
  assert.equal(JSON.stringify([...env.records.values()]), before);
  assert.equal(env.prefMap.has("extensions.zotero.zotero-mcp-manager.batchTasks.v1"), false);
  const list = await callTool("batch_task", { action: "list" });
  assert.equal(list.ok, true);
  assert.equal(list.data.tasks.length, 0);
});

test("write-enabled MCP dispatch runs a batch task to completion and operation_log/undo stay consistent", async () => {
  const env = setup();
  env.writeEnabled = true;
  globalThis.Zotero.Prefs.set("extensions.zotero.zotero-mcp-manager.write.enabled", true);
  const keys = ["AAAA0001", "AAAA0002", "AAAA0003"];
  for (const key of keys) env.addItem({ key, tags: [{ tag: "keep", type: 0 }] });
  const operation = { type: "add_tag", tags: ["mcp-batch"] };
  const selection = { itemKeys: keys };
  const p = await callTool("batch_task", { action: "preview", operation, selection });
  assert.equal(p.ok, true);
  assert.equal(p.data.writesEnabled, true);
  const started = await callTool("batch_task_control", {
    action: "start",
    operation,
    selection,
    expectedDigest: p.data.previewDigest,
    batchSize: 2,
    autoRun: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started.error));
  assert.equal(started.data.success, true);
  assert.equal(started.data.task.state, "running");
  const taskId = started.data.task.taskId;
  const final = await waitState(taskId, "completed");
  assert.equal(final.counts.verified, 3);
  assert.equal(final.countsReconcile, true);
  for (const key of keys) {
    assert.ok(env.rec(key).tags.some((t) => t.tag === "mcp-batch"));
  }
  // Results paging through MCP.
  const results = await callTool("batch_task", {
    action: "results",
    taskId,
    resultFilter: "verified",
    limit: 2,
  });
  assert.equal(results.ok, true);
  assert.equal(results.data.items.length, 2);
  assert.equal(results.data.pagination.nextOffset, 2);
  assert.equal(results.data.counts.verified, 3);

  // operation_log records the control action as backup_only/backup and undo
  // refuses it (rollback is only through batch_task rollback_preview/rollback).
  const log = await callTool("operation_log", { action: "list", tool: "batch_task_control" });
  assert.equal(log.ok, true, JSON.stringify(log.error));
  assert.ok(log.data.records.returned >= 1);
  const rec = log.data.records.items.find(
    (entry) => entry.tool === "batch_task_control" && entry.outcome === "success",
  );
  assert.ok(rec);
  assert.equal(rec.category, "backup_only");
  assert.equal(rec.route, "backup");
  const undoPreview = await callTool("undo", {
    action: "preview",
    operationId: rec.operationId,
  });
  assert.equal(undoPreview.ok, true, JSON.stringify(undoPreview.error));
  assert.equal(undoPreview.data.undoable, false);
  assert.deepEqual(undoPreview.data.warnings, ["backup_only"]);
  const undoExec = await callTool("undo", {
    action: "execute",
    operationId: rec.operationId,
    expectedDigest: "0".repeat(32),
  });
  assert.equal(undoExec.ok, false);
  assert.equal(undoExec.error.data.code, "undo_not_reversible");
  // The batch rollback path is independent and preview-gated.
  const rollbackPreview = await callTool("batch_task", {
    action: "rollback_preview",
    taskId,
  });
  assert.equal(rollbackPreview.ok, true);
  assert.equal(rollbackPreview.data.summary.restorable, 3);
  const rolled = await callTool("batch_task_control", {
    action: "rollback",
    taskId,
    expectedDigest: rollbackPreview.data.previewDigest,
  });
  assert.equal(rolled.ok, true, JSON.stringify(rolled.error));
  assert.equal(rolled.data.counts.restored, 3);
  for (const key of keys) {
    assert.deepEqual(env.rec(key).tags, [{ tag: "keep", type: 0 }]);
  }
});

test("stale previews and corrupt stores return safe stable MCP error codes", async () => {
  const env = setup();
  env.writeEnabled = true;
  globalThis.Zotero.Prefs.set("extensions.zotero.zotero-mcp-manager.write.enabled", true);
  const key = "AAAA0001";
  env.addItem({ key });
  const operation = { type: "add_tag", tags: ["stale"] };
  const selection = { itemKeys: [key] };
  const p = await callTool("batch_task", { action: "preview", operation, selection });
  // Change the library after preview -> start with old digest must be stale.
  env.rec(key).tags = [{ tag: "manual", type: 0 }];
  const stale = await callTool("batch_task_control", {
    action: "start",
    operation,
    selection,
    expectedDigest: p.data.previewDigest,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.data.code, "preview_stale");
  assert.match(stale.error.data.currentDigest, /^[0-9a-f]{32}$/);
  assert.equal(env.rec(key).tags.length, 1);
  assert.equal(env.prefMap.has("extensions.zotero.zotero-mcp-manager.batchTasks.v1"), false);
  // Corrupt store fails closed for both read and control tools.
  env.prefMap.set("extensions.zotero.zotero-mcp-manager.batchTasks.v1", "{broken");
  const corruptRead = await callTool("batch_task", { action: "list" });
  assert.equal(corruptRead.ok, false);
  assert.equal(corruptRead.error.data.code, "store_corrupt");
  const corruptWrite = await callTool("batch_task_control", {
    action: "cancel",
    taskId: "0123456789abcdef",
  });
  assert.equal(corruptWrite.ok, false);
  assert.equal(corruptWrite.error.data.code, "store_corrupt");
  assert.equal(
    env.prefMap.get("extensions.zotero.zotero-mcp-manager.batchTasks.v1"),
    "{broken",
  );
});

test("MCP rebuildFromTaskId flow: digest misuse is preview_stale, cancel then explicit rebuild completes", async () => {
  const env = setup();
  env.writeEnabled = true;
  globalThis.Zotero.Prefs.set("extensions.zotero.zotero-mcp-manager.write.enabled", true);
  const keys = ["AAAA0001", "AAAA0002"];
  for (const key of keys) env.addItem({ key });
  const operation = { type: "add_tag", tags: ["mcp-rebuild"] };
  const selection = { itemKeys: keys };
  const p = await callTool("batch_task", { action: "preview", operation, selection });
  const started = await callTool("batch_task_control", {
    action: "start",
    operation,
    selection,
    expectedDigest: p.data.previewDigest,
    batchSize: 2,
    autoRun: false,
  });
  assert.equal(started.ok, true, JSON.stringify(started.error));
  const sourceId = started.data.task.taskId;
  // Digest misuse through MCP: different request reusing the old digest -> preview_stale.
  const misuse = await callTool("batch_task_control", {
    action: "start",
    operation: { type: "remove_tag", tags: ["mcp-rebuild"] },
    selection,
    expectedDigest: p.data.previewDigest,
    batchSize: 2,
    autoRun: true,
  });
  assert.equal(misuse.ok, false);
  assert.equal(misuse.error.code, -32603);
  assert.equal(misuse.error.data.code, "preview_stale");
  const cancelled = await callTool("batch_task_control", { action: "cancel", taskId: sourceId });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.data.task.state, "cancelled");
  const plain = await callTool("batch_task_control", {
    action: "start",
    operation,
    selection,
    expectedDigest: p.data.previewDigest,
    batchSize: 2,
    autoRun: true,
  });
  assert.equal(plain.ok, true);
  assert.equal(plain.data.alreadyExists, true);
  assert.equal(plain.data.task.taskId, sourceId);
  assert.equal(plain.data.task.state, "cancelled");
  // Rebuild preview is read-only, then start creates a new task and completes.
  const rp = await callTool("batch_task", {
    action: "preview",
    operation,
    selection,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rp.ok, true, JSON.stringify(rp.error));
  assert.equal(rp.data.readOnly, true);
  assert.equal(rp.data.rebuild.sourceTaskId, sourceId);
  const rebuilt = await callTool("batch_task_control", {
    action: "start",
    operation,
    selection,
    expectedDigest: rp.data.previewDigest,
    batchSize: 2,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt.error));
  assert.notEqual(rebuilt.data.task.taskId, sourceId);
  assert.equal(rebuilt.data.task.rebuildOfTaskId, sourceId);
  const final = await waitState(rebuilt.data.task.taskId, "completed");
  assert.equal(final.counts.verified, 2);
  for (const key of keys) {
    assert.equal(env.rec(key).tags.filter((t) => t.tag === "mcp-rebuild").length, 1);
  }
  const replay = await callTool("batch_task_control", {
    action: "start",
    operation,
    selection,
    expectedDigest: rp.data.previewDigest,
    batchSize: 2,
    autoRun: true,
    rebuildFromTaskId: sourceId,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.data.alreadyExists, true);
  assert.equal(replay.data.task.taskId, rebuilt.data.task.taskId);
  const list = await callTool("batch_task", { action: "list" });
  assert.equal(list.data.tasks.length, 2);
});
