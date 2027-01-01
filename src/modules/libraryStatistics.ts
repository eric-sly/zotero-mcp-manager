/**
 * Read-only library statistics for the optional search_library.statistics
 * branch (M12). Uses only native public read APIs on active library items.
 * This module never mutates the library, preferences, files or the network.
 */

type Json = Record<string, any>;

export class LibraryStatisticsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LibraryStatisticsError";
    this.code = code;
  }
}

export function isLibraryStatisticsError(
  error: unknown,
): error is LibraryStatisticsError {
  return error instanceof LibraryStatisticsError;
}

function fail(code: string, message: string): never {
  throw new LibraryStatisticsError(code, message);
}

const TOP_KEYS = new Set(["statistics", "libraryID", "libraryRef"]);
const INNER_KEYS = new Set(["limit", "scanLimit"]);
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_SCAN_LIMIT = 20000;
const MAX_SCAN_LIMIT = 20000;

export interface ParsedLibraryStatisticsRequest {
  limit: number;
  scanLimit: number;
  libraryID?: number;
  libraryRef?: string;
}

function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function boundedInteger(
  value: unknown,
  min: number,
  max: number,
  field: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    fail("invalid_request", `${field} is out of range`);
  }
  return value;
}

export function parseLibraryStatisticsRequest(
  input: unknown,
): ParsedLibraryStatisticsRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "search_library statistics expects a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!TOP_KEYS.has(key)) {
      fail(
        "invalid_request",
        "statistics cannot be combined with other search parameters",
      );
    }
  }
  if (!hasOwn(input, "statistics") || !isPlainObject(input.statistics)) {
    fail("invalid_request", "statistics must be a strict object");
  }
  const inner = input.statistics;
  for (const key of Object.keys(inner)) {
    if (!INNER_KEYS.has(key)) {
      fail("invalid_request", "statistics contains an unsupported property");
    }
  }
  const parsed: ParsedLibraryStatisticsRequest = {
    limit: DEFAULT_LIMIT,
    scanLimit: DEFAULT_SCAN_LIMIT,
  };
  if (hasOwn(inner, "limit")) {
    parsed.limit = boundedInteger(inner.limit, 1, MAX_LIMIT, "limit");
  }
  if (hasOwn(inner, "scanLimit")) {
    parsed.scanLimit = boundedInteger(
      inner.scanLimit,
      1,
      MAX_SCAN_LIMIT,
      "scanLimit",
    );
  }
  if (hasOwn(input, "libraryID")) {
    if (!isPositiveSafeInteger(input.libraryID)) {
      fail("invalid_request", "libraryID must be a positive safe integer");
    }
    parsed.libraryID = input.libraryID;
  }
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "libraryRef must be user or group/<groupID>");
    }
    parsed.libraryRef = input.libraryRef;
  }
  return parsed;
}

function sortUTF16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function safeRead(target: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: target[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function readZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!z || (typeof z !== "object" && typeof z !== "function")) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return z;
}

function readApiObject(z: any, property: string): any {
  const read = safeRead(z, property);
  if (
    !read.ok ||
    !read.value ||
    (typeof read.value !== "object" && typeof read.value !== "function")
  ) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return read.value;
}

