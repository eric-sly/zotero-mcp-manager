import test from "node:test";
import assert from "node:assert/strict";
import { loadServer, makeFs, makeItem, makeRpc, setupResearchEnv } from "./research-fixture.mjs";

const server = await loadServer();

function mdParent(key, { parsed = true, attachmentKey = "MDATT001", filename = "full.md", marked = true, body = "正文内容\n\n![图](images/a.png)\n", extraFiles = {}, extraTags = [] } = {}) {
  const parent = makeItem({ id: 1, key, kind: "regular", fields: { title: "PRIVATE TITLE" }, tags: [...(parsed ? ["#MinerU-Parsed"] : []), ...extraTags] });
  const att = makeItem({ id: 2, key: attachmentKey, kind: "attachment", parentID: 1, parentKey: key, filename, contentType: "text/markdown", tags: marked ? ["#MinerU-Parse"] : [] });
  const files = { [`/storage/${attachmentKey}/${filename}`]: body, [`/storage/${attachmentKey}/images/a.png`]: "PNG" };
  return { parent, att, files: { ...files, ...extraFiles } };
}

function envFor(specs, options = {}) {
  const items = [];
  const files = {};
  let id = 100;
  for (const spec of specs) {
    id++;
    const parent = { ...spec.parent, id };
    items.push(parent);
    if (spec.att) items.push({ ...spec.att, parentID: parent.id });
    if (spec.extraItems) for (const extra of spec.extraItems) items.push({ ...extra, parentID: parent.id });
    Object.assign(files, spec.files ?? {});
    if (spec.extraFiles) Object.assign(files, spec.extraFiles);
  }
  return setupResearchEnv({ items, fs: makeFs({ dirs: ["/storage"], files, symlinks: options.symlinks ?? [], unreadable: options.unreadable ?? [] }), prefs: options.prefs });
}

test("parse_resources is a default-visible 2.3 read tool and reports verified resources without side effects", async () => {
  const { fs } = envFor([mdParent("PARENT01")]);
  const { call, list } = makeRpc(server);
  const tools = await list();
  assert.equal(tools.length, 30);
  assert.equal(tools.at(-1).name, "research_status");
  assert.ok(tools.some((t) => t.name === "parse_resources"));
  const res = await call("parse_resources", { action: "locate", itemKeys: ["PARENT01"] });
  assert.equal(res.ok, true);
  const data = res.data;
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.networkUsed, false);
  assert.equal(data.downloads, 0);
  assert.equal(data.libraryWrites, 0);
  const entry = data.targets[0];
  assert.equal(entry.parentKey, "PARENT01");
  assert.equal(entry.state, "verified");
  assert.equal(entry.verified, true);
  assert.equal(entry.markdown.length, 1);
  assert.equal(entry.markdown[0].attachmentKey, "MDATT001");
  assert.equal(entry.markdown[0].evidence.imageReferences, 1);
  assert.equal(entry.markdown[0].evidence.imagesPresent, 1);
  assert.equal(entry.markdown[0].evidence.missingImages.length, 0);
  assert.equal(entry.tags.cluesOnly, true);
  assert.equal(fs.hooks.log.length, 0);
  assert.ok(!JSON.stringify(data).includes("PRIVATE TITLE"));
});

