import { formatItemBrief } from "./itemFormatter";
import { isProtectedTagName } from "./tagWrite";

type Json = Record<string, any>;

export const TAG_ITEM_COUNT_SCOPE =
  "Distinct item-tag associations in the selected library for the same tag and type, including trashed items and all taggable item types.";

export function isSavedSearchKeyProvided(args: Json): boolean {
  return (
    !!args &&
    Object.prototype.hasOwnProperty.call(args, "savedSearchKey") &&
    args.savedSearchKey !== undefined
  );
}

export function assertValidSavedSearchKey(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("savedSearchKey must be a non-empty string");
  }
  return value;
}

function resolveLibraryID(args: Json): number {
  const raw = args?.libraryID;
  const id =
    raw === undefined
      ? (Zotero as any).Libraries.userLibraryID
      : raw;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Invalid libraryID");
  }
  const libraries = (Zotero as any).Libraries;
  if (typeof libraries?.get === "function" && !libraries.get(id)) {
    throw new Error("Unknown library: " + id);
  }
  return id;
}

function parsePagination(
  args: Json,
  defaultLimit = 100,
  maxLimit = 500,
  allowZeroFallback = false,
): { limit: number; offset: number } {
  const rawLimit = args?.limit;
  let limit: number;
  if (rawLimit === undefined || (allowZeroFallback && rawLimit === 0)) {
    limit = defaultLimit;
  } else {
    if (
      typeof rawLimit !== "number" ||
      !Number.isInteger(rawLimit) ||
      rawLimit <= 0
    ) {
      throw new Error("limit must be a positive integer");
    }
    limit = rawLimit;
  }
  limit = Math.min(limit, maxLimit);
  const rawOffset = args?.offset;
  let offset = 0;
  if (rawOffset !== undefined) {
    if (
      typeof rawOffset !== "number" ||
      !Number.isInteger(rawOffset) ||
      rawOffset < 0
    ) {
      throw new Error("offset must be a non-negative integer");
    }
    offset = rawOffset;
  }
  return { limit, offset };
}

