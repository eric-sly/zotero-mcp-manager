import test from "node:test";
import assert from "node:assert/strict";
import { loadServer, makeFs, makeItem, makeRpc, setupResearchEnv } from "./research-fixture.mjs";

const server = await loadServer();
const BBT_ID = "better-bibtex@iris-advies.com";
const NATIVE_ID = "9cb70025-a888-4a29-a210-93ec52da40d4";

function baseItems() {
  const a = makeItem({ id: 1, key: "ITEM0001", kind: "regular", fields: { title: "Alpha Paper", date: "2020", DOI: "10.1/a" } });
  const b = makeItem({ id: 2, key: "ITEM0002", kind: "regular", fields: { title: "Beta Study", date: "2021", DOI: "10.1/b" } });
  const c = makeItem({ id: 3, key: "ITEM0003", kind: "regular", fields: { title: "Gamma Note", date: "2022" } });
  const note = makeItem({ id: 4, key: "NOTE0001", kind: "note", parentID: 1 });
  return { a, b, c, note, items: [a, b, c, note] };
}

function installNativeExport(z, nativeKeyByItem) {
  const bib = (items) => items.map((it) => `@article{${nativeKeyByItem[it.key]},\n\ttitle = {${it.getField("title")}},\n\tyear = {${it.getField("date")}}\n}`).join("\n\n");
  class ExportMock {
    setItems(items) { this.items = items; }
    setTranslator(translator) { this.translator = translator; }
    setDisplayOptions() {}
    async translate() { this.string = bib(this.items); }
  }
  z.Translate = { Export: ExportMock };
  z.Translators = {
    initialized: () => true,
    init: async () => {},
    get: (id) => (id === NATIVE_ID ? { translatorID: NATIVE_ID, label: "BibTeX", target: "bib" } : false),
  };
}

function bbtApi(keyMap) {
  return {
    citekey(item) { return keyMap[item.key] ?? ""; },
  };
}

test("citation_keys status reports absent, disabled, incompatible and not_ready states without guessing keys", async () => {
  const { items } = baseItems();
  const { call } = makeRpc(server);
  setupResearchEnv({ items, fs: makeFs() });
  let res = await call("citation_keys", { action: "status" });
  assert.equal(res.ok, true);
  assert.equal(res.data.betterBibTeX.status, "absent");
  assert.equal(res.data.betterBibTeX.installed, false);
  assert.equal(res.data.betterBibTeX.interfaceAvailable, false);
  assert.equal(res.data.source, "none");
  assert.equal(res.data.nativeExportPreserved, true);
  assert.equal(res.data.keyMutation, false);
  assert.equal(res.data.readOnly, true);

  setupResearchEnv({ items, fs: makeFs(), addon: { id: BBT_ID, userDisabled: true, appDisabled: false, isActive: false } });
  res = await call("citation_keys", { action: "status" });
  assert.equal(res.data.betterBibTeX.status, "disabled");
  assert.equal(res.data.betterBibTeX.installed, true);
  assert.equal(res.data.betterBibTeX.enabled, false);

  setupResearchEnv({ items, fs: makeFs(), addon: { id: BBT_ID, userDisabled: false, appDisabled: true, isActive: false } });
  res = await call("citation_keys", { action: "status" });
  assert.equal(res.data.betterBibTeX.status, "incompatible");
  assert.equal(res.data.betterBibTeX.compatible, false);

  setupResearchEnv({ items, fs: makeFs(), addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true } });
  res = await call("citation_keys", { action: "status" });
  assert.equal(res.data.betterBibTeX.status, "not_ready");
  assert.equal(res.data.betterBibTeX.reason, "plugin_object_missing");

  setupResearchEnv({ items, fs: makeFs(), addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true }, betterBibTeX: {} });
  res = await call("citation_keys", { action: "status" });
  assert.equal(res.data.betterBibTeX.status, "not_ready");
  assert.equal(res.data.betterBibTeX.reason, "interface_unavailable");
  assert.equal(res.data.betterBibTeX.interfaceAvailable, false);

  const bad = await call("citation_keys", { action: "status", libraryID: 1 });
  assert.equal(bad.rpc.data.code, "invalid_request");
});

