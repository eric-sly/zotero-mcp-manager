// M06 hardened write_tag (synthetic in-memory Zotero).
// Run: node --test scripts/test-tag-write.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  createTagFixture,
  loadModule,
  loadServer,
  makeRpc,
} from "./tag-write-fixture.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const req = createRequire(join(ROOT, "package.json"));
const Ajv = req("ajv");
const StreamableMCPServer = await loadServer();

function setup() {
  const fixture = createTagFixture();
  fixture.setPref(true);
  const server = new StreamableMCPServer();
  const rpc = makeRpc(server);
  return { fixture, server, rpc };
}

function bodyError(result, prefix = "write_tag") {
  assert.equal(result.channel, "rpc");
  assert.equal(result.error.code, -32603);
  assert.match(result.error.message, new RegExp("^Error executing " + prefix + ": "));
  return result.error;
}

test("write_tag schema is strict, bounded and validates locators/actions under Ajv", async () => {
  const { fixture, server } = setup();
  const tools = server.getToolDefinitions();
  const tool = tools.find((t) => t.name === "write_tag");
  assert.ok(tool);
  const schema = tool.inputSchema;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.libraryRef.pattern, "^(user|group/[1-9][0-9]*)$");
  assert.equal(schema.properties.itemKey.type, "string");
  assert.equal(schema.properties.itemID.type, "integer");
  assert.deepEqual(schema.properties.action.enum, ["add", "remove", "set"]);
  assert.equal(schema.properties.tags.maxItems, 100);
  assert.equal(schema.properties.tags.items.oneOf[1].additionalProperties, false);
  const validate = new Ajv({ allErrors: true, logger: false }).compile(schema);
  assert.equal(validate({ action: "add", itemKey: "I0000001", tags: ["x"] }), true);
  assert.equal(validate({ action: "remove", itemID: 1, tags: [{ tag: "x", type: 1 }] }), true);
  assert.equal(validate({ action: "set", itemKey: "I0000001", tags: [], scope: "all" }), true);
  assert.equal(validate({ action: "add", itemID: 1, itemKey: "I0000001", tags: ["x"] }), true);
  for (const bad of [
    { action: "add", itemID: 1, tags: [] },
    { action: "remove", itemID: 1, tags: [] },
    { action: "add", itemID: 1, tags: ["x"], scope: "all" },
    { action: "set", itemID: 1, tags: ["x"], extra: true },
    { action: "add", tags: ["x"] },
    { action: "add", itemIDs: [1], tags: ["x"] },
    { action: "set", itemID: 1, tags: [{ tag: "x", type: 2 }] },
    { action: "set", itemID: 1, tags: [{ tag: "x", type: 0, extra: 1 }] },
    { action: "set", itemID: 1, tags: [""] },
    { action: "set", itemID: 1, tags: ["a\u0000b"] },
    { action: "set", itemID: 1, tags: Array(101).fill("x") },
    { action: "add", itemID: 1, tags: ["x"], itemKeys: ["I1"] },
    { action: "add", itemID: 1, tags: "x" },
  ]) {
    assert.equal(validate(bad), false, JSON.stringify(bad));
  }
  assert.equal(fixture.calls.saveTx.length, 0);
});

