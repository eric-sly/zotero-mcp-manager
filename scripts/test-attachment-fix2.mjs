// Regression tests for cross-compartment IOUtils.read() bytes in
// write_item.attachmentOps findPdf header detection: bytes returned by the
// native IOUtils.read() may come from another sandbox compartment, so
// `bytes instanceof Uint8Array` is false there. The header check accepts
// array-like byte sequences (cross-realm Uint8Array, plain/null-prototype
// objects, arrays) after validating length and every compared byte, while
// invalid shapes/values/reads still fail closed as a header mismatch.
// Memory-only synthetic fixture; no real files, SQLite or network access.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  createAttachmentFixture,
  loadServer,
  makeRpc,
} from "./attachment-ops-fixture.mjs";

const { StreamableMCPServer } = await loadServer();
const DIR = "D:/test-data/M07fix2-fixtures-test";
const PDF_A = "%PDF-1.4\nfix2-pdf-a\n";
const PDF_B = "%PDF-1.7\nfix2-pdf-b-different\n";
const PDF_C = "%PDF-2.0\nfix2-pdf-c-other\n";
const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d];
const SECRET_BOOM = "SECRET_READ_BOOM_M07fix2";

function setup(options = {}, enabled = true) {
  const fx = createAttachmentFixture(options);
  fx.setPref(enabled);
  const server = new StreamableMCPServer();
  const rpc = makeRpc(server);
  return { fx, server, rpc };
}

function ok(result) {
  assert.equal(result.channel, "ok", JSON.stringify(result));
  return result.data;
}

async function ops(rpc, args) {
  return rpc.raw("write_item", { attachmentOps: args });
}

function zeroMutations(fx) {
  assert.deepEqual(fx.mutationCounts(), {
    importFromFile: 0,
    linkFromFile: 0,
    linkFromURL: 0,
    importSnapshotFromFile: 0,
    renameAttachmentFile: 0,
    relinkAttachmentFile: 0,
    saveTx: 0,
    trashTx: 0,
    erase: 0,
    fileCopy: 0,
    fileMove: 0,
    fileRename: 0,
  });
}

function assertNoLeak(value, secrets) {
  const serialized =
    typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, "leaked " + secret);
  }
}

// A real cross-compartment Uint8Array: created in another V8 realm, so its
// prototype is not this realm's Uint8Array.prototype and `instanceof` is false.
function foreignUint8Array(bytes) {
  return vm.runInNewContext("new Uint8Array(bytes)", {
    bytes: Array.from(bytes),
  });
}

function asciiBytes(text) {
  return Array.from(Buffer.from(text, "utf8"));
}

function bytesForFile(fx, files, shape) {
  const byPath = new Map();
  for (const [path, content] of Object.entries(files)) {
    const full = Buffer.from(content, "utf8");
    byPath.set(fx.pathKey(path), shape(full));
  }
  return (path, opts) => {
    const value = byPath.get(fx.pathKey(path));
    if (value === undefined) return undefined;
    return value;
  };
}

function assertHeaderMismatchCandidate(candidate, fx, index) {
  assert.equal(candidate.index, index);
  assert.equal(candidate.exists, true);
  assert.equal(candidate.regularFile, true);
  assert.equal(candidate.isSymlink, false);
  assert.equal(candidate.readable, true);
  assert.equal(candidate.pdfExtension, true);
  assert.equal(candidate.pdfHeaderValid, false);
  assert.equal(candidate.pdfCandidate, false);
  assert.equal(candidate.alreadyAttachedSameContent, false);
  assert.equal(candidate.alreadyAttachedSameName, false);
  assert.deepEqual(candidate.warnings, ["pdf_header_mismatch"]);
  assert.equal(typeof candidate.nameHash, "string");
  assert.equal(typeof candidate.contentMd5, "string");
}