export async function getTags(args: Json = {}): Promise<Json> {
  const libraryID = resolveLibraryID(args);
  if (args.q !== undefined && typeof args.q !== "string") {
    throw new Error("q must be a string");
  }
  const q = args.q === undefined ? "" : (args.q as string);
  const { limit, offset } = parsePagination(args);
  const tagsApi = (Zotero as any).Tags;
  if (!tagsApi || typeof tagsApi.getAll !== "function") {
    throw new Error("Tag registry unavailable");
  }
  const raw = await tagsApi.getAll(libraryID);
  if (typeof tagsApi.getColors !== "function") {
    throw new Error("Tag colors unavailable");
  }
  let colorSource: any;
  try {
    colorSource = await tagsApi.getColors(libraryID);
  } catch {
    throw new Error("Tag colors unavailable");
  }
  if (
    !colorSource ||
    typeof colorSource !== "object" ||
    Array.isArray(colorSource) ||
    typeof colorSource.forEach !== "function"
  ) {
    throw new Error("Tag colors unavailable");
  }
  const colorEntries: Array<{ tag: string; color: string; position: number }> = [];
  try {
    colorSource.forEach((value: any, key: any) => {
      if (
        typeof key !== "string" ||
        !key ||
        !value ||
        typeof value !== "object" ||
        typeof value.color !== "string" ||
        !Number.isInteger(value.position) ||
        value.position < 0
      ) {
        throw new Error("shape");
      }
      colorEntries.push({
        tag: key.normalize("NFC"),
        color: value.color,
        position: value.position,
      });
    });
  } catch {
    throw new Error("Tag colors unavailable");
  }
  if (colorEntries.length > 9) {
    throw new Error("Tag colors unavailable");
  }
  colorEntries.sort((a, b) => a.position - b.position);
  const colorByName = new Map<string, { color: string; position: number }>();
  for (let index = 0; index < colorEntries.length; index++) {
    const entry = colorEntries[index];
    if (entry.position !== index || colorByName.has(entry.tag)) {
      throw new Error("Tag colors unavailable");
    }
    colorByName.set(entry.tag, {
      color: entry.color,
      position: entry.position,
    });
  }
  const coloredTags = colorEntries.map((entry) => ({
    tag: entry.tag,
    color: entry.color,
    position: entry.position,
    protected: isProtectedTagName(entry.tag),
  }));
  const seen = new Set<string>();
  const entries: Array<{ tag: string; type: 0 | 1 }> = [];
  for (const row of Array.isArray(raw) ? raw : []) {
    if (!row || typeof row.tag !== "string" || row.tag.length === 0) continue;
    const type: 0 | 1 = row.type === 1 || row.type === "1" ? 1 : 0;
    const dedupeKey = type + "\u0000" + row.tag;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ tag: row.tag, type });
  }
  const needle = q.toLowerCase();
  const filtered = entries.filter(
    (entry) => !needle || entry.tag.toLowerCase().includes(needle),
  );
  filtered.sort((a, b) => {
    if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
    return a.type - b.type;
  });
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);
  const rows =
    page.length && typeof tagsApi.toResponseJSON === "function"
      ? await tagsApi.toResponseJSON(
          libraryID,
          page.map((entry) => ({ tag: entry.tag, type: entry.type })),
        )
      : [];
  const tagRows = page.map((entry, index) => {
    const meta = Array.isArray(rows) ? rows[index]?.meta : undefined;
    const count = Number(meta?.numItems);
    const colorInfo = colorByName.get(entry.tag.normalize("NFC")) ?? null;
    return {
      tag: entry.tag,
      type: entry.type,
      typeLabel: entry.type === 1 ? "automatic" : "manual",
      itemCount: Number.isFinite(count) && count >= 0 ? count : 0,
      protected: isProtectedTagName(entry.tag.normalize("NFC")),
      color: colorInfo ? colorInfo.color : null,
      position: colorInfo ? colorInfo.position : null,
    };
  });
  return {
    libraryID,
    itemCountScope: TAG_ITEM_COUNT_SCOPE,
    tags: tagRows,
    coloredTags,
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
    },
  };
}

function localizedItemTypeName(id: number, name: string): string {
  try {
    const label = (Zotero as any).ItemTypes.getLocalizedString(id);
    if (typeof label === "string" && label.length) return label;
  } catch {
    // fall through to the programmatic name
  }
  return name;
}

function readValidFields(itemTypeID: number): Array<Json> {
  const api = (Zotero as any).ItemFields;
  let ids: any[] = [];
  try {
    ids = api?.getItemTypeFields ? api.getItemTypeFields(itemTypeID) : [];
  } catch {
    ids = [];
  }
  const fields: Array<Json> = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    let name = "";
    try {
      name = api.getName(id);
    } catch {
      name = "";
    }
    if (typeof name !== "string" || !name) continue;
    let localizedName = "";
    try {
      localizedName = api.getLocalizedString(id);
    } catch {
      localizedName = "";
    }
    fields.push({
      id,
      name,
      localizedName:
        typeof localizedName === "string" && localizedName
          ? localizedName
          : name,
    });
  }
  return fields;
}

function readCreatorTypes(itemTypeID: number): Array<Json> {
  const api = (Zotero as any).CreatorTypes;
  let list: any[] = [];
  try {
    list = api?.getTypesForItemType ? api.getTypesForItemType(itemTypeID) : [];
  } catch {
    list = [];
  }
  let primaryId: any = null;
  try {
    primaryId = api?.getPrimaryIDForType
      ? api.getPrimaryIDForType(itemTypeID)
      : null;
  } catch {
    primaryId = null;
  }
  const roles: Array<Json> = [];
  for (const creatorType of Array.isArray(list) ? list : []) {
    if (
      !creatorType ||
      typeof creatorType.name !== "string" ||
      !creatorType.name
    ) {
      continue;
    }
    let localizedName = "";
    try {
      localizedName = api.getLocalizedString(creatorType.name);
    } catch {
      try {
        localizedName = api.getLocalizedString(creatorType.id);
      } catch {
        localizedName = "";
      }
    }
    roles.push({
      id: creatorType.id,
      name: creatorType.name,
      localizedName:
        typeof localizedName === "string" && localizedName
          ? localizedName
          : creatorType.name,
      primary:
        primaryId !== null &&
        primaryId !== false &&
        creatorType.id === primaryId,
    });
  }
  return roles;
}

