import { formatItemBrief } from "./itemFormatter";

type Json = Record<string, any>;

export const MAX_CONDITION_DEPTH = 8;
export const MAX_CONDITION_NODES = 100;

const TEXT_FIELDS = new Set(["title", "author", "creator", "tag"]);
const TEXT_OPERATORS = new Set([
  "is",
  "isNot",
  "contains",
  "doesNotContain",
  "startsWith",
  "endsWith",
]);
const ITEM_TYPE_OPERATORS = new Set(["is", "isNot"]);
const COLLECTION_OPERATORS = new Set(["is", "isNot"]);
const YEAR_OPERATORS = new Set(["is", "isNot", "lt", "lte", "gt", "gte"]);
const BOOLEAN_FIELDS = new Set(["unfiled", "hasTags", "hasPDF"]);
const TIME_FIELDS = new Set(["dateAdded", "dateModified"]);
const TIME_OPERATORS = new Set(["gte", "gt", "lte", "lt"]);
const TRASH_SCOPES = new Set(["active", "trashed", "all"]);
const ISO_TIMESTAMP_WITH_ZONE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;
const NATIVE_SQL_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;
const CONDITION_SORT_FIELDS = new Set([
  "date",
  "year",
  "title",
  "creator",
  "dateAdded",
  "dateModified",
]);
const ALLOWED_SEARCH_ARGUMENTS = new Set([
  "conditions",
  "libraryID",
  "limit",
  "offset",
  "mode",
  "sort",
  "direction",
  "trashScope",
]);

type ConditionLeaf = {
  type: "leaf";
  field: string;
  operator: string;
  value?: any;
  collectionKey?: string;
  collectionID?: number;
  collectionId?: number;
  timeMs?: number;
  path: string;
};

type ConditionNode =
  | { type: "all" | "any"; children: ConditionNode[]; path: string }
  | { type: "not"; child: ConditionNode; path: string }
  | ConditionLeaf;

function hasOwn(value: any, key: string): boolean {
  return !!value && Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value: any): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isConditionParameterProvided(args: Json): boolean {
  return hasOwn(args, "conditions") && args.conditions !== undefined;
}

export function isTrashScopeParameterProvided(args: Json): boolean {
  return hasOwn(args, "trashScope") && args.trashScope !== undefined;
}

function parseTrashScope(args: Json): "active" | "trashed" | "all" {
  const raw = args?.trashScope;
  if (raw === undefined) return "active";
  if (typeof raw !== "string" || !TRASH_SCOPES.has(raw)) {
    throw new Error(
      'Invalid trashScope: expected one of "active", "trashed" or "all"',
    );
  }
  return raw as "active" | "trashed" | "all";
}

function calendarToUtcMillis(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
): number | null {
  if (
    year < 1 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }
  return date.getTime();
}

function parseZonedIsoTimestamp(value: any): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_TIMESTAMP_WITH_ZONE.exec(value);
  if (!match) return null;
  const [, ys, mos, ds, hs, mis, ss, frac, zone] = match;
  const millisecond = frac ? parseInt(frac.padEnd(3, "0"), 10) : 0;
  const local = calendarToUtcMillis(
    Number(ys),
    Number(mos),
    Number(ds),
    Number(hs),
    Number(mis),
    Number(ss),
    millisecond,
  );
  if (local === null) return null;
  if (zone === "Z") return local;
  const sign = zone[0] === "+" ? 1 : -1;
  const offsetHours = Number(zone.slice(1, 3));
  const offsetMinutes = Number(zone.slice(4, 6));
  if (
    offsetHours > 14 ||
    offsetMinutes > 59 ||
    (offsetHours === 14 && offsetMinutes !== 0)
  ) {
    return null;
  }
  return local - sign * (offsetHours * 60 + offsetMinutes) * 60000;
}

function parseNativeTimestamp(raw: any): number | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const match = NATIVE_SQL_TIMESTAMP.exec(raw);
  if (!match) return parseZonedIsoTimestamp(raw);
  const [, ys, mos, ds, hs, mis, ss, frac] = match;
  const millisecond = frac ? parseInt(frac.padEnd(3, "0"), 10) : 0;
  return calendarToUtcMillis(
    Number(ys),
    Number(mos),
    Number(ds),
    Number(hs),
    Number(mis),
    Number(ss),
    millisecond,
  );
}

function resolveLibraryID(args: Json): number {
  const raw = args?.libraryID;
  const id =
    raw === undefined ? (Zotero as any).Libraries.userLibraryID : raw;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Invalid libraryID");
  }
  const libraries = (Zotero as any).Libraries;
  if (typeof libraries?.get === "function" && !libraries.get(id)) {
    throw new Error("Unknown library: " + id);
  }
  return id;
}