test("parse_resources distinguishes label_only, unparsed, missing_body, empty_body and missing_image", async () => {
  const labelOnly = makeItem({ id: 1, key: "LABELONL", kind: "regular", tags: ["#MinerU-Parsed"] });
  const unparsed = makeItem({ id: 2, key: "UNPARSE1", kind: "regular" });
  const missing = mdParent("MISSBODY", { body: "" });
  delete missing.files["/storage/MDATT001/full.md"];
  const empty = mdParent("EMPTYBOD", { attachmentKey: "MDATT002", body: "   \n\t\n" });
  const missingImage = mdParent("MISSIMAG", { attachmentKey: "MDATT003", body: "有效正文 ![x](images/not-there.png)\n" });
  const htmlImage = mdParent("HTMLIMAG", { attachmentKey: "MDATT004", body: "有效正文 <img src='images/gone.jpg'>\n" });
  const refImage = mdParent("REFIMAGE", { attachmentKey: "MDATT005", body: "有效正文 ![alt][fig]\n\n[fig]: images/absent.jpg\n" });
  const items = [
    labelOnly, unparsed,
    { ...missing.parent, id: 11 }, { ...missing.att, id: 12, parentID: 11 },
    { ...empty.parent, id: 21 }, { ...empty.att, id: 22, parentID: 21 },
    { ...missingImage.parent, id: 31 }, { ...missingImage.att, id: 32, parentID: 31 },
    { ...htmlImage.parent, id: 41 }, { ...htmlImage.att, id: 42, parentID: 41 },
    { ...refImage.parent, id: 51 }, { ...refImage.att, id: 52, parentID: 51 },
  ];
  const files = { ...missing.files, ...empty.files, ...missingImage.files, ...htmlImage.files, ...refImage.files };
  setupResearchEnv({ items, fs: makeFs({ dirs: ["/storage"], files }) });
  const { call } = makeRpc(server);
  const res = await call("parse_resources", { action: "locate", itemKeys: ["LABELONL", "UNPARSE1", "MISSBODY", "EMPTYBOD", "MISSIMAG", "HTMLIMAG", "REFIMAGE"] });
  assert.equal(res.ok, true);
  const byKey = Object.fromEntries(res.data.targets.map((t) => [t.targetKey, t]));
  assert.equal(byKey.LABELONL.state, "label_only");
  assert.deepEqual(byKey.LABELONL.reasons, ["parsed_tag_without_markdown"]);
  assert.equal(byKey.UNPARSE1.state, "unparsed");
  assert.equal(byKey.MISSBODY.state, "missing_body");
  assert.equal(byKey.MISSBODY.markdown[0].evidence.renamedCandidates.length, 0);
  assert.equal(byKey.EMPTYBOD.state, "empty_body");
  assert.equal(byKey.MISSIMAG.state, "missing_image");
  assert.equal(byKey.MISSIMAG.markdown[0].evidence.missingImages[0].position, 1);
  assert.equal(byKey.MISSIMAG.markdown[0].evidence.missingImages[0].reason, "image_missing");
  assert.equal(byKey.HTMLIMAG.state, "missing_image");
  assert.equal(byKey.REFIMAGE.state, "missing_image");
  assert.ok(byKey.MISSIMAG.suggestion.length > 0);
  assert.equal(res.data.counts.missing_image, 3);
  assert.equal(res.data.counts.verified, undefined);
});

