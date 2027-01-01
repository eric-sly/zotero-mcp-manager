// M06 library-wide write_library_tag (synthetic in-memory Zotero).
// Run: node --test scripts/test-library-tag-write.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  createTagFixture,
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

function bodyError(result, prefix = "write_library_tag") {
  assert.equal(result.channel, "rpc", JSON.stringify(result));
  assert.equal(result.error.code, -32603);
  assert.match(result.error.message, new RegExp("^Error executing " + prefix + ": "));
  return result.error;
}

async function preview(rpc, args) {
  const r = await rpc.raw("write_library_tag", args);
  assert.equal(r.channel, "ok", JSON.stringify(r));
  return r.data;
}

function mutations(fx) {
  return {
    setColor: fx.calls.setColor.length,
    rename: fx.calls.rename.length,
    remove: fx.calls.removeFromLibrary.length,
    save: fx.calls.saveTx.length,
  };
}

test("write_library_tag is the 11th write tool at the end, strict under Ajv and default-disabled gated", async () => {
  const { fixture, server, rpc } = setup();
  const tools = server.getToolDefinitions();
  assert.equal(tools.length, 51);
  assert.equal(tools[29].name, "write_library_tag");
  assert.equal(tools[30].name, "note_write");
  assert.equal(tools[31].name, "note_write_batch");
  assert.equal(tools[32].name, "annotate_pdf");
  assert.equal(tools[33].name, "reader_open");
  assert.equal(tools[34].name, "library_delete");
  assert.equal(tools[35].name, "library_cite");
  const tool = tools.find((t) => t.name === "write_library_tag");
  const schema = tool.inputSchema;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.action.enum.length, 5);
  assert.deepEqual(schema.required, ["action"]);
  assert.ok(schema.oneOf.length === 5);
  const validate = new Ajv({ allErrors: true, logger: false }).compile(schema);
  const good = [
    { action: "rename", tag: "a", newName: "b" },
    { action: "merge", tag: "a", targetTag: "b" },
    { action: "delete", tag: "a" },
    { action: "delete", tag: "a", types: [1], execute: true, expectedDigest: "x", confirmPermanent: true },
    { action: "color", tag: "a", color: "#12aBcD", position: 2 },
    { action: "color", tag: "a", color: null },
    { action: "sort", order: ["a", "b"] },
    { action: "rename", tag: "a", newName: "b", libraryRef: "user", execute: false },
  ];
  for (const spec of good) assert.equal(validate(spec), true, JSON.stringify(spec));
  const bad = [
    [],
    { action: "unknown" },
    { action: "rename", tag: "a" },
    { action: "rename", tag: "a", newName: "b", targetTag: "c" },
    { action: "rename", tag: "a", newName: "b", extra: 1 },
    { action: "merge", tag: "a", targetTag: "b", confirmPermanent: true },
    { action: "delete", tag: "a", types: [] },
    { action: "delete", tag: "a", types: [0, 0] },
    { action: "delete", tag: "a", types: [2] },
    { action: "color", tag: "a", color: "red" },
    { action: "color", tag: "a", color: "#123456", position: 9 },
    { action: "color", tag: "a", color: "#123456", order: ["a"] },
    { action: "sort", order: [] },
    { action: "sort", order: ["a", "a"] },
    { action: "sort", order: ["a"], tag: "a" },
    { action: "sort", order: Array(10).fill("a") },
    { action: "rename", tag: "a", newName: "b", libraryRef: "group/0" },
  ];
  for (const spec of bad) assert.equal(validate(spec), false, JSON.stringify(spec));

  fixture.setPref(false);
  assert.equal(server.getVisibleTools().some((t) => t.name === "write_library_tag"), false);
  assert.equal(server.getVisibleTools().length, 30);
  const denied = await rpc.raw("write_library_tag", {
    action: "rename",
    tag: "SECRET_SRC",
    newName: "SECRET_DST",
    execute: true,
    expectedDigest: "SECRET_DIGEST",
  });
  assert.equal(denied.channel, "rpc");
  assert.match(denied.error.message, /write operations are currently disabled/i);
  assert.equal(JSON.stringify(denied.error).includes("SECRET_SRC"), false);
  assert.equal(JSON.stringify(denied.error).includes("SECRET_DST"), false);
  assert.equal(JSON.stringify(denied.error).includes("SECRET_DIGEST"), false);
  assert.equal(fixture.calls.getAll.length, 0);
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
});

