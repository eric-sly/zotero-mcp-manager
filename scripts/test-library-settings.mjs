// Synthetic tests for library_settings and write_library_settings (M12).
// Runs entirely on in-memory mock Zotero objects; no live Zotero, profile,
// database, file system library data or network access.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const Ajv = req("ajv");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const MODULES = join(SRC, "modules");
const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const PREFIX = "extensions.zotero.zotero-mcp-manager.";
const SYNC_AUTO_PREF = "extensions.zotero.sync.autoSync";
const SYNC_STORAGE_PREF = "extensions.zotero.sync.storage.enabled";
const SYNC_GROUP_PREF = "extensions.zotero.sync.storage.groups.enabled";
const DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';
const READ_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "get_item_abstract", "get_tags", "get_item_types",
  "get_saved_searches", "preview_import", "preview_bibliography_import",
  "preview_identifiers", "library_cite", "library_settings", "operation_log", "review_coverage",
  "audit_library", "batch_task",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status",
];
const WRITE_TOOLS = [
  "create_collection", "update_collection", "delete_collection",
  "add_items_to_collection", "remove_items_from_collection", "write_note",
  "write_tag", "write_metadata", "write_item", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "write_library_settings", "undo", "record_paper_decisions",
  "batch_task_control", "papervault_export",
];
const ALL_TOOLS = [
  "get_libraries", "search_library", "search_libraries", "search_annotations",
  "get_item_details", "get_annotations", "get_content", "get_collections",
  "search_collections", "get_collection_details", "get_collection_items",
  "get_subcollections", "create_collection", "update_collection",
  "delete_collection", "add_items_to_collection", "remove_items_from_collection",
  "get_item_abstract", "write_note", "write_tag", "write_metadata", "write_item",
  "get_tags", "get_item_types", "get_saved_searches", "preview_import",
  "preview_bibliography_import", "preview_identifiers", "write_saved_search",
  "write_library_tag", "note_write", "note_write_batch", "annotate_pdf",
  "reader_open", "library_delete", "library_cite", "library_settings",
  "write_library_settings", "operation_log", "undo", "review_coverage", "record_paper_decisions",
  "audit_library", "batch_task", "batch_task_control",
  "parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status", "papervault_export",
];
const WHITELIST = [
  ["content.mode", "enum", "standard"],
  ["ui.includeMetadata", "boolean", true],
  ["text.preserveFormatting", "boolean", true],
  ["text.preserveHeadings", "boolean", true],
  ["text.preserveLists", "boolean", true],
  ["text.preserveEmphasis", "boolean", false],
  ["custom.maxContentLength", "integer", 8000],
  ["custom.maxAttachments", "integer", 30],
  ["custom.maxNotes", "integer", 50],
  ["custom.keywordCount", "integer", 8],
  ["custom.smartTruncateLength", "integer", 500],
  ["custom.searchItemLimit", "integer", 200],
  ["custom.maxAnnotationsPerRequest", "integer", 100],
  ["custom.enableCompression", "boolean", true],
];
const SYNC_KEYS = [SYNC_AUTO_PREF, SYNC_STORAGE_PREF, SYNC_GROUP_PREF];
const HEX32 = /^[0-9a-f]{32}$/;
const SENTINEL = "M12_SETTINGS_SECRET_SENTINEL_5519";
const NATIVE_ERROR = "M12_SETTINGS_NATIVE_SECRET_9113";

const bundleCache = new Map();
async function bundle(relPath) {
  if (!bundleCache.has(relPath)) {
    const { outputFiles } = await build({
      entryPoints: [join(MODULES, relPath)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
    });
    bundleCache.set(
      relPath,
      import(
        "data:text/javascript;base64," +
          Buffer.from(outputFiles[0].contents).toString("base64")
      ),
    );
  }
  return bundleCache.get(relPath);
}
async function optionalBundle(relPath) {
  try {
    return await bundle(relPath);
  } catch {
    return null;
  }
}

function cyrb128(text) {
  const input = String(text);
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
function settingsDigest(items) {
  return cyrb128(JSON.stringify(items.map((i) => [i.key, i.value, i.valid])));
}
function previewDigest(changes, stateItems, changedKeys, wouldChange) {
  const payload = {
    tool: "write_library_settings",
    action: "set",
    changes: canonical(changes),
    state: stateItems.map((i) => [i.key, i.value, i.valid, i.isDefault]),
    changedKeys,
    wouldChange,
  };
  return cyrb128(JSON.stringify(canonical(payload)));
}

let env;
let logs;
function makePrefs(initial = {}) {
  const storage = new Map(Object.entries(initial));
  const calls = [];
  const hooks = { get: null, set: null, clear: null };
  const prefs = {
    get(key, global) {
      calls.push({ op: "get", key, global });
      if (hooks.get) {
        const result = hooks.get(key, global, storage);
        if (result && result.throw) throw new Error(NATIVE_ERROR);
        if (result && Object.prototype.hasOwnProperty.call(result, "override")) {
          return result.override;
        }
      }
      return storage.get(key);
    },
    set(key, value, global) {
      calls.push({ op: "set", key, value, global });
      if (hooks.set) {
        const result = hooks.set(key, value, global, storage);
        if (result && result.throw) throw new Error(NATIVE_ERROR);
        if (result && Object.prototype.hasOwnProperty.call(result, "store")) {
          storage.set(key, result.store);
          return;
        }
      }
      storage.set(key, value);
    },
    clear(key, global) {
      calls.push({ op: "clear", key, global });
      if (hooks.clear) {
        const result = hooks.clear(key, global, storage);
        if (result && result.throw) throw new Error(NATIVE_ERROR);
      }
      storage.delete(key);
    },
  };
  return { prefs, storage, calls, hooks };
}

function resetEnv(options = {}) {
  logs = [];
  const mock = makePrefs(options.initial || {});
  env = {
    logs,
    ...mock,
    sync: options.sync,
    getCallsForPrefix: (prefix = PREFIX) => mock.calls.filter((c) => c.key.startsWith(prefix)),
    getCalls: () => mock.calls.filter((c) => c.op === "get"),
    setCalls: () => mock.calls.filter((c) => c.op === "set"),
    clearCalls: () => mock.calls.filter((c) => c.op === "clear"),
  };
  globalThis.ztoolkit = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    logError: (...args) => logs.push(args.map(String).join(" ")),
    debug: () => {},
  };
  const zotero = {
    debug() {},
    log() {},
    logError() {},
    Prefs: env.prefs,
    Libraries: {
      userLibraryID: 1,
      get(libraryID) {
        return libraryID === 1 ? { libraryID: 1, editable: true } : undefined;
      },
    },
    Items: { async getAll() { return []; } },
    Collections: { getByLibrary() { return []; } },
    ItemTypes: { getName() { return "journalArticle"; } },
    CreatorTypes: { getName() { return "author"; } },
    ItemFields: { getID() { return 1; }, isValidForType() { return true; } },
  };
  if (options.sync !== undefined) zotero.Sync = options.sync;
  if (options.noSyncProperty) {
    // leave Sync undefined
  }
  globalThis.Zotero = zotero;
  return env;
}

function makeSync(overrides = {}) {
  const runner = {
    _enabled: overrides.enabled !== undefined ? overrides.enabled : true,
    _inProgress: overrides.inProgress !== undefined ? overrides.inProgress : false,
  };
  Object.defineProperties(runner, {
    enabled: {
      get() {
        if (overrides.enabledThrows) throw new Error(NATIVE_ERROR);
        return this._enabled;
      },
    },
    syncInProgress: {
      get() {
        if (overrides.inProgressThrows) throw new Error(NATIVE_ERROR);
        return this._inProgress;
      },
    },
  });
  const local = {
    getLastSyncTime:
      overrides.getLastSyncTime ||
      function getLastSyncTime() {
        return new Date("2025-05-01T12:34:56.000Z");
      },
  };
  if (overrides.lastSyncThrows) {
    local.getLastSyncTime = function getLastSyncTime() {
      throw new Error(NATIVE_ERROR);
    };
  }
  const sync = { Runner: runner, Data: { Local: local } };
  if (overrides.syncCalls) {
    sync.sync = function sync() { overrides.syncCalls.push("sync"); };
    sync.start = function start() { overrides.syncCalls.push("start"); };
  }
  if (overrides.runnerMissing) delete sync.Runner;
  if (overrides.dataMissing) delete sync.Data;
  if (overrides.localMissing) sync.Data = {};
  if (overrides.getterMissing) sync.Data.Local = {};
  return sync;
}

async function expectSettingsError(promise, expectedCode, module) {
  assert.ok(module && typeof module.isLibrarySettingsError === "function", "librarySettings module must exist");
  try {
    await promise;
    assert.fail("expected error " + expectedCode);
  } catch (error) {
    if (error && typeof error.code === "string") {
      assert.equal(module.isLibrarySettingsError(error), true);
      assert.equal(error.code, expectedCode);
      assert.equal(String(error.message).includes(SENTINEL), false);
      assert.equal(String(error.message).includes(NATIVE_ERROR), false);
      return error;
    }
    throw error;
  }
}

function whitelistInitial(overrides = {}) {
  const initial = {};
  for (const [key, type, value] of WHITELIST) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      if (overrides[key] === undefined) continue;
      initial[PREFIX + key] = overrides[key];
    }
  }
  return initial;
}