test("cross-realm bytes: vm-realm Uint8Array is accepted for findPdf header, summary, same-name grouping and warnings", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const dA = DIR + "/crossA";
  const dB = DIR + "/crossB";
  const p0 = dA + "/paper.pdf";
  const p1 = dB + "/paper.pdf";
  const p2 = dA + "/other.pdf";
  const p3 = dA + "/notes.md";
  const p4 = dA + "/missing.pdf";
  fx.addFile(p0, PDF_A);
  fx.addFile(p1, PDF_B);
  fx.addFile(p2, PDF_C);
  fx.addFile(p3, "notes");
  const sample = foreignUint8Array(PDF_HEADER);
  assert.equal(sample instanceof Uint8Array, false);
  assert.notEqual(Object.getPrototypeOf(sample), Uint8Array.prototype);
  assert.equal(ArrayBuffer.isView(sample), true);
  assert.equal(Object.prototype.toString.call(sample), "[object Uint8Array]");
  assert.deepEqual([sample[0], sample[1], sample[2], sample[3], sample[4]], PDF_HEADER);
  const crossBytes = (buffer) => foreignUint8Array(buffer.subarray(0, 5));
  fx.fail.read = bytesForFile(fx, {
    [p0]: PDF_A,
    [p1]: PDF_B,
    [p2]: PDF_C,
    [p3]: "notes",
  }, crossBytes);

  const r = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: [p0, p1, p2, p3, p4],
    }),
  );
  assert.equal(r.success, true);
  assert.equal(r.readOnly, true);
  assert.equal(r.executed, false);
  assert.equal(r.mode, "lookup");
  assert.equal(r.action, "findPdf");
  assert.equal(r.libraryID, 1);
  assert.equal(r.editable, true);
  assert.equal(r.noNetwork, true);
  assert.equal(r.downloaded, 0);
  assert.equal(r.networkUsed, false);
  assert.equal(r.candidates.length, 5);
  assert.deepEqual(r.candidates.map((c) => c.index), [0, 1, 2, 3, 4]);

  const c0 = r.candidates[0];
  assert.equal(c0.nameHash, fx.md5("paper.pdf"));
  assert.equal(c0.extension, "pdf");
  assert.equal(c0.exists, true);
  assert.equal(c0.regularFile, true);
  assert.equal(c0.isSymlink, false);
  assert.equal(c0.readable, true);
  assert.equal(c0.size, Buffer.byteLength(PDF_A));
  assert.equal(c0.contentMd5, fx.md5(PDF_A));
  assert.equal(c0.pdfExtension, true);
  assert.equal(c0.pdfHeaderValid, true);
  assert.equal(c0.pdfCandidate, true);
  assert.equal(c0.alreadyAttachedSameContent, false);
  assert.deepEqual(c0.matchingAttachmentKeys, []);
  assert.equal(c0.alreadyAttachedSameName, false);
  assert.deepEqual(c0.warnings, []);

  const c1 = r.candidates[1];
  assert.equal(c1.nameHash, fx.md5("paper.pdf"));
  assert.equal(c1.size, Buffer.byteLength(PDF_B));
  assert.equal(c1.contentMd5, fx.md5(PDF_B));
  assert.equal(c1.pdfHeaderValid, true);
  assert.equal(c1.pdfCandidate, true);
  assert.deepEqual(c1.warnings, []);

  const c2 = r.candidates[2];
  assert.equal(c2.nameHash, fx.md5("other.pdf"));
  assert.equal(c2.pdfHeaderValid, true);
  assert.equal(c2.pdfCandidate, true);
  assert.deepEqual(c2.warnings, []);

  const c3 = r.candidates[3];
  assert.equal(c3.extension, "md");
  assert.equal(c3.pdfExtension, false);
  assert.equal(c3.pdfHeaderValid, false);
  assert.equal(c3.pdfCandidate, false);
  assert.deepEqual(c3.warnings, []);

  const c4 = r.candidates[4];
  assert.equal(c4.exists, false);
  assert.equal(c4.regularFile, false);
  assert.equal(c4.isSymlink, false);
  assert.equal(c4.readable, false);
  assert.equal(c4.size, null);
  assert.equal(c4.contentMd5, null);
  assert.equal(c4.pdfExtension, true);
  assert.equal(c4.pdfHeaderValid, false);
  assert.equal(c4.pdfCandidate, false);
  assert.deepEqual(c4.warnings, []);

  assert.deepEqual(r.sameNameGroups, [
    {
      nameHash: fx.md5("paper.pdf"),
      indexes: [0, 1],
      identicalContent: false,
      sameNameDifferentContent: true,
    },
  ]);
  assert.deepEqual(r.identicalContentGroups, []);
  assert.deepEqual(r.summary, {
    candidateCount: 5,
    pdfCandidateCount: 3,
    existingMatchCount: 0,
    sameNameDifferentContent: true,
    identicalContentDuplicateCount: false,
    missingCount: 1,
    unreadableCount: 0,
    ambiguousCount: 2,
  });
  assert.deepEqual(r.warnings, ["ambiguous_same_name_different_content"]);
  assert.equal(r.warnings.includes("pdf_header_mismatch"), false);
  assert.equal(fx.calls.read.length, 4);
  for (const read of fx.calls.read) assert.equal(read.opts.maxBytes, 5);
  zeroMutations(fx);
  assertNoLeak(r, [DIR, "crossA", "crossB", "paper.pdf", "other.pdf", "notes.md", "missing.pdf", "M07fix2-fixtures-test"]);
});