test("rename preview reports affected counts/keys, automatic conversion, color transfer and calls no mutation API", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "K0000001", tags: [{ tag: "src", type: 0 }, { tag: "other", type: 0 }] });
  fixture.addItem({ id: 2, key: "K0000002", tags: [{ tag: "src", type: 1 }] });
  fixture.addItem({ id: 3, key: "K0000003", tags: [{ tag: "src", type: 1 }] });
  fixture.addItem({ id: 10, key: "K0000010", libraryID: 2, tags: [{ tag: "src", type: 0 }] });
  fixture.writeRawColors(1, [
    { name: "keepColor", color: "#222222" },
    { name: "src", color: "#111111" },
  ]);
  const p = await preview(rpc, { action: "rename", tag: " src ", newName: " dst " });
  assert.equal(p.action, "rename");
  assert.equal(p.success, true);
  assert.equal(p.readOnly, true);
  assert.equal(p.executed, false);
  assert.equal(p.mode, "preview");
  assert.equal(p.sideEffects, 0);
  assert.equal(p.editable, true);
  assert.equal(typeof p.previewDigest, "string");
  assert.ok(p.previewDigest.length >= 16);
  assert.equal(p.wouldChange, true);
  assert.deepEqual(p.warnings, ["automatic_tags_become_manual"]);
  assert.equal(p.affected.tagCount, 1);
  assert.equal(p.affected.itemCount, 3);
  assert.deepEqual(p.affected.typeCounts, { manual: 1, automatic: 2 });
  assert.deepEqual(p.affected.items, {
    total: 3,
    keyLimit: 100,
    keys: ["K0000001", "K0000002", "K0000003"],
    truncated: false,
  });
  assert.deepEqual(p.affected.effects, {
    resultingType: "manual",
    automaticConvertedToManual: 2,
    colorTransferred: { from: "src", to: "dst" },
  });
  assert.equal(p.before.tag, "src");
  assert.equal(p.after.tag, "dst");
  assert.equal(p.after.color.color, "#111111");
  assert.equal(p.after.coloredTags[1].tag, "dst");
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });

  const missingDigest = await rpc.raw("write_library_tag", { action: "rename", tag: "src", newName: "dst", execute: true });
  assert.equal(bodyError(missingDigest).data.code, "preview_required");
  const stale = await rpc.raw("write_library_tag", { action: "rename", tag: "src", newName: "dst", execute: true, expectedDigest: "deadbeef" });
  assert.equal(bodyError(stale).data.code, "preview_stale");
  assert.equal(bodyError(stale).data.currentDigest, p.previewDigest);
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });

  const r = await rpc.raw("write_library_tag", {
    action: "rename", tag: "src", newName: "dst", execute: true, expectedDigest: p.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  const d = r.data;
  assert.equal(d.success, true);
  assert.equal(d.readOnly, false);
  assert.equal(d.executed, true);
  assert.equal(d.mode, "executed");
  assert.equal(d.action, "rename");
  assert.equal(d.libraryID, 1);
  assert.equal(d.verified, true);
  assert.equal(d.readback, true);
  assert.equal(d.changed, true);
  assert.equal(d.recoverable, false);
  assert.deepEqual(d.recovery, { attempted: false, recovered: false });
  assert.deepEqual(d.before, p.before);
  assert.deepEqual(d.after, p.after);
  assert.deepEqual(d.affected, p.affected);
  assert.deepEqual(fixture.entriesFor(1, "K0000001"), [{ tag: "dst", type: 0 }, { tag: "other", type: 0 }].sort((a, b) => (a.tag < b.tag ? -1 : 1)));
  assert.deepEqual(fixture.entriesFor(1, "K0000002"), [{ tag: "dst", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "K0000003"), [{ tag: "dst", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(2, "K0000010"), [{ tag: "src", type: 0 }]);
  assert.deepEqual(fixture.colorsRaw(1), [
    { name: "keepColor", color: "#222222" },
    { name: "dst", color: "#111111" },
  ]);
  assert.equal(fixture.calls.rename.length, 1);
});

test("rename rejects missing source, existing target (association or color), same name and protected names", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "K0000001", tags: [{ tag: "src", type: 0 }, { tag: "Existing", type: 1 }] });
  fixture.writeRawColors(1, [{ name: "ColorOnly", color: "#ABCDEF" }]);
  for (const [args, code] of [
    [{ action: "rename", tag: "absent", newName: "dst" }, "tag_not_found"],
    [{ action: "rename", tag: "ColorOnly", newName: "dst" }, "tag_not_found"],
    [{ action: "rename", tag: "src", newName: "Existing" }, "target_exists"],
    [{ action: "rename", tag: "src", newName: "ColorOnly" }, "target_exists"],
    [{ action: "rename", tag: "src", newName: "src" }, "invalid_request"],
    [{ action: "rename", tag: "#MinerU-Parse", newName: "dst" }, "protected_tag"],
    [{ action: "rename", tag: "src", newName: "#MinerU-Parsed" }, "protected_tag"],
    [{ action: "rename", tag: "", newName: "dst" }, "invalid_tag"],
  ]) {
    const r = await rpc.raw("write_library_tag", args);
    assert.equal(bodyError(r).data.code, code, JSON.stringify(args));
  }
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
});

