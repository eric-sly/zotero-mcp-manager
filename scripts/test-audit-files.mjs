// Run with node --test scripts/test-audit-files.mjs. Uses synthetic objects and
// an in-memory filesystem mock; it never opens Zotero, a profile, or a library.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/modules/auditFiles.ts", import.meta.url))],
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const { auditFiles } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

const root = "D:/test-data/storage";
const bytesByPath = new Map([
  [`${root}/AAAA0001/a.pdf`, new Uint8Array([1, 2, 3])],
  [`${root}/BBBB0002/b.pdf`, new Uint8Array([1, 2, 3])],
  [`${root}/CCCC0003/c.pdf`, new Uint8Array([4, 5, 6])],
]);
const missingPath = `${root}/DDDD0004/d.pdf`;
globalThis.IOUtils = {
  async stat(path) {
    path = path.replace(/\\/g, "/");
    if (path === missingPath) {
      const error = new Error("missing");
      error.becauseNoSuchFile = true;
      throw error;
    }
    if (path === `${root}/AAAA0001`) return { type: "directory" };
    if (path === `${root}/BBBB0002`) return { type: "directory" };
    if (path === `${root}/CCCC0003`) return { type: "directory" };
    if (path === `${root}/DDDD0004`) return { type: "directory" };
    if (!bytesByPath.has(path)) throw new Error("unexpected path");
    return { size: bytesByPath.get(path).length, type: "regular" };
  },
  async read(path) { return bytesByPath.get(path.replace(/\\/g, "/")); },
};

function pdf(key, path, parentKey = "DOC00001") {
  return {
    key,
    parentKey,
    attachmentContentType: "application/pdf",
    getFilePath: () => path,
    isAttachment: () => true,
    isPDFAttachment: () => true,
  };
}
const items = [
  pdf("AAAA0001", `${root}/AAAA0001/a.pdf`),
  pdf("BBBB0002", `${root}/BBBB0002/b.pdf`),
  pdf("CCCC0003", `${root}/CCCC0003/c.pdf`),
  pdf("DDDD0004", missingPath),
  pdf("EEEE0005", "https://example.invalid/never-fetch.pdf"),
  { key: "DOC00001", isAttachment: () => false, isRegularItem: () => true },
  { key: "DOC00002", isAttachment: () => false, isRegularItem: () => true },
];
const zotero = {
  DataDirectory: { dir: "D:/test-data" },
  Sync: { Storage: { Local: { SYNC_STATE_TO_DOWNLOAD: 3 } } },
  FullText: {
    INDEX_STATE_INDEXED: 3,
    INDEX_STATE_UNINDEXED: 1,
    async getIndexedState(item) { return item.key === "CCCC0003" ? 1 : 3; },
  },
};

async function run(hashDuplicates, selected = new Set(items.map((item) => item.key))) {
  const findings = [];
  await auditFiles(zotero, items, selected,
    (key, code, evidence, suggestion) => findings.push({ key, code, evidence, suggestion }),
    { hashDuplicates });
  return findings;
}

test("local PDF states and index status are distinguished without fetching", async () => {
  const findings = await run(false);
  assert.ok(findings.some((row) => row.key === "DDDD0004" && row.code === "missing_file"));
  assert.ok(findings.some((row) => row.key === "EEEE0005" && row.code === "file_status_unknown"));
  assert.ok(findings.some((row) => row.key === "CCCC0003" && row.code === "not_indexed"));
  assert.ok(findings.some((row) => row.key === "DOC00002" && row.code === "no_pdf"));
  assert.ok(findings.some((row) => row.key === "AAAA0001" && row.code === "duplicate_file_candidate"));
  assert.ok(!findings.some((row) => JSON.stringify(row).includes("example.invalid")));
});

test("optional SHA-256 comparison emits only same-content peers", async () => {
  const findings = await run(true);
  assert.ok(findings.some((row) => row.key === "AAAA0001" && row.code === "duplicate_file_content"));
  assert.ok(findings.some((row) => row.key === "BBBB0002" && row.code === "duplicate_file_content"));
  assert.ok(!findings.some((row) => row.key === "CCCC0003" && row.code === "duplicate_file_content"));
});

test("findings are limited to selected keys while peer comparisons use all items", async () => {
  const findings = await run(false, new Set(["AAAA0001"]));
  assert.ok(findings.some((row) => row.key === "AAAA0001" && row.code === "duplicate_file_candidate"));
  assert.ok(findings.every((row) => row.key === "AAAA0001"));
});

test("missing downloads, denied reads and untrusted paths are different states", async () => {
  const original = globalThis.IOUtils;
  const paths = [];
  globalThis.IOUtils = {
    async stat(path) {
      paths.push(path);
      if (path.includes("AAAA0001")) throw { name: "NotFoundError" };
      if (path.includes("BBBB0002")) throw { name: "NotAllowedError" };
      return {type:"symbolic"};
    },
    async read() { assert.fail("untrusted file read"); },
  };
  try {
    const rows = [];
    const entries = [
      {...items[0], attachmentSyncState:3}, items[1],items[2],
      pdf("DDDD0004", "//network/share/data.pdf"),
      pdf("EEEE0005", root+"/AAAA0001/a.pdf"),
    ];
    await auditFiles(zotero, entries,new Set(entries.map(i=>i.key)),
      (key,code)=>rows.push([key,code]),{hashDuplicates:true});
    assert.deepEqual(rows.filter(([,code])=>code!=="pdf_status"),[
      ["AAAA0001","not_downloaded"],["BBBB0002","file_permission_denied"],
      ["CCCC0003","file_status_unknown"],["DDDD0004","file_status_unknown"],
      ["EEEE0005","file_status_unknown"],
    ]);
    assert.equal(paths.length,3);
  } finally { globalThis.IOUtils=original; }
});

test("2.4.0 opt: skips non-selected stat calls when page has zero selected attachments", async () => {
  const original = globalThis.IOUtils;
  let statCalls = 0;
  globalThis.IOUtils = {
    async stat() { statCalls++; throw { name: "NotFoundError", becauseNoSuchFile: true }; },
    async read() { return new Uint8Array(0); },
  };
  try {
    const rows = [];
    const regOnly = {
      key: "DOC00001", isRegularItem: () => true, isAttachment: () => false,
    };
    await auditFiles(zotero, [regOnly, items[0], items[1], items[2]], new Set(["DOC00001"]),
      (key, code) => rows.push([key, code]), { hashDuplicates: true });
    assert.equal(statCalls, 0);
    assert.deepEqual(rows, []);
  } finally { globalThis.IOUtils = original; }
});