test("cross-realm array-like byte shapes are accepted for %PDF- headers", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const nullProtoObject = () => {
    const obj = Object.create(null);
    obj[0] = 0x25;
    obj[1] = 0x50;
    obj[2] = 0x44;
    obj[3] = 0x46;
    obj[4] = 0x2d;
    obj.length = 5;
    return obj;
  };
  const shiftedViewBase = new Uint8Array([0x00, ...PDF_HEADER, 0x00]);
  const shapes = [
    ["plain-object", () => ({ 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 5 })],
    ["null-prototype", nullProtoObject],
    ["custom-prototype", () => {
      const obj = Object.create({ tag: "not-a-uint8array" });
      obj[0] = 0x25;
      obj[1] = 0x50;
      obj[2] = 0x44;
      obj[3] = 0x46;
      obj[4] = 0x2d;
      obj.length = 5;
      return obj;
    }],
    ["foreign-array", () => vm.runInNewContext("[0x25, 0x50, 0x44, 0x46, 0x2d]")],
    ["current-uint8array", () => Uint8Array.from(PDF_HEADER)],
    ["current-subarray-view", () => new Uint8Array(shiftedViewBase.buffer, 1, 5)],
    ["foreign-subarray-view", () => vm.runInNewContext("new Uint8Array([9,0x25,0x50,0x44,0x46,0x2d,9]).subarray(1,6)")],
    ["array-like-longer", () => ({ 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, 5: 0x31, 6: 0x0a, 7: 0x20, length: 8 })],
    ["foreign-uint8array-longer", () => foreignUint8Array([...PDF_HEADER, 0x31, 0x0a, 0x20])],
  ];
  let index = 0;
  for (const [label, makeBytes] of shapes) {
    const path = DIR + "/shape-" + index + ".pdf";
    fx.addFile(path, PDF_A);
    const value = makeBytes();
    if (label !== "current-uint8array" && label !== "current-subarray-view") {
      assert.equal(value instanceof Uint8Array, false, label + " should be foreign");
    }
    fx.fail.read = () => value;
    const r = ok(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [path],
      }),
    );
    assert.equal(r.candidates[0].pdfExtension, true, label);
    assert.equal(r.candidates[0].pdfHeaderValid, true, label);
    assert.equal(r.candidates[0].pdfCandidate, true, label);
    assert.deepEqual(r.candidates[0].warnings, [], label);
    assert.deepEqual(r.summary, {
      candidateCount: 1,
      pdfCandidateCount: 1,
      existingMatchCount: 0,
      sameNameDifferentContent: false,
      identicalContentDuplicateCount: false,
      missingCount: 0,
      unreadableCount: 0,
      ambiguousCount: 0,
    }, label);
    assert.deepEqual(r.warnings, [], label);
    index += 1;
  }
  assert.equal(fx.calls.read.length, shapes.length);
  zeroMutations(fx);
});