test("merge preview/execute handles overlap, type preservation for target-only items, color transfer and warnings", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "M0000001", tags: [{ tag: "src", type: 0 }, { tag: "target", type: 1 }] });
  fixture.addItem({ id: 2, key: "M0000002", tags: [{ tag: "src", type: 1 }, { tag: "other", type: 0 }] });
  fixture.addItem({ id: 3, key: "M0000003", tags: [{ tag: "target", type: 0 }] });
  fixture.addItem({ id: 4, key: "M0000004", tags: [{ tag: "target", type: 1 }] });
  fixture.addItem({ id: 10, key: "M0000010", libraryID: 2, tags: [{ tag: "src", type: 0 }, { tag: "target", type: 0 }] });
  fixture.writeRawColors(1, [
    { name: "src", color: "#123456" },
    { name: "otherColor", color: "#654321" },
  ]);
  const p = await preview(rpc, { action: "merge", tag: "src", targetTag: "target" });
  assert.equal(p.wouldChange, true);
  assert.deepEqual(p.warnings, ["automatic_tags_become_manual", "overlap_items_retagged_manual"]);
  assert.equal(p.affected.itemCount, 2);
  assert.deepEqual(p.affected.typeCounts, { manual: 1, automatic: 1 });
  assert.deepEqual(p.affected.items.keys, ["M0000001", "M0000002"]);
  assert.deepEqual(p.affected.merge, {
    targetItemCount: 3,
    targetTypeCounts: { manual: 1, automatic: 2 },
    overlapCount: 1,
    overlapKeys: ["M0000001"],
    resultingType: "manual",
    automaticConvertedToManual: 2,
  });
  assert.deepEqual(p.affected.effects, {
    resultingType: "manual",
    automaticConvertedToManual: 2,
    colorTransferred: { from: "src", to: "target" },
  });
  assert.equal(p.after.target.typeCounts.manual, 3);
  assert.equal(p.after.target.typeCounts.automatic, 1);
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
  const r = await rpc.raw("write_library_tag", {
    action: "merge", tag: "src", targetTag: "target", execute: true, expectedDigest: p.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.verified, true);
  assert.deepEqual(fixture.entriesFor(1, "M0000001"), [{ tag: "target", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "M0000002"), [{ tag: "other", type: 0 }, { tag: "target", type: 0 }].sort((a, b) => (a.tag < b.tag ? -1 : 1)));
  assert.deepEqual(fixture.entriesFor(1, "M0000003"), [{ tag: "target", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "M0000004"), [{ tag: "target", type: 1 }]);
  assert.deepEqual(fixture.entriesFor(2, "M0000010"), [{ tag: "src", type: 0 }, { tag: "target", type: 0 }].sort((a, b) => (a.tag < b.tag ? -1 : 1)));
  assert.deepEqual(fixture.colorsRaw(1), [
    { name: "target", color: "#123456" },
    { name: "otherColor", color: "#654321" },
  ]);
});

test("merge rejects missing source/target, same names, both-colored conflict and protected names", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "M0000001", tags: [{ tag: "src", type: 0 }, { tag: "target", type: 0 }] });
  fixture.writeRawColors(1, [
    { name: "src", color: "#111111" },
    { name: "target", color: "#111111" },
  ]);
  for (const [args, code] of [
    [{ action: "merge", tag: "absent", targetTag: "target" }, "tag_not_found"],
    [{ action: "merge", tag: "src", targetTag: "absent" }, "target_not_found"],
    [{ action: "merge", tag: "src", targetTag: "src" }, "invalid_request"],
    [{ action: "merge", tag: "src", targetTag: "target" }, "color_conflict"],
    [{ action: "merge", tag: "#MinerU-Parse", targetTag: "target" }, "protected_tag"],
    [{ action: "merge", tag: "src", targetTag: "#MinerU-Parsed" }, "protected_tag"],
  ]) {
    const r = await rpc.raw("write_library_tag", args);
    assert.equal(bodyError(r).data.code, code, JSON.stringify(args));
  }
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
});

test("delete defaults to all types, requires confirmPermanent and clears color when no association remains", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "D0000001", tags: [{ tag: "del", type: 0 }, { tag: "keep", type: 0 }] });
  fixture.addItem({ id: 2, key: "D0000002", tags: [{ tag: "del", type: 1 }] });
  fixture.addItem({ id: 3, key: "D0000003", tags: [{ tag: "del", type: 0 }] });
  fixture.addItem({ id: 10, key: "D0000010", libraryID: 2, tags: [{ tag: "del", type: 0 }] });
  fixture.writeRawColors(1, [
    { name: "del", color: "#333333" },
    { name: "keepColor", color: "#444444" },
  ]);
  const p = await preview(rpc, { action: "delete", tag: "del" });
  assert.equal(p.affected.itemCount, 3);
  assert.deepEqual(p.affected.typeCounts, { manual: 2, automatic: 1 });
  assert.equal(p.affected.permanent, true);
  assert.deepEqual(p.affected.effects, {
    remainingTypes: [],
    tagRemovedFromLibrary: true,
    colorCleared: true,
  });
  assert.deepEqual(p.after.remainingTypes, []);
  assert.equal(p.after.color, null);
  assert.deepEqual(p.after.coloredTags.map((c) => [c.tag, c.position]), [["keepColor", 0]]);
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });

  let r = await rpc.raw("write_library_tag", { action: "delete", tag: "del", execute: true });
  assert.equal(bodyError(r).data.code, "preview_required");
  r = await rpc.raw("write_library_tag", { action: "delete", tag: "del", execute: true, expectedDigest: p.previewDigest });
  assert.equal(bodyError(r).data.code, "confirmation_required");
  r = await rpc.raw("write_library_tag", { action: "delete", tag: "del", execute: true, expectedDigest: p.previewDigest, confirmPermanent: false });
  assert.equal(bodyError(r).data.code, "confirmation_required");
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });

  r = await rpc.raw("write_library_tag", {
    action: "delete", tag: "del", execute: true, expectedDigest: p.previewDigest, confirmPermanent: true,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.verified, true);
  assert.equal(r.data.changed, true);
  assert.deepEqual(fixture.entriesFor(1, "D0000001"), [{ tag: "keep", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "D0000002"), []);
  assert.deepEqual(fixture.entriesFor(1, "D0000003"), []);
  assert.deepEqual(fixture.entriesFor(2, "D0000010"), [{ tag: "del", type: 0 }]);
  assert.deepEqual(fixture.colorsRaw(1), [{ name: "keepColor", color: "#444444" }]);
  assert.equal(fixture.calls.removeFromLibrary.length, 1);
  assert.deepEqual(fixture.calls.removeFromLibrary[0].types, [0, 1]);
  assert.equal(fixture.calls.setColor.some((c) => c.name === "del" && c.color === null), true);
});