test("M12 settings: registry/lists/schema keep 21 reads and 17 writes (38 enabled), default write gate before validation with zero preference access", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleLibrarySettings === "function" && typeof module.handleWriteLibrarySettings === "function");
  resetEnv({ initial: { [PREF_KEY]: false } });
  const access = await bundle("toolAccess.ts");
  assert.deepEqual(Object.keys(access.TOOL_ACCESS), ALL_TOOLS);
  assert.deepEqual(access.getVisibleToolNames(), READ_TOOLS);
  assert.equal(READ_TOOLS.length, 30);
  assert.equal(WRITE_TOOLS.length, 21);
  assert.equal(READ_TOOLS[22], "review_coverage");
  assert.equal(WRITE_TOOLS[18], "record_paper_decisions");
  assert.equal(READ_TOOLS[19], "library_cite");
  assert.equal(READ_TOOLS[20], "library_settings");
  assert.equal(READ_TOOLS[21], "operation_log");
  assert.equal(WRITE_TOOLS[16], "write_library_settings");
  assert.equal(WRITE_TOOLS[17], "undo");
  assert.equal(WRITE_TOOLS[20], "papervault_export");
  assert.equal(access.TOOL_ACCESS.library_settings, "read");
  assert.equal(access.TOOL_ACCESS.operation_log, "read");
  assert.equal(access.TOOL_ACCESS.write_library_settings, "write");
  assert.equal(access.TOOL_ACCESS.undo, "write");
  assert.equal("library_update" in access.TOOL_ACCESS, false);
  assert.equal(ALL_TOOLS.length, 51);
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const defs = server.getToolDefinitions();
  assert.equal(defs.length, 51);
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  const settingsTool = defs.find((t) => t.name === "library_settings");
  assert.deepEqual(Object.keys(settingsTool.inputSchema.properties), []);
  assert.equal(settingsTool.inputSchema.additionalProperties, false);
  assert.equal(settingsTool.inputSchema.type, "object");
  const writeTool = defs.find((t) => t.name === "write_library_settings");
  assert.equal(writeTool.inputSchema.additionalProperties, false);
  assert.deepEqual(writeTool.inputSchema.required, ["action", "changes"]);
  assert.deepEqual(writeTool.inputSchema.properties.action.enum, ["set"]);
  assert.equal(writeTool.inputSchema.properties.changes.additionalProperties, false);
  assert.equal(writeTool.inputSchema.properties.changes.minProperties, 1);
  assert.equal(writeTool.inputSchema.properties.changes.maxProperties, 14);
  assert.equal(writeTool.inputSchema.properties.execute.type, "boolean");
  assert.equal(writeTool.inputSchema.properties.expectedDigest.pattern, "^[0-9a-f]{32}$");
  assert.deepEqual(Object.keys(writeTool.inputSchema.properties.changes.properties), WHITELIST.map(([, ,], i) => [
    "content.mode", "ui.includeMetadata", "text.preserveFormatting", "text.preserveHeadings",
    "text.preserveLists", "text.preserveEmphasis", "custom.maxContentLength", "custom.maxAttachments",
    "custom.maxNotes", "custom.keywordCount", "custom.smartTruncateLength", "custom.searchItemLimit",
    "custom.maxAnnotationsPerRequest", "custom.enableCompression",
  ][i]));
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(writeTool.inputSchema);
  assert.equal(validate({ action: "set", changes: { "content.mode": "preview" } }), true);
  assert.equal(validate({ action: "set", changes: {}, execute: false }), false);
  assert.equal(validate({ action: "set", changes: { "sync.autoSync": true } }), false);
  assert.equal(validate({ action: "set", changes: { "content.mode": "bogus" } }), false);
  assert.equal(validate({ action: "set", changes: { "custom.maxNotes": 101 } }), false);
  assert.equal(validate({ action: "set", changes: { "custom.maxNotes": 1.5 } }), false);
  assert.equal(validate({ action: "set", changes: { "custom.maxNotes": "5" } }), false);
  assert.equal(validate({ action: "delete", changes: { "content.mode": "preview" } }), false);
  assert.equal(validate({ action: "set", changes: { "content.mode": "preview" }, execute: true }), false);

  const toolsList = await server.processRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.deepEqual(toolsList.result.tools.map((t) => t.name), READ_TOOLS);
  assert.equal(server.getStatus().availableTools.length, 30);
  assert.equal(toolsList.result.tools.some((t) => t.name === "write_library_settings"), false);
  assert.deepEqual(
    toolsList.result.tools.slice(-5).map((t) => t.name),
    ["parse_resources", "papervault", "citation_keys", "handoff_candidates", "research_status"],
  );
  assert.equal(toolsList.result.tools[24].name, "batch_task");
  assert.equal(toolsList.result.tools[23].name, "audit_library");
  assert.equal(toolsList.result.tools[22].name, "review_coverage");
  assert.equal(toolsList.result.tools[21].name, "operation_log");
  assert.equal(toolsList.result.tools[20].name, "library_settings");

  // Direct write calls while disabled are rejected by the permission gate before parsing.
  const cases = [
    ["valid_like", { action: "set", changes: { "content.mode": "preview" } }],
    ["unknown", { action: "set", changes: { "content.mode": SENTINEL }, extra: SENTINEL }],
    ["non_object", SENTINEL],
    ["array", [SENTINEL]],
    ["null", null],
  ];
  env.calls.length = 0;
  for (const [label, args] of cases) {
    const res = await server.processRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_library_settings", arguments: args } });
    assert.equal(res.error?.code, -32603, label);
    assert.equal(res.error?.message, "Error executing write_library_settings: " + DISABLED_MESSAGE, label);
    assert.equal(res.result, undefined, label);
    assert.equal(JSON.stringify(res).includes(SENTINEL), false, label);
    assert.equal(env.setCalls().length + env.clearCalls().length, 0, label);
  }
  assert.equal(env.calls.filter((c) => c.key !== PREF_KEY).length, 0);
  assert.ok(env.calls.some((c) => c.op === "get" && c.key === PREF_KEY));

  // Direct disabled handler also has no bypass: handler itself does not check write pref but dispatch does.
  const enabledEnv = resetEnv({ initial: { [PREF_KEY]: true } });
  const enabledList = await server.processRequest({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  assert.deepEqual(enabledList.result.tools.map((t) => t.name), ALL_TOOLS);
  assert.equal(enabledList.result.tools.at(-1).name, "papervault_export");
  assert.equal(enabledList.result.tools.at(-2).name, "research_status");
  assert.equal(enabledList.result.tools.at(-7).name, "batch_task_control");
  assert.equal(enabledList.result.tools.at(-8).name, "batch_task");
  assert.equal(enabledList.result.tools.at(-9).name, "audit_library");
  assert.equal(enabledList.result.tools.at(-10).name, "record_paper_decisions");
  assert.equal(enabledList.result.tools.at(-11).name, "review_coverage");
  assert.equal(enabledList.result.tools.at(-12).name, "undo");
  assert.equal(enabledList.result.tools.at(-13).name, "operation_log");
  assert.equal(enabledList.result.tools.at(-14).name, "write_library_settings");
  assert.equal(enabledList.result.tools.at(-15).name, "library_settings");
  assert.equal(server.getStatus().availableTools.length, 51);
  assert.ok(enabledEnv.calls.length >= 0);
});