function parsePagination(args: Json, defaultLimit: number) {
  const rawLimit = args.limit;
  let limit: number;
  if (rawLimit === undefined || rawLimit === 0 || rawLimit === "0") {
    limit = defaultLimit;
  } else if (
    typeof rawLimit === "number" &&
    Number.isInteger(rawLimit) &&
    rawLimit > 0
  ) {
    limit = rawLimit;
  } else if (
    typeof rawLimit === "string" &&
    /^[1-9]\d*$/.test(rawLimit)
  ) {
    limit = parseInt(rawLimit, 10);
  } else {
    throw new Error("limit must be a positive integer");
  }
  limit = Math.min(limit, 500);

  const rawOffset = args.offset;
  let offset = 0;
  if (rawOffset !== undefined) {
    if (
      typeof rawOffset === "number" &&
      Number.isInteger(rawOffset) &&
      rawOffset >= 0
    ) {
      offset = rawOffset;
    } else if (typeof rawOffset === "string" && /^\d+$/.test(rawOffset)) {
      offset = parseInt(rawOffset, 10);
    } else {
      throw new Error("offset must be a non-negative integer");
    }
  }
  return { limit, offset };
}

function parseSort(args: Json) {
  const sort = args.sort === undefined ? "dateAdded" : args.sort;
  if (typeof sort !== "string" || !CONDITION_SORT_FIELDS.has(sort)) {
    throw new Error(
      "Unsupported sort for conditions: " +
        String(sort) +
        ". Use one of date, year, title, creator, dateAdded, dateModified.",
    );
  }
  const direction = args.direction === undefined ? "desc" : args.direction;
  if (direction !== "asc" && direction !== "desc") {
    throw new Error(
      "Unsupported sort direction for conditions: " + String(direction),
    );
  }
  return { sort, direction };
}

function validateTextValue(field: string, node: any, path: string): string {
  if (!hasOwn(node, "value")) {
    throw new Error(
      'Condition field "' + field + '" requires value at ' + path,
    );
  }
  const value = node.value;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      'Invalid value for field "' +
        field +
        '" at ' +
        path +
        ": expected a non-empty string",
    );
  }
  return value;
}

function validateLeaf(node: Json, path: string): ConditionLeaf {
  if (
    typeof node.field !== "string" ||
    node.field.trim().length === 0
  ) {
    throw new Error(
      "Condition field at " + path + " must be a non-empty string",
    );
  }
  if (
    typeof node.operator !== "string" ||
    node.operator.trim().length === 0
  ) {
    throw new Error(
      "Condition operator at " + path + " must be a non-empty string",
    );
  }
  const field = node.field;
  const operator = node.operator;
  if (
    !TEXT_FIELDS.has(field) &&
    field !== "itemType" &&
    field !== "year" &&
    field !== "collection" &&
    !BOOLEAN_FIELDS.has(field) &&
    !TIME_FIELDS.has(field)
  ) {
    throw new Error("Unknown condition field at " + path + ": " + field);
  }
  const allowedLeafProperties = new Set(["field", "operator", "value"]);
  if (field === "collection") allowedLeafProperties.add("collectionID");
  for (const key of Object.keys(node)) {
    if (!allowedLeafProperties.has(key)) {
      throw new Error(
        "Unknown condition property at " + path + ": " + key,
      );
    }
  }

  if (TEXT_FIELDS.has(field)) {
    if (!TEXT_OPERATORS.has(operator)) {
      throw new Error(
        'Unsupported operator "' +
          operator +
          '" for field "' +
          field +
          '" at ' +
          path,
      );
    }
    return {
      type: "leaf",
      field,
      operator,
      value: validateTextValue(field, node, path),
      path,
    };
  }

  if (BOOLEAN_FIELDS.has(field)) {
    if (operator !== "is") {
      throw new Error(
        'Unsupported operator "' +
          operator +
          '" for field "' +
          field +
          '" at ' +
          path,
      );
    }
    if (!hasOwn(node, "value")) {
      throw new Error(
        'Condition field "' + field + '" requires value at ' + path,
      );
    }
    const value = node.value;
    if (typeof value !== "boolean") {
      throw new Error(
        'Invalid value for field "' +
          field +
          '" at ' +
          path +
          ": expected a boolean",
      );
    }
    return { type: "leaf", field, operator, value, path };
  }

  if (TIME_FIELDS.has(field)) {
    if (!TIME_OPERATORS.has(operator)) {
      throw new Error(
        'Unsupported operator "' +
          operator +
          '" for field "' +
          field +
          '" at ' +
          path,
      );
    }
    if (!hasOwn(node, "value")) {
      throw new Error(
        'Condition field "' + field + '" requires value at ' + path,
      );
    }
    const value = node.value;
    const timeMs = parseZonedIsoTimestamp(value);
    if (timeMs === null) {
      throw new Error(
        'Invalid value for field "' +
          field +
          '" at ' +
          path +
          ": expected an ISO 8601 date-time string with an explicit timezone offset",
      );
    }
    return { type: "leaf", field, operator, value, timeMs, path };
  }

  if (field === "itemType") {
    if (!ITEM_TYPE_OPERATORS.has(operator)) {
      throw new Error(
        'Unsupported operator "' +
          operator +
          '" for field "itemType" at ' +
          path,
      );
    }
    const value = validateTextValue(field, node, path);
    let typeID: any = false;
    let canonicalName: any = "";
    try {
      typeID = (Zotero as any).ItemTypes?.getID?.(value);
      if (typeID) {
        canonicalName = (Zotero as any).ItemTypes?.getName?.(typeID);
      }
    } catch {
      typeID = false;
      canonicalName = "";
    }
    if (
      !typeID ||
      typeof canonicalName !== "string" ||
      canonicalName.length === 0 ||
      canonicalName !== value
    ) {
      throw new Error(
        "Unknown item type in condition at " + path + ": " + value,
      );
    }
    return { type: "leaf", field, operator, value: canonicalName, path };
  }

  if (field === "year") {
    if (!YEAR_OPERATORS.has(operator)) {
      throw new Error(
        'Unsupported operator "' +
          operator +
          '" for field "year" at ' +
          path,
      );
    }
    if (!hasOwn(node, "value")) {
      throw new Error('Condition field "year" requires value at ' + path);
    }
    const value = node.value;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > 9999
    ) {
      throw new Error(
        'Invalid value for field "year" at ' +
          path +
          ": expected an integer between 1 and 9999",
      );
    }
    return { type: "leaf", field, operator, value, path };
  }

  // collection
  if (!COLLECTION_OPERATORS.has(operator)) {
    throw new Error(
      'Unsupported operator "' +
        operator +
        '" for field "collection" at ' +
        path,
    );
  }
  const hasValue = hasOwn(node, "value");
  const hasID = hasOwn(node, "collectionID");
  if (!hasValue && !hasID) {
    throw new Error(
      "Collection condition at " + path + " requires value or collectionID",
    );
  }
  let collectionKey: string | undefined;
  let collectionID: number | undefined;
  if (hasValue) {
    const value = node.value;
    if (typeof value === "string" && value.trim().length > 0) {
      collectionKey = value;
    } else if (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0
    ) {
      collectionID = value;
    } else {
      throw new Error(
        "Invalid collection value at " +
          path +
          ": expected a non-empty collection key or positive integer ID",
      );
    }
  }
  if (hasID) {
    const id = node.collectionID;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0
    ) {
      throw new Error(
        "Invalid collectionID at " +
          path +
          ": expected a positive integer",
      );
    }
    if (collectionID !== undefined && collectionID !== id) {
      throw new Error(
        "Conflicting collection value and collectionID in condition at " +
          path,
      );
    }
    collectionID = id;
  }
  return {
    type: "leaf",
    field,
    operator,
    collectionKey,
    collectionID,
    path,
  };
}