test("parse_resources detects corruption, invalid UTF-8, path traversal, symlinks and unreadable files", async () => {
  const corrupt = mdParent("CORRUPT1", { body: "a".repeat(4 * 1024 * 1024 + 16) });
  const invalidUtf8 = mdParent("BADUTF01", { attachmentKey: "MDATT002" });
  const traversal = mdParent("TRAVERS1", { attachmentKey: "MDATT003", filename: "../escape.md" });
  const symlink = mdParent("SYMLINK1", { attachmentKey: "MDATT004" });
  const symlinkDir = mdParent("SYMDIR01", { attachmentKey: "MDATT005" });
  const unreadable = mdParent("UNREAD01", { attachmentKey: "MDATT006" });
  const notStored = makeItem({ id: 61, key: "NOTSTOR1", kind: "attachment", parentID: 60, parentKey: "PARENT60", filename: "full.md", contentType: "text/markdown", stored: false, tags: ["#MinerU-Parse"] });
  const parent60 = makeItem({ id: 60, key: "PARENT60", kind: "regular", tags: ["#MinerU-Parsed"] });
  const items = [
    { ...corrupt.parent, id: 10 }, { ...corrupt.att, id: 11, parentID: 10 },
    { ...invalidUtf8.parent, id: 20 }, { ...invalidUtf8.att, id: 21, parentID: 20 },
    { ...traversal.parent, id: 30 }, { ...traversal.att, id: 31, parentID: 30 },
    { ...symlink.parent, id: 40 }, { ...symlink.att, id: 41, parentID: 40 },
    { ...symlinkDir.parent, id: 50 }, { ...symlinkDir.att, id: 51, parentID: 50 },
    { ...unreadable.parent, id: 70 }, { ...unreadable.att, id: 71, parentID: 70 },
    parent60, notStored,
  ];
  const files = {
    ...corrupt.files, ...invalidUtf8.files, ...traversal.files, ...symlink.files, ...symlinkDir.files, ...unreadable.files,
    "/storage/MDATT002/full.md": new Uint8Array([0xff, 0xfe, 0x00, 0x80]),
  };
  setupResearchEnv({
    items,
    fs: makeFs({
      dirs: ["/storage"],
      files,
      symlinks: ["/storage/MDATT004/full.md", "/storage/MDATT005/images"],
      unreadable: ["/storage/MDATT006/full.md"],
    }),
  });
  const { call } = makeRpc(server);
  const res = await call("parse_resources", { action: "locate", itemKeys: ["CORRUPT1", "BADUTF01", "TRAVERS1", "SYMLINK1", "SYMDIR01", "UNREAD01", "PARENT60"] });
  assert.equal(res.ok, true);
  const byKey = Object.fromEntries(res.data.targets.map((t) => [t.targetKey, t]));
  assert.equal(byKey.CORRUPT1.state, "corrupted");
  assert.equal(byKey.BADUTF01.state, "corrupted");
  assert.ok(byKey.BADUTF01.reasons.includes("invalid_utf8"));
  assert.equal(byKey.TRAVERS1.state, "path_invalid");
  assert.equal(byKey.SYMLINK1.state, "path_invalid");
  assert.ok(byKey.SYMLINK1.reasons.includes("symbolic_link"));
  // The symlinked images directory is reported as unsafe/unknown source.
  assert.equal(byKey.SYMDIR01.state, "unknown_source");
  assert.equal(byKey.UNREAD01.state, "no_permission");
  assert.equal(byKey.PARENT60.state, "unknown_source");
  assert.ok(!JSON.stringify(res.data).includes("/storage/"));
});

test("parse_resources reports renamed candidates and ambiguity without renaming files", async () => {
  const renamed = mdParent("RENAMED1", { attachmentKey: "MDATT001" });
  delete renamed.files["/storage/MDATT001/full.md"];
  renamed.files["/storage/MDATT001/full-renamed.md"] = "正文内容 ![a](images/a.png)";
  const ambiguous = mdParent("AMBIGU01", { attachmentKey: "MDATT002" });
  delete ambiguous.files["/storage/MDATT002/full.md"];
  ambiguous.files["/storage/MDATT002/a.md"] = "A";
  ambiguous.files["/storage/MDATT002/b.md"] = "B";
  const multiAtt = mdParent("MULTIAT1", { attachmentKey: "MDATT003" });
  const second = makeItem({ id: 99, key: "MDATT004", kind: "attachment", filename: "second.md", contentType: "text/markdown", tags: ["#MinerU-Parse"] });
  multiAtt.files["/storage/MDATT004/second.md"] = "第二个正文";
  const items = [
    { ...renamed.parent, id: 10 }, { ...renamed.att, id: 11, parentID: 10 },
    { ...ambiguous.parent, id: 20 }, { ...ambiguous.att, id: 21, parentID: 20 },
    { ...multiAtt.parent, id: 30 }, { ...multiAtt.att, id: 31, parentID: 30 }, { ...second, parentID: 30 },
  ];
  const files = { ...renamed.files, ...ambiguous.files, ...multiAtt.files };
  const { fs } = setupResearchEnv({ items, fs: makeFs({ dirs: ["/storage"], files }) });
  const before = fs.snapshot();
  const { call } = makeRpc(server);
  const res = await call("parse_resources", { action: "locate", itemKeys: ["RENAMED1", "AMBIGU01", "MULTIAT1"] });
  assert.equal(res.ok, true);
  const byKey = Object.fromEntries(res.data.targets.map((t) => [t.targetKey, t]));
  assert.equal(byKey.RENAMED1.state, "renamed_file");
  assert.equal(byKey.RENAMED1.markdown[0].evidence.renamedCandidates.length, 1);
  assert.equal(byKey.RENAMED1.markdown[0].evidence.renamedCandidates[0].nameHash.length, 16);
  assert.equal(byKey.AMBIGU01.state, "multiple_candidates");
  assert.equal(byKey.AMBIGU01.markdown[0].evidence.renamedCandidates.length, 2);
  assert.equal(byKey.MULTIAT1.state, "multiple_candidates");
  assert.equal(byKey.MULTIAT1.markdown.length, 2);
  assert.deepEqual(fs.snapshot(), before);
  assert.equal(fs.hooks.log.length, 0);
});