test("delete by type subset preserves other types, color and other libraries", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "D0000001", tags: [{ tag: "del", type: 0 }] });
  fixture.addItem({ id: 2, key: "D0000002", tags: [{ tag: "del", type: 1 }] });
  fixture.addItem({ id: 10, key: "D0000010", libraryID: 2, tags: [{ tag: "del", type: 1 }] });
  fixture.writeRawColors(1, [{ name: "del", color: "#333333" }]);
  const p = await preview(rpc, { action: "delete", tag: "del", types: [1] });
  assert.equal(p.affected.itemCount, 1);
  assert.deepEqual(p.affected.typeCounts, { manual: 0, automatic: 1 });
  assert.deepEqual(p.affected.effects, {
    remainingTypes: [0],
    tagRemovedFromLibrary: false,
    colorCleared: false,
  });
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
  const r = await rpc.raw("write_library_tag", {
    action: "delete", tag: "del", types: [1], execute: true, expectedDigest: p.previewDigest, confirmPermanent: true,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.deepEqual(fixture.entriesFor(1, "D0000001"), [{ tag: "del", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "D0000002"), []);
  assert.deepEqual(fixture.entriesFor(2, "D0000010"), [{ tag: "del", type: 1 }]);
  assert.deepEqual(fixture.colorsRaw(1), [{ name: "del", color: "#333333" }]);
  assert.deepEqual(fixture.calls.removeFromLibrary[0].types, [1]);
  assert.equal(fixture.calls.setColor.length, 0);

  for (const [args, code] of [
    [{ action: "delete", tag: "del", types: [1] }, "tag_not_found"],
    [{ action: "delete", tag: "absent" }, "tag_not_found"],
    [{ action: "delete", tag: "#MinerU-Parse" }, "protected_tag"],
    [{ action: "delete", tag: "del", types: [] }, "invalid_request"],
    [{ action: "delete", tag: "del", types: [0, 0] }, "invalid_request"],
  ]) {
    const bad = await rpc.raw("write_library_tag", args);
    assert.equal(bodyError(bad).data.code, code, JSON.stringify(args));
  }
});

test("color action validates hex/position/limit, previews and executes set/update/clear with item tags unchanged", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "C0000001", tags: [{ tag: "colorTag", type: 0 }] });
  fixture.addItem({ id: 2, key: "C0000002", tags: [{ tag: "colorTag", type: 1 }] });
  fixture.addItem({ id: 10, key: "C0000010", libraryID: 2, tags: [{ tag: "colorTag", type: 0 }] });
  fixture.writeRawColors(1, [
    { name: "cRed", color: "#FF0000" },
    { name: "colorOnly", color: "#00FF00" },
  ]);
  fixture.writeRawColors(2, [{ name: "colorTag", color: "#0000FF" }]);

  const p = await preview(rpc, { action: "color", tag: "colorTag", color: "#123456", position: 1 });
  assert.equal(p.wouldChange, true);
  assert.equal(p.editable, true);
  assert.deepEqual(p.warnings, ["item_tags_unchanged"]);
  assert.equal(p.affected.itemCount, 2);
  assert.deepEqual(p.affected.typeCounts, { manual: 1, automatic: 1 });
  assert.deepEqual(p.affected.items.keys, ["C0000001", "C0000002"]);
  assert.deepEqual(p.affected.coloredTagsBefore.map((c) => [c.tag, c.color, c.position]), [
    ["cRed", "#FF0000", 0],
    ["colorOnly", "#00FF00", 1],
  ]);
  assert.deepEqual(p.affected.coloredTagsAfter.map((c) => [c.tag, c.color, c.position]), [
    ["cRed", "#FF0000", 0],
    ["colorTag", "#123456", 1],
    ["colorOnly", "#00FF00", 2],
  ]);
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });

  let r = await rpc.raw("write_library_tag", {
    action: "color", tag: "colorTag", color: "#123456", position: 1, execute: true, expectedDigest: p.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.verified, true);
  assert.deepEqual(fixture.colorsRaw(1), [
    { name: "cRed", color: "#FF0000" },
    { name: "colorTag", color: "#123456" },
    { name: "colorOnly", color: "#00FF00" },
  ]);
  assert.deepEqual(fixture.colorsRaw(2), [{ name: "colorTag", color: "#0000FF" }]);
  assert.deepEqual(fixture.entriesFor(1, "C0000001"), [{ tag: "colorTag", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "C0000002"), [{ tag: "colorTag", type: 1 }]);
  assert.equal(fixture.calls.setColor.length, 1);

  // Same color at same position is an idempotent preview/execution with no setColor.
  const same = await preview(rpc, { action: "color", tag: "colorTag", color: "#123456", position: 1 });
  assert.equal(same.wouldChange, false);
  const callsBefore = fixture.calls.setColor.length;
  r = await rpc.raw("write_library_tag", {
    action: "color", tag: "colorTag", color: "#123456", position: 1, execute: true, expectedDigest: same.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.changed, false);
  assert.equal(fixture.calls.setColor.length, callsBefore);

  // Existing colored tag position range is 0..count-1; new one 0..count.
  for (const [args, code] of [
    [{ action: "color", tag: "colorTag", color: "#111111", position: 3 }, "invalid_position"],
    [{ action: "color", tag: "colorOnly", color: "#111111", position: 3 }, "invalid_position"],
    [{ action: "color", tag: "colorTag", color: "#111111", position: 1.5 }, "invalid_position"],
    [{ action: "color", tag: "colorTag", color: "123456" }, "invalid_color"],
    [{ action: "color", tag: "colorTag", color: "#12345G" }, "invalid_color"],
    [{ action: "color", tag: "absent", color: "#123456" }, "tag_not_found"],
    [{ action: "color", tag: "#MinerU-Parse", color: "#123456" }, "protected_tag"],
  ]) {
    const bad = await rpc.raw("write_library_tag", args);
    assert.equal(bodyError(bad).data.code, code, JSON.stringify(args));
  }

  // color-only tag is allowed; clear existing and uncolored idempotent clear.
  const only = await preview(rpc, { action: "color", tag: "colorOnly", color: "#ABCDEF", position: 2 });
  assert.equal(only.affected.itemCount, 0);
  const clear = await preview(rpc, { action: "color", tag: "colorTag", color: null });
  assert.equal(clear.wouldChange, true);
  r = await rpc.raw("write_library_tag", {
    action: "color", tag: "colorTag", color: null, execute: true, expectedDigest: clear.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.deepEqual(fixture.colorsRaw(1), [
    { name: "cRed", color: "#FF0000" },
    { name: "colorOnly", color: "#00FF00" },
  ]);
  const clearAgain = await preview(rpc, { action: "color", tag: "colorTag", color: null });
  assert.equal(clearAgain.wouldChange, false);
  const cBefore = fixture.calls.setColor.length;
  r = await rpc.raw("write_library_tag", {
    action: "color", tag: "colorTag", color: null, execute: true, expectedDigest: clearAgain.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.changed, false);
  assert.equal(fixture.calls.setColor.length, cBefore);
});

test("color enforces the 9-colored-tags limit while still allowing updates to existing colored tags", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "L0000001", tags: [{ tag: "newOne", type: 0 }] });
  fixture.writeRawColors(1, Array.from({ length: 9 }, (_, i) => ({ name: "c" + i, color: "#00000" + i })));
  let r = await rpc.raw("write_library_tag", { action: "color", tag: "newOne", color: "#123456" });
  assert.equal(bodyError(r).data.code, "color_limit");
  const existing = await preview(rpc, { action: "color", tag: "c3", color: "#123456", position: 0 });
  assert.equal(existing.wouldChange, true);
  r = await rpc.raw("write_library_tag", {
    action: "color", tag: "c3", color: "#123456", position: 0, execute: true, expectedDigest: existing.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(fixture.colorsRaw(1)[0].name, "c3");
});

test("color dual read-back mismatch triggers native rollback and reports readback_mismatch", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "C0000001", tags: [{ tag: "colorTag", type: 0 }] });
  fixture.writeRawColors(1, [{ name: "cRed", color: "#FF0000" }]);
  const p = await preview(rpc, { action: "color", tag: "colorTag", color: "#123456" });
  fixture.faults.afterSetColor = (libraryID, name, color, position, fx) => {
    fx.faults.afterSetColor = null;
    // Corrupt the synced setting to simulate a dual read-back mismatch.
    fx.writeRawColors(libraryID, [{ name: "WRONG", color: "#000000" }]);
  };
  const r = await rpc.raw("write_library_tag", {
    action: "color", tag: "colorTag", color: "#123456", execute: true, expectedDigest: p.previewDigest,
  });
  const err = bodyError(r);
  assert.equal(err.data.code, "readback_mismatch");
  assert.equal(err.data.recovered, true);
  assert.equal(err.data.recoveryAttempted, true);
  assert.equal(err.data.recovery.recovered, true);
  assert.equal(err.data.verified, false);
  assert.deepEqual(fixture.colorsRaw(1), [{ name: "cRed", color: "#FF0000" }]);
});