test("citation_keys reads keys through a verified local interface, labels the source and never fabricates missing keys", async () => {
  const { items } = baseItems();
  const env = setupResearchEnv({
    items,
    fs: makeFs(),
    addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true },
    betterBibTeX: bbtApi({ ITEM0001: "alpha2020", ITEM0002: "alpha2020", ITEM0003: "" }),
    libraries: [{ libraryID: 1, name: "User Library" }],
  });
  installNativeExport(env.Zotero, { ITEM0001: "nativeA", ITEM0002: "nativeB", ITEM0003: "nativeC" });
  const { call } = makeRpc(server);
  const res = await call("citation_keys", { action: "read", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003", "ITEM0001", "NOPE0001"] });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  const d = res.data;
  assert.equal(d.readOnly, true);
  assert.equal(d.executed, false);
  assert.equal(d.keyMutation, false);
  assert.equal(d.source, "better_bibtex");
  assert.equal(d.betterBibTeX.status, "available");
  assert.equal(d.interfaceKind, "citekey_function");
  assert.equal(d.requestedCount, 4);
  const byKey = Object.fromEntries(d.keys.map((k) => [k.itemKey, k]));
  assert.equal(byKey.ITEM0001.key, "alpha2020");
  assert.equal(byKey.ITEM0001.source, "better_bibtex");
  assert.equal(byKey.ITEM0003.status, "missing_key");
  assert.equal(byKey.ITEM0003.key, null);
  assert.equal(byKey.ITEM0003.reason, "interface_returned_no_key");
  assert.equal(byKey.NOPE0001.status, "unavailable");
  assert.deepEqual(d.duplicateKeys, [{ key: "alpha2020", itemKeys: ["ITEM0001", "ITEM0002"] }]);
  assert.equal(d.missingKeyCount, 2);
  assert.equal(d.keyCount, 2);
  assert.equal(env.stats.getAllCalls, 1);
});

test("citation_keys compares Better BibTeX keys with the native BibTeX export and reports mismatches", async () => {
  const { items } = baseItems();
  const env = setupResearchEnv({
    items,
    fs: makeFs(),
    addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true },
    betterBibTeX: bbtApi({ ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022" }),
    libraries: [{ libraryID: 1, name: "User Library" }],
  });
  installNativeExport(env.Zotero, { ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022" });
  const { call } = makeRpc(server);
  let res = await call("citation_keys", { action: "compare", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  assert.equal(res.data.comparison.performed, true);
  assert.equal(res.data.comparison.consistent, true);
  assert.equal(res.data.comparison.compared, 3);
  assert.equal(res.data.comparison.mismatches.length, 0);
  assert.equal(res.data.nativeExport.available, true);
  assert.equal(res.data.nativeExport.translatorId, NATIVE_ID);
  assert.equal(res.data.nativeExport.entryCount, 3);
  // Key mismatch: native export key differs from BBT key.
  installNativeExport(env.Zotero, { ITEM0001: "alpha2020-diff", ITEM0002: "beta2021", ITEM0003: "gamma2022" });
  res = await call("citation_keys", { action: "compare", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  assert.equal(res.data.comparison.consistent, false);
  assert.equal(res.data.comparison.mismatches.length, 1);
  assert.equal(res.data.comparison.mismatches[0].itemKey, "ITEM0001");
  assert.equal(res.data.comparison.mismatches[0].reason, "key_differs");
  // BBT key missing for one item.
  env.Zotero.BetterBibTeX = bbtApi({ ITEM0001: "alpha2020-diff", ITEM0002: "", ITEM0003: "gamma2022" });
  res = await call("citation_keys", { action: "compare", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  assert.equal(res.data.comparison.consistent, false);
  assert.ok(res.data.comparison.mismatches.some((m) => m.itemKey === "ITEM0002" && m.reason === "better_bibtex_key_missing"));
});

test("citation_keys detects cross-library duplicate keys with the verified interface", async () => {
  const { items } = baseItems();
  const other = makeItem({ id: 91, key: "OTHER001", libraryID: 2, kind: "regular", fields: { title: "Other Library Paper", date: "2020" } });
  const env = setupResearchEnv({
    items: [...items, other],
    fs: makeFs(),
    addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true },
    betterBibTeX: bbtApi({ ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022", OTHER001: "alpha2020" }),
    libraries: [{ libraryID: 1, name: "User Library" }, { libraryID: 2, name: "Group Library" }],
  });
  installNativeExport(env.Zotero, { ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022" });
  const { call } = makeRpc(server);
  const res = await call("citation_keys", { action: "compare", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002", "ITEM0003"] });
  assert.equal(res.ok, true);
  assert.equal(res.data.crossLibraryChecked, true);
  assert.equal(res.data.crossLibraryDuplicates.length, 1);
  assert.equal(res.data.crossLibraryDuplicates[0].key, "alpha2020");
  assert.deepEqual(res.data.crossLibraryDuplicates[0].libraryIDs, [1, 2]);
  assert.deepEqual(res.data.crossLibraryDuplicates[0].itemKeys, ["ITEM0001", "OTHER001"]);
});

test("citation_keys falls back to Zotero native export when Better BibTeX is unavailable", async () => {
  const { items } = baseItems();
  const env = setupResearchEnv({ items, fs: makeFs(), libraries: [{ libraryID: 1, name: "User Library" }] });
  installNativeExport(env.Zotero, { ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022" });
  const { call } = makeRpc(server);
  const res = await call("citation_keys", { action: "compare", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  assert.equal(res.ok, true, JSON.stringify(res.rpc));
  const d = res.data;
  assert.equal(d.betterBibTeX.status, "absent");
  assert.equal(d.source, "native_export");
  assert.equal(d.fallback, true);
  assert.equal(d.fallbackReason, "plugin_not_installed");
  assert.equal(d.nativeExportPreserved, true);
  assert.equal(d.keyMutation, false);
  assert.equal(d.keys.length, 2);
  assert.equal(d.keys.every((k) => k.source === "native_export" && k.status === "ok"), true);
  assert.equal(d.comparison.performed, false);
  assert.equal(d.nativeExport.available, true);
  assert.equal(d.crossLibraryChecked, false);
  assert.equal(d.crossLibraryReason, "requires_better_bibtex_interface");
  // Disabled plugin also falls back to native export.
  setupResearchEnv({ items, fs: makeFs(), addon: { id: BBT_ID, userDisabled: true, isActive: false }, libraries: [{ libraryID: 1, name: "User Library" }] });
  installNativeExport(globalThis.Zotero, { ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022" });
  const disabled = await call("citation_keys", { action: "read", libraryID: 1, itemKeys: ["ITEM0001"] });
  assert.equal(disabled.data.source, "native_export");
  assert.equal(disabled.data.fallback, true);
  assert.equal(disabled.data.fallbackReason, "plugin_disabled");
  assert.equal(disabled.data.keys[0].key, "alpha2020");
  assert.equal(disabled.data.keys[0].source, "native_export");
});

test("citation_keys treats a verified interface returning no keys as not_ready and falls back; invalid inputs are rejected", async () => {
  const { items } = baseItems();
  const env = setupResearchEnv({
    items,
    fs: makeFs(),
    addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true },
    betterBibTeX: bbtApi({}),
    libraries: [{ libraryID: 1, name: "User Library" }],
  });
  installNativeExport(env.Zotero, { ITEM0001: "alpha2020", ITEM0002: "beta2021", ITEM0003: "gamma2022" });
  const { call } = makeRpc(server);
  const res = await call("citation_keys", { action: "read", libraryID: 1, itemKeys: ["ITEM0001", "ITEM0002"] });
  assert.equal(res.ok, true);
  assert.equal(res.data.source, "native_export");
  assert.equal(res.data.fallback, true);
  assert.equal(res.data.fallbackReason, "interface_returned_no_keys");
  assert.equal(res.data.betterBibTeX.status, "not_ready");
  for (const args of [
    { action: "bogus" }, { action: "read", libraryID: 1, itemKeys: [] },
    { action: "read", libraryID: 1, itemKeys: ["bad"] }, { action: "read", libraryID: 1, itemKeys: ["ITEM0001"], execute: true },
    { action: "read", libraryID: 1, itemKeys: ["ITEM0001"], checkCrossLibrary: "yes" },
  ]) {
    const bad = await call("citation_keys", args);
    assert.equal(bad.ok, false, JSON.stringify(args));
    assert.equal(bad.rpc.data.code, "invalid_request");
  }
  const conflict = await call("citation_keys", { action: "read", libraryID: 1, libraryRef: "group/9", itemKeys: ["ITEM0001"] });
  assert.equal(conflict.rpc.data.code, "conflicting_library");
  const unknown = await call("citation_keys", { action: "read", libraryID: 99, itemKeys: ["ITEM0001"] });
  assert.equal(unknown.rpc.data.code, "unknown_library");
});

test("citation_keys compare disambiguates same-title items by author and year even when native export order differs", async () => {
  const p0 = makeItem({ id: 1, key: "SAMETIT1", kind: "regular", fields: { title: "Same Title Paper", date: "2024" }, creators: [{ lastName: "Zhang", firstName: "San" }] });
  const p1 = makeItem({ id: 2, key: "SAMETIT2", kind: "regular", fields: { title: "Same Title Paper", date: "2023" }, creators: [{ lastName: "Smith", firstName: "Ada" }] });
  const env = setupResearchEnv({
    items: [p0, p1],
    fs: makeFs(),
    addon: { id: BBT_ID, userDisabled: false, appDisabled: false, isActive: true },
    betterBibTeX: bbtApi({ SAMETIT1: "zhang2024", SAMETIT2: "smith2023" }),
    libraries: [{ libraryID: 1, name: "User Library" }],
  });
  // Native BibTeX translator outputs entries in reverse order (Smith 2023 before Zhang 2024).
  class ReversedExportMock {
    setItems() {}
    setTranslator() {}
    setDisplayOptions() {}
    async translate() {
      this.string = [
        "@article{smith2023,\n\ttitle = {Same Title Paper},\n\tauthor = {Smith, Ada},\n\tyear = {2023}\n}",
        "@article{zhang2024,\n\ttitle = {Same Title Paper},\n\tauthor = {Zhang, San},\n\tyear = {2024}\n}",
      ].join("\n\n");
    }
  }
  env.Zotero.Translate = { Export: ReversedExportMock };
  env.Zotero.Translators = {
    initialized: () => true,
    init: async () => {},
    get: (id) => (id === NATIVE_ID ? { translatorID: NATIVE_ID, label: "BibTeX", target: "bib" } : false),
  };
  const { call } = makeRpc(server);
  const res = await call("citation_keys", { action: "compare", libraryID: 1, itemKeys: ["SAMETIT1", "SAMETIT2"] });
  assert.equal(res.ok, true);
  assert.equal(res.data.comparison.consistent, true, JSON.stringify(res.data.comparison));
  assert.equal(res.data.comparison.mismatches.length, 0);
});
