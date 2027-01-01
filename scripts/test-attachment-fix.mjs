// Regression tests for real Zotero runtime shapes in write_item.attachmentOps:
// callable globalThis.Zotero and callable native namespaces (function objects),
// plus lazily loaded item instances returned by native item lookups
// (getAttachments()/getField() throw UnloadedDataException until loadAllData()).
// Memory-only synthetic fixture; no real files, SQLite or network access.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createAttachmentFixture,
  loadServer,
  makeRpc,
} from "./attachment-ops-fixture.mjs";

const { StreamableMCPServer } = await loadServer();
const DIR = "D:/test-data/M07fix-fixtures-test";
const PDF_A = "%PDF-1.4\nfix-pdf-a\n";
const PDF_B = "%PDF-1.7\nfix-pdf-b-different\n";
const HTML_A = "<!doctype html><html><body>fix snapshot</body></html>";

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

function rpcError(result, code) {
  assert.equal(result.channel, "rpc", JSON.stringify(result));
  assert.equal(result.code, -32603, JSON.stringify(result));
  assert.equal(result.data?.code, code, result.message);
  assert.match(
    result.message,
    new RegExp("^Error executing write_item: " + code + ": "),
  );
  return result;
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
    assert.equal(
      serialized.includes(secret),
      false,
      "leaked " + secret,
    );
  }
}

function unloadedError(error) {
  return !!error && error.name === "UnloadedDataException";
}

test("real shape P1: callable globalThis.Zotero is accepted for representative attachmentOps calls", async () => {
  const { fx, rpc } = setup({ functionZotero: true });
  assert.equal(typeof globalThis.Zotero, "function");
  assert.equal(globalThis.Zotero, fx.Zotero);
  const parent = fx.addRegular("PAR00001");
  const stored = fx.addAttachment("ATT00001", {
    parentKey: parent.key,
    stored: true,
    filename: "fix-a.pdf",
    content: PDF_A,
    title: "fix-a.pdf",
  });
  fx.addFile(DIR + "/fix-a.pdf", PDF_A);
  fx.addFile(DIR + "/page.html", HTML_A);

  const find = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: [DIR + "/fix-a.pdf"],
    }),
  );
  assert.equal(find.success, true);
  assert.equal(find.readOnly, true);
  assert.equal(find.mode, "lookup");
  assert.equal(find.summary.existingMatchCount, 1);
  assert.equal(find.candidates[0].pdfCandidate, true);
  assert.deepEqual(find.candidates[0].matchingAttachmentKeys, [stored.key]);
  assertNoLeak(find, [DIR, "fix-a.pdf"]);

  const imp = ok(
    await ops(rpc, {
      action: "importFile",
      parentKey: parent.key,
      filePath: DIR + "/fix-a.pdf",
    }),
  );
  assert.equal(imp.success, true);
  assert.equal(imp.mode, "preview");
  assert.equal(imp.wouldChange, true);
  assert.equal(imp.before.childCount, 1);
  assert.ok(imp.warnings.includes("identical_content_existing_attachment"));
  assert.match(imp.previewDigest, /^[0-9a-f]{32}$/);

  const ren = ok(
    await ops(rpc, {
      action: "rename",
      attachmentKey: stored.key,
      newName: "fix-b.pdf",
    }),
  );
  assert.equal(ren.success, true);
  assert.equal(ren.mode, "preview");
  assert.equal(ren.wouldChange, true);
  assert.equal(ren.planned.sameName, false);
  assert.equal(ren.planned.oldNameHash, fx.md5("fix-a.pdf"));
  assert.equal(ren.planned.newNameHash, fx.md5("fix-b.pdf"));
  zeroMutations(fx);
});