test("parse_resources flags remote/unsafe references and missing tags as unknown_source; tags are clues only", async () => {
  const remote = mdParent("REMOTE01", { body: "正文 ![x](https://example.invalid/a.png)" });
  const dataUri = mdParent("DATAURI1", { attachmentKey: "MDATT002", body: "正文 ![x](data:image/png;base64,AAAA)" });
  const escape = mdParent("ESCAPE01", { attachmentKey: "MDATT003", body: "正文 ![x](../../secret.png)" });
  const missingMark = mdParent("NOMARK01", { attachmentKey: "MDATT004", marked: false });
  const missingParsed = mdParent("NOPARS01", { attachmentKey: "MDATT005", parsed: false });
  const items = [];
  let id = 0;
  for (const spec of [remote, dataUri, escape, missingMark, missingParsed]) {
    id += 10;
    items.push({ ...spec.parent, id }, { ...spec.att, id: id + 1, parentID: id });
  }
  const files = { ...remote.files, ...dataUri.files, ...escape.files, ...missingMark.files, ...missingParsed.files };
  setupResearchEnv({ items, fs: makeFs({ dirs: ["/storage"], files }) });
  const { call } = makeRpc(server);
  const res = await call("parse_resources", { action: "locate", itemKeys: ["REMOTE01", "DATAURI1", "ESCAPE01", "NOMARK01", "NOPARS01"] });
  assert.equal(res.ok, true);
  const byKey = Object.fromEntries(res.data.targets.map((t) => [t.targetKey, t]));
  for (const key of ["REMOTE01", "DATAURI1", "ESCAPE01", "NOMARK01", "NOPARS01"]) {
    assert.equal(byKey[key].state, "unknown_source", key);
  }
  assert.ok(byKey.REMOTE01.markdown[0].evidence.unsafeRefs[0].reason.includes("remote"));
  assert.ok(byKey.NOMARK01.reasons.includes("missing_parse_tag"));
  assert.ok(byKey.NOPARS01.reasons.includes("missing_parsed_tag"));
});