export async function getItemTypes(args: Json = {}): Promise<Json> {
  const api = (Zotero as any).ItemTypes;
  if (!api || typeof api.getTypes !== "function") {
    throw new Error("Item type registry unavailable");
  }
  const allTypes = api.getTypes();
  if (!Array.isArray(allTypes)) {
    throw new Error("Item type registry unavailable");
  }
  const byId = new Map<number, any>();
  const byName = new Map<string, any>();
  for (const type of allTypes) {
    if (!type || typeof type.id !== "number" || typeof type.name !== "string") {
      continue;
    }
    byId.set(type.id, type);
    byName.set(type.name, type);
  }

  if (args.itemType !== undefined) {
    if (typeof args.itemType !== "string" || !args.itemType.length) {
      throw new Error("Invalid itemType");
    }
  }
  if (args.itemTypeID !== undefined) {
    if (
      typeof args.itemTypeID !== "number" ||
      !Number.isSafeInteger(args.itemTypeID) ||
      args.itemTypeID <= 0
    ) {
      throw new Error("Invalid itemTypeID");
    }
  }
  let selected: any = null;
  if (args.itemType !== undefined) {
    selected = byName.get(args.itemType as string) || null;
    if (!selected) {
      throw new Error("Unknown item type: " + args.itemType);
    }
  }
  if (args.itemTypeID !== undefined) {
    const byIdType = byId.get(args.itemTypeID as number);
    if (!byIdType) {
      throw new Error("Unknown item type ID: " + args.itemTypeID);
    }
    if (selected && selected.id !== byIdType.id) {
      throw new Error("Conflicting itemType and itemTypeID");
    }
    selected = byIdType;
  }
  if (
    args.includeFields !== undefined &&
    typeof args.includeFields !== "boolean"
  ) {
    throw new Error("includeFields must be a boolean");
  }
  if (
    args.includeCreatorTypes !== undefined &&
    typeof args.includeCreatorTypes !== "boolean"
  ) {
    throw new Error("includeCreatorTypes must be a boolean");
  }
  const single = selected !== null;
  const includeFields =
    args.includeFields === undefined ? single : args.includeFields === true;
  const includeCreatorTypes =
    args.includeCreatorTypes === undefined
      ? single
      : args.includeCreatorTypes === true;

  const hiddenIds = new Set<number>();
  const hiddenNames = new Set<string>();
  try {
    const hidden = api.getHiddenTypes();
    if (Array.isArray(hidden) && hidden.length) {
      for (const entry of hidden) {
        if (entry && typeof entry.id === "number") hiddenIds.add(entry.id);
        if (entry && typeof entry.name === "string")
          hiddenNames.add(entry.name);
      }
    }
  } catch {
    // fall back to the stable built-in hidden type names below
  }
  if (!hiddenIds.size && !hiddenNames.size) {
    for (const name of ["webpage", "attachment", "note", "annotation"]) {
      hiddenNames.add(name);
    }
  }

  const selectedTypes = single
    ? [selected]
    : [...byId.values()].sort((a, b) => a.id - b.id);
  const creatorApi = (Zotero as any).CreatorTypes;
  const itemTypes = selectedTypes.map((type) => {
    const fields = readValidFields(type.id);
    const creatorTypes = readCreatorTypes(type.id);
    let hasCreators = creatorTypes.length > 0;
    try {
      if (typeof creatorApi?.itemTypeHasCreators === "function") {
        hasCreators = !!creatorApi.itemTypeHasCreators(type.id);
      }
    } catch {
      // keep the derived value
    }
    const name = type.name as string;
    const kind =
      name === "attachment"
        ? "attachment"
        : name === "note"
          ? "note"
          : name === "annotation"
            ? "annotation"
            : "regular";
    const row: Json = {
      id: type.id,
      name,
      localizedName: localizedItemTypeName(type.id, name),
      custom: !!type.custom,
      kind,
      hidden: hiddenIds.has(type.id) || hiddenNames.has(name),
      hasCreators,
      fieldCount: fields.length,
      creatorTypeCount: creatorTypes.length,
    };
    if (includeFields) row.fields = fields;
    if (includeCreatorTypes) row.creatorTypes = creatorTypes;
    return row;
  });

  return { itemTypes, total: itemTypes.length };
}