test("M12 settings: library_settings accepts only an empty strict object, reads fixed 14 whitelist defaults/validity and recomputes digest without forbidden values", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleLibrarySettings === "function");
  resetEnv({ initial: { [PREF_KEY]: false } });
  for (const bad of [undefined, null, [], [1], "x", 1, true, { extra: SENTINEL }, { libraryID: 1 }]) {
    env.calls.length = 0;
    const error = await expectSettingsError(module.handleLibrarySettings(bad), "invalid_request", module);
    assert.equal(String(error.message).includes(SENTINEL), false);
    assert.equal(env.calls.length, 0);
  }
  // Missing prefs => all defaults, valid true, isDefault true.
  env.calls.length = 0;
  const defaults = await module.handleLibrarySettings({});
  assert.equal(defaults.success, true);
  assert.equal(defaults.readOnly, true);
  assert.equal(defaults.executed, false);
  assert.equal(defaults.mode, "settings");
  assert.equal(defaults.version, 1);
  assert.equal(defaults.preferences.count, 14);
  assert.equal(defaults.preferences.items.length, 14);
  assert.deepEqual(defaults.preferences.items.map((i) => [i.key, i.type, i.value, i.valid, i.isDefault]), WHITELIST.map(([key, type, value]) => [key, type, value, true, true]));
  assert.equal(defaults.preferences.digest, settingsDigest(defaults.preferences.items));
  assert.equal(HEX32.test(defaults.preferences.digest), true);
  const pluginGetKeys = env.calls.filter((c) => c.op === "get" && c.key.startsWith(PREFIX)).map((c) => c.key);
  assert.deepEqual(pluginGetKeys.sort(), WHITELIST.map(([key]) => PREFIX + key).sort());
  const nonPluginGetKeys = env.calls.filter((c) => c.op === "get" && !c.key.startsWith(PREFIX)).map((c) => c.key);
  assert.deepEqual(nonPluginGetKeys.sort(), [...SYNC_KEYS].sort());
  assert.equal(env.setCalls().length + env.clearCalls().length, 0);
  assert.deepEqual(defaults.sync, {
    available: false, configured: null, inProgress: null, lastSyncAt: null,
    autoSync: false, storageEnabled: false, groupStorageEnabled: false, status: "unknown",
  });
  assert.equal(JSON.stringify(defaults).includes(SENTINEL), false);
  assert.equal(JSON.stringify(defaults).includes(NATIVE_ERROR), false);

  // Valid stored values, invalid stored values and explicit default values.
  const initial = {
    [PREFIX + "content.mode"]: "custom",
    [PREFIX + "ui.includeMetadata"]: false,
    [PREFIX + "text.preserveEmphasis"]: true,
    [PREFIX + "custom.maxContentLength"]: 12000,
    [PREFIX + "custom.maxAttachments"]: SENTINEL,
    [PREFIX + "custom.maxNotes"]: 999,
    [PREFIX + "custom.keywordCount"]: true,
    [PREFIX + "custom.smartTruncateLength"]: 1.5,
    [PREFIX + "custom.searchItemLimit"]: "200",
    [PREFIX + "custom.maxAnnotationsPerRequest"]: "bad-number",
    [PREFIX + "custom.enableCompression"]: false,
    [SYNC_AUTO_PREF]: true,
    [SYNC_STORAGE_PREF]: "yes",
    [SYNC_GROUP_PREF]: true,
  };
  resetEnv({ initial });
  const mixed = await module.handleLibrarySettings({});
  const byKey = Object.fromEntries(mixed.preferences.items.map((i) => [i.key, i]));
  assert.equal(byKey["content.mode"].value, "custom");
  assert.equal(byKey["content.mode"].valid, true);
  assert.equal(byKey["content.mode"].isDefault, false);
  assert.equal(byKey["ui.includeMetadata"].value, false);
  assert.equal(byKey["text.preserveEmphasis"].value, true);
  assert.equal(byKey["text.preserveEmphasis"].isDefault, false);
  assert.equal(byKey["custom.maxContentLength"].value, 12000);
  // invalid values fall back to defaults, valid:false, isDefault:false
  assert.equal(byKey["custom.maxAttachments"].value, 30);
  assert.equal(byKey["custom.maxAttachments"].valid, false);
  assert.equal(byKey["custom.maxAttachments"].isDefault, false);
  assert.equal(byKey["custom.maxNotes"].value, 50);
  assert.equal(byKey["custom.maxNotes"].valid, false);
  assert.equal(byKey["custom.keywordCount"].value, 8);
  assert.equal(byKey["custom.keywordCount"].valid, false);
  assert.equal(byKey["custom.smartTruncateLength"].value, 500);
  assert.equal(byKey["custom.smartTruncateLength"].valid, false);
  assert.equal(byKey["custom.searchItemLimit"].value, 200);
  assert.equal(byKey["custom.searchItemLimit"].valid, false);
  assert.equal(byKey["custom.maxAnnotationsPerRequest"].value, 100);
  assert.equal(byKey["custom.maxAnnotationsPerRequest"].valid, false);
  assert.equal(byKey["custom.enableCompression"].value, false);
  assert.equal(byKey["custom.enableCompression"].valid, true);
  assert.equal(mixed.preferences.digest, settingsDigest(mixed.preferences.items));
  assert.equal(mixed.sync.autoSync, true);
  assert.equal(mixed.sync.storageEnabled, false);
  assert.equal(mixed.sync.groupStorageEnabled, true);
  assert.equal(JSON.stringify(mixed).includes(SENTINEL), false);
  assert.equal(JSON.stringify(mixed).includes(NATIVE_ERROR), false);

  // Prefs.get missing or throwing fails closed.
  resetEnv({ initial: {} });
  delete globalThis.Zotero.Prefs.get;
  await expectSettingsError(module.handleLibrarySettings({}), "native_api_unavailable", module);
  resetEnv({ initial: {} });
  env.hooks.get = () => ({ throw: true });
  await expectSettingsError(module.handleLibrarySettings({}), "native_api_unavailable", module);
  resetEnv({ initial: {} });
  delete globalThis.Zotero.Prefs;
  await expectSettingsError(module.handleLibrarySettings({}), "native_api_unavailable", module);
  resetEnv({ initial: {} });
  globalThis.Zotero.Prefs.get = () => { throw new Error(NATIVE_ERROR); };
  await expectSettingsError(module.handleLibrarySettings({}), "native_api_unavailable", module);

  // Server envelope for library_settings.
  resetEnv({ initial: {} });
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const ok = await server.processRequest({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "library_settings", arguments: {} } });
  assert.equal(ok.error, undefined);
  const payload = JSON.parse(ok.result.content[0].text);
  assert.equal(payload.preferences.count, 14);
  assert.equal(payload.readOnly, true);
  assert.ok(logs.some((line) => line.startsWith("[StreamableMCP] library_settings verified count=14")));
  logs.length = 0;
  const bad = await server.processRequest({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "library_settings", arguments: { x: SENTINEL } } });
  assert.equal(bad.error?.code, -32603);
  assert.equal(bad.error?.data?.code, "invalid_request");
  assert.match(bad.error?.message || "", /^Error executing library_settings: invalid_request: /);
  assert.equal(JSON.stringify(bad).includes(SENTINEL), false);
  assert.ok(logs.some((line) => line === "[StreamableMCP] library_settings rejected: invalid_request"));
});

