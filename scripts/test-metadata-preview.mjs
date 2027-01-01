// Run with node --test scripts/test-metadata-preview.mjs. Synthetic objects only.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const PREF_KEY = "extensions.zotero.zotero-mcp-manager.write.enabled";
const prefs = new Map();
globalThis.ztoolkit = { log() {}, logError() {}, debug() {} };

const TYPE_NAMES = {
  1: "journalArticle",
  2: "book",
  3: "bookSection",
  4: "thesis",
  5: "attachment",
  6: "note",
};
const TYPE_IDS = Object.fromEntries(
  Object.entries(TYPE_NAMES).map(([id, name]) => [name, Number(id)]),
);
const FIELD_NAMES = {
  1: "title",
  2: "publicationTitle",
  3: "bookTitle",
  4: "abstractNote",
  5: "DOI",
  6: "url",
  7: "publisher",
  8: "university",
  9: "date",
  10: "proceedingsTitle",
  11: "volume",
  12: "pages",
};
const FIELD_IDS = Object.fromEntries(
  Object.entries(FIELD_NAMES).map(([id, name]) => [name, Number(id)]),
);
// publicationTitle (2) is a base field: it is not listed for bookSection, which
// exposes bookTitle (3) and proceedingsTitle (10) instead.
const TYPE_FIELDS = {
  1: [1, 2, 4, 5, 6, 9, 11, 12],
  2: [1, 4, 5, 6, 7, 9],
  3: [1, 3, 4, 5, 6, 7, 9, 10],
  4: [1, 4, 5, 6, 8, 9],
  5: [1],
  6: [],
};
const BASE_OF_TYPE_FIELD = { 3: 2, 10: 2 };
const CREATOR_NAMES = { 1: "author", 2: "editor", 3: "translator", 4: "bookAuthor" };
const CREATOR_IDS = Object.fromEntries(
  Object.entries(CREATOR_NAMES).map(([id, name]) => [name, Number(id)]),
);
const TYPE_CREATORS = { 1: [1, 2], 2: [1, 2], 3: [1, 2, 4], 4: [1], 5: [], 6: [] };
const LIBRARIES = {
  1: { libraryID: 1, name: "My Library", libraryType: "user", editable: true, filesEditable: true },
  2: { libraryID: 2, name: "Read Only", libraryType: "group", editable: false, filesEditable: false },
  3: { libraryID: 3, name: "Unknown", libraryType: "group", editable: undefined, filesEditable: undefined },
};

const items = new Map();
const lookups = [];
const dbCalls = [];
let nextId = 1;

function register(item) {
  item.id = nextId++;
  items.set(item.libraryID + ":" + item.key, item);
  return item;
}

function makeItem(options = {}) {
  const {
    key = "PREV0001",
    libraryID = 1,
    typeID = 1,
    fields = {},
    creators = [],
    version = 7,
    dateModified = "2026-01-02T03:04:05Z",
    deleted = false,
    regular = true,
  } = options;
  const reads = [];
  const writes = [];
  const item = {
    key,
    libraryID,
    itemTypeID: typeID,
    version,
    dateModified,
    deleted,
    reads,
    writes,
    isRegularItem: () => regular,
    getField(name) {
      reads.push(name);
      if (name === "key") return this.key;
      return Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : "";
    },
    getCreators: () => creators.map((creator) => ({ ...creator })),
    getTags: () => [],
    getNotes: () => [],
    getAttachments: () => [],
    getCollections: () => [],
    getFilePath: () => "",
  };
  for (const method of ["setField", "setCreators", "setType", "save", "saveTx", "erase"]) {
    item[method] = (...args) => {
      writes.push([method, ...args]);
      throw new Error("write method reached: " + method);
    };
  }
  return item;
}

globalThis.Zotero = {
  logError() {},
  Prefs: { get: (key, fallback) => (prefs.has(key) ? prefs.get(key) : fallback) },
  Libraries: {
    userLibraryID: 1,
    get: (id) => LIBRARIES[id] || false,
  },
  Items: {
    getByLibraryAndKeyAsync: async (libraryID, key) => {
      lookups.push(["getByLibraryAndKey", libraryID, key]);
      return items.get(libraryID + ":" + key) || false;
    },
    getAsync: async (id) => {
      lookups.push(["getAsync", id]);
      for (const item of items.values()) if (item.id === id) return item;
      return false;
    },
    get: () => [],
  },
  ItemTypes: {
    getName: (id) => TYPE_NAMES[id] || "",
  },
  ItemFields: {
    getID: (name) => FIELD_IDS[name] || false,
    getName: (id) => FIELD_NAMES[id] || false,
    getItemTypeFields: (id) => [...(TYPE_FIELDS[id] || [])],
    isValidForType: (fieldID, typeID) => (TYPE_FIELDS[typeID] || []).includes(fieldID),
    getFieldIDFromTypeAndBase: (typeID, baseFieldID) => {
      for (const fieldID of TYPE_FIELDS[typeID] || []) {
        if (BASE_OF_TYPE_FIELD[fieldID] === baseFieldID) return fieldID;
      }
      return false;
    },
    getBaseIDFromTypeAndField: (typeID, fieldID) =>
      (TYPE_FIELDS[typeID] || []).includes(fieldID)
        ? BASE_OF_TYPE_FIELD[fieldID] || false
        : false,
  },
  CreatorTypes: {
    getID: (name) => CREATOR_IDS[name] || false,
    getName: (id) => CREATOR_NAMES[id] || false,
    getTypesForItemType: (id) =>
      (TYPE_CREATORS[id] || []).map((creatorID) => ({
        id: creatorID,
        name: CREATOR_NAMES[creatorID],
      })),
  },
  DB: {
    queryAsync: async (...args) => {
      dbCalls.push(["queryAsync", ...args]);
      return [];
    },
    executeTransaction: async (...args) => {
      dbCalls.push(["executeTransaction", ...args]);
      return true;
    },
  },
};