test("real shape P1b: callable native namespaces are accepted and missing members still fail closed", async () => {
  const { fx, rpc } = setup({ functionNamespaces: true });
  for (const ns of [
    "Items",
    "Libraries",
    "Groups",
    "Attachments",
    "File",
    "Utilities",
  ]) {
    assert.equal(typeof fx.Zotero[ns], "function", ns);
  }
  assert.equal(typeof fx.Zotero.Utilities.Internal, "function");
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", {
    parentKey: parent.key,
    stored: true,
    filename: "old.pdf",
    content: PDF_A,
    title: "old.pdf",
  });
  fx.addFile(DIR + "/source.pdf", PDF_A);
  fx.addFile(DIR + "/page.html", HTML_A);

  const find = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: [DIR + "/source.pdf"],
    }),
  );
  assert.equal(find.success, true);
  const imp = ok(
    await ops(rpc, {
      action: "importFile",
      parentKey: parent.key,
      filePath: DIR + "/source.pdf",
    }),
  );
  assert.equal(imp.success, true);
  assert.equal(imp.mode, "preview");
  const ren = ok(
    await ops(rpc, {
      action: "rename",
      attachmentKey: att.key,
      newName: "new.pdf",
    }),
  );
  assert.equal(ren.success, true);
  assert.equal(ren.mode, "preview");
  rpcError(
    await ops(rpc, {
      action: "findPdf",
      parentKey: parent.key,
      candidatePaths: [DIR + "/source.pdf"],
      libraryRef: "group/88",
    }),
    "library_not_editable",
  );

  const savedAttachmentsLink = fx.Zotero.Attachments.linkFromFile;
  const savedFileValid = fx.Zotero.File.getValidFileName;
  const savedGroupsGet = fx.Zotero.Groups.getLibraryIDFromGroupID;
  const savedItemsLookup = fx.Zotero.Items.getByLibraryAndKeyAsync;
  const savedLibrariesGet = fx.Zotero.Libraries.get;
  try {
    fx.Zotero.Attachments.linkFromFile = undefined;
    rpcError(
      await ops(rpc, {
        action: "linkFile",
        parentKey: parent.key,
        filePath: DIR + "/source.pdf",
      }),
      "native_api_unavailable",
    );
    fx.Zotero.File.getValidFileName = undefined;
    rpcError(
      await ops(rpc, {
        action: "rename",
        attachmentKey: att.key,
        newName: "new.pdf",
      }),
      "native_api_unavailable",
    );
    fx.Zotero.Groups.getLibraryIDFromGroupID = undefined;
    rpcError(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [DIR + "/source.pdf"],
        libraryRef: "group/77",
      }),
      "native_api_unavailable",
    );
    fx.Zotero.Items.getByLibraryAndKeyAsync = undefined;
    rpcError(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [DIR + "/source.pdf"],
      }),
      "native_api_unavailable",
    );
    fx.Zotero.Libraries.get = undefined;
    rpcError(
      await ops(rpc, {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: [DIR + "/source.pdf"],
      }),
      "native_api_unavailable",
    );
  } finally {
    fx.Zotero.Attachments.linkFromFile = savedAttachmentsLink;
    fx.Zotero.File.getValidFileName = savedFileValid;
    fx.Zotero.Groups.getLibraryIDFromGroupID = savedGroupsGet;
    fx.Zotero.Items.getByLibraryAndKeyAsync = savedItemsLookup;
    fx.Zotero.Libraries.get = savedLibrariesGet;
  }
  zeroMutations(fx);
});

test("real shape P2: unloaded lookup items are loaded before findPdf (empty and populated children)", async () => {
  const { fx, rpc } = setup({ unloaded: true });
  const emptyParent = fx.addRegular("PAR00001");
  const probe = await fx.Zotero.Items.getByLibraryAndKeyAsync(1, emptyParent.key);
  assert.equal(probe.id, emptyParent.id);
  assert.equal(probe.deleted, false);
  assert.equal(probe.isRegularItem(), true);
  assert.throws(() => probe.getAttachments(), unloadedError);
  await probe.loadAllData();
  assert.deepEqual(probe.getAttachments(), []);

  fx.addFile(DIR + "/fix-a.pdf", PDF_A);
  let result = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: emptyParent.key,
      candidatePaths: [DIR + "/fix-a.pdf"],
    }),
  );
  assert.equal(result.success, true);
  assert.equal(result.summary.existingMatchCount, 0);
  assert.equal(result.summary.candidateCount, 1);
  assert.equal(result.candidates[0].pdfCandidate, true);
  assert.equal(result.candidates[0].alreadyAttachedSameContent, false);
  assert.equal(result.candidates[0].alreadyAttachedSameName, false);
  zeroMutations(fx);

  const populatedParent = fx.addRegular("PAR00002");
  const existing = fx.addAttachment("ATT00001", {
    parentKey: populatedParent.key,
    stored: true,
    filename: "fix-a.pdf",
    content: PDF_A,
  });
  result = ok(
    await ops(rpc, {
      action: "findPdf",
      parentKey: populatedParent.key,
      candidatePaths: [DIR + "/fix-a.pdf"],
    }),
  );
  assert.equal(result.success, true);
  assert.equal(result.summary.existingMatchCount, 1);
  assert.equal(result.candidates[0].alreadyAttachedSameContent, true);
  assert.equal(result.candidates[0].alreadyAttachedSameName, true);
  assert.deepEqual(result.candidates[0].matchingAttachmentKeys, [existing.key]);
  zeroMutations(fx);
});