test("real shape host with function Zotero, function namespaces and unloaded items matches the object host on cross-realm bytes", async () => {
  const build = (options) => {
    const ctx = setup(options);
    const { fx } = ctx;
    const parent = fx.addRegular("PAR00001");
    const p0 = DIR + "/realA/paper.pdf";
    const p1 = DIR + "/realB/paper.pdf";
    const p2 = DIR + "/realA/other.pdf";
    const p3 = DIR + "/realA/notes.md";
    const p4 = DIR + "/realA/missing.pdf";
    fx.addFile(p0, PDF_A);
    fx.addFile(p1, PDF_B);
    fx.addFile(p2, PDF_C);
    fx.addFile(p3, "notes");
    fx.fail.read = bytesForFile(fx, {
      [p0]: PDF_A,
      [p1]: PDF_B,
      [p2]: PDF_C,
      [p3]: "notes",
    }, (buffer) => foreignUint8Array(buffer.subarray(0, 5)));
    return { ...ctx, args: { action: "findPdf", parentKey: parent.key, candidatePaths: [p0, p1, p2, p3, p4] } };
  };
  const normal = build({});
  const normalResult = ok(await ops(normal.rpc, normal.args));
  zeroMutations(normal.fx);
  const real = build({ functionZotero: true, functionNamespaces: true, unloaded: true });
  assert.equal(typeof globalThis.Zotero, "function");
  const realResult = ok(await ops(real.rpc, real.args));
  assert.deepEqual(realResult, normalResult);
  assert.equal(realResult.summary.pdfCandidateCount, 3);
  assert.equal(realResult.summary.ambiguousCount, 2);
  assert.equal(realResult.summary.sameNameDifferentContent, true);
  assert.equal(realResult.warnings.includes("pdf_header_mismatch"), false);
  assert.deepEqual(realResult.warnings, ["ambiguous_same_name_different_content"]);
  for (const c of realResult.candidates.slice(0, 3)) {
    assert.equal(c.pdfHeaderValid, true);
    assert.equal(c.pdfCandidate, true);
    assert.deepEqual(c.warnings, []);
  }
  zeroMutations(real.fx);
});