function validateNode(
  raw: any,
  path: string,
  depth: number,
  state: { nodes: number },
): ConditionNode {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new Error(
      "Condition nesting exceeds maximum depth of " +
        MAX_CONDITION_DEPTH +
        " at " +
        path,
    );
  }
  if (++state.nodes > MAX_CONDITION_NODES) {
    throw new Error(
      "Condition tree exceeds maximum of " +
        MAX_CONDITION_NODES +
        " nodes at " +
        path,
    );
  }
  if (!isPlainObject(raw)) {
    throw new Error("Condition node at " + path + " must be an object");
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new Error("Condition node at " + path + " is empty");
  }
  const groupKeys = ["all", "any", "not"].filter((key) => keys.includes(key));
  const leafKeys = ["field", "operator", "value", "collectionID"].filter((key) =>
    keys.includes(key),
  );
  const allowedNodeKeys = new Set([
    "all",
    "any",
    "not",
    "field",
    "operator",
    "value",
    "collectionID",
  ]);
  for (const key of keys) {
    if (!allowedNodeKeys.has(key)) {
      throw new Error("Unknown condition property at " + path + ": " + key);
    }
  }
  if (groupKeys.length && leafKeys.length) {
    throw new Error(
      "Condition node at " + path + " mixes group and leaf properties",
    );
  }
  if (groupKeys.length > 1) {
    throw new Error(
      "Condition node at " +
        path +
        " must contain only one of all, any or not",
    );
  }
  if (groupKeys.length === 1) {
    const groupKey = groupKeys[0];
    if (groupKey === "all" || groupKey === "any") {
      const children = raw[groupKey];
      if (!Array.isArray(children)) {
        throw new Error(
          'Condition "' + groupKey + '" at ' + path + " must be an array",
        );
      }
      if (!children.length) {
        throw new Error(
          'Condition "' +
            groupKey +
            '" at ' +
            path +
            " must be a non-empty array",
        );
      }
      return {
        type: groupKey,
        path,
        children: children.map((child, index) =>
          validateNode(child, path + "." + groupKey + "[" + index + "]", depth + 1, state),
        ),
      };
    }
    if (!isPlainObject(raw.not)) {
      throw new Error(
        'Condition "not" at ' + path + " must be a single condition object",
      );
    }
    return {
      type: "not",
      path,
      child: validateNode(raw.not, path + ".not", depth + 1, state),
    };
  }
  if (!leafKeys.length) {
    throw new Error("Condition node at " + path + " is empty");
  }
  return validateLeaf(raw, path);
}

async function resolveCollectionLeaf(
  leaf: ConditionLeaf,
  libraryID: number,
): Promise<void> {
  const api = (Zotero as any).Collections;
  let byKey: any = false;
  let byID: any = false;
  if (leaf.collectionKey !== undefined) {
    try {
      byKey = await api.getByLibraryAndKeyAsync(libraryID, leaf.collectionKey);
    } catch {
      byKey = false;
    }
    if (!byKey || byKey.libraryID !== libraryID) {
      throw new Error(
        "Collection not found in selected library: " + leaf.collectionKey,
      );
    }
  }
  if (leaf.collectionID !== undefined) {
    try {
      byID = await api.getAsync(leaf.collectionID);
    } catch {
      byID = false;
    }
    if (!byID || byID.libraryID !== libraryID) {
      throw new Error(
        "Collection not found in selected library: " + leaf.collectionID,
      );
    }
  }
  if (leaf.collectionKey !== undefined && leaf.collectionID !== undefined) {
    if (byKey.id !== byID.id || byKey.key !== byID.key) {
      throw new Error(
        "Conflicting collection value and collectionID in condition at " +
          leaf.path,
      );
    }
  }
  leaf.collectionId = (byKey || byID).id;
}