test("real shape P2: unloaded items work for importFile preview/execute and rename preview/execute", async () => {
  const { fx, rpc } = setup({ unloaded: true });
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", {
    parentKey: parent.key,
    stored: true,
    filename: "old.pdf",
    content: PDF_A,
    title: "old.pdf",
  });
  fx.addFile(DIR + "/fix-a.pdf", PDF_A);

  const importArgs = {
    action: "importFile",
    parentKey: parent.key,
    filePath: DIR + "/fix-a.pdf",
  };
  const importPreview = ok(await ops(rpc, importArgs));
  assert.equal(importPreview.success, true);
  assert.equal(importPreview.mode, "preview");
  assert.equal(importPreview.before.childCount, 1);
  assert.equal(importPreview.after.attachment.linkMode, 0);
  assert.match(importPreview.previewDigest, /^[0-9a-f]{32}$/);
  zeroMutations(fx);
  rpcError(await ops(rpc, { ...importArgs, execute: true }), "preview_required");
  rpcError(
    await ops(rpc, {
      ...importArgs,
      execute: true,
      expectedDigest: "0".repeat(32),
    }),
    "preview_stale",
  );
  zeroMutations(fx);
  const importExec = ok(
    await ops(rpc, {
      ...importArgs,
      execute: true,
      expectedDigest: importPreview.previewDigest,
    }),
  );
  assert.equal(importExec.success, true);
  assert.equal(importExec.mode, "executed");
  assert.equal(importExec.changed, true);
  assert.equal(importExec.verified, true);
  assert.equal(importExec.readback, true);
  assert.equal(importExec.attachment.linkMode, 0);
  assert.equal(importExec.attachment.size, Buffer.byteLength(PDF_A));
  assert.equal(importExec.attachment.contentMd5, fx.md5(PDF_A));
  assert.equal(fx.mutationCounts().importFromFile, 1);

  const renameArgs = {
    action: "rename",
    attachmentKey: att.key,
    newName: "new.pdf",
    updateTitle: true,
  };
  const renamePreview = ok(await ops(rpc, renameArgs));
  assert.equal(renamePreview.success, true);
  assert.equal(renamePreview.mode, "preview");
  assert.equal(renamePreview.wouldChange, true);
  assert.equal(renamePreview.titleWillUpdate, true);
  assert.equal(renamePreview.planned.oldNameHash, fx.md5("old.pdf"));
  assert.equal(renamePreview.planned.newNameHash, fx.md5("new.pdf"));
  assert.equal(renamePreview.planned.updateTitle, true);
  assert.match(renamePreview.previewDigest, /^[0-9a-f]{32}$/);
  const renameExec = ok(
    await ops(rpc, {
      ...renameArgs,
      execute: true,
      expectedDigest: renamePreview.previewDigest,
    }),
  );
  assert.equal(renameExec.success, true);
  assert.equal(renameExec.mode, "executed");
  assert.equal(renameExec.changed, true);
  assert.equal(renameExec.verified, true);
  assert.equal(renameExec.readback, true);
  assert.equal(renameExec.attachment.titleUpdated, true);
  assert.equal(renameExec.attachment.nameHash, fx.md5("new.pdf"));
  assert.equal(fx.record(att.id)._fields.title, "new.pdf");
  assert.equal(fx.record(att.id)._attachmentPath.endsWith("/new.pdf"), true);
});