test("negative: wrong or short %PDF- headers still report pdf_header_mismatch for pdf candidates", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const cases = [
    ["missing-dash-4-bytes", foreignUint8Array([0x25, 0x50, 0x44, 0x46])],
    ["leading-space", foreignUint8Array([0x20, 0x25, 0x50, 0x44, 0x46])],
    ["leading-newline", foreignUint8Array([0x0a, 0x25, 0x50, 0x44, 0x46])],
    ["wrong-fifth-byte", foreignUint8Array([0x25, 0x50, 0x44, 0x46, 0x5f])],
    ["digit-instead-of-dash", foreignUint8Array([0x25, 0x50, 0x44, 0x46, 0x31])],
    ["lowercase-magic", foreignUint8Array([0x25, 0x70, 0x64, 0x66, 0x2d])],
    ["empty", foreignUint8Array([])],
    ["one-byte", foreignUint8Array([0x25])],
    ["two-bytes", foreignUint8Array([0x25, 0x50])],
    ["three-bytes", foreignUint8Array([0x25, 0x50, 0x44])],
    ["long-non-pdf", foreignUint8Array(asciiBytes("NOTPDF-content"))],
    ["newline-instead-of-dash", foreignUint8Array([0x25, 0x50, 0x44, 0x46, 0x0a])],
    ["header-after-prefix", foreignUint8Array([0x78, 0x25, 0x50, 0x44, 0x46, 0x2d])],
    ["old-shape-wrong-header", new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x20])],
    ["old-shape-short", new Uint8Array([0x25, 0x50, 0x44, 0x46])],
    ["u16-out-of-range", new Uint16Array([0x1425, 0x50, 0x44, 0x46, 0x2d])],
    ["i8-negative", new Int8Array([-1, 0x50, 0x44, 0x46, 0x2d])],
    ["f32-non-integer", new Float32Array([0x25, 0x50, 0x44, 0x46, 37.5])],
    ["dataview-no-length", new DataView(new Uint8Array(PDF_HEADER).buffer)],
  ];
  const paths = [];
  const byPath = new Map();
  for (let i = 0; i < cases.length; i++) {
    const path = DIR + "/bad-header-" + i + ".pdf";
    fx.addFile(path, PDF_A + "\n#" + i);
    paths.push(path);
    byPath.set(fx.pathKey(path), cases[i][1]);
  }
  const emptyPath = DIR + "/empty.pdf";
  fx.addFile(emptyPath, "");
  paths.push(emptyPath);
  byPath.set(fx.pathKey(emptyPath), foreignUint8Array([]));
  fx.fail.read = (path) => byPath.get(fx.pathKey(path));

  const r = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: paths,
    }),
  );
  assert.equal(r.candidates.length, cases.length + 1);
  for (let i = 0; i < cases.length; i++) {
    assertHeaderMismatchCandidate(r.candidates[i], fx, i);
  }
  const emptyCandidate = r.candidates[cases.length];
  assert.equal(emptyCandidate.index, cases.length);
  assert.equal(emptyCandidate.exists, true);
  assert.equal(emptyCandidate.regularFile, true);
  assert.equal(emptyCandidate.readable, true);
  assert.equal(emptyCandidate.size, 0);
  assert.equal(emptyCandidate.pdfExtension, true);
  assert.equal(emptyCandidate.pdfHeaderValid, false);
  assert.equal(emptyCandidate.pdfCandidate, false);
  assert.deepEqual(emptyCandidate.warnings, ["pdf_header_mismatch"]);
  assert.equal(r.summary.candidateCount, cases.length + 1);
  assert.equal(r.summary.pdfCandidateCount, 0);
  assert.equal(r.summary.ambiguousCount, 0);
  assert.equal(r.summary.sameNameDifferentContent, false);
  assert.equal(r.summary.identicalContentDuplicateCount, false);
  assert.equal(r.summary.missingCount, 0);
  assert.equal(r.summary.unreadableCount, 0);
  assert.deepEqual(r.warnings, ["pdf_header_mismatch"]);
  zeroMutations(fx);
  assertNoLeak(r, [DIR, "bad-header-0.pdf", "empty.pdf", "M07fix2-fixtures-test"]);
});