async function loadSearchData(search: any): Promise<void> {
  if (search && typeof search.loadAllData === "function") {
    await search.loadAllData();
  } else if (search && typeof search.loadDataType === "function") {
    await search.loadDataType("conditions");
  }
}

async function findSavedSearch(
  libraryID: number,
  key: string,
): Promise<any | false> {
  const api = (Zotero as any).Searches;
  if (!api) return false;
  let search: any = false;
  if (typeof api.getByLibraryAndKeyAsync === "function") {
    search = await api.getByLibraryAndKeyAsync(libraryID, key);
  }
  if (!search && typeof api.getAll === "function") {
    const all = await api.getAll(libraryID);
    search =
      (Array.isArray(all) ? all : []).find(
        (entry: any) => entry && entry.key === key,
      ) || false;
  }
  return search || false;
}

async function readStoredConditions(searchID: number): Promise<any[]> {
  const db = (Zotero as any).DB;
  if (!db || typeof db.queryAsync !== "function") {
    throw new Error("Saved search condition inspection unavailable");
  }
  let rows: any;
  try {
    rows = await db.queryAsync(
      "SELECT searchConditionID, condition, operator, value FROM savedSearchConditions WHERE savedSearchID=? ORDER BY searchConditionID",
      [searchID],
    );
  } catch {
    throw new Error("Unable to inspect saved search conditions");
  }
  if (!Array.isArray(rows)) {
    throw new Error("Unable to inspect saved search conditions");
  }
  return rows;
}

function inspectStoredCondition(row: any): Json {
  const rawCondition = row?.condition == null ? "" : String(row.condition);
  const rawOperator = row?.operator == null ? "" : String(row.operator);
  let name = rawCondition;
  let mode: string | null = null;
  try {
    const parser = (Zotero as any).SearchConditions?.parseCondition;
    if (typeof parser === "function") {
      const parsed = parser(rawCondition);
      name = String(parsed?.[0] ?? rawCondition);
      mode = parsed?.[1] ? String(parsed[1]) : null;
    } else {
      const pos = rawCondition.indexOf("/");
      if (pos >= 0) {
        name = rawCondition.slice(0, pos);
        mode = rawCondition.slice(pos + 1) || null;
      }
    }
  } catch {
    // keep the raw condition name
  }
  // Zotero's native loader migrates this obsolete condition to note and
  // appends a resultLevel=item condition. Validate the migrated condition.
  const migratedName = name === "childNote" ? "note" : name;
  const base = {
    condition: migratedName,
    mode,
    operator: rawOperator,
    value: row?.value == null ? "" : String(row.value),
  };
  const definitions = (Zotero as any).SearchConditions;
  let definition: any;
  try {
    definition =
      typeof definitions?.get === "function"
        ? definitions.get(migratedName)
        : undefined;
  } catch {
    definition = undefined;
  }
  if (!definition) {
    return { supported: false, ...base, reason: "unknown_condition" };
  }
  if (definition.noLoad) {
    return { supported: false, ...base, reason: "not_loadable" };
  }
  let operatorOk = true;
  try {
    if (typeof definitions?.hasOperator === "function") {
      operatorOk = !!definitions.hasOperator(migratedName, rawOperator);
    }
  } catch {
    operatorOk = false;
  }
  if (!operatorOk) {
    return { supported: false, ...base, reason: "unsupported_operator" };
  }
  return { supported: true };
}

