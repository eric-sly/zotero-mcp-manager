import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { makeFs, makeItem, makeRpc, setupResearchEnv } from "./research-fixture.mjs";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/modules/streamableMCPServer.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const server = mod.StreamableMCPServer.prototype;
const WRITE_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";

const NEW_READS = ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"];

test("2.3 tools are appended after the 45 existing tools with compatible order and write gating", async () => {
  const prefs = new Map();
  setupResearchEnv({ items: [], fs: makeFs(), prefs });
  const { rpc, list } = makeRpc(server);
  const disabled = await list();
  assert.equal(disabled.length, 30);
  assert.deepEqual(disabled.slice(-5).map((t) => t.name), NEW_READS);
  assert.equal(disabled.at(-2).name, "handoff_candidates");
  assert.ok(!disabled.some((t) => t.name === "papervault_export"));
  assert.equal(server.getStatus().availableTools.length, 30);
  assert.deepEqual(server.getStatus().availableTools.slice(-5), NEW_READS);

  prefs.set(WRITE_KEY, true);
  const enabled = await list();
  assert.equal(enabled.length, 51);
  assert.equal(enabled.at(-1).name, "papervault_export");
  assert.deepEqual(enabled.slice(-6).map((t) => t.name), [...NEW_READS, "papervault_export"]);
  // The original 45 tools keep their relative order in the first 45 positions.
  assert.equal(enabled[0].name, "get_libraries");
  assert.equal(enabled[42].name, "audit_library");
  assert.equal(enabled[43].name, "batch_task");
  assert.equal(enabled[44].name, "batch_task_control");
  assert.equal(server.getStatus().availableTools.length, 51);

  // Static read-only fallback (used by /capabilities without an attached server) never exposes writes.
  const readOnly = mod.getReadOnlyToolDefinitions().map((t) => t.name);
  assert.equal(readOnly.length, 30);
  assert.deepEqual(readOnly.slice(-5), NEW_READS);
  assert.ok(!readOnly.includes("papervault_export"));

  // write disabled rejects the write tool through the shared gate.
  prefs.set(WRITE_KEY, false);
  const blocked = await rpc("tools/call", { name: "papervault_export", arguments: {} });
  assert.ok(blocked.error);
  assert.match(blocked.error.message, /Write operations are currently disabled/);
});

test("new tool schemas are strict and reject unknown fields or invalid types", async () => {
  const prefs = new Map();
  setupResearchEnv({ items: [], fs: makeFs(), prefs });
  const defs = Object.fromEntries(server.getToolDefinitions().map((t) => [t.name, t]));
  for (const name of [...NEW_READS, "papervault_export"]) {
    assert.ok(defs[name], name);
    assert.equal(defs[name].inputSchema.additionalProperties, false, name);
    assert.ok(defs[name].description.length > 80, name);
  }
  const ajv = new Ajv({ logger: false, strict: false });
  const checks = {
    parse_resources: [{ valid: { action: "pending_list", limit: 10 }, invalid: { action: "pending_list", bogus: 1 } }],
    papervault: [{ valid: { action: "preview", vault: "v", libraryID: 1, itemKeys: ["ABCD1234"], colors: ["yellow"] }, invalid: { action: "preview", vault: "v", path: "/tmp" } }],
    papervault_export: [{ valid: { action: "execute", vault: "v", expectedDigest: "0".repeat(32) }, invalid: { action: "execute", root: "/tmp" } }],
    citation_keys: [{ valid: { action: "status" }, invalid: { action: "status", itemKeys: ["ABCD1234"] } }],
    handoff_candidates: [{ valid: { action: "candidates", libraryID: 1, itemKeys: ["ABCD1234"] }, invalid: { libraryID: 1, itemKeys: ["bad"] } }],
    research_status: [{ valid: { action: "status" }, invalid: { action: "other" } }],
  };
  for (const [name, [cases]] of Object.entries(checks)) {
    const validate = ajv.compile(defs[name].inputSchema);
    assert.equal(validate(cases.valid), true, name + " valid");
    assert.equal(validate(cases.invalid), false, name + " invalid");
  }
});