test("real shape P2: unloaded items work for reparent and detach preview/execute with parent child lists", async () => {
  const { fx, rpc } = setup({ unloaded: true });
  const p1 = fx.addRegular("PAR00001", { id: 201 });
  const p2 = fx.addRegular("PAR00002", { id: 202 });
  const att = fx.addAttachment("ATT00001", {
    id: 301,
    parentKey: p1.key,
    stored: true,
    filename: "a.pdf",
    content: PDF_A,
    title: "a.pdf",
  });

  const reparentArgs = {
    action: "reparent",
    attachmentKeys: [att.key],
    parentKey: p2.key,
  };
  const reparentPreview = ok(await ops(rpc, reparentArgs));
  assert.equal(reparentPreview.success, true);
  assert.equal(reparentPreview.mode, "preview");
  assert.equal(reparentPreview.wouldChange, true);
  assert.equal(reparentPreview.affected.total, 1);
  assert.deepEqual(reparentPreview.affected.keys, [att.key]);
  assert.equal(reparentPreview.before[0].parentKey, p1.key);
  assert.equal(reparentPreview.after[0].parentKey, p2.key);
  zeroMutations(fx);
  const reparentExec = ok(
    await ops(rpc, {
      ...reparentArgs,
      execute: true,
      expectedDigest: reparentPreview.previewDigest,
    }),
  );
  assert.equal(reparentExec.success, true);
  assert.deepEqual(reparentExec.changed.keys, [att.key]);
  assert.equal(reparentExec.verified, true);
  assert.equal(reparentExec.readback, true);
  assert.equal(fx.record(att.id)._parentKey, p2.key);
  const p1Loaded = await fx.Zotero.Items.getAsync(p1.id);
  await p1Loaded.loadAllData();
  assert.deepEqual(p1Loaded.getAttachments(), []);
  const p2Loaded = await fx.Zotero.Items.getAsync(p2.id);
  await p2Loaded.loadAllData();
  assert.deepEqual(p2Loaded.getAttachments(), [att.id]);

  const detachArgs = { action: "detach", attachmentKeys: [att.key] };
  const detachPreview = ok(await ops(rpc, detachArgs));
  assert.equal(detachPreview.success, true);
  assert.equal(detachPreview.wouldChange, true);
  assert.equal(detachPreview.before[0].parentKey, p2.key);
  const detachExec = ok(
    await ops(rpc, {
      ...detachArgs,
      execute: true,
      expectedDigest: detachPreview.previewDigest,
    }),
  );
  assert.equal(detachExec.success, true);
  assert.deepEqual(detachExec.changed.keys, [att.key]);
  assert.equal(detachExec.verified, true);
  assert.equal(detachExec.readback, true);
  assert.equal(fx.record(att.id)._parentID, null);
  assert.equal(fx.record(att.id)._parentKey, null);
  const p2Again = await fx.Zotero.Items.getAsync(p2.id);
  await p2Again.loadAllData();
  assert.deepEqual(p2Again.getAttachments(), []);

  // Trashed parent detection works on an unloaded parent lookup.
  const trashedParent = fx.addRegular("PAR00003", { id: 203, deleted: true });
  const orphan = fx.addAttachment("ATT00002", {
    id: 302,
    parentID: trashedParent.id,
    stored: true,
    filename: "b.pdf",
    content: PDF_B,
    title: "b.pdf",
  });
  rpcError(
    await ops(rpc, { action: "detach", attachmentKeys: [orphan.key] }),
    "parent_in_trash",
  );
});