async function resolveCollections(
  node: ConditionNode,
  libraryID: number,
): Promise<void> {
  if (node.type === "not") {
    await resolveCollections(node.child, libraryID);
  } else if (node.type === "leaf") {
    if (node.field === "collection") {
      await resolveCollectionLeaf(node, libraryID);
    }
  } else {
    for (const child of node.children) {
      await resolveCollections(child, libraryID);
    }
  }
}

function readItemField(item: any, field: string, errorMessage: string): string {
  let value: any;
  try {
    if (!item || typeof item.getField !== "function") {
      throw new Error();
    }
    value = item.getField(field);
  } catch {
    throw new Error(errorMessage);
  }
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw new Error(errorMessage);
  return value;
}

function readCreatorsStrict(item: any, errorMessage: string): any[] {
  let creators: any;
  try {
    if (!item || typeof item.getCreators !== "function") {
      throw new Error();
    }
    creators = item.getCreators();
  } catch {
    throw new Error(errorMessage);
  }
  if (!Array.isArray(creators)) throw new Error(errorMessage);
  return creators;
}

function getCreatorNames(item: any): string[] {
  const creators = readCreatorsStrict(
    item,
    "Unable to read creators for a candidate item",
  );
  const names: string[] = [];
  for (const creator of creators) {
    if (!creator || typeof creator !== "object") {
      throw new Error("Unable to read creators for a candidate item");
    }
    let name: any;
    let firstName: any;
    let lastName: any;
    try {
      name = creator.name;
      firstName = creator.firstName;
      lastName = creator.lastName;
    } catch {
      throw new Error("Unable to read creators for a candidate item");
    }
    const display = name
      ? String(name)
      : (
          String(firstName || "") +
          " " +
          String(lastName || "")
        ).trim();
    if (display.length > 0) names.push(display);
  }
  return names;
}

function getTagNames(item: any): string[] {
  let tags: any;
  try {
    if (!item || typeof item.getTags !== "function") throw new Error();
    tags = item.getTags();
  } catch {
    throw new Error("Unable to read tags for a candidate item");
  }
  if (!Array.isArray(tags)) {
    throw new Error("Unable to read tags for a candidate item");
  }
  const names: string[] = [];
  for (const tag of tags) {
    let value: any;
    try {
      value = typeof tag === "string" ? tag : tag?.tag;
    } catch {
      throw new Error("Unable to read tags for a candidate item");
    }
    if (typeof value !== "string" || value.length === 0) {
      throw new Error("Unable to read tags for a candidate item");
    }
    names.push(value);
  }
  return names;
}

function getItemYear(item: any): number | null {
  const date = readItemField(
    item,
    "date",
    "Unable to read date for a candidate item",
  );
  const match = date.match(/\d{4}/);
  if (!match) return null;
  const year = parseInt(match[0], 10);
  return Number.isFinite(year) ? year : null;
}

export function getItemCollections(item: any, libraryID: number): number[] {
  const collectionsError = () =>
    new Error("Unable to read collections for a candidate item");
  let ids: any;
  try {
    if (!item || typeof item.getCollections !== "function") {
      throw new Error();
    }
    ids = item.getCollections();
  } catch {
    throw collectionsError();
  }
  let itemLibraryID: any;
  try {
    itemLibraryID = item.libraryID;
  } catch {
    throw collectionsError();
  }
  if (
    typeof itemLibraryID !== "number" ||
    !Number.isSafeInteger(itemLibraryID) ||
    itemLibraryID !== libraryID
  ) {
    throw collectionsError();
  }
  if (!Array.isArray(ids)) {
    throw collectionsError();
  }
  const collections = (Zotero as any).Collections;
  if (typeof collections?.get !== "function") {
    throw collectionsError();
  }
  const result: number[] = [];
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw collectionsError();
    }
    let collection: any;
    try {
      collection = collections.get(id);
    } catch {
      throw collectionsError();
    }
    if (!collection || typeof collection !== "object" || Array.isArray(collection)) {
      throw collectionsError();
    }
    let collectionID: any;
    let collectionLibraryID: any;
    let deleted: any;
    try {
      collectionID = collection.id;
      collectionLibraryID = collection.libraryID;
      deleted = collection.deleted;
    } catch {
      throw collectionsError();
    }
    if (
      typeof collectionID !== "number" ||
      !Number.isSafeInteger(collectionID) ||
      collectionID !== id
    ) {
      throw collectionsError();
    }
    if (
      typeof collectionLibraryID !== "number" ||
      !Number.isSafeInteger(collectionLibraryID) ||
      collectionLibraryID !== itemLibraryID ||
      collectionLibraryID !== libraryID
    ) {
      throw collectionsError();
    }
    if (typeof deleted !== "boolean" || deleted !== false) {
      throw collectionsError();
    }
    result.push(id);
  }
  return result;
}