test("sort previews/executes colored-tag permutation preserving colors, handles idempotence and rejects invalid/protected orders", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "S0000001", tags: [{ tag: "A", type: 0 }] });
  fixture.addItem({ id: 2, key: "S0000002", tags: [{ tag: "B", type: 1 }] });
  fixture.addItem({ id: 10, key: "S0000010", libraryID: 2, tags: [{ tag: "X", type: 0 }] });
  fixture.writeRawColors(1, [
    { name: "A", color: "#111111" },
    { name: "B", color: "#222222" },
    { name: "ColorOnlyC", color: "#333333" },
  ]);
  fixture.writeRawColors(2, [{ name: "X", color: "#999999" }]);
  const p = await preview(rpc, { action: "sort", order: ["ColorOnlyC", "A", "B"] });
  assert.equal(p.wouldChange, true);
  assert.equal(p.affected.tagCount, 3);
  assert.equal(p.affected.itemCount, 0);
  assert.deepEqual(p.affected.typeCounts, { manual: 0, automatic: 0 });
  assert.deepEqual(p.affected.items, { total: 0, keyLimit: 100, keys: [], truncated: false });
  assert.deepEqual(p.affected.coloredTagsBefore.map((c) => [c.tag, c.color, c.position]), [
    ["A", "#111111", 0], ["B", "#222222", 1], ["ColorOnlyC", "#333333", 2],
  ]);
  assert.deepEqual(p.affected.coloredTagsAfter.map((c) => [c.tag, c.color, c.position]), [
    ["ColorOnlyC", "#333333", 0], ["A", "#111111", 1], ["B", "#222222", 2],
  ]);
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
  const r = await rpc.raw("write_library_tag", {
    action: "sort", order: ["ColorOnlyC", "A", "B"], execute: true, expectedDigest: p.previewDigest,
  });
  assert.equal(r.channel, "ok", JSON.stringify(r));
  assert.equal(r.data.verified, true);
  assert.deepEqual(fixture.colorsRaw(1), [
    { name: "ColorOnlyC", color: "#333333" },
    { name: "A", color: "#111111" },
    { name: "B", color: "#222222" },
  ]);
  assert.deepEqual(fixture.colorsRaw(2), [{ name: "X", color: "#999999" }]);
  assert.deepEqual(fixture.entriesFor(1, "S0000001"), [{ tag: "A", type: 0 }]);
  assert.deepEqual(fixture.entriesFor(1, "S0000002"), [{ tag: "B", type: 1 }]);
  assert.deepEqual(
    fixture.calls.setColor.slice(-3).map((c) => [c.name, c.color, c.position]),
    [["ColorOnlyC", "#333333", 0], ["A", "#111111", 1], ["B", "#222222", 2]],
  );

  const same = await preview(rpc, { action: "sort", order: ["ColorOnlyC", "A", "B"] });
  assert.equal(same.wouldChange, false);
  const cBefore = fixture.calls.setColor.length;
  const idem = await rpc.raw("write_library_tag", {
    action: "sort", order: ["ColorOnlyC", "A", "B"], execute: true, expectedDigest: same.previewDigest,
  });
  assert.equal(idem.channel, "ok", JSON.stringify(idem));
  assert.equal(idem.data.changed, false);
  assert.equal(fixture.calls.setColor.length, cBefore);

  for (const [order, code] of [
    [[], "invalid_order"],
    [["A", "B"], "invalid_order"],
    [["A", "B", "ColorOnlyC", "extra"], "invalid_order"],
    [["A", "A", "B"], "invalid_order"],
    [["A", "B", "unknown"], "invalid_order"],
    [["#MinerU-Parse", "A", "B"], "protected_tag"],
  ]) {
    const bad = await rpc.raw("write_library_tag", { action: "sort", order });
    assert.equal(bodyError(bad).data.code, code, JSON.stringify(order));
  }
  // A protected tag already colored blocks every sort, even when omitted.
  fixture.writeRawColors(1, [
    { name: "A", color: "#111111" },
    { name: "#MinerU-Parsed", color: "#222222" },
  ]);
  let bad = await rpc.raw("write_library_tag", { action: "sort", order: ["A"] });
  assert.equal(bodyError(bad).data.code, "protected_tag");
});