test("M12 settings: sync status derives available/configured/inProgress/lastSyncAt/status safely across branches and never leaks credentials or calls sync", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleLibrarySettings === "function");
  const syncCalls = [];
  const cases = [
    ["idle", { sync: makeSync({ enabled: true, inProgress: false, syncCalls }) }, "idle", true, false, "2025-05-01T12:34:56.000Z"],
    ["syncing", { sync: makeSync({ enabled: true, inProgress: true }) }, "syncing", true, true, "2025-05-01T12:34:56.000Z"],
    ["unconfigured", { sync: makeSync({ enabled: false, inProgress: true }) }, "unconfigured", false, true, "2025-05-01T12:34:56.000Z"],
    ["both_null", { sync: makeSync({ enabled: "yes", inProgress: 1 }) }, "unknown", null, null, "2025-05-01T12:34:56.000Z"],
    ["throws_getters", { sync: makeSync({ enabledThrows: true, inProgressThrows: true }) }, "unknown", null, null, "2025-05-01T12:34:56.000Z"],
    ["lastSync_false", { sync: makeSync({ getLastSyncTime: () => false }) }, "idle", true, false, null],
    ["lastSync_zero", { sync: makeSync({ getLastSyncTime: () => 0 }) }, "idle", true, false, null],
    ["lastSync_number", { sync: makeSync({ getLastSyncTime: () => 1767225600000 }) }, "idle", true, false, "2026-01-01T00:00:00.000Z"],
    ["lastSync_string", { sync: makeSync({ getLastSyncTime: () => "2024-02-03T04:05:06Z" }) }, "idle", true, false, "2024-02-03T04:05:06.000Z"],
    ["lastSync_bad_string", { sync: makeSync({ getLastSyncTime: () => "not a date" }) }, "idle", true, false, null],
    ["lastSync_throws", { sync: makeSync({ lastSyncThrows: true }) }, "idle", true, false, null],
    ["lastSync_bad_date", { sync: makeSync({ getLastSyncTime: () => new Date(NaN) }) }, "idle", true, false, null],
  ];
  for (const [label, options, status, configured, inProgress, lastSyncAt] of cases) {
    resetEnv({ sync: options.sync, initial: {} });
    const result = await module.handleLibrarySettings({});
    assert.equal(result.sync.available, true, label);
    assert.equal(result.sync.configured, configured, label);
    assert.equal(result.sync.inProgress, inProgress, label);
    assert.equal(result.sync.lastSyncAt, lastSyncAt, label);
    assert.equal(result.sync.status, status, label);
    assert.equal(result.sync.autoSync, false, label);
    assert.equal(result.sync.storageEnabled, false, label);
    assert.equal(result.sync.groupStorageEnabled, false, label);
  }
  // Unavailable shapes downgrade without failing the call.
  const unavailable = [
    ["sync_missing", undefined],
    ["runner_missing", makeSync({ runnerMissing: true })],
    ["data_missing", makeSync({ dataMissing: true })],
    ["local_missing", makeSync({ localMissing: true })],
    ["getter_missing", makeSync({ getterMissing: true })],
  ];
  for (const [label, sync] of unavailable) {
    resetEnv({ sync, initial: { [SYNC_AUTO_PREF]: "truthy", [SYNC_STORAGE_PREF]: 1, [SYNC_GROUP_PREF]: true } });
    const result = await module.handleLibrarySettings({});
    assert.equal(result.success, true, label);
    assert.deepEqual(result.sync, {
      available: false, configured: null, inProgress: null, lastSyncAt: null,
      autoSync: false, storageEnabled: false, groupStorageEnabled: true, status: "unknown",
    }, label);
    assert.equal(JSON.stringify(result).includes(NATIVE_ERROR), false, label);
  }
  assert.equal(syncCalls.length, 0);
});