test("negative: array-like byte objects with non-integer, out-of-range or invalid length values fail closed", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const shapes = [
    ["negative-byte", { 0: -1, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 5 }],
    ["byte-256", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 256, length: 5 }],
    ["fractional-byte", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 37.5, length: 5 }],
    ["string-bytes", { 0: "37", 1: "80", 2: "68", 3: "70", 4: "45", length: 5 }],
    ["undefined-byte", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: undefined, length: 5 }],
    ["missing-byte", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, length: 5 }],
    ["null-byte", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: null, length: 5 }],
    ["nan-byte", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: NaN, length: 5 }],
    ["infinite-byte", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: Infinity, length: 5 }],
    ["bigint-byte", { 0: 0x25n, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 5 }],
    ["string-length", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: "5" }],
    ["short-length", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 4 }],
    ["nan-length", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: NaN }],
    ["negative-length", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: -1 }],
    ["infinite-length", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: Infinity }],
    ["float-length", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 5.5 }],
    ["no-length-object", { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d }],
    ["short-array", [0x25, 0x50, 0x44, 0x46]],
  ];
  let index = 0;
  for (const [label, shape] of shapes) {
    const path = DIR + "/bad-shape-" + index + ".pdf";
    fx.addFile(path, PDF_A);
    fx.fail.read = () => shape;
    const r = ok(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [path],
      }),
    );
    assertHeaderMismatchCandidate(r.candidates[0], fx, 0);
    assert.equal(r.summary.pdfCandidateCount, 0, label);
    assert.equal(r.summary.candidateCount, 1, label);
    assert.deepEqual(r.warnings, ["pdf_header_mismatch"], label);
    index += 1;
  }
  zeroMutations(fx);
});

test("negative and exception safety: non-object returns, read errors, missing or throwing IOUtils.read fail closed without leaking", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const path = DIR + "/unreadable-shape.pdf";
  fx.addFile(path, PDF_A);
  const originalRead = fx.IOUtils.read;
  const secrets = [
    DIR,
    "unreadable-shape.pdf",
    SECRET_BOOM,
    "SECRET_ASYNC_READ_BOOM_M07fix2",
    "SECRET_READ_GETTER_BOOM_M07fix2",
    "read failed",
  ];
  const runOne = async (label) => {
    const r = ok(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [path],
      }),
    );
    assert.equal(r.success, true, label);
    assertHeaderMismatchCandidate(r.candidates[0], fx, 0);
    assert.equal(r.summary.pdfCandidateCount, 0, label);
    assert.equal(r.summary.ambiguousCount, 0, label);
    assert.deepEqual(r.warnings, ["pdf_header_mismatch"], label);
    assertNoLeak(r, secrets);
    assertNoLeak(fx.logs.join("\n"), secrets);
    zeroMutations(fx);
  };
  try {
    fx.fail.read = () => null;
    await runOne("null");
    fx.fail.read = () => "%PDF-";
    await runOne("string");
    fx.fail.read = () => 42;
    await runOne("number");
    fx.fail.read = () => true;
    await runOne("boolean");
    fx.fail.read = () => Symbol("bytes");
    await runOne("symbol");
    fx.fail.read = () => function bytes() {};
    await runOne("function");
    fx.fail.read = () => ({});
    await runOne("empty-object");
    fx.fail.read = () => new ArrayBuffer(5);
    await runOne("array-buffer");
    fx.fail.read = () => new DataView(new Uint8Array(PDF_HEADER).buffer);
    await runOne("data-view");
    fx.fail.read = () => [0x25, 0x50, 0x44, 0x46];
    await runOne("short-array");
    fx.fail.read = () => new Uint8Array(0);
    await runOne("empty-uint8array");
    fx.fail.read = "throw";
    await runOne("fixture-throw");
    fx.fail.read = () => {
      throw new Error(SECRET_BOOM);
    };
    await runOne("sync-throw");
    fx.fail.read = async () => {
      throw new Error("SECRET_ASYNC_READ_BOOM_M07fix2");
    };
    await runOne("async-throw");

    fx.fail.read = undefined;
    fx.IOUtils.read = undefined;
    await runOne("missing-read");
    fx.IOUtils.read = null;
    await runOne("null-read");
    fx.IOUtils.read = "not-a-function";
    await runOne("non-function-read");
    const savedDescriptor = Object.getOwnPropertyDescriptor(fx.IOUtils, "read");
    Object.defineProperty(fx.IOUtils, "read", {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error("SECRET_READ_GETTER_BOOM_M07fix2");
      },
    });
    try {
      await runOne("throwing-read-getter");
    } finally {
      Object.defineProperty(fx.IOUtils, "read", savedDescriptor);
    }
  } finally {
    fx.fail.read = undefined;
    fx.IOUtils.read = originalRead;
  }
  assert.equal(fx.IOUtils.read, originalRead);
  // Cross-realm bytes work again after all failure modes.
  fx.fail.read = bytesForFile(fx, { [path]: PDF_A }, (buffer) => foreignUint8Array(buffer.subarray(0, 5)));
  const recovered = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: [path],
    }),
  );
  assert.equal(recovered.candidates[0].pdfHeaderValid, true);
  assert.equal(recovered.candidates[0].pdfCandidate, true);
  assert.deepEqual(recovered.candidates[0].warnings, []);
  assert.deepEqual(recovered.warnings, []);
  zeroMutations(fx);
});