export function readItemTimestampStrict(
  item: any,
  field: string,
  errorMessage: string,
): number {
  let raw: any;
  try {
    if (!item || typeof item.getField !== "function") throw new Error();
    raw = item.getField(field);
  } catch {
    throw new Error(errorMessage);
  }
  if (typeof raw !== "string") throw new Error(errorMessage);
  if (raw.length === 0) {
    let prop: any;
    try {
      prop = item?.[field];
    } catch {
      throw new Error(errorMessage);
    }
    if (typeof prop !== "string" || prop.length === 0) {
      throw new Error(errorMessage);
    }
    raw = prop;
  }
  const parsed = parseNativeTimestamp(raw);
  if (parsed === null) throw new Error(errorMessage);
  return parsed;
}

function getItemTimestamp(item: any, field: string): number {
  return readItemTimestampStrict(
    item,
    field,
    "Unable to read " + field + " for a candidate item",
  );
}

function getItemTypeName(item: any): string {
  let id: any;
  let name: any;
  try {
    id = item?.itemTypeID;
  } catch {
    throw new Error("Unable to read item type for a candidate item");
  }
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Unable to read item type for a candidate item");
  }
  try {
    name = (Zotero as any).ItemTypes?.getName?.(id);
  } catch {
    throw new Error("Unable to read item type for a candidate item");
  }
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Unable to read item type for a candidate item");
  }
  return name;
}

function matchText(value: string, operator: string, target: string): boolean {
  const left = String(value ?? "").toLowerCase();
  const right = String(target ?? "").toLowerCase();
  switch (operator) {
    case "is":
      return left === right;
    case "isNot":
      return left !== right;
    case "contains":
      return left.includes(right);
    case "doesNotContain":
      return !left.includes(right);
    case "startsWith":
      return left.startsWith(right);
    case "endsWith":
      return left.endsWith(right);
    default:
      return false;
  }
}

function matchTextValues(
  values: string[],
  operator: string,
  target: string,
): boolean {
  if (operator === "isNot") {
    return !values.some((value) => matchText(value, "is", target));
  }
  if (operator === "doesNotContain") {
    return !values.some((value) => matchText(value, "contains", target));
  }
  return values.some((value) => matchText(value, operator, target));
}

async function evaluateLeaf(
  leaf: ConditionLeaf,
  item: any,
  candidateKey: string,
  libraryID: number,
  preloadedAttachments?: Map<number, any>,
): Promise<boolean> {
  switch (leaf.field) {
    case "title": {
      const title = readItemField(
        item,
        "title",
        "Unable to read title for a candidate item",
      );
      return matchText(title, leaf.operator, String(leaf.value));
    }
    case "author":
    case "creator":
      return matchTextValues(
        getCreatorNames(item),
        leaf.operator,
        String(leaf.value),
      );
    case "tag":
      return matchTextValues(
        getTagNames(item),
        leaf.operator,
        String(leaf.value),
      );
    case "unfiled": {
      const isUnfiled = getItemCollections(item, libraryID).length === 0;
      return leaf.value === isUnfiled;
    }
    case "hasTags": {
      const hasTags = getTagNames(item).length > 0;
      return leaf.value === hasTags;
    }
    case "hasPDF": {
      const hasPDF = await getItemHasPDF(item, candidateKey, libraryID, preloadedAttachments);
      return leaf.value === hasPDF;
    }
    case "dateAdded":
    case "dateModified": {
      const value = getItemTimestamp(item, leaf.field);
      const target = leaf.timeMs as number;
      switch (leaf.operator) {
        case "gte":
          return value >= target;
        case "gt":
          return value > target;
        case "lte":
          return value <= target;
        case "lt":
          return value < target;
        default:
          return false;
      }
    }
    case "itemType": {
      const current = getItemTypeName(item);
      return leaf.operator === "is"
        ? current === leaf.value
        : current !== leaf.value;
    }
    case "year": {
      const year = getItemYear(item);
      const target = leaf.value as number;
      switch (leaf.operator) {
        case "is":
          return year !== null && year === target;
        case "isNot":
          return year !== target;
        case "lt":
          return year !== null && year < target;
        case "lte":
          return year !== null && year <= target;
        case "gt":
          return year !== null && year > target;
        case "gte":
          return year !== null && year >= target;
        default:
          return false;
      }
    }
    case "collection": {
      const inCollection = getItemCollections(item, libraryID).includes(
        leaf.collectionId as number,
      );
      return leaf.operator === "is" ? inCollection : !inCollection;
    }
    default:
      return false;
  }
}

async function evaluateNode(
  node: ConditionNode,
  item: any,
  candidateKey: string,
  libraryID: number,
  preloadedAttachments?: Map<number, any>,
): Promise<boolean> {
  switch (node.type) {
    case "all":
      for (const child of node.children) {
        if (!(await evaluateNode(child, item, candidateKey, libraryID, preloadedAttachments))) {
          return false;
        }
      }
      return true;
    case "any":
      for (const child of node.children) {
        if (await evaluateNode(child, item, candidateKey, libraryID, preloadedAttachments)) {
          return true;
        }
      }
      return false;
    case "not":
      return !(await evaluateNode(node.child, item, candidateKey, libraryID, preloadedAttachments));
    case "leaf":
      return await evaluateLeaf(node, item, candidateKey, libraryID, preloadedAttachments);
  }
}