test("real shape P2: unloaded getAll/lookup items work for linkFile, relocate and rename previews", async () => {
  const { fx, rpc } = setup({ unloaded: true });
  const p1 = fx.addRegular("PAR00001", { id: 201 });
  const p2 = fx.addRegular("PAR00002", { id: 202 });
  const stored = fx.addAttachment("ATT00001", {
    id: 301,
    parentKey: p1.key,
    stored: true,
    filename: "old.pdf",
    content: PDF_A,
    title: "old.pdf",
  });
  const linked = fx.addAttachment("ATT00002", {
    id: 302,
    parentKey: p1.key,
    linkMode: 2,
    filename: "notes.md",
    linkPath: DIR + "/notes.md",
    content: "notes",
  });
  const linked2 = fx.addAttachment("ATT00003", {
    id: 303,
    parentKey: p1.key,
    linkMode: 2,
    filename: "other.md",
    linkPath: DIR + "/other.md",
    content: "other",
  });
  fx.addFile(DIR + "/newlink.md", "new link");
  fx.addFile(DIR + "/relocate.md", "relocated");
  fx.addFile(DIR + "/page.html", HTML_A);

  const all = await fx.Zotero.Items.getAll(1, false, false, false);
  const unloadedStored = all.find((item) => item.key === stored.key);
  assert.ok(unloadedStored);
  assert.throws(() => unloadedStored.getField("title"), unloadedError);
  assert.throws(() => unloadedStored.getAttachments(), unloadedError);
  assert.equal(await unloadedStored.getFilePathAsync(), stored._attachmentPath);

  const linkPreview = ok(
    await ops(rpc, {
      action: "linkFile",
      parentKey: p2.key,
      filePath: DIR + "/newlink.md",
    }),
  );
  assert.equal(linkPreview.success, true);
  assert.equal(linkPreview.mode, "preview");
  assert.equal(linkPreview.planned.linkMode, 2);
  assert.equal(linkPreview.before.childCount, 0);

  const relocatePreview = ok(
    await ops(rpc, {
      action: "relocate",
      attachmentKey: linked.key,
      newPath: DIR + "/relocate.md",
    }),
  );
  assert.equal(relocatePreview.success, true);
  assert.equal(relocatePreview.mode, "preview");
  assert.equal(relocatePreview.wouldChange, true);
  assert.equal(relocatePreview.planned.old.exists, true);
  assert.equal(relocatePreview.planned.new.exists, true);
  assert.equal(relocatePreview.warnings.includes("identical_content_other_attachment"), false);

  const renamePreview = ok(
    await ops(rpc, {
      action: "rename",
      attachmentKey: stored.key,
      newName: "renamed.pdf",
    }),
  );
  assert.equal(renamePreview.success, true);
  assert.equal(renamePreview.mode, "preview");
  assert.equal(renamePreview.wouldChange, true);
  assert.equal(renamePreview.planned.oldNameHash, fx.md5("old.pdf"));
  zeroMutations(fx);
  assert.ok(linked2.id > 0);
});

test("real shape P2: loadAllData missing, throwing or mutating identity fails closed instead of reporting empty", async () => {
  const { fx, rpc } = setup({ unloaded: true });
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", {
    parentKey: parent.key,
    stored: true,
    filename: "a.pdf",
    content: PDF_A,
    title: "a.pdf",
  });
  fx.addFile(DIR + "/fix-a.pdf", PDF_A);
  const findArgs = {
    action: "findPdf",
    parentKey: parent.key,
    candidatePaths: [DIR + "/fix-a.pdf"],
  };

  fx.fail.loadAllData = "missing";
  rpcError(await ops(rpc, findArgs), "native_api_unavailable");
  rpcError(
    await ops(rpc, { action: "detach", attachmentKeys: [att.key] }),
    "native_api_unavailable",
  );
  zeroMutations(fx);

  fx.fail.loadAllData = "throw";
  rpcError(await ops(rpc, findArgs), "native_api_shape_unexpected");
  rpcError(
    await ops(rpc, {
      action: "reparent",
      attachmentKeys: [att.key],
      parentKey: parent.key,
    }),
    "native_api_shape_unexpected",
  );
  zeroMutations(fx);

  fx.fail.loadAllData = "missingForAttachment";
  rpcError(await ops(rpc, findArgs), "native_api_unavailable");
  zeroMutations(fx);

  fx.fail.loadAllData = async (record) => {
    if (record.itemType === "attachment") return "throw";
  };
  rpcError(await ops(rpc, findArgs), "native_api_shape_unexpected");
  zeroMutations(fx);

  const originalParentKey = parent.key;
  fx.fail.loadAllData = async (record) => {
    if (record.itemType !== "attachment") record.key = "CHANGED1";
  };
  rpcError(await ops(rpc, findArgs), "native_api_shape_unexpected");
  zeroMutations(fx);
  fx.record(parent.id).key = originalParentKey;

  fx.fail.loadAllData = undefined;
  const recovered = ok(await ops(rpc, findArgs));
  assert.equal(recovered.success, true);
  assert.equal(recovered.summary.existingMatchCount, 1);
  zeroMutations(fx);
});