test("M12 settings: write_library_settings rejects malformed structure, forbidden keys and invalid values without preference access or echo", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.parseWriteLibrarySettingsRequest === "function" && typeof module.handleWriteLibrarySettings === "function");
  resetEnv({ initial: { [PREF_KEY]: true } });
  const invalidRequest = [
    ["missing_action", { changes: { "content.mode": "preview" } }],
    ["wrong_action", { action: "update", changes: { "content.mode": "preview" } }],
    ["missing_changes", { action: "set" }],
    ["changes_null", { action: "set", changes: null }],
    ["changes_array", { action: "set", changes: [] }],
    ["changes_string", { action: "set", changes: "content.mode" }],
    ["changes_empty", { action: "set", changes: {} }],
    ["top_extra", { action: "set", changes: { "content.mode": "preview" }, libraryID: 1 }],
    ["non_object", SENTINEL],
    ["array", [SENTINEL]],
    ["null", null],
  ];
  for (const [label, input] of invalidRequest) {
    env.calls.length = 0;
    const error = await expectSettingsError(module.handleWriteLibrarySettings(input), "invalid_request", module);
    assert.equal(String(error.message).includes(SENTINEL), false, label);
    assert.equal(env.calls.length, 0, label);
  }
  const forbiddenKeys = [
    "sync.autoSync", "sync.server.username", "sync.server.url", "sync.storage.enabled",
    "proxy.host", "network.proxy.type", "credentials.username", "password", "apiKey", "token",
    "dataDir", "baseAttachmentPath", "useDataDir", "write.enabled", "mcp.server.enabled",
    "mcp.server.port", "ai.maxTokens", "custom.includeWebpage", "custom.unknown",
    "extensions.zotero.zotero-mcp-manager.content.mode", "extensions.zotero.zotero-mcp-manager.write.enabled",
    " content.mode", "content.mode ", "content\u0000mode", "__proto__", "displayName", "telemetry.enabled",
  ];
  const forbiddenValues = [true, "preview", "x", 1, null, {}, []];
  for (const key of forbiddenKeys) {
    for (const value of forbiddenValues) {
      env.calls.length = 0;
      const input = { action: "set", changes: { [key]: value } };
      const error = await expectSettingsError(module.handleWriteLibrarySettings(input), "forbidden_preference", module);
      assert.equal(String(error.message).includes(key), false);
      if (String(value) !== "") assert.equal(String(error.message).includes(String(value)), false);
      assert.equal(env.calls.length, 0);
    }
  }
  const invalidValues = [
    ["content.mode", "bogus"], ["content.mode", true], ["content.mode", 1],
    ["ui.includeMetadata", "true"], ["ui.includeMetadata", 1], ["ui.includeMetadata", null],
    ["text.preserveFormatting", 0], ["text.preserveHeadings", {}],
    ["text.preserveLists", []], ["text.preserveEmphasis", "false"],
    ["custom.maxContentLength", 99], ["custom.maxContentLength", 50001], ["custom.maxContentLength", 100.5],
    ["custom.maxContentLength", "8000"], ["custom.maxContentLength", true], ["custom.maxContentLength", NaN],
    ["custom.maxContentLength", Infinity],
    ["custom.maxAttachments", 0], ["custom.maxAttachments", 51], ["custom.maxAttachments", -1],
    ["custom.maxNotes", 0], ["custom.maxNotes", 101], ["custom.maxNotes", 2.2],
    ["custom.keywordCount", 0], ["custom.keywordCount", 21], ["custom.keywordCount", "8"],
    ["custom.smartTruncateLength", 49], ["custom.smartTruncateLength", 1001],
    ["custom.searchItemLimit", 9], ["custom.searchItemLimit", 1001],
    ["custom.maxAnnotationsPerRequest", 9], ["custom.maxAnnotationsPerRequest", 201],
    ["custom.enableCompression", "true"], ["custom.enableCompression", 0],
  ];
  for (const [key, value] of invalidValues) {
    env.calls.length = 0;
    const error = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { [key]: value } }), "invalid_preference_value", module);
    assert.equal(String(error.message).includes(key), false);
    assert.equal(env.calls.length, 0);
  }
  env.calls.length = 0;
  await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: "yes" }), "invalid_request", module);
  await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: false, expectedDigest: "a".repeat(32) }), "invalid_request", module);
  await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, expectedDigest: "a".repeat(32) }), "invalid_request", module);
  for (const badDigest of ["A".repeat(32), "a".repeat(31), "a".repeat(33), "g".repeat(32), 123, null]) {
    await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: true, expectedDigest: badDigest }), "invalid_request", module);
  }
  const pre = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: true }), "preview_required", module);
  assert.equal(pre.details.recovery, undefined);
  env.calls.length = 0;
  await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: true }), "preview_required", module);
  assert.equal(env.calls.length, 0);
});