test("write_tag rejects batch arrays, unknown properties, bad locators and scope misuse before native access", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "I0000001", tags: [{ tag: "alpha", type: 0 }] });
  const badCases = [
    [{ action: "add", itemID: 1, tags: ["x"] }],
    null,
    { action: "add", itemID: 1, tags: ["x"], extra: true },
    { action: "add", itemID: 1, tags: ["x"], scope: "manual" },
    { action: "set", itemID: 1, tags: ["x"], scope: "other" },
    { action: "set", itemID: 1, tags: [{ tag: "x", type: 1 }], scope: "manual" },
    { action: "merge", itemID: 1, tags: ["x"] },
    { action: "add", tags: ["x"] },
    { action: "add", itemKey: "", tags: ["x"] },
    { action: "add", itemID: 0, tags: ["x"] },
    { action: "add", itemID: 1, itemKey: "I0000001", tags: ["x"], libraryRef: "group/0" },
    { action: "add", itemID: 1, tags: [{ tag: "x", type: 0, extra: 1 }] },
  ];
  for (const args of badCases) {
    const r = await rpc.raw("write_tag", args);
    const err = bodyError(r);
    assert.ok(["invalid_request", "invalid_tag"].includes(err.data.code), JSON.stringify(err.data));
  }
  assert.equal(fixture.calls.getAsync.length, 0);
  assert.equal(fixture.calls.saveTx.length, 0);
  assert.deepEqual(fixture.entriesFor(1, "I0000001"), [{ tag: "alpha", type: 0 }]);
});

test("write_tag normalizes trim+NFC, enforces length/control/surrogate limits and duplicate_tag", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "I0000001", tags: [] });
  const okay = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["  Cafe\u0301  ", { tag: " auto ", type: 1 }],
  });
  assert.equal(okay.channel, "ok", JSON.stringify(okay));
  assert.deepEqual(fixture.entriesFor(1, "I0000001"), [
    { tag: "Caf\u00e9", type: 0 },
    { tag: "auto", type: 1 },
  ]);
  assert.match(fixture.logs.join("\n"), /write_tag add verified/);

  const badNames = [
    "",
    "   ",
    "a".repeat(256),
    "a\u0000b",
    "a\nb",
    "a\u007fb",
    "bad\uD800solo",
    "\uDC00lead",
  ];
  for (const name of badNames) {
    const r = await rpc.raw("write_tag", { action: "add", itemID: 1, tags: [name] });
    const err = bodyError(r);
    assert.equal(err.data.code, "invalid_tag", JSON.stringify(name));
  }
  const bound = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: [{ tag: "x", type: "1" }],
  });
  assert.equal(bodyError(bound).data.code, "invalid_tag");
  const dup = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["Caf\u00e9", { tag: "  Cafe\u0301 ", type: 1 }],
  });
  assert.equal(bodyError(dup).data.code, "duplicate_tag");
  const tooMany = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: Array.from({ length: 101 }, (_, i) => "t" + i),
  });
  assert.equal(bodyError(tooMany).data.code, "invalid_request");
  const max = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: Array.from({ length: 100 }, (_, i) => "t" + i),
  });
  assert.equal(max.channel, "ok", JSON.stringify(max));
  assert.equal(fixture.entriesFor(1, "I0000001").length, 102);
});