test("real shape P2: trash preview/execute and readback work with unloaded entries and stay recoverable", async () => {
  const { fx, rpc } = setup({ unloaded: true });
  const parent = fx.addRegular("PAR00001", { id: 201 });
  const att = fx.addAttachment("ATT00001", {
    id: 301,
    parentKey: parent.key,
    stored: true,
    filename: "trash.pdf",
    content: PDF_A,
    title: "trash.pdf",
  });
  const trashArgs = { action: "trash", attachmentKeys: [att.key] };
  const preview = ok(await ops(rpc, trashArgs));
  assert.equal(preview.success, true);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.recoverable, true);
  assert.equal(preview.permanent, false);
  assert.equal(preview.before.deleted, false);
  assert.equal(preview.after.deleted, true);
  zeroMutations(fx);
  const exec = ok(
    await ops(rpc, {
      ...trashArgs,
      execute: true,
      expectedDigest: preview.previewDigest,
    }),
  );
  assert.equal(exec.success, true);
  assert.equal(exec.changed, true);
  assert.equal(exec.verified, true);
  assert.equal(exec.readback, true);
  assert.equal(exec.trashed.total, 1);
  assert.deepEqual(exec.trashed.keys, [att.key]);
  assert.equal(fx.record(att.id).deleted, true);
  assert.equal(fx.mutationCounts().trashTx, 1);
  assert.equal(fx.mutationCounts().erase, 0);
  rpcError(await ops(rpc, trashArgs), "already_trashed");
  rpcError(
    await ops(rpc, { action: "trash", attachmentKeys: [parent.key] }),
    "unsupported_item_type",
  );
});

test("real shape: error codes, messages, logs and response fields remain sanitized on function/unloaded host", async () => {
  const { fx, rpc } = setup({
    functionZotero: true,
    functionNamespaces: true,
    unloaded: true,
  });
  const parent = fx.addRegular("PAR00001");
  const att = fx.addAttachment("ATT00001", {
    parentKey: parent.key,
    stored: true,
    filename: "secret-file.pdf",
    content: PDF_A,
    title: "secret-file.pdf",
  });
  const secretDir = "D:/SECRET_FIX_DIR/private";
  const secrets = [
    secretDir,
    "secret-source.pdf",
    "secret-file.pdf",
    "secret-fix.invalid",
    "SECRET_FIX_TITLE",
    "MISSING1",
    "PAR00001",
    "ATT00001",
  ];
  fx.addFile(DIR + "/source.pdf", PDF_A);
  const cases = [
    [
      {
        action: "findPdf",
        parentKey: "MISSING1",
        candidatePaths: [secretDir + "/secret-source.pdf"],
      },
      "parent_not_found",
    ],
    [
      {
        action: "findPdf",
        parentKey: parent.key,
        candidatePaths: ["relative/secret-source.pdf"],
      },
      "invalid_path",
    ],
    [
      {
        action: "importFile",
        parentKey: parent.key,
        filePath: secretDir + "/secret-source.pdf",
        title: "SECRET_FIX_TITLE",
      },
      "file_not_found",
    ],
    [
      {
        action: "rename",
        attachmentKey: att.key,
        newName: "secret:name.pdf",
      },
      "invalid_file_name",
    ],
    [
      {
        action: "linkUrl",
        parentKey: parent.key,
        url: "https://secret-fix.invalid/private",
        title: "SECRET_FIX_TITLE",
        execute: true,
      },
      "preview_required",
    ],
    [
      {
        action: "reparent",
        attachmentKeys: ["MISSING1"],
        parentKey: parent.key,
      },
      "item_not_found",
    ],
    [
      { action: "detach", attachmentKeys: [parent.key] },
      "unsupported_item_type",
    ],
    [
      { action: "trash", attachmentKeys: ["MISSING1"] },
      "item_not_found",
    ],
  ];
  for (const [args, code] of cases) {
    const r = rpcError(await ops(rpc, args), code);
    assertNoLeak({ message: r.message, data: r.data, code: r.code }, secrets);
    assertNoLeak(r.message, [secretDir, "secret-source.pdf", "secret-fix.invalid"]);
  }
  const logsText = fx.logs.join("\n");
  assertNoLeak(logsText, secrets.concat([DIR]));
  for (const line of fx.logs) {
    assert.match(line, /\[StreamableMCP\] write_item attachmentOps/);
  }
  zeroMutations(fx);
});