test("sort failure mid-way rolls back colors and order; failed rollback reports recovery_failed", async () => {
  const { fixture, rpc } = setup();
  fixture.writeRawColors(1, [
    { name: "A", color: "#111111" },
    { name: "B", color: "#222222" },
    { name: "C", color: "#333333" },
  ]);
  const p = await preview(rpc, { action: "sort", order: ["C", "A", "B"] });
  fixture.faults.setColorFailOnCall = 1; // fail the second forward setColor call
  let r = await rpc.raw("write_library_tag", {
    action: "sort", order: ["C", "A", "B"], execute: true, expectedDigest: p.previewDigest,
  });
  let err = bodyError(r);
  assert.equal(err.data.code, "write_failed");
  assert.equal(err.data.recovered, true);
  assert.equal(err.data.recovery.attempted, true);
  assert.deepEqual(fixture.colorsRaw(1), [
    { name: "A", color: "#111111" },
    { name: "B", color: "#222222" },
    { name: "C", color: "#333333" },
  ]);

  delete fixture.faults.setColorFailOnCall;
  fixture.faults.afterSetColor = (libraryID, name, color, position, fx) => {
    fx.faults.afterSetColor = null;
    fx.faults.setColorThrow = true;
  };
  r = await rpc.raw("write_library_tag", {
    action: "sort", order: ["C", "A", "B"], execute: true, expectedDigest: p.previewDigest,
  });
  err = bodyError(r);
  assert.equal(err.data.code, "recovery_failed");
  assert.equal(err.data.recovered, false);
  assert.equal(err.data.recoveryAttempted, true);
  assert.equal(err.data.cause, "write_failed");
});

test("rename/merge/delete execution failures attempt native recovery and report honestly", async () => {
  // rename mid-way failure -> restored.
  {
    const { fixture, rpc } = setup();
    fixture.addItem({ id: 1, key: "R0000001", tags: [{ tag: "src", type: 0 }] });
    fixture.addItem({ id: 2, key: "R0000002", tags: [{ tag: "src", type: 1 }] });
    fixture.writeRawColors(1, [{ name: "src", color: "#123456" }]);
    const p = await preview(rpc, { action: "rename", tag: "src", newName: "dst" });
    fixture.faults.renamePartial = true;
    const r = await rpc.raw("write_library_tag", {
      action: "rename", tag: "src", newName: "dst", execute: true, expectedDigest: p.previewDigest,
    });
    const err = bodyError(r);
    assert.equal(err.data.code, "write_failed");
    assert.equal(err.data.recovered, true);
    assert.deepEqual(fixture.entriesFor(1, "R0000001"), [{ tag: "src", type: 0 }]);
    assert.deepEqual(fixture.entriesFor(1, "R0000002"), [{ tag: "src", type: 1 }]);
    assert.deepEqual(fixture.colorsRaw(1), [{ name: "src", color: "#123456" }]);
  }
  // rename recovery failure -> recovery_failed.
  {
    const { fixture, rpc } = setup();
    fixture.addItem({ id: 1, key: "R0000001", tags: [{ tag: "src", type: 0 }] });
    fixture.addItem({ id: 2, key: "R0000002", tags: [{ tag: "src", type: 1 }] });
    const p = await preview(rpc, { action: "rename", tag: "src", newName: "dst" });
    fixture.faults.renamePartial = true;
    fixture.faults.failSaveAfterCalls = 0;
    const r = await rpc.raw("write_library_tag", {
      action: "rename", tag: "src", newName: "dst", execute: true, expectedDigest: p.previewDigest,
    });
    const err = bodyError(r);
    assert.equal(err.data.code, "recovery_failed");
    assert.equal(err.data.recovered, false);
    assert.equal(err.data.cause, "write_failed");
  }
  // merge completed but read-back corrupted -> restored.
  {
    const { fixture, rpc } = setup();
    fixture.addItem({ id: 1, key: "G0000001", tags: [{ tag: "src", type: 0 }, { tag: "target", type: 1 }] });
    fixture.addItem({ id: 2, key: "G0000002", tags: [{ tag: "target", type: 0 }] });
    const p = await preview(rpc, { action: "merge", tag: "src", targetTag: "target" });
    fixture.faults.afterRename = (libraryID, oldName, newName, fx) => {
      fx.faults.afterRename = null;
      fx.items.get(2)._persistedTags = [{ tag: "WRONG", type: 0 }];
    };
    const r = await rpc.raw("write_library_tag", {
      action: "merge", tag: "src", targetTag: "target", execute: true, expectedDigest: p.previewDigest,
    });
    const err = bodyError(r);
    assert.equal(err.data.code, "readback_mismatch");
    assert.equal(err.data.recovered, true);
    assert.deepEqual(fixture.entriesFor(1, "G0000001"), [{ tag: "src", type: 0 }, { tag: "target", type: 1 }].sort((a, b) => (a.tag < b.tag ? -1 : 1)));
    assert.deepEqual(fixture.entriesFor(1, "G0000002"), [{ tag: "target", type: 0 }]);
  }
  // delete partial failure -> restored including color.
  {
    const { fixture, rpc } = setup();
    fixture.addItem({ id: 1, key: "P0000001", tags: [{ tag: "del", type: 0 }] });
    fixture.addItem({ id: 2, key: "P0000002", tags: [{ tag: "del", type: 0 }] });
    fixture.writeRawColors(1, [{ name: "del", color: "#333333" }]);
    const p = await preview(rpc, { action: "delete", tag: "del" });
    fixture.faults.removePartial = true;
    const r = await rpc.raw("write_library_tag", {
      action: "delete", tag: "del", execute: true, expectedDigest: p.previewDigest, confirmPermanent: true,
    });
    const err = bodyError(r);
    assert.equal(err.data.code, "write_failed");
    assert.equal(err.data.recovered, true);
    assert.deepEqual(fixture.entriesFor(1, "P0000001"), [{ tag: "del", type: 0 }]);
    assert.deepEqual(fixture.entriesFor(1, "P0000002"), [{ tag: "del", type: 0 }]);
    assert.deepEqual(fixture.colorsRaw(1), [{ name: "del", color: "#333333" }]);
  }
  // delete partial failure with recovery save failure -> recovery_failed.
  {
    const { fixture, rpc } = setup();
    fixture.addItem({ id: 1, key: "P0000001", tags: [{ tag: "del", type: 0 }] });
    fixture.addItem({ id: 2, key: "P0000002", tags: [{ tag: "del", type: 0 }] });
    const p = await preview(rpc, { action: "delete", tag: "del" });
    fixture.faults.removePartial = true;
    fixture.faults.failSaveAfterCalls = 0;
    const r = await rpc.raw("write_library_tag", {
      action: "delete", tag: "del", execute: true, expectedDigest: p.previewDigest, confirmPermanent: true,
    });
    const err = bodyError(r);
    assert.equal(err.data.code, "recovery_failed");
    assert.equal(err.data.recovered, false);
  }
});