test("old current-realm Uint8Array shape from default fixture read still works with existing child and mismatch", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const existing = fx.addAttachment("ATT00001", {
    parentKey: parent.key,
    stored: true,
    filename: "paper.pdf",
    content: PDF_A,
  });
  const dA = DIR + "/oldA";
  const dB = DIR + "/oldB";
  fx.addFile(dA + "/paper.pdf", PDF_A);
  fx.addFile(dB + "/paper.pdf", PDF_B);
  fx.addFile(dA + "/other.pdf", PDF_C);
  fx.addFile(dA + "/fake.pdf", "NOTPDF-content");
  fx.addFile(dA + "/notes.md", "notes");
  const candidates = [
    dA + "/paper.pdf",
    dB + "/paper.pdf",
    dA + "/other.pdf",
    dA + "/fake.pdf",
    dA + "/notes.md",
    dA + "/missing.pdf",
  ];
  const r = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: candidates,
    }),
  );
  assert.equal(fx.fail.read, undefined);
  assert.equal(r.candidates[0].pdfHeaderValid, true);
  assert.equal(r.candidates[0].pdfCandidate, true);
  assert.equal(r.candidates[0].alreadyAttachedSameContent, true);
  assert.deepEqual(r.candidates[0].matchingAttachmentKeys, [existing.key]);
  assert.equal(r.candidates[0].alreadyAttachedSameName, true);
  assert.deepEqual(r.candidates[0].warnings, []);
  assert.equal(r.candidates[1].pdfHeaderValid, true);
  assert.equal(r.candidates[1].pdfCandidate, true);
  assert.equal(r.candidates[1].alreadyAttachedSameContent, false);
  assert.equal(r.candidates[1].alreadyAttachedSameName, true);
  assert.equal(r.candidates[2].pdfCandidate, true);
  assert.equal(r.candidates[3].pdfExtension, true);
  assert.equal(r.candidates[3].pdfHeaderValid, false);
  assert.equal(r.candidates[3].pdfCandidate, false);
  assert.deepEqual(r.candidates[3].warnings, ["pdf_header_mismatch"]);
  assert.equal(r.candidates[4].pdfExtension, false);
  assert.equal(r.candidates[4].pdfCandidate, false);
  assert.equal(r.candidates[5].exists, false);
  assert.equal(r.candidates[5].pdfCandidate, false);
  assert.deepEqual(r.sameNameGroups, [
    {
      nameHash: fx.md5("paper.pdf"),
      indexes: [0, 1],
      identicalContent: false,
      sameNameDifferentContent: true,
    },
  ]);
  assert.deepEqual(r.identicalContentGroups, []);
  assert.deepEqual(r.summary, {
    candidateCount: 6,
    pdfCandidateCount: 3,
    existingMatchCount: 1,
    sameNameDifferentContent: true,
    identicalContentDuplicateCount: false,
    missingCount: 1,
    unreadableCount: 0,
    ambiguousCount: 2,
  });
  assert.deepEqual(r.warnings, [
    "pdf_header_mismatch",
    "ambiguous_same_name_different_content",
  ]);
  zeroMutations(fx);
});