test("write_tag protected MinerU tags are rejected in all actions with zero side effects", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({
    id: 1,
    key: "I0000001",
    tags: [
      { tag: "#MinerU-Parse", type: 0 },
      { tag: "#MinerU-Parsed", type: 1 },
      { tag: "ordinary", type: 0 },
    ],
  });
  const cases = [
    { action: "add", itemID: 1, tags: ["#MinerU-Parse"] },
    { action: "add", itemID: 1, tags: [{ tag: "#MinerU-Parsed", type: 1 }] },
    { action: "remove", itemID: 1, tags: ["#MinerU-Parse"] },
    { action: "remove", itemID: 1, tags: [{ tag: "#MinerU-Parsed", type: 1 }] },
    { action: "set", itemID: 1, tags: ["#MinerU-Parse"] },
    { action: "set", itemID: 1, tags: ["#MinerU-Parse"], scope: "all" },
    { action: "set", itemID: 1, tags: ["fresh"], scope: "manual" },
    { action: "set", itemID: 1, tags: ["fresh"], scope: "all" },
  ];
  for (const args of cases) {
    const r = await rpc.raw("write_tag", args);
    assert.equal(bodyError(r).data.code, "protected_tag", JSON.stringify(args));
  }
  assert.equal(fixture.calls.saveTx.length, 0);
  assert.deepEqual(fixture.entriesFor(1, "I0000001"), [
    { tag: "#MinerU-Parse", type: 0 },
    { tag: "#MinerU-Parsed", type: 1 },
    { tag: "ordinary", type: 0 },
  ]);
  // Only the exact two names are protected.
  const other = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["#MinerU-Other", { tag: "#mineru-parse", type: 0 }],
  });
  assert.equal(other.channel, "ok", JSON.stringify(other));

  // Automatic protected tag is untouched by manual-scope set when no protected
  // name is requested; manual protected tag on another item rejects manual set.
  fixture.addItem({
    id: 2,
    key: "I0000002",
    tags: [{ tag: "#MinerU-Parsed", type: 1 }, { tag: "m1", type: 0 }],
  });
  const manualSet = await rpc.raw("write_tag", {
    action: "set",
    itemID: 2,
    tags: ["m2"],
    scope: "manual",
  });
  assert.equal(manualSet.channel, "ok", JSON.stringify(manualSet));
  assert.deepEqual(fixture.entriesFor(1, "I0000002"), [
    { tag: "#MinerU-Parsed", type: 1 },
    { tag: "m2", type: 0 },
  ]);
  const allSet = await rpc.raw("write_tag", {
    action: "set",
    itemID: 2,
    tags: ["m3"],
    scope: "all",
  });
  assert.equal(bodyError(allSet).data.code, "protected_tag");
});

test("add respects manual/automatic types, is idempotent for same type and rejects conflicts without mutation", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({
    id: 1,
    key: "I0000001",
    tags: [{ tag: "manualA", type: 0 }, { tag: "autoA", type: 1 }],
  });
  const add = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["newM", { tag: "newA", type: 1 }, "manualA", { tag: "autoA", type: 1 }],
  });
  assert.equal(add.channel, "ok", JSON.stringify(add));
  assert.equal(add.data.success, true);
  assert.equal(add.data.readOnly, false);
  assert.equal(add.data.executed, true);
  assert.equal(add.data.action, "add");
  assert.equal(add.data.scope, undefined);
  assert.equal(add.data.libraryID, 1);
  assert.deepEqual(add.data.item, { key: "I0000001", id: 1 });
  assert.deepEqual(add.data.beforeTags, [
    { tag: "autoA", type: 1 },
    { tag: "manualA", type: 0 },
  ]);
  assert.deepEqual(add.data.afterTags, [
    { tag: "autoA", type: 1 },
    { tag: "manualA", type: 0 },
    { tag: "newA", type: 1 },
    { tag: "newM", type: 0 },
  ]);
  assert.equal(add.data.changed, true);
  assert.equal(add.data.verified, true);
  assert.equal(add.data.readback, true);

  const savesBefore = fixture.calls.saveTx.length;
  const conflict = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["reallyNew", { tag: "autoA", type: 0 }],
  });
  assert.equal(bodyError(conflict).data.code, "tag_type_conflict");
  assert.equal(fixture.calls.saveTx.length, savesBefore);
  assert.equal(fixture.entriesFor(1, "I0000001").some((t) => t.tag === "reallyNew"), false);

  const idempotent = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["newM", { tag: "newA", type: 1 }],
  });
  assert.equal(idempotent.channel, "ok");
  assert.equal(idempotent.data.changed, false);
  assert.deepEqual(idempotent.data.beforeTags, idempotent.data.afterTags);
  assert.equal(fixture.calls.saveTx.length, savesBefore);
});