function readNativeConditions(search: any): Array<Json> {
  if (!search || typeof search.getConditions !== "function") {
    throw new Error("Unable to read saved search conditions");
  }
  let raw: any;
  try {
    raw = search.getConditions();
  } catch {
    throw new Error("Unable to read saved search conditions");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Unable to read saved search conditions");
  }
  const values = Object.values(raw);
  if (values.some((condition) => !condition || typeof condition !== "object")) {
    throw new Error("Unable to read saved search conditions");
  }
  const list = values.map((condition: any) => ({
    numericId: Number(condition?.id),
    condition: String(condition?.condition ?? ""),
    mode:
      condition?.mode === false ||
      condition?.mode === null ||
      condition?.mode === undefined ||
      condition?.mode === ""
        ? null
        : String(condition.mode),
    operator: String(condition?.operator ?? ""),
    value:
      condition?.value === null || condition?.value === undefined
        ? ""
        : String(condition.value),
  }));
  list.sort((a, b) => {
    if (Number.isFinite(a.numericId) && Number.isFinite(b.numericId)) {
      return a.numericId - b.numericId;
    }
    return 0;
  });
  return list.map(({ numericId, ...condition }) => condition);
}

function deriveJoinMode(conditions: Array<Json>): "all" | "any" {
  const join = conditions.find((condition) => condition.condition === "joinMode");
  return join && join.operator === "any" ? "any" : "all";
}

async function describeSavedSearch(search: any): Promise<Json> {
  await loadSearchData(search);
  const id = search.id;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0
  ) {
    throw new Error("Saved search is missing an ID");
  }
  const conditions = readNativeConditions(search);
  const stored = await readStoredConditions(id);
  const unsupportedConditions: Array<Json> = [];
  for (const row of stored) {
    const check = inspectStoredCondition(row);
    if (check.supported === false) {
      const { supported, ...details } = check;
      unsupportedConditions.push(details);
    }
  }
  return {
    id,
    key: search.key,
    libraryID: search.libraryID,
    name: search.name,
    deleted: !!search.deleted,
    joinMode: deriveJoinMode(conditions),
    supported: unsupportedConditions.length === 0,
    conditionCount: conditions.length,
    unsupportedConditionCount: unsupportedConditions.length,
    conditions,
    unsupportedConditions,
  };
}

export async function getSavedSearches(args: Json = {}): Promise<Json> {
  const libraryID = resolveLibraryID(args);
  const { limit, offset } = parsePagination(args);
  const savedSearchKey = isSavedSearchKeyProvided(args)
    ? assertValidSavedSearchKey(args.savedSearchKey)
    : null;
  const api = (Zotero as any).Searches;
  if (!api) throw new Error("Saved searches unavailable");

  if (savedSearchKey !== null) {
    const search = await findSavedSearch(libraryID, savedSearchKey);
    if (!search || search.libraryID !== libraryID) {
      throw new Error("Saved search not found in selected library");
    }
    const row = await describeSavedSearch(search);
    return {
      libraryID,
      savedSearches: [row],
      pagination: { limit: 1, offset: 0, total: 1, hasMore: false },
    };
  }

  const raw = await api.getAll(libraryID);
  const active: any[] = [];
  for (const search of Array.isArray(raw) ? raw : []) {
    if (!search || search.libraryID !== libraryID) continue;
    await loadSearchData(search);
    if (search.deleted) continue;
    active.push(search);
  }
  active.sort((a, b) => {
    const nameA = String(a.name ?? "");
    const nameB = String(b.name ?? "");
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    const keyA = String(a.key ?? "");
    const keyB = String(b.key ?? "");
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });
  const total = active.length;
  const page = active.slice(offset, offset + limit);
  const savedSearches: Array<Json> = [];
  for (const search of page) {
    savedSearches.push(await describeSavedSearch(search));
  }
  return {
    libraryID,
    savedSearches,
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
    },
  };
}