function sortValue(item: any, sort: string): string | number {
  const sortError =
    'Unable to read sort field "' + sort + '" for a candidate item';
  if (sort === "creator") {
    const creators = readCreatorsStrict(item, sortError);
    const names: string[] = [];
    for (const creator of creators) {
      if (!creator || typeof creator !== "object") {
        throw new Error(sortError);
      }
      let lastName: any;
      try {
        lastName = creator.lastName;
      } catch {
        throw new Error(sortError);
      }
      if (lastName === undefined || lastName === null) {
        names.push("");
      } else if (typeof lastName !== "string") {
        throw new Error(sortError);
      } else {
        names.push(lastName);
      }
    }
    return names.join(", ").toLowerCase();
  }
  if (sort === "year") {
    const date = readItemField(item, "date", sortError);
    return date.match(/\d{4}/)?.[0] || "";
  }
  if (sort === "dateAdded" || sort === "dateModified") {
    return readItemTimestampStrict(item, sort, sortError);
  }
  return readItemField(item, sort, sortError).toLowerCase();
}

export async function loadValidatedAttachment(
  attachmentID: any,
  item: any,
  candidateKey: string,
  libraryID: number,
  invalidMessage = "Condition search returned an invalid attachment relation",
  preloadedAttachments?: Map<number, any>,
): Promise<Json> {
  const invalidRelation = () => new Error(invalidMessage);
  if (
    typeof attachmentID !== "number" ||
    !Number.isSafeInteger(attachmentID) ||
    attachmentID <= 0
  ) {
    throw invalidRelation();
  }
  let attachment: any;
  if (preloadedAttachments?.has(attachmentID)) {
    attachment = preloadedAttachments.get(attachmentID);
  } else {
    try {
      attachment = await (Zotero as any).Items.getAsync(attachmentID);
    } catch {
      throw invalidRelation();
    }
  }
  if (Array.isArray(attachment)) {
    if (attachment.length !== 1) throw invalidRelation();
    attachment = attachment[0];
  }
  if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
    throw invalidRelation();
  }
  let attachmentObjectID: any;
  try {
    attachmentObjectID = attachment.id;
  } catch {
    throw invalidRelation();
  }
  if (attachmentObjectID !== attachmentID) throw invalidRelation();
  let isAttachment: any;
  try {
    if (typeof attachment.isAttachment !== "function") throw new Error();
    isAttachment = attachment.isAttachment();
  } catch {
    throw invalidRelation();
  }
  if (isAttachment !== true) throw invalidRelation();
  let deleted: any;
  try {
    deleted = attachment.deleted;
  } catch {
    throw invalidRelation();
  }
  if (deleted !== false) throw invalidRelation();
  let attachmentLibraryID: any;
  try {
    attachmentLibraryID = attachment.libraryID;
  } catch {
    throw invalidRelation();
  }
  if (
    typeof attachmentLibraryID !== "number" ||
    !Number.isSafeInteger(attachmentLibraryID) ||
    attachmentLibraryID !== libraryID
  ) {
    throw invalidRelation();
  }
  let parentItemID: any;
  let parentID: any;
  let parentKey: any;
  try {
    parentItemID = attachment.parentItemID;
    parentID = attachment.parentID;
    parentKey = attachment.parentKey;
  } catch {
    throw invalidRelation();
  }
  const parentIDs: any[] = [];
  if (parentItemID !== undefined && parentItemID !== null && parentItemID !== false) {
    parentIDs.push(parentItemID);
  }
  if (parentID !== undefined && parentID !== null && parentID !== false) {
    parentIDs.push(parentID);
  }
  const parentKeys: any[] = [];
  if (
    parentKey !== undefined &&
    parentKey !== null &&
    parentKey !== false &&
    parentKey !== ""
  ) {
    parentKeys.push(parentKey);
  }
  if (!parentIDs.length && !parentKeys.length) throw invalidRelation();
  for (const value of parentIDs) {
    if (typeof value !== "number" || value !== item.id) throw invalidRelation();
  }
  for (const value of parentKeys) {
    if (typeof value !== "string" || value !== candidateKey) {
      throw invalidRelation();
    }
  }
  let attachmentKey: any;
  let filename: any;
  let contentType: any;
  let linkMode: any;
  try {
    attachmentKey = attachment.key;
    filename = attachment.attachmentFilename;
    contentType = attachment.attachmentContentType;
    linkMode = attachment.attachmentLinkMode;
  } catch {
    throw invalidRelation();
  }
  if (typeof attachmentKey !== "string" || attachmentKey.length === 0) {
    throw invalidRelation();
  }
  if (filename !== undefined && filename !== null && typeof filename !== "string") {
    throw invalidRelation();
  }
  if (
    contentType !== undefined &&
    contentType !== null &&
    typeof contentType !== "string"
  ) {
    throw invalidRelation();
  }
  if (linkMode !== undefined && linkMode !== null && typeof linkMode !== "number") {
    throw invalidRelation();
  }
  return {
    attachment,
    key: attachmentKey,
    filename: typeof filename === "string" ? filename : "",
    contentType: typeof contentType === "string" ? contentType : "",
    linkMode,
  };
}