const { outputFiles } = await build({
  stdin: {
    contents:
      "export { StreamableMCPServer } from \"./streamableMCPServer\";\n" +
      "export { buildMetadataPreview, buildMetadataPreviewPlan, parseMetadataPreviewRequest, nativeMetadataSchema, createMetadataSnapshot, METADATA_PREVIEW_VERSION } from \"./metadataPreview\";\n",
    resolveDir: fileURLToPath(new URL("../src/modules/", import.meta.url)),
  },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const mod = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const { StreamableMCPServer } = mod;
const server = new StreamableMCPServer();

function setWriteEnabled(value) {
  if (value === undefined) prefs.delete(PREF_KEY);
  else prefs.set(PREF_KEY, value);
}
setWriteEnabled(false);

async function call(name, args) {
  const response = await server.processRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (response.error) return { channel: "rpc", error: response.error };
  return { channel: "ok", data: JSON.parse(response.result.content[0].text) };
}

async function details(itemKey, preview, extra = {}) {
  const args = { itemKey, mode: "minimal", ...extra };
  if (preview !== undefined) args.metadataPreview = preview;
  return call("get_item_details", args);
}

async function plan(itemKey, preview, extra) {
  const result = await details(itemKey, preview, extra);
  assert.equal(result.channel, "ok", JSON.stringify(result.error));
  return result.data.metadataPreview;
}

async function failure(itemKey, preview, extra) {
  const result = await details(itemKey, preview, extra);
  assert.equal(result.channel, "rpc", "expected a tool error, got " + JSON.stringify(result.data));
  assert.equal(result.error.code, -32603);
  return result.error.message;
}

function creator(typeName, personal = {}, extra = {}) {
  return { creatorType: typeName, ...personal, ...extra };
}

test("preview is reachable through get_item_details and never claims a write", async () => {
  const item = register(makeItem({ key: "PREV0001", fields: { title: "Synthetic" } }));
  const preview = await plan(item.key, { fields: { title: "Synthetic Renamed" } });
  assert.equal(preview.version, mod.METADATA_PREVIEW_VERSION);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.executable, true);
  assert.equal(preview.status, "planned");
  assert.deepEqual(preview.target, {
    itemKey: item.key,
    libraryID: 1,
    itemType: "journalArticle",
    itemTypeID: 1,
    version: 7,
    dateModified: "2026-01-02T03:04:05Z",
  });
  assert.equal(preview.fields.length, 1);
  assert.deepEqual(preview.fields[0], {
    field: "title",
    requestedName: "title",
    baseField: "title",
    fieldID: 1,
    current: "Synthetic",
    requested: "Synthetic Renamed",
    result: "Synthetic Renamed",
    action: "change",
    reason: "value_changed",
    warnings: ["value_overwritten"],
  });
  assert.equal(preview.warnings.some((warning) => warning.code === "write_gate_disabled"), true);
  assert.deepEqual(item.writes, []);
});

test("omitting metadataPreview keeps the legacy response byte for byte", async () => {
  const item = register(makeItem({ key: "PREV0002", fields: { title: "Legacy" } }));
  const first = await details(item.key);
  const second = await details(item.key);
  assert.equal(first.channel, "ok");
  assert.deepEqual(Object.keys(first.data), [
    "key",
    "itemType",
    "zoteroUrl",
    "title",
    "creators",
    "date",
    "metadata",
  ]);
  assert.equal("metadataPreview" in first.data, false);
  assert.equal(JSON.stringify(first.data), JSON.stringify(second.data));
});

test("field legality comes from the native type schema, including base-field aliases", async () => {
  const section = register(
    makeItem({ key: "PREV0003", typeID: 3, fields: { bookTitle: "Synthetic Chapter" } }),
  );
  const aliased = await plan(section.key, { fields: { publicationTitle: "Synthetic Base Alias" } });
  assert.equal(aliased.fields[0].field, "bookTitle");
  assert.equal(aliased.fields[0].requestedName, "publicationTitle");
  assert.equal(aliased.fields[0].baseField, "publicationTitle");
  assert.equal(aliased.fields[0].current, "Synthetic Chapter");
  assert.equal(aliased.fields[0].action, "change");

  const attachment = register(makeItem({ key: "PREV0004", typeID: 5, regular: false }));
  assert.match(
    await failure(attachment.key, { fields: { title: "x" } }),
    /Metadata preview requires a regular item/,
  );

  const thesis = register(makeItem({ key: "PREV0005", typeID: 4 }));
  assert.match(
    await failure(thesis.key, { fields: { publicationTitle: "x" } }),
    /Metadata field publicationTitle is not valid for item type thesis/,
  );
  assert.match(
    await failure(thesis.key, { fields: { notAField: "x" } }),
    /Unknown metadata field: notAField/,
  );
});

test("blocked system and out-of-scope fields are rejected with stable reasons", async () => {
  const item = register(makeItem({ key: "PREV0006" }));
  const cases = [
    ["itemType", "item_type_change"],
    ["itemTypeID", "item_type_change"],
    ["key", "system_field"],
    ["version", "system_field"],
    ["dateModified", "system_field"],
    ["deleted", "system_field"],
    ["tags", "tags_not_supported"],
    ["collections", "collections_not_supported"],
    ["attachments", "attachments_not_supported"],
    ["notes", "notes_not_supported"],
    ["relations", "relations_not_supported"],
    ["creators", "creators_not_supported"],
    ["parentItem", "parent_not_supported"],
    ["annotationType", "annotation_not_supported"],
  ];
  for (const [name, reason] of cases) {
    const message = await failure(item.key, { fields: { [name]: "x" } });
    assert.match(message, new RegExp("Blocked metadata field: " + name + " \\(" + reason + "\\)"));
  }
});

test("two aliases of one base field conflict and cannot bypass protection", async () => {
  const item = register(makeItem({ key: "PREV0007", typeID: 3 }));
  assert.match(
    await failure(item.key, { fields: { bookTitle: "a", publicationTitle: "b" } }),
    /Conflicting metadata field aliases: bookTitle and publicationTitle both map to publicationTitle/,
  );
  assert.match(
    await failure(item.key, { fields: { proceedingsTitle: "a", bookTitle: "b" } }),
    /Conflicting metadata field aliases/,
  );
  const protectedByAlias = await plan(item.key, {
    fields: { bookTitle: "Synthetic New" },
    protectedFields: ["publicationTitle"],
  });
  assert.equal(protectedByAlias.fields[0].action, "protected");
  assert.equal(protectedByAlias.fields[0].reason, "protected_field");
  assert.equal(protectedByAlias.fields[0].result, protectedByAlias.fields[0].current);
  assert.match(
    await failure(item.key, { fields: { title: "x" }, protectedFields: ["nope"] }),
    /Unknown protected metadata field: nope/,
  );
  assert.match(
    await failure(item.key, { fields: { title: "x" }, protectedFields: ["itemType"] }),
    /Blocked protected metadata field: itemType/,
  );
});

test("onlyFillEmpty skips non-empty targets and treats whitespace as empty", async () => {
  const item = register(
    makeItem({
      key: "PREV0008",
      fields: { title: "Existing", abstractNote: "   ", DOI: "" },
    }),
  );
  const result = await plan(item.key, {
    fields: { title: "Replacement", abstractNote: "Filled", DOI: "10.0000/synthetic" },
    onlyFillEmpty: true,
  });
  const byName = new Map(result.fields.map((entry) => [entry.field, entry]));
  assert.equal(byName.get("title").action, "non_empty_skipped");
  assert.equal(byName.get("title").reason, "current_value_not_empty");
  assert.equal(byName.get("title").result, "Existing");
  assert.equal(byName.get("abstractNote").action, "change");
  assert.equal(byName.get("DOI").action, "change");
  assert.deepEqual(result.counts.fields, {
    total: 3,
    changed: 2,
    unchanged: 0,
    protected: 0,
    nonEmptySkipped: 1,
  });
  assert.equal(result.counts.actions.changed, 2);
  assert.equal(result.counts.actions.nonEmptySkipped, 1);
  assert.equal(result.counts.units, 3);
});

test("explicit clearing, literal zero and whitespace values are defined", async () => {
  const item = register(
    makeItem({ key: "PREV0009", fields: { title: "Keep", volume: "", pages: "1-2" } }),
  );
  const result = await plan(item.key, {
    fields: { title: null, volume: "0", pages: "   " },
  });
  const byName = new Map(result.fields.map((entry) => [entry.field, entry]));
  assert.equal(byName.get("title").action, "change");
  assert.equal(byName.get("title").requested, "");
  assert.equal(byName.get("title").result, "");
  assert.ok(byName.get("title").warnings.includes("potential_data_loss"));
  assert.equal(byName.get("volume").requested, "0");
  assert.equal(byName.get("volume").result, "0");
  assert.equal(byName.get("volume").action, "change");
  assert.equal(byName.get("pages").result, "   ");
  assert.ok(byName.get("pages").warnings.includes("whitespace_only_value"));
  assert.ok(result.summary.fieldsCleared.includes("title"));
  assert.ok(result.summary.potentialDataLoss.includes("title"));

  const empty = await plan(item.key, { fields: { volume: "" } });
  assert.equal(empty.fields[0].action, "unchanged");
  assert.equal(empty.fields[0].reason, "no_change");
  assert.equal(empty.status, "no_changes");
});

test("protected fields win over a requested change and are counted once", async () => {
  const item = register(
    makeItem({ key: "PREV0010", fields: { title: "Same", abstractNote: "Old" } }),
  );
  const result = await plan(item.key, {
    fields: { title: "New", abstractNote: "New" },
    protectedFields: ["title"],
  });
  const byName = new Map(result.fields.map((entry) => [entry.field, entry]));
  assert.equal(byName.get("title").action, "protected");
  assert.equal(byName.get("abstractNote").action, "change");
  assert.deepEqual(result.counts.fields, {
    total: 2,
    changed: 1,
    unchanged: 0,
    protected: 1,
    nonEmptySkipped: 0,
  });
  assert.deepEqual(result.counts.actions, {
    changed: 1,
    unchanged: 0,
    protected: 1,
    nonEmptySkipped: 0,
  });
  assert.equal(result.counts.units, 2);
});

test("one invalid field makes the whole preview non-executable", async () => {
  const item = register(makeItem({ key: "PREV0011", fields: { title: "Synthetic" } }));
  const before = item.reads.length;
  assert.match(
    await failure(item.key, { fields: { title: "Changed", nope: "x" } }),
    /Unknown metadata field: nope/,
  );
  assert.equal(item.reads.length, before, "no field may be read for a rejected preview");
  assert.deepEqual(item.writes, []);
});

test("creators are an ordered list with people, organizations and roles", async () => {
  const item = register(
    makeItem({
      key: "PREV0012",
      creators: [
        { creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace" },
        { creatorTypeID: 2, firstName: "", lastName: "", fieldMode: 1 },
      ],
    }),
  );
  const current = await plan(item.key, { fields: { title: "x" } });
  assert.deepEqual(current.creators, null);

  const result = await plan(item.key, {
    creators: [
      creator("author", { firstName: "Synthetic", lastName: "Person" }),
      creator("editor", {}, { name: "Synthetic Organization" }),
    ],
  });
  assert.equal(result.creators.provided, true);
  assert.equal(result.creators.action, "change");
  assert.equal(result.creators.reason, "creators_replaced");
  assert.deepEqual(
    result.creators.current.map((entry) => [entry.kind, entry.creatorType, entry.lastName, entry.name]),
    [
      ["person", "author", "Lovelace", ""],
      ["organization", "editor", "", ""],
    ],
  );
  assert.deepEqual(
    result.creators.requested.map((entry) => [entry.kind, entry.creatorType, entry.firstName, entry.lastName, entry.name]),
    [
      ["person", "author", "Synthetic", "Person", ""],
      ["organization", "editor", "", "", "Synthetic Organization"],
    ],
  );
  assert.equal(result.creators.added, 2);
  assert.equal(result.creators.removed, 2);
  assert.equal(result.creators.count, 2);
  assert.equal(result.summary.creatorsChanged, true);
});

test("creator roles must be known and allowed for the item type", async () => {
  const item = register(makeItem({ key: "PREV0013", typeID: 1 }));
  assert.match(
    await failure(item.key, {
      creators: [creator("notARole", { firstName: "A", lastName: "B" })],
    }),
    /Unknown creator type: notARole/,
  );
  assert.match(
    await failure(item.key, {
      creators: [creator("bookAuthor", { firstName: "A", lastName: "B" })],
    }),
    /Creator type bookAuthor is not allowed for item type journalArticle/,
  );
  const section = register(makeItem({ key: "PREV0014", typeID: 3 }));
  const allowed = await plan(section.key, {
    creators: [creator("bookAuthor", { firstName: "A", lastName: "B" })],
  });
  assert.equal(allowed.creators.requested[0].creatorType, "bookAuthor");
});

test("creator name forms are mutually exclusive and non-blank", async () => {
  const item = register(makeItem({ key: "PREV0015" }));
  assert.match(
    await failure(item.key, {
      creators: [{ creatorType: "author", name: "Org", firstName: "A", lastName: "B" }],
    }),
    /creators\[0\] must provide name or firstName\/lastName, not both/,
  );
  assert.match(
    await failure(item.key, { creators: [{ creatorType: "author" }] }),
    /creators\[0\] must provide name or firstName\/lastName/,
  );
  assert.match(
    await failure(item.key, { creators: [{ creatorType: "author", name: "   " }] }),
    /creators\[0\]\.name must be a non-empty string/,
  );
  assert.match(
    await failure(item.key, { creators: [{ creatorType: "author", firstName: "A", lastName: "  " }] }),
    /creators\[0\]\.lastName must be a non-empty string/,
  );
  assert.match(
    await failure(item.key, { creators: [{ firstName: "A", lastName: "B" }] }),
    /creators\[0\]\.creatorType is required/,
  );
  assert.match(
    await failure(item.key, { creators: [{ creatorType: "author", lastName: "B", extra: 1 }] }),
    /creators\[0\] has unsupported properties: extra/,
  );
  const singleName = await plan(item.key, {
    creators: [{ creatorType: "author", lastName: "Synthetic" }],
  });
  assert.equal(singleName.creators.requested[0].firstName, "");
});

test("duplicate names are preserved and reported, never deduplicated", async () => {
  const item = register(makeItem({ key: "PREV0016" }));
  const result = await plan(item.key, {
    creators: [
      creator("author", { firstName: "Same", lastName: "Name" }),
      creator("editor", { firstName: "Same", lastName: "Name" }),
      creator("author", { firstName: "Same", lastName: "Name" }),
    ],
  });
  assert.equal(result.creators.requested.length, 3);
  assert.deepEqual(result.creators.duplicateNames, [{ name: "Same Name", count: 3 }]);
  assert.equal(result.creators.added, 3);
  assert.equal(result.creators.removed, 0);
});

test("reordering, additions and removals are detected", async () => {
  const item = register(
    makeItem({
      key: "PREV0017",
      creators: [
        { creatorTypeID: 1, firstName: "First", lastName: "Author" },
        { creatorTypeID: 1, firstName: "Second", lastName: "Author" },
      ],
    }),
  );
  const reorder = await plan(item.key, {
    creators: [
      creator("author", { firstName: "Second", lastName: "Author" }),
      creator("author", { firstName: "First", lastName: "Author" }),
    ],
  });
  assert.equal(reorder.creators.action, "change");
  assert.equal(reorder.creators.orderChanged, true);
  assert.equal(reorder.creators.added, 0);
  assert.equal(reorder.creators.removed, 0);
  assert.equal(reorder.summary.creatorOrderChanged, true);

  const same = await plan(item.key, {
    creators: [
      creator("author", { firstName: "First", lastName: "Author" }),
      creator("author", { firstName: "Second", lastName: "Author" }),
    ],
  });
  assert.equal(same.creators.action, "unchanged");
  assert.equal(same.creators.orderChanged, false);

  const roleOnly = await plan(item.key, {
    creators: [
      creator("author", { firstName: "First", lastName: "Author" }),
      creator("editor", { firstName: "Second", lastName: "Author" }),
    ],
  });
  assert.equal(roleOnly.creators.roleChanged, true);
  assert.equal(roleOnly.creators.added, 1);
  assert.equal(roleOnly.creators.removed, 1);
});

test("omitted creators and an explicit empty array differ", async () => {
  const item = register(
    makeItem({
      key: "PREV0018",
      creators: [{ creatorTypeID: 1, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  const omitted = await plan(item.key, { fields: { title: "x" } });
  assert.equal(omitted.creators, null);
  assert.equal(omitted.counts.creators.provided, false);
  assert.equal(omitted.summary.creatorsChanged, false);
  assert.equal(omitted.counts.units, 1);

  const cleared = await plan(item.key, { creators: [] });
  assert.equal(cleared.creators.provided, true);
  assert.equal(cleared.creators.action, "change");
  assert.deepEqual(cleared.creators.requested, []);
  assert.equal(cleared.creators.removed, 1);
  assert.ok(cleared.summary.potentialDataLoss.includes("creators"));
  assert.equal(cleared.counts.units, 1);

  const filled = await plan(item.key, { creators: [], onlyFillEmpty: true });
  assert.equal(filled.creators.action, "non_empty_skipped");
  assert.equal(filled.creators.reason, "current_creators_not_empty");

  const protectedList = await plan(item.key, { creators: [], protectedCreators: true });
  assert.equal(protectedList.creators.action, "protected");
  assert.equal(protectedList.creators.reason, "protected_creators");
});

test("protected or skipped creator requests do not report planned order or role changes", async () => {
  const item = register(
    makeItem({
      key: "PREV0036",
      creators: [
        { creatorTypeID: 1, firstName: "First", lastName: "Author" },
        { creatorTypeID: 1, firstName: "Second", lastName: "Author" },
      ],
    }),
  );
  const pureReordered = [
    creator("author", { firstName: "Second", lastName: "Author" }),
    creator("author", { firstName: "First", lastName: "Author" }),
  ];
  const roleChangedRequest = [
    creator("author", { firstName: "First", lastName: "Author" }),
    creator("editor", { firstName: "Second", lastName: "Author" }),
  ];

  const protectedOrder = await plan(item.key, {
    creators: pureReordered,
    protectedCreators: true,
  });
  assert.equal(protectedOrder.creators.action, "protected");
  assert.equal(protectedOrder.creators.orderChanged, false);
  assert.equal(protectedOrder.creators.roleChanged, false);
  assert.equal(protectedOrder.summary.creatorOrderChanged, false);
  assert.equal(protectedOrder.summary.creatorsChanged, false);

  const protectedRole = await plan(item.key, {
    creators: roleChangedRequest,
    protectedCreators: true,
  });
  assert.equal(protectedRole.creators.action, "protected");
  assert.equal(protectedRole.creators.roleChanged, false);
  assert.equal(protectedRole.creators.orderChanged, false);

  const skippedOrder = await plan(item.key, {
    creators: pureReordered,
    onlyFillEmpty: true,
  });
  assert.equal(skippedOrder.creators.action, "non_empty_skipped");
  assert.equal(skippedOrder.creators.orderChanged, false);
  assert.equal(skippedOrder.creators.roleChanged, false);
  assert.equal(skippedOrder.summary.creatorOrderChanged, false);

  const skippedRole = await plan(item.key, {
    creators: roleChangedRequest,
    onlyFillEmpty: true,
  });
  assert.equal(skippedRole.creators.action, "non_empty_skipped");
  assert.equal(skippedRole.creators.roleChanged, false);
  assert.equal(skippedRole.creators.orderChanged, false);

  const appliedOrder = await plan(item.key, { creators: pureReordered });
  assert.equal(appliedOrder.creators.action, "change");
  assert.equal(appliedOrder.creators.orderChanged, true);
  assert.equal(appliedOrder.creators.roleChanged, false);
  assert.equal(appliedOrder.summary.creatorOrderChanged, true);

  const appliedRole = await plan(item.key, { creators: roleChangedRequest });
  assert.equal(appliedRole.creators.action, "change");
  assert.equal(appliedRole.creators.orderChanged, false);
  assert.equal(appliedRole.creators.roleChanged, true);
  assert.equal(appliedRole.summary.creatorOrderChanged, false);
});

test("action counts are mutually exclusive and add up to the units", async () => {
  const item = register(
    makeItem({
      key: "PREV0019",
      fields: { title: "Same", abstractNote: "Old" },
      creators: [{ creatorTypeID: 1, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  const result = await plan(item.key, {
    fields: { title: "Same", abstractNote: "New", DOI: "10.1/x" },
    protectedFields: ["DOI"],
    creators: [creator("author", { firstName: "Synthetic", lastName: "Author" })],
  });
  const actions = result.counts.actions;
  assert.equal(
    actions.changed + actions.unchanged + actions.protected + actions.nonEmptySkipped,
    result.counts.units,
  );
  assert.equal(result.counts.units, 4);
  assert.deepEqual(actions, {
    changed: 1,
    unchanged: 2,
    protected: 1,
    nonEmptySkipped: 0,
  });
});

test("no changes reports no_changes with zero changed units", async () => {
  const item = register(makeItem({ key: "PREV0020", fields: { title: "Same" } }));
  const result = await plan(item.key, { fields: { title: "Same" } });
  assert.equal(result.status, "no_changes");
  assert.equal(result.executable, true);
  assert.equal(result.counts.actions.changed, 0);
  assert.deepEqual(result.summary.fieldsChanged, []);
  assert.deepEqual(result.summary.potentialDataLoss, []);
});

test("preview never calls a setter, save, erase or database write", async () => {
  const item = register(
    makeItem({
      key: "PREV0021",
      fields: { title: "Synthetic", abstractNote: "" },
      creators: [{ creatorTypeID: 1, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  const before = dbCalls.length;
  const preview = await plan(item.key, {
    fields: { title: "Renamed", abstractNote: "Abstract" },
    creators: [
      creator("author", { firstName: "Synthetic", lastName: "Person" }),
      creator("editor", {}, { name: "Synthetic Organization" }),
    ],
  });
  assert.equal(preview.executed, false);
  assert.deepEqual(item.writes, []);
  assert.equal(dbCalls.length, before);
});

test("two consecutive previews are identical and the item is unchanged", async () => {
  const item = register(
    makeItem({
      key: "PREV0022",
      fields: { title: "Synthetic", abstractNote: "Old" },
      creators: [{ creatorTypeID: 1, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  const request = {
    fields: { title: "Next", abstractNote: null },
    creators: [creator("editor", {}, { name: "Synthetic Organization" })],
    protectedFields: ["DOI"],
  };
  const before = JSON.stringify(await details(item.key));
  const first = await plan(item.key, request);
  const second = await plan(item.key, request);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const after = JSON.stringify(await details(item.key));
  assert.equal(before, after);
  assert.deepEqual(item.writes, []);
});

test("target validation rejects missing, trashed, non-regular and cross-library items", async () => {
  const trashed = register(makeItem({ key: "PREV0023", deleted: true }));
  assert.match(
    await failure(trashed.key, { fields: { title: "x" } }),
    /Metadata preview target is in the trash/,
  );

  const note = register(makeItem({ key: "PREV0024", typeID: 6, regular: false }));
  assert.match(
    await failure(note.key, { fields: { title: "x" } }),
    /Metadata preview requires a regular item/,
  );

  assert.match(
    await failure("NOSUCH01", { fields: { title: "x" } }),
    /Metadata preview target not found in the selected library/,
  );

  const groupItem = register(makeItem({ key: "PREV0025", libraryID: 2 }));
  assert.match(
    await failure(groupItem.key, { fields: { title: "x" } }),
    /Metadata preview target not found in the selected library/,
  );
  const groupPlan = await plan(groupItem.key, { fields: { title: "x" } }, { libraryID: 2 });
  assert.equal(groupPlan.target.libraryID, 2);
  assert.equal(groupPlan.permissions.editable, false);
  assert.equal(groupPlan.permissions.canEditItems, false);
  assert.ok(groupPlan.warnings.some((warning) => warning.code === "library_not_editable"));
  assert.match(
    await failure(groupItem.key, { fields: { title: "x" } }, { libraryID: 1 }),
    /Metadata preview target not found in the selected library/,
  );
  assert.match(
    await failure(groupItem.key, { fields: { title: "x" } }, { libraryID: 999 }),
    /Unknown library/,
  );
});

test("permissions separate plan validity, library permission and the write gate", async () => {
  const unknown = register(makeItem({ key: "PREV0026", libraryID: 3 }));
  setWriteEnabled(true);
  try {
    const result = await plan(unknown.key, { fields: { title: "x" } }, { libraryID: 3 });
    assert.equal(result.executable, true);
    assert.equal(result.permissions.editable, null);
    assert.equal(result.permissions.canEditItems, false);
    assert.equal(result.permissions.managerWriteEnabled, true);
    assert.ok(result.warnings.some((warning) => warning.code === "library_permission_unknown"));
    assert.equal(result.warnings.some((warning) => warning.code === "write_gate_disabled"), false);
  } finally {
    setWriteEnabled(false);
  }
});

test("structural request errors are rejected before any item read", async () => {
  const item = register(makeItem({ key: "PREV0027" }));
  const before = lookups.length;
  const cases = [
    [null, /metadataPreview must be an object/],
    [[], /metadataPreview must be an object/],
    ["x", /metadataPreview must be an object/],
    [{}, /metadataPreview requires at least one of fields or creators/],
    [{ fields: {} }, /metadataPreview requires at least one of fields or creators/],
    [{ fields: [], creators: [] }, /metadataPreview.fields must be an object/],
    [{ fields: { title: 5 } }, /metadataPreview.fields.title must be a string or null/],
    [{ fields: { title: "x" }, onlyFillEmpty: "yes" }, /metadataPreview.onlyFillEmpty must be a boolean/],
    [{ fields: { title: "x" }, protectedCreators: 1 }, /metadataPreview.protectedCreators must be a boolean/],
    [{ fields: { title: "x" }, protectedFields: "title" }, /metadataPreview.protectedFields must be an array/],
    [{ fields: { title: "x" }, protectedFields: [""] }, /must contain non-empty field names/],
    [{ creators: "x" }, /metadataPreview.creators must be an array/],
    [{ creators: [1] }, /metadataPreview.creators\[0\] must be an object/],
    [{ fields: { title: "x" }, extra: 1 }, /metadataPreview has unsupported properties: extra/],
  ];
  for (const [raw, pattern] of cases) {
    const result = await call("get_item_details", {
      itemKey: item.key,
      mode: "minimal",
      metadataPreview: raw,
    });
    assert.equal(result.channel, "rpc", JSON.stringify(raw));
    assert.equal(result.error.code, -32603);
    assert.match(result.error.message, pattern);
  }
  assert.equal(lookups.length, before, "structural errors must not resolve an item");
});

test("preview reads only the resolved fields and never a blocked name", async () => {
  const item = register(
    makeItem({ key: "PREV0028", typeID: 3, fields: { bookTitle: "Synthetic" } }),
  );
  item.reads.length = 0;
  await details(item.key);
  const legacyReads = new Set(item.reads);
  item.reads.length = 0;
  await plan(item.key, { fields: { publicationTitle: "Next" } });
  const previewReads = item.reads.filter((name) => !legacyReads.has(name));
  assert.deepEqual(previewReads, ["bookTitle"]);
  assert.deepEqual(item.writes, []);
});

test("pure planner output is deterministic for the same snapshot and request", () => {
  const schema = mod.nativeMetadataSchema();
  const snapshot = {
    itemKey: "PREV0029",
    libraryID: 1,
    itemType: "journalArticle",
    itemTypeID: 1,
    version: null,
    dateModified: null,
    readField: (name) => (name === "title" ? "Synthetic" : ""),
    creators: [],
  };
  const request = mod.parseMetadataPreviewRequest({ fields: { title: "Next" } });
  const permissions = {
    editable: true,
    filesEditable: true,
    managerWriteEnabled: false,
    canEditItems: false,
    canEditFiles: false,
  };
  const first = mod.buildMetadataPreviewPlan(snapshot, request, schema, permissions);
  const second = mod.buildMetadataPreviewPlan(snapshot, request, schema, permissions);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.target.version, null);
  assert.equal(first.target.dateModified, null);
  assert.equal(first.executable, true);
});

test("target identity and locator parameters are validated before planning", async () => {
  const byId = register(makeItem({ key: "PREV0030", fields: { title: "Synthetic" } }));
  const viaId = await call("get_item_details", {
    itemID: byId.id,
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
  });
  assert.equal(viaId.channel, "ok", JSON.stringify(viaId.error));
  assert.equal(viaId.data.metadataPreview.target.itemKey, "PREV0030");
  const viaRef = await call("get_item_details", {
    itemKey: byId.key,
    libraryRef: "user",
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
  });
  assert.equal(viaRef.channel, "ok", JSON.stringify(viaRef.error));
  assert.equal(viaRef.data.metadataPreview.target.libraryID, 1);

  const other = register(makeItem({ key: "PREV0031", fields: { title: "Synthetic" } }));
  const conflict = await call("get_item_details", {
    itemKey: byId.key,
    itemID: other.id,
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
  });
  assert.equal(conflict.channel, "rpc");
  assert.match(conflict.error.message, /Conflicting itemKey and itemID/);
  const wrongId = await call("get_item_details", {
    itemID: 999999,
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
  });
  assert.equal(wrongId.channel, "rpc");
  assert.match(wrongId.error.message, /itemID not found in selected library/);
  assert.match(
    await failure("NOSUCH02", { fields: { title: "Next" } }),
    /not found in the selected library/,
  );

  const lookupsBeforeInvalid = lookups.length;
  for (const libraryID of [0, -1, 1.5, "1", null, 999]) {
    const result = await call("get_item_details", {
      itemKey: byId.key,
      libraryID,
      mode: "minimal",
      metadataPreview: { fields: { title: "Next" } },
    });
    assert.equal(result.channel, "rpc", String(libraryID));
    assert.equal(result.error.code, -32603);
    assert.match(
      result.error.message,
      libraryID === 999 ? /Unknown library/ : /Invalid libraryID/,
    );
  }
  assert.equal(lookups.length, lookupsBeforeInvalid, "invalid library must not resolve an item");

  const mismatched = makeItem({ key: "OTHER001", fields: { title: "Synthetic" } });
  register(mismatched);
  items.set("1:PREV0032", mismatched);
  assert.match(
    await failure("PREV0032", { fields: { title: "Next" } }),
    /identity could not be confirmed/,
  );
  items.delete("1:PREV0032");
  const unknownType = register(makeItem({ key: "PREV0033", typeID: 99 }));
  assert.match(
    await failure(unknownType.key, { fields: { title: "Next" } }),
    /identity could not be confirmed/,
  );
  const zeroType = register(makeItem({ key: "PREV0034", typeID: 0 }));
  assert.match(
    await failure(zeroType.key, { fields: { title: "Next" } }),
    /identity could not be confirmed/,
  );
});

test("write gate rejects valid write_metadata arguments before resolving the item or calling a write", async () => {
  const item = register(
    makeItem({
      key: "PREV0035",
      fields: { title: "Synthetic" },
      creators: [{ creatorTypeID: 1, firstName: "Synthetic", lastName: "Author" }],
    }),
  );
  setWriteEnabled(false);
  const lookupsBefore = lookups.length;
  const readsBefore = item.reads.length;
  const dbBefore = dbCalls.length;
  const result = await call("write_metadata", {
    itemKey: item.key,
    fields: { title: "Synthetic Guarded" },
    creators: [creator("author", { firstName: "Synthetic", lastName: "Author" })],
  });
  assert.equal(result.channel, "rpc");
  assert.equal(result.error.code, -32603);
  assert.match(result.error.message, /Write operations are currently disabled\./);
  assert.equal(lookups.length, lookupsBefore, "gate must reject before item resolution");
  assert.equal(item.reads.length, readsBefore);
  assert.deepEqual(item.writes, []);
  assert.equal(dbCalls.length, dbBefore);
});

test("tool visibility keeps 30 reads, 21 hidden writes and 51 registered definitions", async () => {
  const WRITE_NAMES = [
    "create_collection",
    "update_collection",
    "delete_collection",
    "add_items_to_collection",
    "remove_items_from_collection",
    "write_note",
    "write_tag",
    "write_metadata",
    "write_item",
    "write_saved_search",
    "write_library_tag",
    "note_write",
    "note_write_batch",
    "annotate_pdf",
    "reader_open",
    "library_delete",
    "write_library_settings",
    "undo",
  ];
  const listTools = async () => {
    const response = await server.processRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    return response.result.tools;
  };
  setWriteEnabled(false);
  const readOnly = await listTools();
  assert.equal(readOnly.length, 30);
  assert.equal(readOnly.some((tool) => tool.name === "review_coverage"), true, "review_coverage");
  assert.equal(readOnly.some((tool) => tool.name === "library_cite"), true, "library_cite");
  assert.equal(readOnly.some((tool) => tool.name === "operation_log"), true, "operation_log");
  assert.equal(readOnly.some((tool) => tool.name === "preview_import"), true, "preview_import");
  assert.equal(readOnly.some((tool) => tool.name === "preview_bibliography_import"), true, "preview_bibliography_import");
  assert.equal(readOnly.some((tool) => tool.name === "preview_identifiers"), true, "preview_identifiers");
  for (const name of WRITE_NAMES) {
    assert.equal(readOnly.some((tool) => tool.name === name), false, name);
  }
  const details = readOnly.find((tool) => tool.name === "get_item_details");
  assert.ok(details);
  assert.ok(details.inputSchema.properties.metadataPreview);
  setWriteEnabled(true);
  try {
    const all = await listTools();
    assert.equal(all.length, 51);
    assert.equal(all[40].name, "review_coverage");
    assert.equal(all[41].name, "record_paper_decisions");
    assert.equal(all[29].name, "write_library_tag");
    assert.equal(all[30].name, "note_write");
    assert.equal(all[31].name, "note_write_batch");
    assert.equal(all[32].name, "annotate_pdf");
    assert.equal(all[33].name, "reader_open");
    assert.equal(all[34].name, "library_delete");
    assert.equal(all[35].name, "library_cite");
    assert.equal(all.some((tool) => tool.name === "preview_import"), true, "preview_import");
    assert.equal(all.some((tool) => tool.name === "preview_bibliography_import"), true, "preview_bibliography_import");
    assert.equal(all.some((tool) => tool.name === "preview_identifiers"), true, "preview_identifiers");
    for (const name of WRITE_NAMES) {
      assert.equal(all.some((tool) => tool.name === name), true, name);
    }
  } finally {
    setWriteEnabled(false);
  }
});

test("A: explicit itemID identity and live deletion state are verified for previews", async () => {
  const item = register(makeItem({ key: "FIXA0001", fields: { title: "Prior" } }));
  const byId = await call("get_item_details", {
    itemID: item.id,
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
  });
  assert.equal(byId.channel, "ok", JSON.stringify(byId.error));
  assert.equal(byId.data.metadataPreview.target.itemKey, item.key);
  const byBoth = await call("get_item_details", {
    itemKey: item.key,
    itemID: item.id,
    mode: "minimal",
    metadataPreview: { fields: { title: "Next" } },
  });
  assert.equal(byBoth.channel, "ok", JSON.stringify(byBoth.error));
  assert.equal(byBoth.data.metadataPreview.target.itemKey, item.key);

  const originalGetAsync = Zotero.Items.getAsync;
  try {
    Zotero.Items.getAsync = async (id) =>
      id === item.id
        ? { id: item.id + 100, key: item.key, libraryID: 1 }
        : false;
    for (const args of [
      { itemID: item.id },
      { itemKey: item.key, itemID: item.id },
    ]) {
      const result = await call("get_item_details", {
        ...args,
        mode: "minimal",
        metadataPreview: { fields: { title: "Next" } },
      });
      assert.equal(result.channel, "rpc");
      assert.equal(result.error.code, -32603);
      assert.match(result.error.message, /mismatched item identity/);
    }
  } finally {
    Zotero.Items.getAsync = originalGetAsync;
  }

  const originalLookup = Zotero.Items.getByLibraryAndKeyAsync;
  try {
    Zotero.Items.getByLibraryAndKeyAsync = async (libraryID, key) => {
      if (libraryID === 1 && key === item.key) {
        const fake = makeItem({ key: item.key, fields: { title: "Prior" } });
        fake.id = item.id + 100;
        return fake;
      }
      return originalLookup(libraryID, key);
    };
    const reloaded = await call("get_item_details", {
      itemID: item.id,
      mode: "minimal",
      metadataPreview: { fields: { title: "Next" } },
    });
    assert.equal(reloaded.channel, "rpc");
    assert.equal(reloaded.error.code, -32603);
    assert.match(reloaded.error.message, /identity could not be confirmed/);
  } finally {
    Zotero.Items.getByLibraryAndKeyAsync = originalLookup;
  }

  const unknownStates = [
    ["FIXA0002", (entry) => delete entry.deleted],
    ["FIXA0003", (entry) => { entry.deleted = null; }],
    ["FIXA0004", (entry) => { entry.deleted = 0; }],
    ["FIXA0005", (entry) => { entry.deleted = "false"; }],
  ];
  for (const [key, mutate] of unknownStates) {
    const unsure = register(makeItem({ key, fields: { title: "Prior" } }));
    mutate(unsure);
    const message = await failure(unsure.key, { fields: { title: "Next" } });
    assert.match(message, /deletion state could not be confirmed/);
  }
  const throwing = register(makeItem({ key: "FIXA0006", fields: { title: "Prior" } }));
  Object.defineProperty(throwing, "deleted", {
    configurable: true,
    get() {
      throw new Error("synthetic deleted read failure");
    },
  });
  assert.match(
    await failure(throwing.key, { fields: { title: "Next" } }),
    /deletion state could not be read/,
  );
});

test("B: details and plan share one validated read and a detail error never carries a preview", async () => {
  const item = register(
    makeItem({
      key: "FIXB0001",
      fields: { title: "Prior", abstractNote: "Abstract" },
      creators: [
        { creatorTypeID: 1, firstName: "A", lastName: "One" },
        { creatorTypeID: 2, firstName: "B", lastName: "Two" },
      ],
    }),
  );
  const originalLookup = Zotero.Items.getByLibraryAndKeyAsync;
  async function withLater(later, preview, mode = "minimal") {
    let calls = 0;
    Zotero.Items.getByLibraryAndKeyAsync = async (libraryID, key) => {
      calls += 1;
      if (libraryID === 1 && key === item.key) {
        return calls === 1 ? item : later;
      }
      return originalLookup(libraryID, key);
    };
    try {
      const result = await details(item.key, preview, { mode });
      return { result, calls };
    } finally {
      Zotero.Items.getByLibraryAndKeyAsync = originalLookup;
    }
  }

  const scenarios = [
    ["FIXB0002", false],
    ["FIXB0003", makeItem({ key: "FIXB9999", fields: { title: "Prior" } })],
    ["FIXB0004", makeItem({ key: "FIXB0001", libraryID: 2, fields: { title: "Prior" } })],
  ];
  for (const [label, later] of scenarios) {
    const { result, calls } = await withLater(later, { fields: { title: "Next" } });
    assert.equal(calls, 1, label);
    assert.equal(result.channel, "ok", label + " " + JSON.stringify(result.error));
    assert.equal(result.data.error, undefined, label);
    assert.equal(result.data.key, "FIXB0001", label);
    assert.equal(result.data.title, "Prior", label);
    assert.equal(result.data.metadataPreview.target.itemKey, result.data.key, label);
    assert.equal(result.data.metadataPreview.executable, true, label);
  }

  const changed = makeItem({ key: "FIXB0001", fields: { title: "Newer", abstractNote: "Changed" } });
  changed.version = 99;
  const changedRun = await withLater(changed, { fields: { title: "Next" } });
  assert.equal(changedRun.calls, 1);
  assert.equal(changedRun.result.data.title, "Prior");
  assert.equal(changedRun.result.data.metadataPreview.fields[0].current, "Prior");
  assert.equal(changedRun.result.data.metadataPreview.target.version, 7);

  const stable = register(makeItem({ key: "FIXB0005", fields: { title: "Prior" } }));
  const realGetField = stable.getField;
  let titleReads = 0;
  stable.getField = function (name) {
    if (name === "title") {
      titleReads += 1;
      return titleReads === 1 ? "Prior" : "Newer";
    }
    return realGetField.call(this, name);
  };
  const stableResult = await details(stable.key, { fields: { title: "Next" } });
  assert.equal(stableResult.channel, "ok", JSON.stringify(stableResult.error));
  assert.equal(titleReads, 1);
  assert.equal(stableResult.data.title, stableResult.data.metadataPreview.fields[0].current);
  assert.equal(stableResult.data.title, "Prior");

  const failing = register(makeItem({ key: "FIXB0006", fields: { title: "Prior" } }));
  failing.getCollections = () => {
    const cyclic = {};
    cyclic.self = cyclic;
    return cyclic;
  };
  const failed = await details(failing.key, { fields: { title: "Next" } }, { mode: "preview" });
  assert.equal(failed.channel, "rpc");
  assert.equal(failed.error.code, -32603);
  assert.match(failed.error.message, /Unable to read item details/);

  const allModes = register(
    makeItem({
      key: "FIXB0007",
      fields: { title: "Prior", abstractNote: "Abstract" },
      creators: [{ creatorTypeID: 1, firstName: "A", lastName: "One" }],
    }),
  );
  for (const mode of ["minimal", "preview", "standard", "complete"]) {
    const legacy = await details(allModes.key, undefined, { mode });
    const withPreview = await details(allModes.key, { fields: { title: "Next" } }, { mode });
    assert.equal(legacy.channel, "ok", mode);
    assert.equal(withPreview.channel, "ok", mode + " " + JSON.stringify(withPreview.error));
    assert.deepEqual(
      Object.keys(withPreview.data).filter((key) => key !== "metadataPreview"),
      Object.keys(legacy.data),
      mode,
    );
    const withoutPreview = { ...withPreview.data };
    delete withoutPreview.metadataPreview;
    assert.deepEqual(withoutPreview, legacy.data, mode);
    assert.equal(withPreview.data.metadataPreview.target.itemKey, withPreview.data.key, mode);
  }
});

test("C: unreadable existing creators reject creator previews instead of assuming []", async () => {
  const request = {
    onlyFillEmpty: true,
    creators: [creator("author", { firstName: "C", lastName: "Three" })],
  };
  const secondRead = [
    { creatorTypeID: 1, firstName: "A", lastName: "One" },
    { creatorTypeID: 2, firstName: "B", lastName: "Two" },
  ];
  let keyIndex = 0;
  for (const bad of [
    () => {
      throw new Error("synthetic creators failure");
    },
    () => null,
    () => ({ length: 2 }),
  ]) {
    const item = register(makeItem({ key: "FIXC00" + (++keyIndex), fields: { title: "Prior" } }));
    let calls = 0;
    item.getCreators = () => {
      calls += 1;
      return calls === 1 ? bad() : secondRead.map((entry) => ({ ...entry }));
    };
    for (const preview of [
      request,
      { protectedCreators: true, creators: request.creators },
      { creators: [] },
      { creators: request.creators },
    ]) {
      calls = 0;
      const result = await details(item.key, preview);
      assert.equal(result.channel, "rpc", JSON.stringify(result.error));
      assert.equal(result.error.code, -32603);
      assert.match(result.error.message, /Unable to read existing creators/);
      assert.equal(calls, 1);
    }
  }

  const badEntries = [
    null,
    {},
    { creatorTypeID: 1, firstName: 5, lastName: "One" },
    { creatorTypeID: 0, firstName: "A", lastName: "One" },
    { creatorTypeID: 1, firstName: "A", lastName: "One", fieldMode: 2 },
    { creatorTypeID: 99, firstName: "A", lastName: "One" },
  ];
  for (let index = 0; index < badEntries.length; index += 1) {
    const item = register(
      makeItem({ key: "FIXC01" + index, fields: { title: "Prior" } }),
    );
    item.getCreators = () => [badEntries[index]];
    const result = await details(item.key, request);
    assert.equal(result.channel, "rpc", String(index));
    assert.equal(result.error.code, -32603);
    assert.match(result.error.message, /Unable to interpret existing creator/);
  }

  const trueEmpty = register(makeItem({ key: "FIXC0091", fields: { title: "Prior" }, creators: [] }));
  const filled = await plan(trueEmpty.key, request);
  assert.equal(filled.creators.action, "change");
  assert.equal(filled.creators.current.length, 0);
  assert.equal(filled.creators.added, 1);

  const rich = register(
    makeItem({
      key: "FIXC0092",
      fields: { title: "Prior" },
      creators: [
        { creatorTypeID: 1, firstName: "Ada", lastName: "Lovelace" },
        { creatorTypeID: 2, firstName: "", lastName: "Analytical Engine Lab", fieldMode: 1 },
      ],
    }),
  );
  const skipped = await plan(rich.key, request);
  assert.equal(skipped.creators.action, "non_empty_skipped");
  assert.equal(skipped.creators.current.length, 2);
  assert.deepEqual(
    skipped.creators.current.map((entry) => [entry.kind, entry.creatorType, entry.lastName, entry.name]),
    [
      ["person", "author", "Lovelace", ""],
      ["organization", "editor", "", "Analytical Engine Lab"],
    ],
  );

  const fieldsOnly = register(makeItem({ key: "FIXC0093", fields: { title: "Prior" } }));
  fieldsOnly.getCreators = () => {
    throw new Error("unavailable authors");
  };
  const fieldsPlan = await plan(fieldsOnly.key, { fields: { title: "Next" } });
  assert.equal(fieldsPlan.fields[0].action, "change");
  assert.equal(fieldsPlan.creators, null);
});

test("D: creator role swaps and reorders with additions and removals are detected separately", async () => {
  const currentAuthors = [
    { creatorTypeID: 1, firstName: "A", lastName: "One" },
    { creatorTypeID: 2, firstName: "B", lastName: "Two" },
  ];
  const item = register(
    makeItem({ key: "FIXD0001", fields: { title: "Prior" }, creators: currentAuthors }),
  );
  const swapped = await plan(item.key, {
    creators: [
      creator("editor", { firstName: "A", lastName: "One" }),
      creator("author", { firstName: "B", lastName: "Two" }),
    ],
  });
  assert.equal(swapped.creators.action, "change");
  assert.equal(swapped.creators.roleChanged, true);
  assert.equal(swapped.creators.orderChanged, false);
  assert.equal(swapped.summary.creatorOrderChanged, false);
  assert.equal(swapped.creators.added, 2);
  assert.equal(swapped.creators.removed, 2);

  const reorderedWithAdd = await plan(item.key, {
    creators: [
      creator("editor", { firstName: "B", lastName: "Two" }),
      creator("author", { firstName: "A", lastName: "One" }),
      creator("author", { firstName: "C", lastName: "Three" }),
    ],
  });
  assert.equal(reorderedWithAdd.creators.action, "change");
  assert.equal(reorderedWithAdd.creators.orderChanged, true);
  assert.equal(reorderedWithAdd.summary.creatorOrderChanged, true);
  assert.equal(reorderedWithAdd.creators.roleChanged, false);
  assert.equal(reorderedWithAdd.creators.added, 1);
  assert.equal(reorderedWithAdd.creators.removed, 0);

  const swappedAndReordered = await plan(item.key, {
    creators: [
      creator("author", { firstName: "B", lastName: "Two" }),
      creator("editor", { firstName: "A", lastName: "One" }),
    ],
  });
  assert.equal(swappedAndReordered.creators.orderChanged, true);
  assert.equal(swappedAndReordered.creators.roleChanged, true);
  assert.equal(swappedAndReordered.creators.added, 2);
  assert.equal(swappedAndReordered.creators.removed, 2);

  const pureReorder = await plan(item.key, {
    creators: [
      creator("editor", { firstName: "B", lastName: "Two" }),
      creator("author", { firstName: "A", lastName: "One" }),
    ],
  });
  assert.equal(pureReorder.creators.orderChanged, true);
  assert.equal(pureReorder.creators.roleChanged, false);
  assert.equal(pureReorder.creators.added, 0);
  assert.equal(pureReorder.creators.removed, 0);

  const insertedWithoutReorder = await plan(item.key, {
    creators: [
      creator("author", { firstName: "A", lastName: "One" }),
      creator("editor", { firstName: "B", lastName: "Two" }),
      creator("author", { firstName: "C", lastName: "Three" }),
    ],
  });
  assert.equal(insertedWithoutReorder.creators.orderChanged, false);
  assert.equal(insertedWithoutReorder.creators.roleChanged, false);
  assert.equal(insertedWithoutReorder.creators.added, 1);
  assert.equal(insertedWithoutReorder.creators.removed, 0);

  const insertedAtFront = await plan(item.key, {
    creators: [
      creator("author", { firstName: "C", lastName: "Three" }),
      creator("author", { firstName: "A", lastName: "One" }),
      creator("editor", { firstName: "B", lastName: "Two" }),
    ],
  });
  assert.equal(insertedAtFront.creators.orderChanged, false);
  assert.equal(insertedAtFront.creators.added, 1);
  assert.equal(insertedAtFront.creators.removed, 0);

  const three = register(
    makeItem({
      key: "FIXD0002",
      fields: { title: "Prior" },
      creators: [
        ...currentAuthors,
        { creatorTypeID: 1, firstName: "C", lastName: "Three" },
      ],
    }),
  );
  const removedWithReorder = await plan(three.key, {
    creators: [
      creator("author", { firstName: "C", lastName: "Three" }),
      creator("editor", { firstName: "B", lastName: "Two" }),
    ],
  });
  assert.equal(removedWithReorder.creators.action, "change");
  assert.equal(removedWithReorder.creators.orderChanged, true);
  assert.equal(removedWithReorder.summary.creatorOrderChanged, true);
  assert.equal(removedWithReorder.creators.roleChanged, false);
  assert.equal(removedWithReorder.creators.added, 0);
  assert.equal(removedWithReorder.creators.removed, 1);

  const protectedReorder = await plan(item.key, {
    creators: [
      creator("editor", { firstName: "B", lastName: "Two" }),
      creator("author", { firstName: "A", lastName: "One" }),
      creator("author", { firstName: "C", lastName: "Three" }),
    ],
    protectedCreators: true,
  });
  assert.equal(protectedReorder.creators.action, "protected");
  assert.equal(protectedReorder.creators.orderChanged, false);
  assert.equal(protectedReorder.summary.creatorOrderChanged, false);
  assert.equal(protectedReorder.creators.roleChanged, false);

  const organizationItem = register(
    makeItem({
      key: "FIXD0003",
      fields: { title: "Prior" },
      creators: [
        { creatorTypeID: 1, firstName: "", lastName: "Org X", fieldMode: 1 },
        { creatorTypeID: 1, firstName: "Same", lastName: "Name" },
      ],
    }),
  );
  const organizationSwap = await plan(organizationItem.key, {
    creators: [
      creator("editor", { name: "Org X" }),
      creator("author", { firstName: "Same", lastName: "Name" }),
    ],
  });
  assert.equal(organizationSwap.creators.current[0].kind, "organization");
  assert.equal(organizationSwap.creators.roleChanged, true);
  assert.equal(organizationSwap.creators.orderChanged, false);
  assert.equal(organizationSwap.creators.added, 1);
  assert.equal(organizationSwap.creators.removed, 1);

  const duplicateIdentity = register(
    makeItem({
      key: "FIXD0004",
      fields: { title: "Prior" },
      creators: [
        { creatorTypeID: 1, firstName: "Same", lastName: "Name" },
        { creatorTypeID: 2, firstName: "Same", lastName: "Name" },
      ],
    }),
  );
  const duplicateSwap = await plan(duplicateIdentity.key, {
    creators: [
      creator("editor", { firstName: "Same", lastName: "Name" }),
      creator("author", { firstName: "Same", lastName: "Name" }),
    ],
  });
  assert.equal(duplicateSwap.creators.action, "change");
  assert.equal(duplicateSwap.creators.roleChanged, true);
  assert.equal(duplicateSwap.creators.orderChanged, false);
  assert.equal(duplicateSwap.creators.added, 0);
  assert.equal(duplicateSwap.creators.removed, 0);

  const duplicates = register(
    makeItem({
      key: "FIXD0005",
      fields: { title: "Prior" },
      creators: [
        { creatorTypeID: 1, firstName: "Dup", lastName: "Author" },
        { creatorTypeID: 1, firstName: "Dup", lastName: "Author" },
        { creatorTypeID: 2, firstName: "B", lastName: "Two" },
      ],
    }),
  );
  const duplicateReorder = await plan(duplicates.key, {
    creators: [
      creator("author", { firstName: "Dup", lastName: "Author" }),
      creator("editor", { firstName: "B", lastName: "Two" }),
      creator("author", { firstName: "Dup", lastName: "Author" }),
    ],
  });
  assert.equal(duplicateReorder.creators.action, "change");
  assert.equal(duplicateReorder.creators.orderChanged, true);
  assert.equal(duplicateReorder.creators.roleChanged, false);
  assert.equal(duplicateReorder.creators.added, 0);
  assert.equal(duplicateReorder.creators.removed, 0);

  const duplicateAdd = await plan(duplicates.key, {
    creators: [
      creator("author", { firstName: "Dup", lastName: "Author" }),
      creator("author", { firstName: "Dup", lastName: "Author" }),
      creator("author", { firstName: "Dup", lastName: "Author" }),
      creator("editor", { firstName: "B", lastName: "Two" }),
    ],
  });
  assert.equal(duplicateAdd.creators.orderChanged, false);
  assert.equal(duplicateAdd.creators.roleChanged, false);
  assert.equal(duplicateAdd.creators.added, 1);
  assert.equal(duplicateAdd.creators.removed, 0);
  assert.deepEqual(duplicateAdd.creators.duplicateNames, [{ name: "Dup Author", count: 3 }]);
});