test("parse_resources pending_list is deduplicated, deterministic, excludes verified and keeps attachments safe", async () => {
  const verified = mdParent("VERIFIED");
  const missing = mdParent("MISSING1", { attachmentKey: "MDATT002", body: "正文 ![x](images/gone.png)" });
  const unparsed = { parent: makeItem({ id: 1, key: "UNPARSED", kind: "regular" }), att: null, files: {} };
  const items = [];
  let id = 0;
  for (const spec of [verified, missing, unparsed]) {
    id += 10;
    const parent = { ...spec.parent, id };
    items.push(parent);
    if (spec.att) items.push({ ...spec.att, id: id + 1, parentID: id });
  }
  const files = { ...verified.files, ...missing.files };
  const { fs } = setupResearchEnv({ items, fs: makeFs({ dirs: ["/storage"], files }) });
  const before = fs.snapshot();
  const { call } = makeRpc(server);
  const first = await call("parse_resources", { action: "pending_list" });
  assert.equal(first.ok, true);
  const data = first.data;
  assert.equal(data.readOnly, true);
  assert.equal(data.executed, false);
  assert.equal(data.networkUsed, false);
  assert.equal(data.scanned, 3);
  assert.equal(data.excludedVerified, 1);
  assert.equal(data.pendingCount, 2);
  assert.equal(data.counts.verified, 1);
  assert.deepEqual(data.items.map((row) => row.parentKey).sort(), ["MISSING1", "UNPARSED"]);
  assert.ok(!data.items.some((row) => row.parentKey === "VERIFIED"));
  assert.ok(data.items.every((row) => row.alreadyVerified === false && row.sendToParser === true));
  assert.match(data.listDigest, /^[0-9a-f]{32}$/);
  assert.equal(data.verifiedNeverReprocessed, true);
  const missingRow = data.items.find((row) => row.parentKey === "MISSING1");
  assert.equal(missingRow.attachmentKey, "MDATT002");
  assert.equal(missingRow.missingResources[0].kind, "image");
  assert.equal(missingRow.missingResources[0].position, 1);
  const second = await call("parse_resources", { action: "pending_list" });
  assert.equal(second.data.listDigest, data.listDigest);
  // Pagination is stable.
  const page1 = await call("parse_resources", { action: "pending_list", limit: 1, offset: 0 });
  const page2 = await call("parse_resources", { action: "pending_list", limit: 1, offset: 1 });
  assert.equal(page1.data.items.length, 1);
  assert.equal(page2.data.items.length, 1);
  assert.equal(page1.data.pagination.nextOffset, 1);
  assert.equal(page2.data.pagination.nextOffset, null);
  assert.deepEqual(fs.snapshot(), before);
  assert.equal(fs.hooks.log.length, 0);
});

test("parse_resources validates inputs, rejects mixed libraries and leaks no raw data", async () => {
  envFor([mdParent("PARENT01")]);
  const { call } = makeRpc(server);
  for (const args of [
    {}, { action: "locate" }, { action: "pending_list", itemKeys: ["PARENT01"] },
    { action: "locate", itemKeys: ["lowercase"] }, { action: "locate", itemKeys: [] },
    { action: "locate", itemKeys: ["PARENT01"], execute: true },
    { action: "locate", itemKeys: ["PARENT01"], path: "C:/Windows" },
    { action: "bogus", itemKeys: ["PARENT01"] },
    { action: "pending_list", limit: 500 }, { action: "pending_list", offset: -1 },
  ]) {
    const res = await call("parse_resources", args);
    assert.equal(res.ok, false, JSON.stringify(args));
    assert.equal(res.rpc.data.code, "invalid_request");
    assert.equal(res.rpc.data.retryable, false);
  }
  const conflict = await call("parse_resources", { action: "locate", itemKeys: ["PARENT01"], libraryID: 1, libraryRef: "group/9" });
  assert.equal(conflict.rpc.data.code, "conflicting_library");
  const unknown = await call("parse_resources", { action: "pending_list", libraryID: 99 });
  assert.equal(unknown.rpc.data.code, "unknown_library");
  const missing = await call("parse_resources", { action: "locate", itemKeys: ["NOPE0001"], attachmentKeys: ["NOPE0002"] });
  assert.equal(missing.ok, true);
  assert.equal(missing.data.targets[0].state, "not_found");
  assert.equal(missing.data.targets[1].state, "not_found");
  assert.ok(!JSON.stringify(missing).includes("PRIVATE"));
  assert.ok(!JSON.stringify(missing).includes("/storage/"));
});