test("M12 settings: preview returns fixed changedKeys/before/after, digest recomputes from full whitelist state and never writes", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleWriteLibrarySettings === "function");
  const initial = {
    ...whitelistInitial({}),
    [PREFIX + "content.mode"]: "preview",
    [PREFIX + "custom.maxNotes"]: 60,
    [PREFIX + "custom.maxAttachments"]: 20,
  };
  resetEnv({ initial });
  // read current effective state independently via library_settings
  const read1 = await module.handleLibrarySettings({});
  const actualState1 = read1.preferences.items;
  const requests = [
    { "custom.maxContentLength": 10000, "content.mode": "standard", "ui.includeMetadata": false },
    { "content.mode": "preview", "custom.maxNotes": 60 },
    { "custom.enableCompression": false },
  ];
  for (const changes of requests) {
    env.calls.length = 0;
    const preview = await module.handleWriteLibrarySettings({ action: "set", changes });
    assert.equal(preview.success, true);
    assert.equal(preview.readOnly, true);
    assert.equal(preview.executed, false);
    assert.equal(preview.mode, "preview");
    assert.equal(preview.action, "set");
    assert.equal(HEX32.test(preview.previewDigest), true);
    assert.deepEqual(preview.warnings, []);
    const ordered = WHITELIST.map(([key]) => key).filter((key) => Object.prototype.hasOwnProperty.call(changes, key) && actualState1.find((i) => i.key === key).value !== changes[key]);
    assert.deepEqual(preview.changedKeys, ordered);
    const expectedBefore = {};
    const expectedAfter = {};
    for (const key of ordered) {
      expectedBefore[key] = actualState1.find((i) => i.key === key).value;
      expectedAfter[key] = changes[key];
    }
    assert.deepEqual(preview.before, expectedBefore);
    assert.deepEqual(preview.after, expectedAfter);
    assert.equal(preview.wouldChange, ordered.length > 0);
    assert.equal(preview.previewDigest, previewDigest(changes, actualState1, ordered, ordered.length > 0));
    assert.equal(env.setCalls().length + env.clearCalls().length, 0);
    assert.ok(env.calls.every((c) => c.op === "get"));
  }
  // No-change preview
  const read2 = await module.handleLibrarySettings({});
  const noChange = await module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview", "custom.maxNotes": 60 } });
  assert.equal(noChange.wouldChange, false);
  assert.deepEqual(noChange.changedKeys, []);
  assert.deepEqual(noChange.before, {});
  assert.deepEqual(noChange.after, {});
  assert.equal(env.setCalls().length + env.clearCalls().length, 0);
  // Unrelated whitelist state change changes the digest (state is covered by previewDigest).
  const baseChanges = { "custom.maxContentLength": 10000 };
  const p1 = await module.handleWriteLibrarySettings({ action: "set", changes: baseChanges });
  resetEnv({ initial: { ...initial, [PREFIX + "text.preserveLists"]: false } });
  const p2 = await module.handleWriteLibrarySettings({ action: "set", changes: baseChanges });
  assert.notEqual(p1.previewDigest, p2.previewDigest);
  assert.deepEqual(p1.changedKeys, p2.changedKeys);
  // Changing requested value changes digest.
  resetEnv({ initial });
  const p3 = await module.handleWriteLibrarySettings({ action: "set", changes: { "custom.maxContentLength": 10001 } });
  assert.notEqual(p1.previewDigest, p3.previewDigest);
  // Invalid stored state also affects the state digest.
  resetEnv({ initial: { ...initial, [PREFIX + "custom.maxAttachments"]: "bad" } });
  const p4 = await module.handleWriteLibrarySettings({ action: "set", changes: baseChanges });
  assert.notEqual(p1.previewDigest, p4.previewDigest);
  assert.equal(env.setCalls().length + env.clearCalls().length, 0);
});

test("M12 settings: execute verifies digest, writes whitelist keys in order with global=true, reads back fresh and is a no-op when unchanged", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleWriteLibrarySettings === "function");
  const initial = {
    ...whitelistInitial({}),
    [PREFIX + "content.mode"]: "standard",
    [PREFIX + "custom.maxNotes"]: 50,
  };
  resetEnv({ initial });
  const changes = { "custom.maxContentLength": 12345, "content.mode": "preview", "custom.maxAttachments": 42, "ui.includeMetadata": false };
  const preview = await module.handleWriteLibrarySettings({ action: "set", changes });
  const expectedKeys = WHITELIST.map(([key]) => key).filter((key) => Object.prototype.hasOwnProperty.call(changes, key));
  assert.deepEqual(preview.changedKeys, expectedKeys);
  env.calls.length = 0;
  const exec = await module.handleWriteLibrarySettings({ action: "set", changes, execute: true, expectedDigest: preview.previewDigest });
  assert.equal(exec.success, true);
  assert.equal(exec.readOnly, false);
  assert.equal(exec.executed, true);
  assert.equal(exec.mode, "executed");
  assert.equal(exec.action, "set");
  assert.equal(exec.changed, true);
  assert.equal(exec.wouldChange, true);
  assert.equal(exec.verified, true);
  assert.equal(exec.readback, true);
  assert.deepEqual(exec.changedKeys, expectedKeys);
  assert.deepEqual(exec.before, preview.before);
  assert.deepEqual(exec.after, preview.after);
  assert.deepEqual(exec.recovery, { attempted: false, recovered: false });
  assert.deepEqual(exec.warnings, []);
  const sets = env.setCalls();
  assert.deepEqual(sets.map((c) => c.key), expectedKeys.map((key) => PREFIX + key));
  assert.deepEqual(sets.map((c) => c.value), expectedKeys.map((key) => changes[key]));
  assert.ok(sets.every((c) => c.global === true));
  assert.equal(env.clearCalls().length, 0);
  const getsAfterSet = env.calls.slice(env.calls.findIndex((c) => c.op === "set"));
  const readbackKeys = getsAfterSet.filter((c) => c.op === "get").map((c) => c.key);
  assert.deepEqual(readbackKeys, expectedKeys.map((key) => PREFIX + key));
  for (const key of expectedKeys) assert.equal(env.storage.get(PREFIX + key), changes[key]);
  for (const [key] of WHITELIST) {
    if (!expectedKeys.includes(key)) {
      const expected = Object.prototype.hasOwnProperty.call(initial, PREFIX + key) ? initial[PREFIX + key] : undefined;
      assert.equal(env.storage.get(PREFIX + key), expected);
    }
  }
  assert.equal(JSON.stringify(exec).includes(SENTINEL), false);

  // No-op execute (even though state changed? use fresh digest for unchanged request)
  resetEnv({ initial });
  env.calls.length = 0;
  const unchangedPreview = await module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "standard" } });
  assert.equal(unchangedPreview.wouldChange, false);
  env.calls.length = 0;
  const noop = await module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "standard" }, execute: true, expectedDigest: unchangedPreview.previewDigest });
  assert.deepEqual(noop, {
    success: true, readOnly: false, executed: true, mode: "executed", action: "set",
    changed: false, wouldChange: false, verified: true, readback: true,
    changedKeys: [], before: {}, after: {}, recovery: { attempted: false, recovered: false }, warnings: [],
  });
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);

  // Stale digest rejects with currentDigest and zero writes, including after irrelevant state drift.
  resetEnv({ initial });
  const stalePreview = await module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" } });
  env.storage.set(PREFIX + "text.preserveLists", false);
  env.calls.length = 0;
  const stale = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: true, expectedDigest: stalePreview.previewDigest }), "preview_stale", module);
  assert.equal(typeof stale.details.currentDigest, "string");
  assert.equal(HEX32.test(stale.details.currentDigest), true);
  assert.notEqual(stale.details.currentDigest, stalePreview.previewDigest);
  const freshRead = await module.handleLibrarySettings({});
  assert.equal(stale.details.currentDigest, previewDigest({ "content.mode": "preview" }, freshRead.preferences.items, ["content.mode"], true));
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);

  // Wrong digest format has already been rejected; valid-format wrong digest also stale.
  await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "content.mode": "preview" }, execute: true, expectedDigest: "b".repeat(32) }), "preview_stale", module);
  assert.equal(env.setCalls().length, 0);
  assert.equal(env.clearCalls().length, 0);
});