test("remove strings ignore type, typed objects require exact type and missing entries are idempotent", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({
    id: 1,
    key: "I0000001",
    tags: [
      { tag: "keep", type: 0 },
      { tag: "manual", type: 0 },
      { tag: "auto", type: 1 },
      { tag: "typedAuto", type: 1 },
    ],
  });
  const removed = await rpc.raw("write_tag", {
    action: "remove",
    itemID: 1,
    tags: ["auto", { tag: "typedAuto", type: 0 }, { tag: "manual", type: 0 }, "absent"],
  });
  assert.equal(removed.channel, "ok", JSON.stringify(removed));
  assert.equal(removed.data.changed, true);
  assert.deepEqual(removed.data.afterTags, [
    { tag: "keep", type: 0 },
    { tag: "typedAuto", type: 1 },
  ]);
  const savesBefore = fixture.calls.saveTx.length;
  const noop = await rpc.raw("write_tag", {
    action: "remove",
    itemID: 1,
    tags: ["absent", { tag: "typedAuto", type: 0 }, { tag: "keep", type: 1 }],
  });
  assert.equal(noop.channel, "ok");
  assert.equal(noop.data.changed, false);
  assert.equal(fixture.calls.saveTx.length, savesBefore);
  const removeStringAuto = await rpc.raw("write_tag", {
    action: "remove",
    itemID: 1,
    tags: ["typedAuto", { tag: "keep", type: 0 }],
  });
  assert.equal(removeStringAuto.channel, "ok");
  assert.deepEqual(removeStringAuto.data.afterTags, []);
});

test("set defaults to manual scope preserving automatic tags; scope all replaces explicit types", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({
    id: 1,
    key: "I0000001",
    tags: [
      { tag: "autoKeep", type: 1 },
      { tag: "manualOld", type: 0 },
    ],
  });
  const manual = await rpc.raw("write_tag", {
    action: "set",
    itemID: 1,
    tags: ["manualNew", { tag: "manualObj", type: 0 }],
  });
  assert.equal(manual.channel, "ok", JSON.stringify(manual));
  assert.equal(manual.data.scope, "manual");
  assert.deepEqual(manual.data.afterTags, [
    { tag: "autoKeep", type: 1 },
    { tag: "manualNew", type: 0 },
    { tag: "manualObj", type: 0 },
  ]);
  const conflict = await rpc.raw("write_tag", {
    action: "set",
    itemID: 1,
    tags: ["autoKeep"],
    scope: "manual",
  });
  assert.equal(bodyError(conflict).data.code, "tag_type_conflict");
  assert.deepEqual(fixture.entriesFor(1, "I0000001"), [
    { tag: "autoKeep", type: 1 },
    { tag: "manualNew", type: 0 },
    { tag: "manualObj", type: 0 },
  ]);
  const all = await rpc.raw("write_tag", {
    action: "set",
    itemID: 1,
    tags: [{ tag: "autoKeep", type: 0 }, { tag: "freshAuto", type: 1 }],
    scope: "all",
  });
  assert.equal(all.channel, "ok", JSON.stringify(all));
  assert.equal(all.data.scope, "all");
  assert.deepEqual(all.data.afterTags, [
    { tag: "autoKeep", type: 0 },
    { tag: "freshAuto", type: 1 },
  ]);
  const clears = await rpc.raw("write_tag", {
    action: "set",
    itemID: 1,
    tags: [],
    scope: "all",
  });
  assert.equal(clears.channel, "ok");
  assert.deepEqual(clears.data.afterTags, []);
});