test("real shape: all preview responses are byte-identical to loaded object-host responses", async () => {
  const build = (options) => {
    const ctx = setup(options);
    const { fx } = ctx;
    const p1 = fx.addRegular("PAR00001", { id: 201 });
    const p2 = fx.addRegular("PAR00002", { id: 202 });
    fx.addAttachment("ATT00001", {
      id: 301,
      parentKey: p1.key,
      stored: true,
      filename: "old.pdf",
      content: PDF_A,
      title: "old.pdf",
    });
    fx.addAttachment("ATT00002", {
      id: 302,
      parentKey: p1.key,
      linkMode: 2,
      filename: "notes.md",
      linkPath: DIR + "/notes.md",
      content: "notes",
    });
    fx.addAttachment("ATT00003", {
      id: 303,
      parentKey: p1.key,
      linkMode: 3,
      url: "https://example.invalid/x",
      title: "u",
    });
    fx.addFile(DIR + "/src.pdf", PDF_A);
    fx.addFile(DIR + "/other.pdf", PDF_B);
    fx.addFile(DIR + "/notes.md", "notes");
    fx.addFile(DIR + "/relocate.md", "relocated notes");
    fx.addFile(DIR + "/newlink.md", "new link");
    fx.addFile(DIR + "/page.html", HTML_A);
    return ctx;
  };
  const argsList = [
    {
      action: "findPdf",
      parentKey: "PAR00001",
      candidatePaths: [
        DIR + "/src.pdf",
        DIR + "/other.pdf",
        DIR + "/missing.pdf",
      ],
    },
    {
      action: "importFile",
      parentKey: "PAR00002",
      filePath: DIR + "/src.pdf",
      title: "Fix title",
    },
    {
      action: "linkFile",
      parentKey: "PAR00002",
      filePath: DIR + "/newlink.md",
      title: "Link title",
    },
    {
      action: "linkUrl",
      parentKey: "PAR00002",
      url: "https://example.invalid/fix",
      title: "Fix link",
    },
    {
      action: "importSnapshot",
      parentKey: "PAR00002",
      filePath: DIR + "/page.html",
      url: "https://example.invalid/fix-page",
      title: "Fix page",
    },
    {
      action: "rename",
      attachmentKey: "ATT00001",
      newName: "renamed.pdf",
      updateTitle: true,
    },
    {
      action: "relocate",
      attachmentKey: "ATT00002",
      newPath: DIR + "/relocate.md",
    },
    {
      action: "reparent",
      attachmentKeys: ["ATT00002", "ATT00003"],
      parentKey: "PAR00002",
    },
    { action: "detach", attachmentKeys: ["ATT00002"] },
    { action: "trash", attachmentKeys: ["ATT00003"] },
  ];
  const normal = build({});
  const normalResponses = [];
  for (const args of argsList) {
    normalResponses.push(ok(await ops(normal.rpc, args)));
  }
  zeroMutations(normal.fx);
  const realShape = build({
    functionZotero: true,
    functionNamespaces: true,
    unloaded: true,
  });
  const realResponses = [];
  for (const args of argsList) {
    realResponses.push(ok(await ops(realShape.rpc, args)));
  }
  zeroMutations(realShape.fx);
  assert.equal(realResponses.length, argsList.length);
  for (let i = 0; i < argsList.length; i++) {
    assert.deepEqual(
      realResponses[i],
      normalResponses[i],
      argsList[i].action + " response differs",
    );
  }
  assert.equal(
    realResponses[0].previewDigest,
    normalResponses[0].previewDigest,
  );
});

test("callable Zotero lacking native attachment APIs still fails closed with native_api_unavailable", async () => {
  const { fx, rpc } = setup({});
  const saved = globalThis.Zotero;
  const emptyCallable = function EmptyZotero() {};
  emptyCallable.Prefs = saved.Prefs;
  try {
    globalThis.Zotero = emptyCallable;
    rpcError(
      await ops(rpc, {
        action: "findPdf",
        parentKey: "PAR00001",
        candidatePaths: [DIR + "/x.pdf"],
      }),
      "native_api_unavailable",
    );
    const partialCallable = function PartialZotero() {};
    partialCallable.Prefs = saved.Prefs;
    partialCallable.Items = function Items() {};
    rpcError(
      await ops(rpc, {
        action: "findPdf",
        parentKey: "PAR00001",
        candidatePaths: [DIR + "/x.pdf"],
      }),
      "native_api_unavailable",
    );
  } finally {
    globalThis.Zotero = saved;
  }
  zeroMutations(fx);
});