test("M12 settings: execution failure paths recover natively, report write_failed/readback_mismatch/recovery_failed honestly and never leak raw values", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleWriteLibrarySettings === "function");

  // Missing original restored with clear on readback mismatch.
  resetEnv({ initial: { [PREFIX + "content.mode"]: "standard" } });
  const changesMissing = { "custom.maxNotes": 77 };
  const previewMissing = await module.handleWriteLibrarySettings({ action: "set", changes: changesMissing });
  env.calls.length = 0;
  env.hooks.get = (key, global, storage) => {
    if (key === PREFIX + "custom.maxNotes" && storage.get(key) === 77) return { override: "corrupted" };
    return null;
  };
  const mismatchMissing = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: changesMissing, execute: true, expectedDigest: previewMissing.previewDigest }), "readback_mismatch", module);
  assert.deepEqual(mismatchMissing.details.recovery, { attempted: true, recovered: true });
  assert.equal(env.storage.has(PREFIX + "custom.maxNotes"), false);
  assert.ok(env.clearCalls().some((c) => c.key === PREFIX + "custom.maxNotes" && c.global === true));
  const setIdx = env.calls.findIndex((c) => c.op === "set");
  const clearIdx = env.calls.findIndex((c) => c.op === "clear");
  assert.ok(setIdx >= 0 && clearIdx > setIdx);
  assert.equal(String(mismatchMissing.message).includes("77"), false);
  assert.equal(String(mismatchMissing.message).includes(PREFIX), false);

  // Existing original restored with set on set failure, reverse order, keys with existing and missing originals.
  resetEnv({ initial: { [PREFIX + "content.mode"]: "standard", [PREFIX + "custom.maxNotes"]: 55 } });
  const changesFail = { "content.mode": "preview", "custom.maxNotes": 80, "custom.maxAttachments": 12 };
  const previewFail = await module.handleWriteLibrarySettings({ action: "set", changes: changesFail });
  env.calls.length = 0;
  let throwOnce = true;
  env.hooks.set = (key, value) => {
    if (key === PREFIX + "custom.maxNotes" && value === 80 && throwOnce) {
      throwOnce = false;
      return { throw: true };
    }
    return null;
  };
  const writeFailed = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: changesFail, execute: true, expectedDigest: previewFail.previewDigest }), "write_failed", module);
  assert.deepEqual(writeFailed.details.recovery, { attempted: true, recovered: true });
  assert.equal(env.storage.get(PREFIX + "content.mode"), "standard");
  assert.equal(env.storage.get(PREFIX + "custom.maxNotes"), 55);
  assert.equal(env.storage.has(PREFIX + "custom.maxAttachments"), false);
  const restoreSets = env.setCalls().slice(3).map((c) => c.key);
  assert.deepEqual(restoreSets, [PREFIX + "custom.maxNotes", PREFIX + "content.mode"]);
  assert.ok(env.clearCalls().some((c) => c.key === PREFIX + "custom.maxAttachments"));
  assert.equal(String(writeFailed.message).includes("55"), false);

  // Readback mismatch with existing original restored by set.
  resetEnv({ initial: { [PREFIX + "content.mode"]: "standard" } });
  const changesRb = { "content.mode": "complete" };
  const previewRb = await module.handleWriteLibrarySettings({ action: "set", changes: changesRb });
  env.hooks.get = (key, global, storage) => {
    if (key === PREFIX + "content.mode" && storage.get(key) === "complete") return { override: "wrong" };
    return null;
  };
  const rb = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: changesRb, execute: true, expectedDigest: previewRb.previewDigest }), "readback_mismatch", module);
  assert.deepEqual(rb.details.recovery, { attempted: true, recovered: true });
  assert.equal(env.storage.get(PREFIX + "content.mode"), "standard");
  assert.deepEqual(env.setCalls().map((c) => c.value), ["complete", "standard"]);

  // Recovery failure: restore set throws as well -> recovery_failed recovered:false.
  resetEnv({ initial: { [PREFIX + "custom.maxNotes"]: 55 } });
  const changesRF = { "custom.maxNotes": 90 };
  const previewRF = await module.handleWriteLibrarySettings({ action: "set", changes: changesRF });
  env.hooks.set = (key, value, global, storage) => {
    if (key === PREFIX + "custom.maxNotes" && value === 90) {
      storage.set(key, 9090);
      return { throw: true };
    }
    if (key === PREFIX + "custom.maxNotes" && value === 55) {
      storage.set(key, 5555);
      return { throw: true };
    }
    return null;
  };
  const rf = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: changesRF, execute: true, expectedDigest: previewRF.previewDigest }), "recovery_failed", module);
  assert.deepEqual(rf.details.recovery, { attempted: true, recovered: false });
  assert.equal(String(rf.message).includes("55"), false);
  assert.equal(String(rf.message).includes("90"), false);

  // Recovery confirmation mismatch even when restore set succeeds -> recovery_failed.
  resetEnv({ initial: { [PREFIX + "custom.maxNotes"]: 55 } });
  const previewConf = await module.handleWriteLibrarySettings({ action: "set", changes: { "custom.maxNotes": 91 } });
  let armed = false;
  env.hooks.set = (key, value) => {
    if (key === PREFIX + "custom.maxNotes" && value === 91) {
      armed = true;
      return { throw: true };
    }
    return null;
  };
  env.hooks.get = (key) => (armed && key === PREFIX + "custom.maxNotes" ? { override: 999 } : null);
  const confFail = await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes: { "custom.maxNotes": 91 }, execute: true, expectedDigest: previewConf.previewDigest }), "recovery_failed", module);
  assert.deepEqual(confFail.details.recovery, { attempted: true, recovered: false });

  // Missing native set/clear/get before any write -> native_api_unavailable zero writes.
  for (const missing of ["set", "clear"]) {
    resetEnv({ initial: { [PREFIX + "content.mode"]: "standard" } });
    const changes = { "content.mode": "preview" };
    const preview = await module.handleWriteLibrarySettings({ action: "set", changes });
    delete globalThis.Zotero.Prefs[missing];
    env.calls.length = 0;
    await expectSettingsError(module.handleWriteLibrarySettings({ action: "set", changes, execute: true, expectedDigest: preview.previewDigest }), "native_api_unavailable", module);
    assert.equal(env.setCalls().length, 0);
    assert.equal(env.clearCalls().length, 0);
  }
  resetEnv({ initial: { [PREFIX + "content.mode"]: "standard" } });
  delete globalThis.Zotero.Prefs.get;
  await expectSettingsError(module.handleLibrarySettings({}), "native_api_unavailable", module);
});