async function getItemHasPDF(
  item: any,
  candidateKey: string,
  libraryID: number,
  preloadedAttachments?: Map<number, any>,
): Promise<boolean> {
  let attachmentIDs: any;
  try {
    if (!item || typeof item.getAttachments !== "function") throw new Error();
    attachmentIDs = item.getAttachments();
  } catch {
    throw new Error("Unable to read attachments for a candidate item");
  }
  if (!Array.isArray(attachmentIDs)) {
    throw new Error("Unable to read attachments for a candidate item");
  }
  let hasPDF = false;
  for (const attachmentID of attachmentIDs) {
    const validated = await loadValidatedAttachment(
      attachmentID,
      item,
      candidateKey,
      libraryID,
      undefined,
      preloadedAttachments,
    );
    const attachment = validated.attachment;
    let isPDF: any;
    try {
      if (typeof attachment.isPDFAttachment !== "function") throw new Error();
      isPDF = attachment.isPDFAttachment();
    } catch {
      throw new Error(
        "Unable to determine PDF attachment state for a candidate item",
      );
    }
    if (typeof isPDF !== "boolean") {
      throw new Error(
        "Unable to determine PDF attachment state for a candidate item",
      );
    }
    if (isPDF) hasPDF = true;
  }
  return hasPDF;
}

async function formatResultItem(
  item: any,
  candidateKey: string,
  libraryID: number,
  deleted: boolean,
): Promise<Json> {
  let formatted: Json;
  try {
    formatted = formatItemBrief(item);
  } catch {
    throw new Error("Unable to format a candidate item");
  }
  let attachmentIDs: any;
  try {
    if (!item || typeof item.getAttachments !== "function") throw new Error();
    attachmentIDs = item.getAttachments();
  } catch {
    throw new Error("Unable to read attachments for a candidate item");
  }
  if (!Array.isArray(attachmentIDs)) {
    throw new Error("Unable to read attachments for a candidate item");
  }
  const validated: Json[] = [];
  for (const attachmentID of attachmentIDs) {
    const info = await loadValidatedAttachment(
      attachmentID,
      item,
      candidateKey,
      libraryID,
    );
    validated.push({
      key: info.key,
      filename: info.filename,
      contentType: info.contentType,
      linkMode: info.linkMode,
    });
  }
  formatted.attachments = validated.slice(0, 3);
  if (validated.length > 3) {
    formatted.attachmentsTruncated = true;
    formatted.totalAttachments = validated.length;
  }
  formatted.deleted = deleted;
  return formatted;
}