test("previewDigest is deterministic and covers item keys, types and tag content, not only counts", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "K0000001", tags: [{ tag: "src", type: 0 }, { tag: "other", type: 0 }] });
  const p1 = await preview(rpc, { action: "delete", tag: "src" });
  const p2 = await preview(rpc, { action: "delete", tag: "src" });
  assert.equal(p1.previewDigest, p2.previewDigest);

  // Same count/typeCounts but different item Key -> digest differs and old digest is stale.
  const item = fixture.items.get(1);
  const oldKey = item.key;
  item.key = "K0000009";
  const pKey = await preview(rpc, { action: "delete", tag: "src" });
  assert.equal(pKey.affected.itemCount, p1.affected.itemCount);
  assert.equal(pKey.affected.typeCounts.manual, p1.affected.typeCounts.manual);
  assert.notEqual(pKey.previewDigest, p1.previewDigest);
  const staleKey = await rpc.raw("write_library_tag", {
    action: "delete", tag: "src", execute: true, expectedDigest: p1.previewDigest, confirmPermanent: true,
  });
  assert.equal(bodyError(staleKey).data.code, "preview_stale");
  assert.equal(bodyError(staleKey).data.currentDigest, pKey.previewDigest);
  assert.equal(JSON.stringify(staleKey.error).includes("K0000009"), false);
  assert.equal(JSON.stringify(staleKey.error).includes("src"), false);
  item.key = oldKey;

  // Same count/typeCounts but swapped other tag content -> digest differs.
  const pBefore = await preview(rpc, { action: "delete", tag: "src" });
  fixture.setItemTagsPersisted(item, [{ tag: "src", type: 0 }, { tag: "otherChanged", type: 0 }]);
  const pAfter = await preview(rpc, { action: "delete", tag: "src" });
  assert.equal(pAfter.affected.itemCount, pBefore.affected.itemCount);
  assert.notEqual(pAfter.previewDigest, pBefore.previewDigest);

  // Same counts but different source type -> digest differs.
  fixture.setItemTagsPersisted(item, [{ tag: "src", type: 1 }, { tag: "other", type: 0 }]);
  fixture.addItem({ id: 2, key: "K0000002", tags: [{ tag: "src", type: 0 }] });
  const manualPreview = await preview(rpc, { action: "delete", tag: "src", types: [0] });
  fixture.setItemTagsPersisted(item, [{ tag: "src", type: 0 }, { tag: "other", type: 0 }]);
  fixture.setItemTagsPersisted(fixture.items.get(2), [{ tag: "src", type: 1 }]);
  const autoPreview = await preview(rpc, { action: "delete", tag: "src", types: [1] });
  assert.equal(manualPreview.affected.itemCount, autoPreview.affected.itemCount);
  assert.notEqual(manualPreview.previewDigest, autoPreview.previewDigest);
});