export async function executeSavedSearch(
  args: Json = {},
  options: { defaultLimit?: number } = {},
): Promise<Json> {
  const startedAt = Date.now();
  const libraryID = resolveLibraryID(args);
  if (!isSavedSearchKeyProvided(args)) {
    throw new Error("savedSearchKey is required");
  }
  const key = assertValidSavedSearchKey(args.savedSearchKey);
  const allowed = new Set([
    "savedSearchKey",
    "savedSearchID",
    "libraryID",
    "libraryRef",
    "limit",
    "offset",
    "mode",
  ]);
  for (const key of Object.keys(args || {})) {
    if (!allowed.has(key) && args[key] !== undefined) {
      throw new Error(
        "Cannot combine saved search execution with other search parameters: " +
          key,
      );
    }
  }
  const { limit, offset } = parsePagination(
    args,
    options.defaultLimit ?? 100,
    500,
    true,
  );
  const search = await findSavedSearch(libraryID, key);
  if (!search || search.libraryID !== libraryID) {
    throw new Error("Saved search not found in selected library");
  }
  await loadSearchData(search);
  if (search.deleted) {
    throw new Error("Saved search is in the trash");
  }
  const id = search.id;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0
  ) {
    throw new Error("Saved search is missing an ID");
  }
  const stored = await readStoredConditions(id);
  const unsupported: Array<Json> = [];
  for (const row of stored) {
    const check = inspectStoredCondition(row);
    if (check.supported === false) unsupported.push(check);
  }
  if (unsupported.length) {
    const names = [
      ...new Set(unsupported.map((item) => String(item.condition))),
    ].join(", ");
    throw new Error("Unsupported saved search condition: " + names);
  }
  const conditions = readNativeConditions(search);
  const joinMode = deriveJoinMode(conditions);
  let matched: any;
  try {
    if (typeof search.search !== "function") {
      throw new Error("native search unavailable");
    }
    matched = await search.search();
  } catch {
    throw new Error("Saved search execution failed");
  }
  if (
    !Array.isArray(matched) ||
    matched.some(
      (value: any) =>
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0,
    ) ||
    new Set(matched).size !== matched.length
  ) {
    throw new Error("Saved search returned an invalid result");
  }
  const matchedIDs = matched
    .slice()
    .sort((a: number, b: number) => a - b);
  const matchedItems = new Map<number, any>();
  for (let index = 0; index < matchedIDs.length; index += 500) {
    const chunk = matchedIDs.slice(index, index + 500);
    const loaded = await (Zotero as any).Items.getAsync(chunk);
    if (!Array.isArray(loaded)) {
      throw new Error("Saved search returned an invalid result");
    }
    for (const item of loaded) {
      if (item && typeof item.id === "number") {
        matchedItems.set(item.id, item);
      }
    }
  }
  for (const idValue of matchedIDs) {
    const item = matchedItems.get(idValue);
    if (!item) {
      throw new Error("Saved search returned an invalid result");
    }
    if (item.libraryID !== libraryID) {
      throw new Error("Saved search returned items outside the selected library");
    }
  }
  const total = matchedIDs.length;
  const pageIDs = matchedIDs.slice(offset, offset + limit);
  const orderedItems = pageIDs.map((idValue) => matchedItems.get(idValue));
  const results = orderedItems.map((item) => formatItemBrief(item));
  return {
    query: { savedSearchKey: key, libraryID, limit, offset },
    savedSearch: {
      id,
      key: search.key,
      libraryID: search.libraryID,
      name: search.name,
      joinMode,
      conditionCount: conditions.length,
    },
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
    },
    searchTime: `${Date.now() - startedAt}ms`,
    results,
  };
}