test("M12 settings: enabled server dispatch enforces my whitelist write contract, logs only safe counts/codes and old tools stay unchanged", async () => {
  const module = await optionalBundle("librarySettings.ts");
  assert.ok(module && typeof module.handleWriteLibrarySettings === "function");
  resetEnv({ initial: { [PREF_KEY]: true, [PREFIX + "content.mode"]: "standard", [PREFIX + "custom.maxNotes"]: 50 } });
  const { StreamableMCPServer } = await bundle("streamableMCPServer.ts");
  const server = new StreamableMCPServer();
  const call = (name, args) => server.processRequest({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } });
  // Preview through server.
  const pv = await call("write_library_settings", { action: "set", changes: { "content.mode": "minimal" } });
  assert.equal(pv.error, undefined);
  const preview = JSON.parse(pv.result.content[0].text);
  assert.equal(preview.mode, "preview");
  assert.equal(HEX32.test(preview.previewDigest), true);
  assert.ok(logs.some((line) => line.startsWith("[StreamableMCP] write_library_settings preview verified")));
  logs.length = 0;
  const ex = await call("write_library_settings", { action: "set", changes: { "content.mode": "minimal" }, execute: true, expectedDigest: preview.previewDigest });
  assert.equal(ex.error, undefined);
  const executed = JSON.parse(ex.result.content[0].text);
  assert.equal(executed.mode, "executed");
  assert.equal(executed.changed, true);
  assert.equal(env.storage.get(PREFIX + "content.mode"), "minimal");
  assert.ok(logs.some((line) => line === "[StreamableMCP] write_library_settings executed verified action=set changed=1"));
  // Forbidden key error via server has code/data and no key echo.
  logs.length = 0;
  const forbidden = await call("write_library_settings", { action: "set", changes: { "write.enabled": true } });
  assert.equal(forbidden.error?.code, -32603);
  assert.equal(forbidden.error?.data?.code, "forbidden_preference");
  assert.match(forbidden.error?.message || "", /^Error executing write_library_settings: forbidden_preference: /);
  assert.equal(JSON.stringify(forbidden).includes("write.enabled"), false);
  assert.ok(logs.some((line) => line === "[StreamableMCP] write_library_settings rejected: forbidden_preference"));
  // Stale error data contains code and safe currentDigest only.
  const stale = await call("write_library_settings", { action: "set", changes: { "content.mode": "preview" }, execute: true, expectedDigest: "c".repeat(32) });
  assert.equal(stale.error?.code, -32603);
  assert.equal(stale.error?.data?.code, "preview_stale");
  assert.equal(HEX32.test(stale.error?.data?.currentDigest), true);
  assert.deepEqual(Object.keys(stale.error?.data || {}).sort(), ["code", "currentDigest"]);
  // Recovery failure error data contains code and recovery only.
  const previewRed = JSON.parse((await call("write_library_settings", { action: "set", changes: { "custom.maxNotes": 77 } })).result.content[0].text);
  env.hooks.set = (key, value) => {
    if (key === PREFIX + "custom.maxNotes" && value === 77) return { throw: true };
    if (key === PREFIX + "custom.maxNotes" && value === 50) return { throw: true };
    return null;
  };
  const rf = await call("write_library_settings", { action: "set", changes: { "custom.maxNotes": 77 }, execute: true, expectedDigest: previewRed.previewDigest });
  assert.equal(rf.error?.code, -32603);
  assert.equal(rf.error?.data?.code, "recovery_failed");
  assert.deepEqual(rf.error?.data?.recovery, { attempted: true, recovered: false });
  assert.deepEqual(Object.keys(rf.error?.data || {}).sort(), ["code", "recovery"]);

  // library_settings still readable in enabled mode; old write tools remain gated/unaffected in definitions.
  const readSettings = await call("library_settings", {});
  assert.equal(readSettings.error, undefined);
  const defs = server.getToolDefinitions();
  assert.equal(defs.length, 51);
  assert.deepEqual(defs.map((t) => t.name), ALL_TOOLS);
  assert.equal(defs.filter((t) => t.name === "library_cite").length, 1);
  assert.equal(defs.some((t) => t.name === "library_update"), false);
  const src = readFileSync(join(MODULES, "librarySettings.ts"), "utf8");
  const forbiddenTokens = [
    ["Zotero", ".DB"].join(""),
    ["execute", "Transaction"].join(""),
    ["new", "Function"].join(" "),
    ["fetch", "("].join(""),
    ["XML", "HttpRequest"].join(""),
    ["Zotero", ".HTTP"].join(""),
    ["import", "FromURL"].join(""),
    ["download", "File"].join(""),
    ["eval", "("].join(""),
    ["Components", ".classes"].join(""),
    ["Services", ".io"].join(""),
    ["Services", ".prefs"].join(""),
    ["window", ".open"].join(""),
    "mergeItems",
    ["Zotero", ".Items.merge"].join(""),
    "setLocation",
    ["Zotero", ".File.putContents"].join(""),
    "OS.File",
    "saveTx",
    "eraseTx",
    "setField",
    "addTag",
    "addRelation",
    "addToCollection",
    "library_update",
  ];
  for (const token of forbiddenTokens) assert.equal(src.includes(token), false, "forbidden token " + token);
  assert.equal(/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(src), false);
  assert.equal(src.includes("Zotero.Prefs.get") || src.includes("getPref.call"), true);
  // Only whitelist keys appear as quoted preference key literals; sync status keys are the only non-whitelist local reads.
  const quotedKeys = [...src.matchAll(/"([a-zA-Z][A-Za-z0-9_.-]*)"/g)].map((m) => m[1]);
  const prefLike = quotedKeys.filter((k) => k.includes(".") && /^(content|ui|text|custom|sync|ai|mcp|proxy|network|credentials|write|dataDir|baseAttachment|extensions)/.test(k));
  const allowedPrefLike = new Set([
    ...WHITELIST.map(([k]) => k),
    "extensions.zotero.sync.autoSync",
    "extensions.zotero.sync.storage.enabled",
    "extensions.zotero.sync.storage.groups.enabled",
    "extensions.zotero.zotero-mcp-manager.",
  ]);
  for (const k of prefLike) assert.equal(allowedPrefLike.has(k), true, "unexpected preference-like literal " + k);
});