test("parse_resources locate narrows to an explicit attachment key and reports PDF state", async () => {
  const parent = makeItem({ id: 1, key: "PARENT01", kind: "regular", tags: ["#MinerU-Parsed"] });
  const md = makeItem({ id: 2, key: "MDATT001", kind: "attachment", parentID: 1, parentKey: "PARENT01", filename: "full.md", contentType: "text/markdown", tags: ["#MinerU-Parse"] });
  const pdf = makeItem({ id: 3, key: "PDFATT01", kind: "attachment", parentID: 1, parentKey: "PARENT01", filename: "paper.pdf", contentType: "application/pdf", isPdf: true });
  const pdfMissing = makeItem({ id: 4, key: "PDFMISS1", kind: "attachment", parentID: 1, parentKey: "PARENT01", filename: "gone.pdf", contentType: "application/pdf", isPdf: true });
  setupResearchEnv({
    items: [parent, md, pdf, pdfMissing],
    fs: makeFs({ dirs: ["/storage"], files: { "/storage/MDATT001/full.md": "正文 ![](images/a.png)", "/storage/MDATT001/images/a.png": "P", "/storage/PDFATT01/paper.pdf": "%PDF-1.4" } }),
  });
  const { call } = makeRpc(server);
  const byAtt = await call("parse_resources", { action: "locate", attachmentKeys: ["MDATT001"] });
  assert.equal(byAtt.ok, true);
  assert.equal(byAtt.data.targets[0].parentKey, "PARENT01");
  assert.equal(byAtt.data.targets[0].targetKey, "MDATT001");
  assert.equal(byAtt.data.targets[0].state, "verified");
  assert.equal(byAtt.data.targets[0].markdown.length, 1);
  const byPdf = await call("parse_resources", { action: "locate", attachmentKeys: ["PDFATT01", "PDFMISS1"] });
  const pdfTarget = byPdf.data.targets.find((t) => t.targetKey === "PDFATT01");
  assert.equal(pdfTarget.requestedResource.kind, "pdf");
  assert.equal(pdfTarget.requestedResource.state, "present");
  assert.equal(pdfTarget.pdf.length, 2);
  const missingPdf = pdfTarget.pdf.find((row) => row.attachmentKey === "PDFMISS1");
  assert.equal(missingPdf.state, "missing_file");
});

test("parse_resources treats missing storage directory as missing_body even when nsIFile.isSymlink throws on non-existent dirs, and loads unloaded items", async () => {
  let loaded = false;
  const parent = makeItem({ id: 1, key: "MISSDIR1", kind: "regular", tags: ["#MinerU-Parsed"] });
  const md = makeItem({ id: 2, key: "MDMISSDR", kind: "attachment", parentID: 1, parentKey: "MISSDIR1", filename: "full.md", contentType: "text/markdown", tags: ["#MinerU-Parse"] });
  md.loadAllData = async () => { loaded = true; };
  const env = setupResearchEnv({ items: [parent, md], fs: makeFs({ dirs: ["/storage"] }) });
  const origGetDir = env.Zotero.Attachments.getStorageDirectory;
  env.Zotero.Attachments.getStorageDirectory = (att) => {
    const entry = origGetDir(att);
    const wrap = (e) => ({
      get path() { return e.path; },
      get leafName() { return e.leafName; },
      get parent() { return wrap(e.parent); },
      clone() { return wrap(e.clone()); },
      append(p) { e.append(p); },
      exists() { return e.exists(); },
      isSymlink() {
        if (!e.exists()) throw Object.assign(new Error("NS_ERROR_FILE_NOT_FOUND"), { name: "NS_ERROR_FILE_NOT_FOUND" });
        return e.isSymlink();
      },
      isDirectory() { return e.isDirectory(); },
      isFile() { return e.isFile(); },
      isReadable() { return e.isReadable(); },
      get fileSize() { return e.fileSize; },
      get directoryEntries() { return e.directoryEntries; },
    });
    return wrap(entry);
  };
  const { call } = makeRpc(server);
  const res = await call("parse_resources", { action: "locate", itemKeys: ["MISSDIR1"] });
  assert.equal(res.ok, true);
  assert.equal(res.data.targets[0].state, "missing_body");
  assert.equal(loaded, true);
});