export async function handleConditionalSearch(
  args: Json = {},
  options: { defaultLimit?: number } = {},
): Promise<Json> {
  const startedAt = Date.now();
  for (const key of Object.keys(args || {})) {
    if (
      key !== "conditions" &&
      !ALLOWED_SEARCH_ARGUMENTS.has(key) &&
      args[key] !== undefined
    ) {
      throw new Error("Cannot combine conditions with search parameter: " + key);
    }
  }
  const rawConditions = args.conditions;
  if (!isPlainObject(rawConditions)) {
    throw new Error("conditions must be a non-empty object");
  }
  const libraryID = resolveLibraryID(args);
  const { limit, offset } = parsePagination(args, options.defaultLimit ?? 100);
  const { sort, direction } = parseSort(args);
  const trashScope = parseTrashScope(args);

  const state = { nodes: 0 };
  const tree = validateNode(rawConditions, "conditions", 1, state);
  await resolveCollections(tree, libraryID);

  const scope = new Zotero.Search();
  (scope as any).libraryID = libraryID;
  scope.addCondition("itemType", "isNot", "attachment");
  scope.addCondition("itemType", "isNot", "note");
  scope.addCondition("itemType", "isNot", "annotation");
  if (trashScope === "trashed") {
    scope.addCondition("deleted", "true", "");
  } else if (trashScope === "all") {
    scope.addCondition("includeDeleted", "true", "");
  }
  let rawIDs: any;
  try {
    rawIDs = await scope.search();
  } catch {
    throw new Error("Condition search could not load candidate items");
  }
  if (!Array.isArray(rawIDs)) {
    throw new Error("Condition search returned an invalid result");
  }
  const candidateIDs: number[] = [];
  const seenCandidateIDs = new Set<number>();
  for (const value of rawIDs) {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error("Condition search returned an invalid result");
    }
    if (!seenCandidateIDs.has(value)) {
      seenCandidateIDs.add(value);
      candidateIDs.push(value);
    }
  }

  const loadedByID = new Map<number, any>();
  for (let index = 0; index < candidateIDs.length; index += 500) {
    const chunk = candidateIDs.slice(index, index + 500);
    let loaded: any;
    try {
      loaded = await (Zotero as any).Items.getAsync(chunk);
    } catch {
      throw new Error("Condition search could not load candidate items");
    }
    if (!Array.isArray(loaded)) {
      throw new Error("Condition search returned an invalid result");
    }
    const chunkIDs = new Set(chunk);
    for (const item of loaded) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Condition search returned an invalid result");
      }
      let itemID: any;
      try {
        itemID = item.id;
      } catch {
        throw new Error("Unable to determine candidate item identity");
      }
      if (
        typeof itemID !== "number" ||
        !Number.isSafeInteger(itemID) ||
        itemID <= 0 ||
        !chunkIDs.has(itemID)
      ) {
        throw new Error("Condition search returned an invalid result");
      }
      loadedByID.set(itemID, item);
    }
    for (const id of chunk) {
      if (!loadedByID.has(id)) {
        throw new Error("Condition search could not load all candidate items");
      }
    }
  }

  const candidates: Array<{ item: any; key: string; deleted: boolean }> = [];
  const seenItems = new Set<number>();
  for (const id of candidateIDs) {
    const item = loadedByID.get(id);
    if (!item) {
      throw new Error("Condition search could not load all candidate items");
    }
    let itemLibraryID: any;
    try {
      itemLibraryID = item.libraryID;
    } catch {
      throw new Error("Unable to verify candidate item library");
    }
    if (
      typeof itemLibraryID !== "number" ||
      !Number.isSafeInteger(itemLibraryID)
    ) {
      throw new Error("Unable to verify candidate item library");
    }
    if (itemLibraryID !== libraryID) {
      throw new Error(
        "Condition search returned items outside the selected library",
      );
    }
    let deleted: any;
    try {
      deleted = item.deleted;
    } catch {
      throw new Error("Unable to verify candidate item deletion state");
    }
    if (typeof deleted !== "boolean") {
      throw new Error("Unable to verify candidate item deletion state");
    }
    if (trashScope === "active" && deleted) continue;
    if (trashScope === "trashed" && !deleted) continue;
    const typeName = getItemTypeName(item);
    if (
      typeName === "attachment" ||
      typeName === "note" ||
      typeName === "annotation"
    ) {
      continue;
    }
    let candidateKey: any;
    try {
      candidateKey = item.key;
    } catch {
      throw new Error("Unable to determine candidate item identity");
    }
    if (typeof candidateKey !== "string" || candidateKey.length === 0) {
      throw new Error("Unable to determine candidate item identity");
    }
    if (seenItems.has(id)) continue;
    seenItems.add(id);
    candidates.push({ item, key: candidateKey, deleted });
  }

  const usesHasPDF = (function checkHasPdf(node: ConditionNode): boolean {
    if (node.type === "leaf") return node.field === "hasPDF";
    if (node.type === "not") return checkHasPdf(node.child);
    return node.children.some(checkHasPdf);
  })(tree);

  let preloadedAttachments: Map<number, any> | undefined;
  if (usesHasPDF && typeof (Zotero as any).Items?.getAsync === "function") {
    const attIds: number[] = [];
    for (const entry of candidates) {
      try {
        const ids = typeof entry.item?.getAttachments === "function" ? entry.item.getAttachments() : null;
        if (Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) attIds.push(id);
          }
        }
      } catch {
        // defer strict error handling to evaluateLeaf -> getItemHasPDF
      }
    }
    if (attIds.length > 0) {
      const uniqueAttIds = Array.from(new Set(attIds));
      preloadedAttachments = new Map<number, any>();
      for (let i = 0; i < uniqueAttIds.length; i += 500) {
        try {
          const loadedAtts = await (Zotero as any).Items.getAsync(uniqueAttIds.slice(i, i + 500));
          if (Array.isArray(loadedAtts)) {
            for (const att of loadedAtts) {
              if (att && typeof att === "object" && typeof att.id === "number") {
                preloadedAttachments.set(att.id, att);
              }
            }
          }
        } catch {
          // defer strict error handling to loadValidatedAttachment
        }
      }
    }
  }

  const filtered: typeof candidates = [];
  let lastYield = Date.now();
  for (let idx = 0; idx < candidates.length; idx++) {
    const entry = candidates[idx];
    if (
      await evaluateNode(tree, entry.item, entry.key, libraryID, preloadedAttachments)
    ) {
      filtered.push(entry);
    }
    if ((idx & 255) === 255 && Date.now() - lastYield >= 25) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      lastYield = Date.now();
    }
  }
  const sortable = filtered.map((entry) => ({
    entry,
    sortKey: sortValue(entry.item, sort),
    tie: entry.key,
  }));
  sortable.sort((left, right) => {
    if (left.sortKey !== right.sortKey) {
      const cmp =
        typeof left.sortKey === "number" && typeof right.sortKey === "number"
          ? left.sortKey < right.sortKey
            ? -1
            : 1
          : String(left.sortKey) < String(right.sortKey)
            ? -1
            : 1;
      return direction === "asc" ? cmp : -cmp;
    }
    return left.tie < right.tie ? -1 : left.tie > right.tie ? 1 : 0;
  });
  const sortedEntries = sortable.map((entry) => entry.entry);
  const total = sortedEntries.length;
  const pageEntries = sortedEntries.slice(offset, offset + limit);
  const results: Json[] = [];
  for (const entry of pageEntries) {
    results.push(
      await formatResultItem(entry.item, entry.key, libraryID, entry.deleted),
    );
  }

  return {
    query: {
      libraryID,
      conditions: rawConditions,
      limit,
      offset,
      sort,
      direction,
      trashScope,
    },
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
    },
    searchTime: `${Date.now() - startedAt}ms`,
    results,
    searchFeatures: ["conditions"],
    version: "2.0",
  };
}