test("warning contract: only pdf-extension candidates receive pdf_header_mismatch; non-pdf byte checks stay separate", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const disguised = DIR + "/disguised.txt";
  const notes = DIR + "/notes.md";
  const broken = DIR + "/broken.pdf";
  fx.addFile(disguised, PDF_A);
  fx.addFile(notes, "notes");
  fx.addFile(broken, "NOTPDF-content");
  fx.fail.read = bytesForFile(fx, {
    [disguised]: PDF_A,
    [notes]: "notes",
    [broken]: "NOTPDF-content",
  }, (buffer) => foreignUint8Array(buffer.subarray(0, 5)));
  const r = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: [disguised, notes, broken],
    }),
  );
  const c0 = r.candidates[0];
  assert.equal(c0.extension, "txt");
  assert.equal(c0.pdfExtension, false);
  assert.equal(c0.pdfHeaderValid, true);
  assert.equal(c0.pdfCandidate, false);
  assert.deepEqual(c0.warnings, []);
  const c1 = r.candidates[1];
  assert.equal(c1.extension, "md");
  assert.equal(c1.pdfExtension, false);
  assert.equal(c1.pdfHeaderValid, false);
  assert.equal(c1.pdfCandidate, false);
  assert.deepEqual(c1.warnings, []);
  const c2 = r.candidates[2];
  assert.equal(c2.pdfExtension, true);
  assert.equal(c2.pdfHeaderValid, false);
  assert.equal(c2.pdfCandidate, false);
  assert.deepEqual(c2.warnings, ["pdf_header_mismatch"]);
  assert.deepEqual(r.summary, {
    candidateCount: 3,
    pdfCandidateCount: 0,
    existingMatchCount: 0,
    sameNameDifferentContent: false,
    identicalContentDuplicateCount: false,
    missingCount: 0,
    unreadableCount: 0,
    ambiguousCount: 0,
  });
  assert.deepEqual(r.warnings, ["pdf_header_mismatch"]);
  zeroMutations(fx);
});

test("hostile byte objects: throwing getters, proxies and revoked proxies are rejected safely", async () => {
  const { fx, rpc } = setup({});
  const parent = fx.addRegular("PAR00001");
  const throwingIndex = {
    1: 0x50,
    2: 0x44,
    3: 0x46,
    4: 0x2d,
    length: 5,
  };
  Object.defineProperty(throwingIndex, "0", {
    enumerable: true,
    get() {
      throw new Error(SECRET_BOOM);
    },
  });
  const throwingLength = { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d };
  Object.defineProperty(throwingLength, "length", {
    enumerable: true,
    get() {
      throw new Error(SECRET_BOOM);
    },
  });
  const throwingTag = new Proxy(
    { 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 5 },
    {
      get(target, prop, receiver) {
        if (prop === Symbol.toStringTag) throw new Error(SECRET_BOOM);
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  const revoked = Proxy.revocable({ 0: 0x25, 1: 0x50, 2: 0x44, 3: 0x46, 4: 0x2d, length: 5 }, {});
  revoked.revoke();
  const shapes = [
    ["throwing-index-getter", throwingIndex],
    ["throwing-length-getter", throwingLength],
    ["throwing-toStringTag-proxy", throwingTag],
    ["revoked-proxy", revoked.proxy],
  ];
  let index = 0;
  for (const [label, shape] of shapes) {
    const path = DIR + "/hostile-" + index + ".pdf";
    fx.addFile(path, PDF_A);
    fx.fail.read = () => shape;
    const r = ok(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [path],
      }),
    );
    assertHeaderMismatchCandidate(r.candidates[0], fx, 0);
    assert.deepEqual(r.warnings, ["pdf_header_mismatch"], label);
    assertNoLeak(r, [SECRET_BOOM, DIR, "hostile-" + index + ".pdf"]);
    index += 1;
  }
  zeroMutations(fx);
});