test("library editability, item identity/locator conflicts and native API failures fail closed", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "I0000001", libraryID: 1, tags: [] });
  fixture.addItem({ id: 2, key: "G0000002", libraryID: 9, tags: [] });
  fixture.addItem({ id: 3, key: "I0000003", libraryID: 1, tags: [] });

  let r = await rpc.raw("write_tag", { action: "add", itemID: 2, libraryID: 9, tags: ["x"] });
  assert.equal(bodyError(r).data.code, "library_not_editable");
  r = await rpc.raw("write_tag", { action: "add", itemID: 2, libraryRef: "group/44", tags: ["x"] });
  assert.equal(bodyError(r).data.code, "library_not_editable");
  r = await rpc.raw("write_tag", { action: "add", itemID: 1, libraryID: 9, tags: ["x"] });
  assert.equal(bodyError(r).data.code, "item_not_found");
  r = await rpc.raw("write_tag", { action: "add", itemKey: "I0000001", itemID: 3, tags: ["x"] });
  assert.equal(bodyError(r).data.code, "item_not_found");
  r = await rpc.raw("write_tag", { action: "add", itemKey: "NOPE0000", tags: ["x"] });
  assert.equal(bodyError(r).data.code, "item_not_found");
  r = await rpc.raw("write_tag", { action: "add", itemID: 1, libraryID: 1, libraryRef: "group/44", tags: ["x"] });
  assert.equal(bodyError(r).data.code, "invalid_request");
  r = await rpc.raw("write_tag", { action: "add", itemID: 1, libraryRef: "group/44", tags: ["x"] });
  assert.equal(bodyError(r).data.code, "item_not_found");

  const original = fixture.items.get(1);
  original.addTag = undefined;
  r = await rpc.raw("write_tag", { action: "add", itemID: 1, tags: ["x"] });
  assert.equal(bodyError(r).data.code, "native_api_unavailable");
  original.addTag = function () { return true; };
  fixture.faults.getTagsShape = { not: "array" };
  r = await rpc.raw("write_tag", { action: "add", itemID: 1, tags: ["x"] });
  assert.equal(bodyError(r).data.code, "native_api_shape_unexpected");
  delete fixture.faults.getTagsShape;
  fixture.faults.getAllShape = "bad";
  assert.equal(fixture.calls.saveTx.length, 0);
});

test("native save failure restores before state and reports write_failed with safe error data", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "I0000001", tags: [{ tag: "before", type: 0 }] });
  fixture.faults.failSaveAfterPersistOnce = true;
  const r = await rpc.raw("write_tag", {
    action: "add",
    itemID: 1,
    tags: ["afterSecret"],
  });
  const err = bodyError(r);
  assert.equal(err.data.code, "write_failed");
  assert.equal(err.data.success, false);
  assert.equal(err.data.verified, false);
  assert.equal(err.data.recovered, true);
  assert.equal(err.data.recoveryAttempted, true);
  assert.equal(err.data.recovery.recovered, true);
  assert.equal(JSON.stringify(err).includes("afterSecret"), false);
  assert.equal(JSON.stringify(err).includes("I0000001"), false);
  assert.equal(String(err.message).includes("SECRET"), false);
  assert.deepEqual(fixture.entriesFor(1, "I0000001"), [{ tag: "before", type: 0 }]);
});

test("read-back mismatch triggers recovery; successful recovery restores and failed recovery reports recovery_failed", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "I0000001", tags: [{ tag: "base", type: 0 }] });
  fixture.faults.afterSavePersist = (item, fx, faults) => {
    faults.afterSavePersist = null;
    item._persistedTags = [{ tag: "CORRUPTED", type: 0 }];
  };
  let r = await rpc.raw("write_tag", { action: "add", itemID: 1, tags: ["newTag"] });
  let err = bodyError(r);
  assert.equal(err.data.code, "readback_mismatch");
  assert.equal(err.data.recovered, true);
  assert.equal(err.data.recoveryAttempted, true);
  assert.deepEqual(fixture.entriesFor(1, "I0000001"), [{ tag: "base", type: 0 }]);
  assert.equal(JSON.stringify(err).includes("CORRUPTED"), false);

  fixture.addItem({ id: 2, key: "I0000002", tags: [{ tag: "base2", type: 0 }] });
  fixture.faults.afterSavePersist = (item, fx, faults) => {
    faults.afterSavePersist = null;
    item._persistedTags = [{ tag: "CORRUPTED", type: 0 }];
    faults.failSaveAfterCalls = fx.calls.saveTx.length;
  };
  r = await rpc.raw("write_tag", { action: "add", itemID: 2, tags: ["newTag2"] });
  err = bodyError(r);
  assert.equal(err.data.code, "recovery_failed");
  assert.equal(err.data.recovered, false);
  assert.equal(err.data.recoveryAttempted, true);
  assert.equal(err.data.verified, false);
  assert.equal(err.data.cause, "readback_mismatch");
  assert.equal(JSON.stringify(err).includes("CORRUPTED"), false);
});