function requireFunction(target: any, property: string): (...args: any[]) => any {
  const read = safeRead(target, property);
  if (!read.ok || typeof read.value !== "function") {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return read.value;
}

function readUserLibraryID(libraries: any): number {
  const read = safeRead(libraries, "userLibraryID");
  if (!read.ok) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  if (!isPositiveSafeInteger(read.value)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  return read.value;
}

export function resolveLibrary(parsed: Pick<ParsedLibraryStatisticsRequest, "libraryID" | "libraryRef">): number {
  const z = readZotero();
  const libraries = readApiObject(z, "Libraries");
  let resolved: number | undefined;
  if (parsed.libraryRef !== undefined) {
    if (parsed.libraryRef === "user") {
      resolved = readUserLibraryID(libraries);
    } else {
      const groupID = Number(parsed.libraryRef.slice("group/".length));
      const groups = readApiObject(z, "Groups");
      const getLibraryIDFromGroupID = requireFunction(
        groups,
        "getLibraryIDFromGroupID",
      );
      let mapped: any;
      try {
        mapped = getLibraryIDFromGroupID.call(groups, groupID);
      } catch {
        fail("native_api_unavailable", "Required native API is unavailable");
      }
      if (mapped === false || mapped === undefined || mapped === null) {
        if (parsed.libraryID !== undefined) {
          fail("conflicting_library", "Conflicting library identifiers");
        }
        fail("unknown_library", "Library not found");
      }
      if (!isPositiveSafeInteger(mapped)) {
        fail(
          "native_api_shape_unexpected",
          "Native API returned an unexpected shape",
        );
      }
      resolved = mapped;
    }
  }
  if (parsed.libraryID !== undefined) {
    if (resolved !== undefined && resolved !== parsed.libraryID) {
      fail("conflicting_library", "Conflicting library identifiers");
    }
    resolved = parsed.libraryID;
  }
  if (resolved === undefined) resolved = readUserLibraryID(libraries);
  const getLibrary = requireFunction(libraries, "get");
  let library: any;
  try {
    library = getLibrary.call(libraries, resolved);
  } catch {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  if (library === false || library === undefined || library === null) {
    fail("unknown_library", "Library not found");
  }
  if (typeof library !== "object" || Array.isArray(library)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  const identity = safeRead(library, "libraryID");
  if (
    !identity.ok ||
    !isPositiveSafeInteger(identity.value) ||
    identity.value !== resolved
  ) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  return resolved;
}

interface ActiveCollection {
  id: number;
  key: string;
  name: string;
}

function readActiveCollections(z: any, libraryID: number): {
  map: Map<number, ActiveCollection>;
  count: number;
} {
  const collectionsApi = readApiObject(z, "Collections");
  const getByLibrary = requireFunction(collectionsApi, "getByLibrary");
  let raw: any;
  try {
    raw = getByLibrary.call(collectionsApi, libraryID, true, false);
  } catch {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  const map = new Map<number, ActiveCollection>();
  const keys = new Set<string>();
  for (const entry of raw) {
    if (
      !entry ||
      (typeof entry !== "object" && typeof entry !== "function") ||
      Array.isArray(entry)
    ) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    const idRead = safeRead(entry, "id");
    const keyRead = safeRead(entry, "key");
    const nameRead = safeRead(entry, "name");
    const libraryRead = safeRead(entry, "libraryID");
    const deletedRead = safeRead(entry, "deleted");
    if (
      !idRead.ok ||
      !isPositiveSafeInteger(idRead.value) ||
      !keyRead.ok ||
      typeof keyRead.value !== "string" ||
      keyRead.value.length === 0 ||
      !nameRead.ok ||
      typeof nameRead.value !== "string" ||
      !libraryRead.ok ||
      libraryRead.value !== libraryID ||
      !deletedRead.ok ||
      deletedRead.value !== false
    ) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (map.has(idRead.value) || keys.has(keyRead.value)) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    map.set(idRead.value, {
      id: idRead.value,
      key: keyRead.value,
      name: nameRead.value,
    });
    keys.add(keyRead.value);
  }
  return { map, count: raw.length };
}

function normalizeText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ");
}

function normalizeAuthor(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ");
}

interface CreatorTypeApi {
  getName(typeID: number): string;
}

function sortCountDescNameAsc(
  left: { count: number; name: string },
  right: { count: number; name: string },
): number {
  return right.count - left.count || sortUTF16(left.name, right.name);
}

interface StatisticsAccumulator {
  regularItems: number;
  attachments: number;
  childAttachments: number;
  standaloneAttachments: number;
  notes: number;
  childNotes: number;
  standaloneNotes: number;
  annotations: number;
  otherItems: number;
  regularTagLinks: number;
  distinctRegularTags: number;
}

function readParentState(
  item: any,
): "standalone" | "child" {
  const read = safeRead(item, "parentItemID");
  if (!read.ok) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  if (
    read.value === undefined ||
    read.value === null ||
    read.value === false
  ) {
    return "standalone";
  }
  if (isPositiveSafeInteger(read.value)) return "child";
  fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
}

export async function handleLibraryStatistics(input: unknown): Promise<Json> {
  const parsed = parseLibraryStatisticsRequest(input);
  const libraryID = resolveLibrary(parsed);
  const z = readZotero();

  const itemsApi = readApiObject(z, "Items");
  const getAll = requireFunction(itemsApi, "getAll");
  let rawItems: any;
  try {
    rawItems = await getAll.call(itemsApi, libraryID, false, false, false);
  } catch {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  if (!Array.isArray(rawItems)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  // Native getAll with includeDeleted=false excludes trashed rows. The fixed
  // library totals required for this statistical profile include the library's
  // trashed rows; when the native deleted-item reader is available, append
  // those rows without duplicating ids already returned by getAll.
  const deletedRead = safeRead(itemsApi, "getDeleted");
  let rawDeleted: any[] = [];
  if (deletedRead.ok && typeof deletedRead.value === "function") {
    let value: any;
    try {
      value = await deletedRead.value.call(itemsApi, libraryID, false);
    } catch {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (!Array.isArray(value)) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    rawDeleted = value;
  }
  const allRawItems = [...rawItems, ...rawDeleted];
  const activeItems: Array<{ item: any; id: number }> = [];
  const seenIds = new Set<number>();
  for (const item of allRawItems) {
    if (
      !item ||
      (typeof item !== "object" && typeof item !== "function") ||
      Array.isArray(item)
    ) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    const idRead = safeRead(item, "id");
    if (!idRead.ok || !isPositiveSafeInteger(idRead.value)) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (seenIds.has(idRead.value)) continue;
    seenIds.add(idRead.value);
    activeItems.push({ item, id: idRead.value });
  }
  activeItems.sort((left, right) => left.id - right.id);
  const totalActiveItems = activeItems.length;
  const scanEntries = activeItems.slice(0, parsed.scanLimit);
  const scannedItems = scanEntries.length;
  const truncated = totalActiveItems > scannedItems;
  const complete = !truncated;
  const truncatedItems = totalActiveItems - scannedItems;

  const activeCollections = readActiveCollections(z, libraryID);
  const collectionCounts = new Map<number, number>();
  for (const id of activeCollections.map.keys()) collectionCounts.set(id, 0);

  const count = (map: Map<any, number>, key: any) => {
    map.set(key, (map.get(key) || 0) + 1);
  };

  let itemTypesApi: any = null;
  const getItemTypeName = (itemTypeID: number): string => {
    if (!itemTypesApi) itemTypesApi = readApiObject(z, "ItemTypes");
    const getName = requireFunction(itemTypesApi, "getName");
    let value: any;
    try {
      value = getName.call(itemTypesApi, itemTypeID);
    } catch {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (typeof value !== "string" || value.length === 0) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    return value;
  };

  let creatorTypesApi: CreatorTypeApi | null = null;
  const readCreatorTypeName = (typeID: number): string => {
    if (!creatorTypesApi) {
      const api = readApiObject(z, "CreatorTypes");
      requireFunction(api, "getName");
      creatorTypesApi = api as CreatorTypeApi;
    }
    let value: any;
    try {
      value = (creatorTypesApi as any).getName.call(creatorTypesApi, typeID);
    } catch {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (typeof value !== "string" || value.length === 0) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    return value;
  };

  let itemFieldsApi: any = null;
  let dateFieldID: number | null = null;
  let publicationTitleFieldID: number | null = null;
  const ensureItemFields = () => {
    if (!itemFieldsApi) {
      itemFieldsApi = readApiObject(z, "ItemFields");
      requireFunction(itemFieldsApi, "isValidForType");
      requireFunction(itemFieldsApi, "getID");
    }
    return itemFieldsApi;
  };
  const readFieldID = (name: string): number => {
    const api = ensureItemFields();
    let id: any;
    try {
      id = api.getID(name);
    } catch {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (!isPositiveSafeInteger(id)) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    return id;
  };
  const fieldValidForType = (
    fieldID: number,
    itemTypeID: number,
  ): boolean => {
    const api = ensureItemFields();
    let valid: any;
    try {
      valid = api.isValidForType(fieldID, itemTypeID);
    } catch {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    if (typeof valid !== "boolean") {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    return valid;
  };

  const typeCounts = new Map<string, number>();
  const authorCounts = new Map<string, number>();
  const yearCounts = new Map<number, number>();
  const journalCounts = new Map<string, number>();
  const tagCounts = new Map<
    string,
    { count: number; manualCount: number; automaticCount: number }
  >();
  const annotationTypeCounts = new Map<string, number>();
  const annotationColorCounts = new Map<string, number>();
  const regularYearCounts = new Map<string, number>();
  const regularMonthCounts = new Map<string, number>();
  const attachmentYearCounts = new Map<string, number>();

  let totalDated = 0;
  let unknownYearCount = 0;
  let journalMissingCount = 0;
  let unfiledCount = 0;
  let annotationWithComment = 0;
  let annotationWithText = 0;
  let invalidDateAddedCount = 0;
  let earliestMilliseconds: number | null = null;
  let latestMilliseconds: number | null = null;
  const statistics: StatisticsAccumulator = {
    regularItems: 0,
    attachments: 0,
    childAttachments: 0,
    standaloneAttachments: 0,
    notes: 0,
    childNotes: 0,
    standaloneNotes: 0,
    annotations: 0,
    otherItems: 0,
    regularTagLinks: 0,
    distinctRegularTags: 0,
  };

  for (const { item } of scanEntries) {
    const keyRead = safeRead(item, "key");
    if (
      !keyRead.ok ||
      typeof keyRead.value !== "string" ||
      keyRead.value.length === 0
    ) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    const libraryRead = safeRead(item, "libraryID");
    if (!libraryRead.ok || libraryRead.value !== libraryID) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }
    const loadAllData = requireFunction(item, "loadAllData");
    try {
      await loadAllData.call(item);
    } catch {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }

    const classify = (method: string): boolean => {
      const fn = requireFunction(item, method);
      let value: any;
      try {
        value = fn.call(item);
      } catch {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      if (typeof value !== "boolean") {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      return value;
    };
    const regular = classify("isRegularItem");
    const attachment = classify("isAttachment");
    const note = classify("isNote");
    const annotation = classify("isAnnotation");
    const trueCount =
      Number(regular) + Number(attachment) + Number(note) + Number(annotation);
    if (trueCount > 1) {
      fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
    }

    const dateAddedRead = safeRead(item, "dateAdded");
    let addedMilliseconds: number | null = null;
    if (
      dateAddedRead.ok &&
      typeof dateAddedRead.value === "string" &&
      dateAddedRead.value.length > 0
    ) {
      const parsedMs = Date.parse(dateAddedRead.value);
      if (Number.isFinite(parsedMs)) addedMilliseconds = parsedMs;
    }
    if (addedMilliseconds === null) invalidDateAddedCount += 1;

    if (regular) {
      statistics.regularItems += 1;
      const itemTypeIDRead = safeRead(item, "itemTypeID");
      if (
        !itemTypeIDRead.ok ||
        !isPositiveSafeInteger(itemTypeIDRead.value)
      ) {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      const itemTypeID = itemTypeIDRead.value;
      count(typeCounts, getItemTypeName(itemTypeID));

      const getCreators = requireFunction(item, "getCreators");
      let creatorsRaw: any;
      try {
        creatorsRaw = getCreators.call(item);
      } catch {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      if (!Array.isArray(creatorsRaw)) {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      const itemAuthors = new Set<string>();
      for (const creator of creatorsRaw) {
        if (
          !creator ||
          (typeof creator !== "object" && typeof creator !== "function") ||
          Array.isArray(creator)
        ) {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        const creatorTypeRead = safeRead(creator, "creatorType");
        const creatorTypeIDRead = safeRead(creator, "creatorTypeID");
        let isAuthor = false;
        if (creatorTypeRead.ok && creatorTypeRead.value === "author") {
          isAuthor = true;
        } else if (
          creatorTypeIDRead.ok &&
          isPositiveSafeInteger(creatorTypeIDRead.value)
        ) {
          isAuthor =
            readCreatorTypeName(creatorTypeIDRead.value) === "author";
        }
        if (!isAuthor) continue;
        const fieldModeRead = safeRead(creator, "fieldMode");
        const firstNameRead = safeRead(creator, "firstName");
        const lastNameRead = safeRead(creator, "lastName");
        const nameRead = safeRead(creator, "name");
        const firstName =
          firstNameRead.ok && typeof firstNameRead.value === "string"
            ? firstNameRead.value
            : "";
        const lastName =
          lastNameRead.ok && typeof lastNameRead.value === "string"
            ? lastNameRead.value
            : "";
        const fallbackName =
          nameRead.ok && typeof nameRead.value === "string"
            ? nameRead.value
            : "";
        let display = "";
        if (fieldModeRead.ok && fieldModeRead.value === 1) {
          display = lastName.trim() ? lastName : fallbackName;
        } else {
          display = (lastName + " " + firstName).trim();
          if (!display) display = fallbackName;
        }
        const normalized = normalizeAuthor(display);
        if (!normalized) continue;
        itemAuthors.add(normalized);
      }
      for (const authorName of itemAuthors) count(authorCounts, authorName);

      if (dateFieldID === null) dateFieldID = readFieldID("date");
      let yearValue: string | null = null;
      if (fieldValidForType(dateFieldID, itemTypeID)) {
        const getField = requireFunction(item, "getField");
        let rawDate: any;
        try {
          rawDate = getField.call(item, "date");
        } catch {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        if (typeof rawDate === "string") {
          const match = /\b(1\d{3}|20\d{2})\b/.exec(rawDate);
          if (match) yearValue = match[1];
        }
      }
      if (yearValue !== null) {
        totalDated += 1;
        count(yearCounts, Number(yearValue));
      } else {
        unknownYearCount += 1;
      }

      if (publicationTitleFieldID === null) {
        publicationTitleFieldID = readFieldID("publicationTitle");
      }
      if (fieldValidForType(publicationTitleFieldID, itemTypeID)) {
        const getField = requireFunction(item, "getField");
        let rawJournal: any;
        try {
          rawJournal = getField.call(item, "publicationTitle");
        } catch {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        if (typeof rawJournal !== "string") {
          journalMissingCount += 1;
        } else {
          const normalizedJournal = normalizeText(rawJournal);
          if (!normalizedJournal) journalMissingCount += 1;
          else count(journalCounts, normalizedJournal);
        }
      } else {
        journalMissingCount += 1;
      }

      const getCollections = requireFunction(item, "getCollections");
      let rawCollectionIDs: any;
      try {
        rawCollectionIDs = getCollections.call(item, false);
      } catch {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      if (!Array.isArray(rawCollectionIDs)) {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      const membership = new Set<number>();
      for (const collectionID of rawCollectionIDs) {
        if (!isPositiveSafeInteger(collectionID)) {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        if (!activeCollections.map.has(collectionID)) {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        membership.add(collectionID);
      }
      if (membership.size === 0) {
        unfiledCount += 1;
      } else {
        for (const collectionID of membership) {
          collectionCounts.set(
            collectionID,
            (collectionCounts.get(collectionID) || 0) + 1,
          );
        }
      }

      const getTags = requireFunction(item, "getTags");
      let rawTags: any;
      try {
        rawTags = getTags.call(item);
      } catch {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      if (!Array.isArray(rawTags)) {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      const itemTags = new Map<string, { manual: boolean; automatic: boolean }>();
      for (const entry of rawTags) {
        if (
          !entry ||
          (typeof entry !== "object" && typeof entry !== "function") ||
          Array.isArray(entry)
        ) {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        const tagRead = safeRead(entry, "tag");
        const typeRead = safeRead(entry, "type");
        if (
          !tagRead.ok ||
          typeof tagRead.value !== "string" ||
          !typeRead.ok
        ) {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        let tagType: number;
        if (typeRead.value === undefined || typeRead.value === null) {
          tagType = 0;
        } else if (typeRead.value === 0 || typeRead.value === 1) {
          tagType = typeRead.value;
        } else {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        if (tagRead.value.length === 0) continue;
        statistics.regularTagLinks += 1;
        const current = itemTags.get(tagRead.value) || {
          manual: false,
          automatic: false,
        };
        if (tagType === 0) current.manual = true;
        else current.automatic = true;
        itemTags.set(tagRead.value, current);
      }
      for (const [tagName, presence] of itemTags) {
        const entry = tagCounts.get(tagName) || {
          count: 0,
          manualCount: 0,
          automaticCount: 0,
        };
        entry.count += 1;
        if (presence.manual) entry.manualCount += 1;
        else entry.automaticCount += 1;
        tagCounts.set(tagName, entry);
      }
      if (addedMilliseconds !== null) {
        const date = new Date(addedMilliseconds);
        const year = String(date.getUTCFullYear());
        const month = `${year}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
        count(regularYearCounts, year);
        count(regularMonthCounts, month);
        if (
          earliestMilliseconds === null ||
          addedMilliseconds < earliestMilliseconds
        ) {
          earliestMilliseconds = addedMilliseconds;
        }
        if (
          latestMilliseconds === null ||
          addedMilliseconds > latestMilliseconds
        ) {
          latestMilliseconds = addedMilliseconds;
        }
      }
    } else if (attachment) {
      statistics.attachments += 1;
      const parentState = readParentState(item);
      if (parentState === "child") statistics.childAttachments += 1;
      else statistics.standaloneAttachments += 1;
      if (addedMilliseconds !== null) {
        const year = String(new Date(addedMilliseconds).getUTCFullYear());
        count(attachmentYearCounts, year);
      }
    } else if (note) {
      statistics.notes += 1;
      const parentState = readParentState(item);
      if (parentState === "child") statistics.childNotes += 1;
      else statistics.standaloneNotes += 1;
    } else if (annotation) {
      statistics.annotations += 1;
      const typeRead = safeRead(item, "annotationType");
      const colorRead = safeRead(item, "annotationColor");
      const commentRead = safeRead(item, "annotationComment");
      const textRead = safeRead(item, "annotationText");
      if (!typeRead.ok || !colorRead.ok || !commentRead.ok || !textRead.ok) {
        fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
      }
      let annotationType = "unknown";
      if (typeRead.value !== undefined && typeRead.value !== null) {
        if (typeof typeRead.value !== "string") {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        const trimmedType = typeRead.value.trim();
        if (trimmedType.length > 0) annotationType = trimmedType;
      }
      let annotationColor = "none";
      if (colorRead.value !== undefined && colorRead.value !== null) {
        if (typeof colorRead.value !== "string") {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        const normalizedColor = colorRead.value.trim().toLowerCase();
        if (normalizedColor.length > 0) annotationColor = normalizedColor;
      }
      let hasComment = false;
      if (commentRead.value !== undefined && commentRead.value !== null) {
        if (typeof commentRead.value !== "string") {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        hasComment = commentRead.value.trim().length > 0;
      }
      let hasText = false;
      if (textRead.value !== undefined && textRead.value !== null) {
        if (typeof textRead.value !== "string") {
          fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
        }
        hasText = textRead.value.trim().length > 0;
      }
      if (hasComment) annotationWithComment += 1;
      if (hasText) annotationWithText += 1;
      count(annotationTypeCounts, annotationType);
      count(annotationColorCounts, annotationColor);
    } else {
      statistics.otherItems += 1;
    }
  }

  // statistics is declared before the scan loop is entered below.
  const typesItems = [...typeCounts.entries()]
    .map(([itemType, value]) => ({ itemType, count: value }))
    .sort(
      (left, right) =>
        right.count - left.count || sortUTF16(left.itemType, right.itemType),
    );

  const allAuthors = [...authorCounts.entries()]
    .map(([name, value]) => ({ name, count: value }))
    .sort(sortCountDescNameAsc);
  const authorItems = allAuthors.slice(0, parsed.limit);

  const yearItems = [...yearCounts.entries()]
    .map(([year, value]) => ({ year, count: value }))
    .sort((left, right) => left.year - right.year);

  const journalTotal = journalCounts.size;
  const journalItems = [...journalCounts.entries()]
    .map(([journal, value]) => ({ journal, count: value }))
    .sort(
      (left, right) =>
        right.count - left.count || sortUTF16(left.journal, right.journal),
    )
    .slice(0, parsed.limit);

  const collectionItemsAll = [...collectionCounts.entries()]
    .map(([id, value]) => {
      const active = activeCollections.map.get(id)!;
      return { collectionKey: active.key, name: active.name, count: value };
    })
    .filter((entry) => entry.count > 0)
    .sort(
      (left, right) =>
        right.count - left.count ||
        sortUTF16(left.collectionKey, right.collectionKey),
    );
  const collectionItems = collectionItemsAll.slice(0, parsed.limit);
  const unfiledTotal = unfiledCount;

  const allTags = [...tagCounts.entries()].map(([tag, entry]) => ({
    tag,
    count: entry.count,
    manualCount: entry.manualCount,
    automaticCount: entry.automaticCount,
  }));
  allTags.sort(
    (left, right) =>
      right.count - left.count || sortUTF16(left.tag, right.tag),
  );
  const tagItems = allTags.slice(0, parsed.limit);

  const annotationByType = [...annotationTypeCounts.entries()]
    .map(([type, value]) => ({ type, count: value }))
    .sort(
      (left, right) =>
        right.count - left.count || sortUTF16(left.type, right.type),
    );
  const annotationByColor = [...annotationColorCounts.entries()]
    .map(([color, value]) => ({ color, count: value }))
    .sort(
      (left, right) =>
        right.count - left.count || sortUTF16(left.color, right.color),
    );

  const regularByYear = [...regularYearCounts.entries()]
    .map(([year, value]) => ({ year, count: value }))
    .sort((left, right) => sortUTF16(left.year, right.year));
  const attachmentByYear = [...attachmentYearCounts.entries()]
    .map(([year, value]) => ({ year, count: value }))
    .sort((left, right) => sortUTF16(left.year, right.year));
  const regularByMonth: Array<{ month: string; count: number }> = [];
  if (latestMilliseconds !== null) {
    const latestDate = new Date(latestMilliseconds);
    const latestYear = latestDate.getUTCFullYear();
    const latestMonth = latestDate.getUTCMonth();
    for (let offset = 23; offset >= 0; offset -= 1) {
      const monthDate = new Date(Date.UTC(latestYear, latestMonth - offset, 1));
      const monthKey = `${monthDate.getUTCFullYear()}-${String(
        monthDate.getUTCMonth() + 1,
      ).padStart(2, "0")}`;
      const monthCount = regularMonthCounts.get(monthKey);
      if (monthCount) regularByMonth.push({ month: monthKey, count: monthCount });
    }
  }

  const counts = {
    activeItems: totalActiveItems,
    scannedItems,
    regularItems: statistics.regularItems,
    attachments: statistics.attachments,
    childAttachments: statistics.childAttachments,
    standaloneAttachments: statistics.standaloneAttachments,
    notes: statistics.notes,
    childNotes: statistics.childNotes,
    standaloneNotes: statistics.standaloneNotes,
    annotations: statistics.annotations,
    otherItems: statistics.otherItems,
    collections: activeCollections.count,
    regularTagLinks: statistics.regularTagLinks,
    distinctRegularTags: tagCounts.size,
  };
  if (
    counts.regularItems +
      counts.attachments +
      counts.notes +
      counts.annotations +
      counts.otherItems !==
    scannedItems
  ) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "statistics",
    version: 1,
    statistics: {
      version: 1,
      libraryID,
      counts,
      complete,
      truncated,
      scanLimit: parsed.scanLimit,
      truncatedItems,
      types: { totalDistinct: typesItems.length, items: typesItems },
      authors: {
        limit: parsed.limit,
        totalDistinct: allAuthors.length,
        returned: authorItems.length,
        hasMore: allAuthors.length > authorItems.length,
        items: authorItems,
      },
      years: {
        totalDated,
        unknownCount: unknownYearCount,
        items: yearItems,
      },
      journals: {
        limit: parsed.limit,
        totalDistinct: journalTotal,
        returned: journalItems.length,
        hasMore: journalTotal > journalItems.length,
        missingCount: journalMissingCount,
        items: journalItems,
      },
      collections: {
        limit: parsed.limit,
        totalDistinct: collectionItemsAll.length,
        returned: collectionItems.length,
        hasMore: collectionItemsAll.length > collectionItems.length,
        emptyCollections: activeCollections.count - collectionItemsAll.length,
        unfiledCount: unfiledTotal,
        items: collectionItems,
      },
      tags: {
        limit: parsed.limit,
        totalDistinct: allTags.length,
        returned: tagItems.length,
        hasMore: allTags.length > tagItems.length,
        regularTagLinks: statistics.regularTagLinks,
        items: tagItems,
      },
      annotations: {
        total: statistics.annotations,
        withComment: annotationWithComment,
        withText: annotationWithText,
        byType: annotationByType,
        byColor: annotationByColor,
      },
      growth: {
        regularItemsByYear: regularByYear,
        regularItemsByMonth: regularByMonth,
        attachmentsByYear: attachmentByYear,
        earliestDateAdded:
          earliestMilliseconds === null
            ? null
            : new Date(earliestMilliseconds).toISOString(),
        latestDateAdded:
          latestMilliseconds === null
            ? null
            : new Date(latestMilliseconds).toISOString(),
        invalidDateAddedCount,
      },
    },
  };
}