test("native API missing/shape failures fail closed before any mutation; read-only group previews editable:false", async () => {
  const { fixture, rpc } = setup();
  fixture.addItem({ id: 1, key: "N0000001", tags: [{ tag: "src", type: 0 }] });
  const originalGetColors = fixture.Zotero.Tags.getColors;
  fixture.faults.getColorsShape = { not: "a map" };
  let r = await rpc.raw("write_library_tag", { action: "rename", tag: "src", newName: "dst" });
  assert.equal(bodyError(r).data.code, "native_api_shape_unexpected");
  delete fixture.faults.getColorsShape;
  fixture.faults.getColorsThrow = true;
  r = await rpc.raw("write_library_tag", { action: "rename", tag: "src", newName: "dst" });
  assert.equal(bodyError(r).data.code, "native_api_shape_unexpected");
  delete fixture.faults.getColorsThrow;
  fixture.faults.getTagItemsShape = "bad";
  r = await rpc.raw("write_library_tag", { action: "rename", tag: "src", newName: "dst" });
  assert.equal(bodyError(r).data.code, "native_api_shape_unexpected");
  delete fixture.faults.getTagItemsShape;
  const originalRemove = fixture.Zotero.Tags.removeFromLibrary;
  fixture.Zotero.Tags.removeFromLibrary = undefined;
  r = await rpc.raw("write_library_tag", { action: "delete", tag: "src" });
  assert.equal(bodyError(r).data.code, "native_api_unavailable");
  fixture.Zotero.Tags.removeFromLibrary = originalRemove;
  fixture.faults.syncedGetShape = "bad";
  r = await rpc.raw("write_library_tag", { action: "color", tag: "src", color: "#123456" });
  assert.equal(bodyError(r).data.code, "native_api_shape_unexpected");
  delete fixture.faults.syncedGetShape;
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });
  assert.deepEqual(fixture.entriesFor(1, "N0000001"), [{ tag: "src", type: 0 }]);

  // Read-only group library: preview succeeds with editable:false, execute rejected.
  fixture.addItem({ id: 20, key: "G0000020", libraryID: 9, tags: [{ tag: "grp", type: 0 }] });
  const p = await preview(rpc, { action: "rename", tag: "grp", newName: "grp2", libraryID: 9 });
  assert.equal(p.editable, false);
  assert.equal(p.readOnly, true);
  assert.equal(p.wouldChange, true);
  r = await rpc.raw("write_library_tag", {
    action: "rename", tag: "grp", newName: "grp2", libraryID: 9, execute: true, expectedDigest: p.previewDigest,
  });
  assert.equal(bodyError(r).data.code, "library_not_editable");
  r = await rpc.raw("write_library_tag", {
    action: "rename", tag: "grp", newName: "grp2", libraryRef: "group/44", execute: true, expectedDigest: p.previewDigest,
  });
  assert.equal(bodyError(r).data.code, "library_not_editable");
  assert.deepEqual(fixture.entriesFor(9, "G0000020"), [{ tag: "grp", type: 0 }]);
  assert.equal(fixture.calls.rename.length, 0);

  // Conflicting libraryRef/libraryID and malformed libraryRef.
  r = await rpc.raw("write_library_tag", { action: "rename", tag: "grp", newName: "grp2", libraryID: 9, libraryRef: "user" });
  assert.equal(bodyError(r).data.code, "conflicting_library");
  r = await rpc.raw("write_library_tag", { action: "rename", tag: "grp", newName: "grp2", libraryRef: "group/0" });
  assert.equal(bodyError(r).data.code, "invalid_request");
});

test("affected item key list is UTF-16 sorted, bounded to 100 with exact totals and overlapKeys bound", async () => {
  const { fixture, rpc } = setup();
  // Use keys whose lexical UTF-16 order differs from insertion/numeric order.
  const keys = [];
  for (let i = 0; i < 105; i++) {
    const id = i + 1;
    const key = "Z" + String(105 - i).padStart(7, "0");
    keys.push(key);
    fixture.addItem({ id, key, tags: [{ tag: "bulk", type: i % 2 === 0 ? 0 : 1 }] });
  }
  const p = await preview(rpc, { action: "delete", tag: "bulk" });
  assert.equal(p.affected.itemCount, 105);
  assert.equal(p.affected.items.total, 105);
  assert.equal(p.affected.items.keys.length, 100);
  assert.equal(p.affected.items.truncated, true);
  assert.deepEqual(p.affected.items.keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, 100));
  // Preview only: no mutation calls.
  assert.equal(fixture.calls.removeFromLibrary.length, 0);
});

test("preview calls no mutation API for any action and error/log privacy holds", async () => {
  const { fixture, rpc } = setup();
  const secretTag = "SECRET_LIB_TAG_M06";
  const secretKey = "SECRETLK";
  fixture.addItem({ id: 1, key: secretKey, tags: [{ tag: secretTag, type: 0 }, { tag: "target", type: 0 }] });
  fixture.writeRawColors(1, [{ name: secretTag, color: "#123456" }]);
  const previews = [
    { action: "rename", tag: secretTag, newName: "newName" },
    { action: "merge", tag: secretTag, targetTag: "target" },
    { action: "delete", tag: secretTag },
    { action: "color", tag: secretTag, color: "#654321", position: 0 },
    { action: "sort", order: [secretTag] },
  ];
  for (const args of previews) {
    const p = await preview(rpc, args);
    assert.equal(p.readOnly, true);
    assert.equal(p.executed, false);
    assert.equal(p.sideEffects, 0);
  }
  assert.deepEqual(mutations(fixture), { setColor: 0, rename: 0, remove: 0, save: 0 });

  fixture.faults.renameThrow = true;
  const p = await preview(rpc, { action: "rename", tag: secretTag, newName: "newName" });
  const r = await rpc.raw("write_library_tag", {
    action: "rename", tag: secretTag, newName: "newName", execute: true, expectedDigest: p.previewDigest,
  });
  const err = bodyError(r);
  assert.equal(err.data.code, "write_failed");
  assert.equal(err.data.recovered, true);
  const serialized = JSON.stringify({ message: err.message, data: err.data });
  assert.equal(serialized.includes(secretTag), false);
  assert.equal(serialized.includes(secretKey), false);
  assert.equal(serialized.includes("SECRET_RENAME_FAILURE"), false);
  const logText = fixture.logs.join("\n");
  assert.equal(logText.includes(secretTag), false);
  assert.equal(logText.includes(secretKey), false);
  assert.equal(logText.includes("SECRET_RENAME_FAILURE"), false);
  assert.match(logText, /write_library_tag rejected: write_failed/);
});

test("libraryTagWrite module contains no direct database, SQL, transaction, network or eval usage", () => {
  const source = readFileSync(
    join(ROOT, "src", "modules", "libraryTagWrite.ts"),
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