test("research_status is a pure capability overview with no library scan", async () => {
  const prefs = new Map();
  const env = setupResearchEnv({ items: [makeItem({ id: 1, key: "ITEM0001", kind: "regular" })], fs: makeFs(), prefs });
  const { call } = makeRpc(server);
  const res = await call("research_status", {});
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  const d = res.data;
  assert.equal(d.readOnly, true);
  assert.equal(d.executed, false);
  assert.equal(d.version, "3.0.0");
  assert.equal(env.stats.getAllCalls, undefined);
  assert.equal(d.components.zoteruMineru.tool, "parse_resources");
  assert.equal(d.components.zoteruMineru.autoParse, false);
  assert.equal(d.components.paperVault.tools.length, 2);
  assert.equal(d.components.paperVault.configuredVaults.length, 0);
  assert.equal(d.components.betterBibTeX.status, "absent");
  assert.equal(d.components.ai4paper.integration, "handoff_only");
  assert.equal(d.components.ai4paper.pluginRequired, false);
  assert.equal(d.components.ai4paper.billingTasks, false);
  assert.equal(d.components.mcpClients.idempotencyKeySupported, true);
  assert.ok(Array.isArray(d.retryGuidance.retryableCodes));
  const bad = await call("research_status", { action: "x" });
  assert.equal(bad.rpc.data.code, "invalid_request");
  assert.equal(bad.rpc.data.retryable, false);
});

test("2.3 error responses are stable, sanitized and carry retryable flags", async () => {
  const prefs = new Map();
  const env = setupResearchEnv({ items: [], fs: makeFs(), prefs });
  const { call } = makeRpc(server);
  const invalid = await call("parse_resources", { action: "locate", itemKeys: ["PRIVATE1"], path: "C:/PRIVATE/SECRET" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.rpc.code, -32603);
  assert.equal(invalid.rpc.data.code, "invalid_request");
  assert.equal(invalid.rpc.data.retryable, false);
  assert.ok(!JSON.stringify(invalid).includes("PRIVATE"));
  assert.ok(!JSON.stringify(invalid).includes("SECRET"));
  // Native lookup failure maps to a retryable stable code without leaking raw errors.
  env.Zotero.Items.getAll = async () => { throw new Error("PRIVATE_NATIVE_STACK http://secret"); };
  const failed = await call("parse_resources", { action: "pending_list" });
  assert.equal(failed.ok, false);
  assert.equal(failed.rpc.data.code, "lookup_failed");
  assert.equal(failed.rpc.data.retryable, true);
  assert.ok(!JSON.stringify(failed).includes("PRIVATE_NATIVE_STACK"));
  assert.ok(!JSON.stringify(failed).includes("http://secret"));
});

test("operation_log capabilities classify papervault_export as backup_only without undo", async () => {
  const prefs = new Map();
  setupResearchEnv({ items: [], fs: makeFs(), prefs });
  prefs.set(WRITE_KEY, true);
  const { call } = makeRpc(server);
  const caps = await call("operation_log", { action: "capabilities" });
  assert.equal(caps.ok, true, JSON.stringify(caps.rpc));
  const rows = caps.data.categories.backup_only.filter((r) => r.tool === "papervault_export");
  assert.deepEqual(rows.map((r) => r.branch).sort(), ["export", "resume"]);
  assert.ok(rows.every((r) => r.category === "backup_only" && r.route === "backup"));
  assert.equal(caps.data.categories.reversible.some((r) => r.tool === "papervault_export"), false);
  const list = await call("operation_log", { tool: "papervault_export" });
  assert.equal(list.ok, true);
  assert.equal(list.data.records.total, 0);
  const toolsEnum = server.getToolDefinitions().find((t) => t.name === "operation_log").inputSchema.properties.tool.enum;
  assert.ok(toolsEnum.includes("papervault_export"));
  assert.equal(toolsEnum.length, 21);
});