test("errors and logs never echo raw tag names, item keys or native error text", async () => {
  const { fixture, rpc } = setup();
  const secretTag = "SECRET_TAG_NAME_M06";
  const secretKey = "SECRETK1";
  fixture.addItem({ id: 1, key: secretKey, tags: [{ tag: secretTag, type: 0 }] });
  fixture.faults.saveError = true;
  const r = await rpc.raw("write_tag", { action: "remove", itemKey: secretKey, tags: [secretTag] });
  const err = bodyError(r);
  const serialized = JSON.stringify({ message: err.message, data: err.data });
  assert.equal(serialized.includes(secretTag), false);
  assert.equal(serialized.includes(secretKey), false);
  assert.equal(serialized.includes("SECRET_SAVE_FAILURE"), false);
  const logText = fixture.logs.join("\n");
  assert.equal(logText.includes(secretTag), false);
  assert.equal(logText.includes(secretKey), false);
  assert.equal(logText.includes("SECRET_SAVE_FAILURE"), false);
  assert.match(logText, /write_tag rejected: write_failed/);
});

test("write_tag remains behind the shared write permission gate", async () => {
  const { fixture, server } = setup();
  fixture.setPref(false);
  assert.equal(server.getVisibleTools().some((t) => t.name === "write_tag"), false);
  const rpc = makeRpc(server);
  const r = await rpc.raw("write_tag", { action: "add", itemID: 1, tags: ["SECRET_PROBE"] });
  assert.equal(r.channel, "rpc");
  assert.equal(r.error.code, -32603);
  assert.match(r.error.message, /write operations are currently disabled/i);
  assert.equal(JSON.stringify(r.error).includes("SECRET_PROBE"), false);
  assert.equal(fixture.calls.getAsync.length, 0);
  const direct = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const names = direct.result.tools.map((t) => t.name);
  assert.equal(names.includes("write_tag"), false);
  assert.equal(names.includes("library_cite"), true);
  assert.equal(names.length, 30);
});

test("tagWrite module contains no direct database, SQL, transaction, network or eval usage", () => {
  const source = readFileSync(
    join(ROOT, "src", "modules", "tagWrite.ts"),
    "utf8",
  );
  for (const pattern of [
    /Zotero\.DB/,
    /\bSQL\b/i,
    /executeTransaction/,
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\beval\s*\(/,
  ]) {
    assert.equal(pattern.test(source), false, String(pattern));
  }
});

test("parseTagWriteRequest is pure and rejects invalid inputs without touching Zotero", async () => {
  const mod = await loadModule("tagWrite");
  const previous = globalThis.Zotero;
  globalThis.Zotero = undefined;
  try {
    const parsed = mod.parseTagWriteRequest({
      action: "remove",
      itemID: 1,
      tags: ["  Cafe\u0301 ", { tag: "Auto", type: 1 }],
    });
    assert.equal(parsed.action, "remove");
    assert.deepEqual(parsed.tags, [
      { tag: "Caf\u00e9", type: 0, explicitType: false },
      { tag: "Auto", type: 1, explicitType: true },
    ]);
    assert.throws(
      () => mod.parseTagWriteRequest({ action: "add", itemID: 1, tags: ["#MinerU-Parse"] }),
      (err) => err.code === "protected_tag",
    );
    assert.throws(
      () => mod.parseTagWriteRequest({ action: "set", itemID: 1, tags: [], scope: "x" }),
      (err) => err.code === "invalid_request",
    );
  } finally {
    globalThis.Zotero = previous;
  }
});
