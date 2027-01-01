/**
 * Read-only scoped content search for search_library.
 *
 * Answers "which targets contain these terms, where, and how completely were
 * they searched" without triggering indexing, parsing, downloading or writing.
 * Candidate scope is library x collections x tags x explicit item set; every
 * dimension is an intersection and an explicitly empty dimension yields an
 * empty result instead of silently widening to the whole library.
 *
 * Match granularity is the target (regular item): different groups may match
 * different sources of the same target, but one snippet never spans sources.
 * Offsets are UTF-16 code units of the exact text get_content returns for the
 * same source and mode, so a caller can re-slice the original text and verify
 * every hit. Page numbers are returned only when the cached text carries
 * explicit page delimiters whose count agrees with Zotero's native page
 * counts; otherwise the page is reported as unknown, never guessed.
 */

declare let Zotero: any;
declare let IOUtils: any;

import { formatItemBrief } from "./itemFormatter";
import { MCPSettingsService } from "./mcpSettingsService";
import { TextFormatter } from "./textFormatter";
import {
  createSourceIdentityRegistry,
  deriveSourceCoverage,
  enumerateChildIDs,
  isCachedTextMimeType,
  loadValidatedChildAttachment,
  loadValidatedChildNote,
  readCachedTextIndexCoverage,
  readPdfIndexCoverage,
  validateContentTarget,
} from "./contentCoverage";
import type { CoverageState, SourceIndexCoverage } from "./contentCoverage";
import {
  planOriginalFormat,
  readOriginalAttachment,
} from "./originalContentReader";
import type { AttachmentBasics } from "./originalContentReader";

type Json = Record<string, any>;

export const CONTENT_SEARCH_VERSION = 1;

export const CONTENT_SEARCH_LIMITS = {
  maxGroups: 8,
  maxTermsPerGroup: 16,
  maxTerms: 64,
  maxTermLength: 256,
  maxScopeCollections: 32,
  maxScopeTags: 32,
  maxScopeItems: 500,
  defaultScanLimit: 100,
  maxScanLimit: 1000,
  defaultSnippetsPerSource: 3,
  maxSnippetsPerSource: 20,
  defaultSnippetsPerTarget: 60,
  maxSnippetsPerTarget: 200,
  defaultContextChars: 60,
  maxContextChars: 200,
} as const;

/** Parameters that may accompany contentSearch; everything else is refused. */
const ALLOWED_SEARCH_ARGUMENTS = new Set([
  "contentSearch",
  "libraryID",
  "libraryRef",
  "limit",
  "mode",
]);

const ALLOWED_CONTENT_SEARCH_KEYS = new Set([
  "groups",
  "withinGroup",
  "acrossGroups",
  "sources",
  "originalFiles",
  "scope",
  "snippetsPerSource",
  "snippetsPerTarget",
  "contextChars",
  "scanLimit",
  "cursor",
]);

const ALLOWED_SCOPE_KEYS = new Set([
  "collections",
  "collectionIDs",
  "includeSubcollections",
  "tags",
  "tagMode",
  "tagMatch",
  "itemKeys",
  "itemIDs",
]);

export type ContentSourceType = "abstract" | "note" | "attachment";
type SourceFamily = "abstract" | "notes" | "attachments";
type SourceReadStatus =
  | "ok"
  | "empty"
  | "missing_file"
  | "unindexed"
  | "read_error"
  | "skipped";

interface NormalizedScope {
  collectionKeys: string[];
  collectionIDs: number[];
  includeSubcollections: boolean;
  tags: string[];
  tagMode: "any" | "all";
  tagMatch: "exact" | "contains" | "startsWith";
  itemKeys: string[];
  itemIDs: number[];
  provided: {
    collections: boolean;
    tags: boolean;
    itemKeys: boolean;
  };
}

interface NormalizedContentSearch {
  groups: string[][];
  withinGroup: "any" | "all";
  acrossGroups: "any" | "all";
  sources: SourceFamily[];
  originalFiles: boolean;
  scope: NormalizedScope;
  snippetsPerSource: number;
  snippetsPerTarget: number;
  contextChars: number;
  scanLimit: number;
  cursor: string | null;
}

interface CompiledTerm {
  group: number;
  termIndex: number;
  text: string;
  regex: RegExp;
}

interface SourceHit {
  group: number;
  termIndex: number;
  term: string;
  start: number;
  end: number;
  snippetStart: number;
  snippetEnd: number;
  snippet: string;
  page: number | null;
  pageKnown: boolean;
}

interface PageMap {
  boundaries: number[];
  pages: number;
  basis: "indexed_pages" | "total_pages";
}

interface SourceRead {
  status: SourceReadStatus;
  statusReason: string;
  text: string;
  source: string;
  format: string | null;
  uncoveredParts: string[];
  index: SourceIndexCoverage | null;
  coverage: CoverageState;
  coverageReason: string;
  pageMap: PageMap | null;
  affectsVerdict: boolean;
  fallback: { from: string; status: string; statusReason: string } | null;
  error?: string;
}

interface SourceResult extends SourceRead {
  type: ContentSourceType;
  id: number | null;
  key: string;
  parentKey: string | null;
  contentType: string | null;
  textLength: number;
  hits: SourceHit[];
  hitCount: number;
  truncated: boolean;
}

interface TargetEvaluation {
  verdict: "hit" | "no_match" | "undetermined";
  groupsMatched: number[];
  sources: SourceResult[];
  snippets: number;
  truncated: boolean;
  coverageComplete: boolean;
  reasons: string[];
}

function isPlainObject(value: unknown): value is Json {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Invalid positive integer for " + field);
  }
  return value;
}

function boundedInteger(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      "Invalid " + field + ": expected an integer " + min + "-" + max,
    );
  }
  return value;
}

function strictBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(field + " must be a boolean");
  }
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(field + " must be a non-empty string");
  }
  return value;
}

export function isContentSearchProvided(args: Json | undefined): boolean {
  return Boolean(args) && (args as Json).contentSearch !== undefined;
}

function parseTerm(value: unknown, groupIndex: number): string {
  if (typeof value !== "string") {
    throw new Error(
      "contentSearch.groups[" + groupIndex + "] must contain strings",
    );
  }
  const term = value.trim();
  if (term.length === 0) {
    throw new Error(
      "contentSearch term in group " + groupIndex + " must not be empty",
    );
  }
  if (term.length > CONTENT_SEARCH_LIMITS.maxTermLength) {
    throw new Error(
      "contentSearch term exceeds " +
        CONTENT_SEARCH_LIMITS.maxTermLength +
        " UTF-16 units",
    );
  }
  return term;
}

function parseGroups(raw: unknown): string[][] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("contentSearch.groups must be a non-empty array");
  }
  if (raw.length > CONTENT_SEARCH_LIMITS.maxGroups) {
    throw new Error(
      "contentSearch.groups exceeds " + CONTENT_SEARCH_LIMITS.maxGroups + " groups",
    );
  }
  const groups: string[][] = [];
  const seenPerGroup: Set<string>[] = [];
  let termCount = 0;
  for (let groupIndex = 0; groupIndex < raw.length; groupIndex++) {
    const rawGroup = raw[groupIndex];
    if (!Array.isArray(rawGroup) || rawGroup.length === 0) {
      throw new Error(
        "contentSearch groups must be non-empty arrays of strings",
      );
    }
    if (rawGroup.length > CONTENT_SEARCH_LIMITS.maxTermsPerGroup) {
      throw new Error(
        "contentSearch group " +
          groupIndex +
          " exceeds " +
          CONTENT_SEARCH_LIMITS.maxTermsPerGroup +
          " terms",
      );
    }
    const seen = new Set<string>();
    const terms: string[] = [];
    for (const rawTerm of rawGroup) {
      const term = parseTerm(rawTerm, groupIndex);
      const identity = term.toLowerCase();
      if (seen.has(identity)) continue;
      seen.add(identity);
      terms.push(term);
      termCount++;
    }
    if (terms.length === 0) {
      throw new Error(
        "contentSearch group " + groupIndex + " has no usable terms",
      );
    }
    groups.push(terms);
    seenPerGroup.push(seen);
  }
  if (termCount > CONTENT_SEARCH_LIMITS.maxTerms) {
    throw new Error(
      "contentSearch exceeds " + CONTENT_SEARCH_LIMITS.maxTerms + " terms",
    );
  }
  return groups;
}

function parseSources(raw: unknown): SourceFamily[] {
  if (raw === undefined) return ["abstract", "notes", "attachments"];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      "contentSearch.sources must be a non-empty array of abstract, notes or attachments",
    );
  }
  const allowed: SourceFamily[] = ["abstract", "notes", "attachments"];
  const selected = new Set<SourceFamily>();
  for (const value of raw) {
    if (typeof value !== "string" || !allowed.includes(value as SourceFamily)) {
      throw new Error(
        "contentSearch.sources must contain only abstract, notes or attachments",
      );
    }
    selected.add(value as SourceFamily);
  }
  return allowed.filter((name) => selected.has(name));
}

function parseStringArray(
  raw: unknown,
  field: string,
  max: number,
): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(field + " must be an array of strings");
  }
  if (raw.length > max) {
    throw new Error(field + " exceeds " + max + " entries");
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const entry = nonEmptyString(value, field + " entry").trim();
    if (seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function parseIDArray(raw: unknown, field: string, max: number): number[] {
  if (!Array.isArray(raw)) {
    throw new Error(field + " must be an array of positive integers");
  }
  if (raw.length > max) {
    throw new Error(field + " exceeds " + max + " entries");
  }
  return raw.map((value) => positiveInteger(value, field + " entry"));
}

function parseScope(raw: unknown): NormalizedScope {
  const scope: NormalizedScope = {
    collectionKeys: [],
    collectionIDs: [],
    includeSubcollections: false,
    tags: [],
    tagMode: "any",
    tagMatch: "exact",
    itemKeys: [],
    itemIDs: [],
    provided: { collections: false, tags: false, itemKeys: false },
  };
  if (raw === undefined) return scope;
  if (!isPlainObject(raw)) {
    throw new Error("contentSearch.scope must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (
      !ALLOWED_SCOPE_KEYS.has(key) &&
      (raw as Json)[key] !== undefined
    ) {
      throw new Error("contentSearch scope does not accept parameter: " + key);
    }
  }
  if (raw.collections !== undefined) {
    scope.collectionKeys = parseStringArray(
      raw.collections,
      "contentSearch.scope.collections",
      CONTENT_SEARCH_LIMITS.maxScopeCollections,
    );
    scope.provided.collections = true;
  }
  if (raw.collectionIDs !== undefined) {
    scope.collectionIDs = parseIDArray(
      raw.collectionIDs,
      "contentSearch.scope.collectionIDs",
      CONTENT_SEARCH_LIMITS.maxScopeCollections,
    );
    scope.provided.collections = true;
  }
  if (
    raw.collections !== undefined &&
    raw.collectionIDs !== undefined &&
    scope.collectionKeys.length !== scope.collectionIDs.length
  ) {
    throw new Error(
      "Conflicting contentSearch collections and collectionIDs: lengths differ",
    );
  }
  if (raw.includeSubcollections !== undefined) {
    scope.includeSubcollections = strictBoolean(
      raw.includeSubcollections,
      "contentSearch.scope.includeSubcollections",
    );
  }
  if (raw.tags !== undefined) {
    scope.tags = parseStringArray(
      raw.tags,
      "contentSearch.scope.tags",
      CONTENT_SEARCH_LIMITS.maxScopeTags,
    );
    scope.provided.tags = true;
  }
  if (raw.tagMode !== undefined) {
    if (raw.tagMode !== "any" && raw.tagMode !== "all") {
      throw new Error('contentSearch.scope.tagMode must be "any" or "all"');
    }
    scope.tagMode = raw.tagMode;
  }
  if (raw.tagMatch !== undefined) {
    if (
      raw.tagMatch !== "exact" &&
      raw.tagMatch !== "contains" &&
      raw.tagMatch !== "startsWith"
    ) {
      throw new Error(
        'contentSearch.scope.tagMatch must be "exact", "contains" or "startsWith"',
      );
    }
    scope.tagMatch = raw.tagMatch;
  }
  if (raw.itemKeys !== undefined) {
    scope.itemKeys = parseStringArray(
      raw.itemKeys,
      "contentSearch.scope.itemKeys",
      CONTENT_SEARCH_LIMITS.maxScopeItems,
    );
    scope.provided.itemKeys = true;
  }
  if (raw.itemIDs !== undefined) {
    scope.itemIDs = parseIDArray(
      raw.itemIDs,
      "contentSearch.scope.itemIDs",
      CONTENT_SEARCH_LIMITS.maxScopeItems,
    );
    scope.provided.itemKeys = true;
  }
  if (
    raw.itemKeys !== undefined &&
    raw.itemIDs !== undefined &&
    scope.itemKeys.length !== scope.itemIDs.length
  ) {
    throw new Error(
      "Conflicting contentSearch itemKeys and itemIDs: lengths differ",
    );
  }
  if (
    scope.collectionIDs.length > 0 &&
    scope.collectionKeys.length === 0 &&
    scope.collectionIDs.length > CONTENT_SEARCH_LIMITS.maxScopeCollections
  ) {
    throw new Error("contentSearch scope collectionIDs too long");
  }
  return scope;
}

function normalizeContentSearch(raw: unknown): NormalizedContentSearch {
  if (!isPlainObject(raw)) {
    throw new Error("contentSearch must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CONTENT_SEARCH_KEYS.has(key) && (raw as Json)[key] !== undefined) {
      throw new Error("contentSearch does not accept parameter: " + key);
    }
  }
  if (raw.withinGroup !== undefined) {
    if (raw.withinGroup !== "any" && raw.withinGroup !== "all") {
      throw new Error('contentSearch.withinGroup must be "any" or "all"');
    }
  }
  if (raw.acrossGroups !== undefined) {
    if (raw.acrossGroups !== "any" && raw.acrossGroups !== "all") {
      throw new Error('contentSearch.acrossGroups must be "any" or "all"');
    }
  }
  let cursor: string | null = null;
  if (raw.cursor !== undefined) {
    if (typeof raw.cursor !== "string" || raw.cursor.length === 0) {
      throw new Error("contentSearch.cursor must be a non-empty string");
    }
    cursor = raw.cursor;
  }
  return {
    groups: parseGroups(raw.groups),
    withinGroup: raw.withinGroup === "all" ? "all" : "any",
    acrossGroups: raw.acrossGroups === "any" ? "any" : "all",
    sources: parseSources(raw.sources),
    originalFiles:
      raw.originalFiles === undefined
        ? false
        : strictBoolean(raw.originalFiles, "contentSearch.originalFiles"),
    scope: parseScope(raw.scope),
    snippetsPerSource:
      raw.snippetsPerSource === undefined
        ? CONTENT_SEARCH_LIMITS.defaultSnippetsPerSource
        : boundedInteger(
            raw.snippetsPerSource,
            "contentSearch.snippetsPerSource",
            1,
            CONTENT_SEARCH_LIMITS.maxSnippetsPerSource,
          ),
    snippetsPerTarget:
      raw.snippetsPerTarget === undefined
        ? CONTENT_SEARCH_LIMITS.defaultSnippetsPerTarget
        : boundedInteger(
            raw.snippetsPerTarget,
            "contentSearch.snippetsPerTarget",
            1,
            CONTENT_SEARCH_LIMITS.maxSnippetsPerTarget,
          ),
    contextChars:
      raw.contextChars === undefined
        ? CONTENT_SEARCH_LIMITS.defaultContextChars
        : boundedInteger(
            raw.contextChars,
            "contentSearch.contextChars",
            0,
            CONTENT_SEARCH_LIMITS.maxContextChars,
          ),
    scanLimit:
      raw.scanLimit === undefined
        ? CONTENT_SEARCH_LIMITS.defaultScanLimit
        : boundedInteger(
            raw.scanLimit,
            "contentSearch.scanLimit",
            1,
            CONTENT_SEARCH_LIMITS.maxScanLimit,
          ),
    cursor,
  };
}

function assertCompatibleArguments(args: Json): void {
  if (args.offset !== undefined) {
    throw new Error(
      "contentSearch does not support offset; use the continuation cursor",
    );
  }
  for (const key of Object.keys(args)) {
    if (ALLOWED_SEARCH_ARGUMENTS.has(key)) continue;
    if (args[key] === undefined) continue;
    throw new Error("Cannot combine contentSearch with search parameter: " + key);
  }
}

function readLibraryID(args: Json): number {
  if (args.libraryID === undefined) return Zotero.Libraries.userLibraryID;
  const libraryID = positiveInteger(args.libraryID, "libraryID");
  const library = Zotero.Libraries.get(libraryID);
  if (!library) throw new Error("Unknown library");
  return libraryID;
}

function parseLimit(args: Json, defaultLimit: number): number {
  if (args.limit === undefined || args.limit === 0) {
    return Math.min(defaultLimit, 500);
  }
  const limit = boundedInteger(args.limit, "limit", 1, 500);
  return limit;
}

async function resolveCollections(
  scope: NormalizedScope,
  libraryID: number,
): Promise<number[]> {
  const resolved: number[] = [];
  const seen = new Set<number>();
  const ids = [...scope.collectionIDs];
  if (scope.collectionKeys.length) {
    for (const key of scope.collectionKeys) {
      const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
        libraryID,
        key,
      );
      if (!collection) {
        throw new Error(
          "contentSearch scope collection not found in selected library: " + key,
        );
      }
      let library: any;
      let deleted: any;
      let nativeKey: any;
      let nativeID: any;
      try {
        library = collection.libraryID;
        deleted = collection.deleted;
        nativeKey = collection.key;
        nativeID = collection.id;
      } catch {
        throw new Error("Unable to verify contentSearch scope collection");
      }
      if (library !== libraryID) {
        throw new Error(
          "contentSearch scope collection is outside the selected library",
        );
      }
      if (typeof deleted !== "boolean") {
        throw new Error("Unable to verify contentSearch scope collection state");
      }
      if (deleted) {
        throw new Error("contentSearch scope collection is deleted: " + key);
      }
      if (typeof nativeKey !== "string" || nativeKey !== key) {
        throw new Error(
          "contentSearch scope collection identity mismatch: " + key,
        );
      }
      if (
        typeof nativeID !== "number" ||
        !Number.isSafeInteger(nativeID) ||
        nativeID <= 0
      ) {
        throw new Error(
          "contentSearch scope collection identity mismatch: " + key,
        );
      }
      ids.push(nativeID);
    }
  }
  // When both identifiers are present they must name the same collections in
  // order, exactly like the other dual-identifier entry points.
  if (scope.collectionKeys.length && scope.collectionIDs.length) {
    for (let index = 0; index < scope.collectionIDs.length; index++) {
      const byKey = await Zotero.Collections.getByLibraryAndKeyAsync(
        libraryID,
        scope.collectionKeys[index],
      );
      const byID = await Zotero.Collections.getAsync(
        scope.collectionIDs[index],
      );
      if (
        !byKey ||
        byKey.id !== scope.collectionIDs[index] ||
        byKey.key !== scope.collectionKeys[index] ||
        !byID ||
        byID.id !== scope.collectionIDs[index] ||
        byID.key !== scope.collectionKeys[index]
      ) {
        throw new Error("Conflicting contentSearch collections and collectionIDs");
      }
    }
  }
  for (const rawID of ids) {
    const collection = await Zotero.Collections.getAsync(rawID);
    if (!collection) {
      throw new Error(
        "contentSearch scope collection not found in selected library",
      );
    }
    let library: any;
    let deleted: any;
    let key: any;
    try {
      library = collection.libraryID;
      deleted = collection.deleted;
      key = collection.key;
    } catch {
      throw new Error("Unable to verify contentSearch scope collection");
    }
    if (library !== libraryID) {
      throw new Error(
        "contentSearch scope collection is outside the selected library",
      );
    }
    if (typeof deleted !== "boolean") {
      throw new Error("Unable to verify contentSearch scope collection state");
    }
    if (deleted) {
      throw new Error("contentSearch scope collection is deleted: " + key);
    }
    if (typeof key !== "string" || key.length === 0) {
      throw new Error("Unable to determine contentSearch scope collection identity");
    }
    let id: any;
    try {
      id = collection.id;
    } catch {
      throw new Error("Unable to verify contentSearch scope collection identity");
    }
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id !== rawID
    ) {
      throw new Error(
        "contentSearch scope collection identity mismatch: " + rawID,
      );
    }
    if (seen.has(rawID)) continue;
    seen.add(rawID);
    resolved.push(rawID);
  }
  return resolved;
}

async function collectionMembers(
  collectionIDs: number[],
  includeSubcollections: boolean,
  libraryID: number,
): Promise<Set<number>> {
  const members = new Set<number>();
  const queue = [...collectionIDs];
  const seenCollections = new Set<number>();
  while (queue.length) {
    const collectionID = queue.shift() as number;
    if (seenCollections.has(collectionID)) continue;
    seenCollections.add(collectionID);
    const collection = await Zotero.Collections.getAsync(collectionID);
    if (!collection) {
      throw new Error(
        "contentSearch scope collection not found in selected library",
      );
    }
    let library: any;
    let deleted: any;
    let nativeID: any;
    try {
      library = collection.libraryID;
      deleted = collection.deleted;
      nativeID = collection.id;
    } catch {
      throw new Error("Unable to verify contentSearch scope collection");
    }
    if (
      typeof nativeID !== "number" ||
      !Number.isSafeInteger(nativeID) ||
      nativeID !== collectionID
    ) {
      throw new Error(
        "contentSearch scope collection identity mismatch: " + collectionID,
      );
    }
    if (library !== libraryID) {
      throw new Error(
        "contentSearch scope collection is outside the selected library",
      );
    }
    if (deleted === true) {
      throw new Error("contentSearch scope collection is deleted");
    }
    if (typeof deleted !== "boolean") {
      throw new Error("Unable to verify contentSearch scope collection state");
    }
    let childIDs: any;
    try {
      childIDs = collection.getChildItems(true);
    } catch {
      throw new Error("Unable to enumerate contentSearch scope collection items");
    }
    if (!Array.isArray(childIDs)) {
      throw new Error("Unable to enumerate contentSearch scope collection items");
    }
    for (const id of childIDs) {
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
        throw new Error("Invalid item in contentSearch scope collection");
      }
      members.add(id);
    }
    if (includeSubcollections) {
      let descendants: any;
      try {
        descendants = collection.getDescendants(true, true);
      } catch {
        throw new Error(
          "Unable to enumerate contentSearch scope subcollections",
        );
      }
      if (!Array.isArray(descendants)) {
        throw new Error(
          "Unable to enumerate contentSearch scope subcollections",
        );
      }
      for (const id of descendants) {
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
          throw new Error("Invalid subcollection in contentSearch scope");
        }
        if (!seenCollections.has(id)) queue.push(id);
      }
    }
  }
  return members;
}

interface ExplicitScopeItem {
  id: number;
  key: string;
}

async function resolveExplicitItems(
  scope: NormalizedScope,
  libraryID: number,
): Promise<ExplicitScopeItem[]> {
  const items: ExplicitScopeItem[] = [];
  const seen = new Set<number>();
  const push = (id: number, key: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    items.push({ id, key });
  };
  if (scope.itemKeys.length) {
    for (const key of scope.itemKeys) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
      if (!item) {
        throw new Error(
          "contentSearch scope item not found in selected library: " + key,
        );
      }
      const identity = validateScopeItem(item, libraryID, key);
      push(identity.id, identity.key);
    }
  }
  if (scope.itemIDs.length) {
    for (const rawID of scope.itemIDs) {
      const item = await Zotero.Items.getAsync(rawID);
      if (!item) {
        throw new Error(
          "contentSearch scope item not found in selected library",
        );
      }
      const identity = validateScopeItem(item, libraryID);
      if (identity.id !== rawID) {
        throw new Error("Conflicting contentSearch item identity");
      }
      push(identity.id, identity.key);
    }
  }
  if (scope.itemKeys.length && scope.itemIDs.length) {
    for (let index = 0; index < scope.itemIDs.length; index++) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(
        libraryID,
        scope.itemKeys[index],
      );
      if (
        !item ||
        item.id !== scope.itemIDs[index] ||
        item.key !== scope.itemKeys[index]
      ) {
        throw new Error("Conflicting contentSearch itemKeys and itemIDs");
      }
    }
  }
  return items;
}

function validateScopeItem(
  item: any,
  libraryID: number,
  key?: string,
): ExplicitScopeItem {
  let id: any;
  let itemKey: any;
  let library: any;
  let deleted: any;
  try {
    id = item?.id;
    itemKey = item?.key;
    library = item?.libraryID;
    deleted = item?.deleted;
  } catch {
    throw new Error("Unable to verify contentSearch scope item identity");
  }
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof itemKey !== "string" ||
    itemKey.length === 0
  ) {
    throw new Error("Unable to verify contentSearch scope item identity");
  }
  if (key !== undefined && itemKey !== key) {
    throw new Error("Unable to verify contentSearch scope item identity");
  }
  if (library !== libraryID) {
    throw new Error(
      "contentSearch scope item is outside the selected library",
    );
  }
  if (typeof deleted !== "boolean") {
    throw new Error("Unable to verify contentSearch scope item state");
  }
  if (deleted) {
    throw new Error("contentSearch scope item is deleted: " + itemKey);
  }
  let regular = false;
  try {
    regular =
      typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    throw new Error("Unable to verify contentSearch scope item type");
  }
  if (!regular) {
    throw new Error(
      "contentSearch scope item is not a regular item: " + itemKey,
    );
  }
  return { id, key: itemKey };
}

interface ScopeSummary {
  collectionIDs: number[];
  includeSubcollections: boolean;
  tags: string[];
  tagMode: "any" | "all";
  tagMatch: "exact" | "contains" | "startsWith";
  explicit: ExplicitScopeItem[];
  provided: { collections: boolean; tags: boolean; itemKeys: boolean };
}

async function resolveScope(
  scope: NormalizedScope,
  libraryID: number,
): Promise<ScopeSummary> {
  const collectionIDs = await resolveCollections(scope, libraryID);
  const explicit = await resolveExplicitItems(scope, libraryID);
  return {
    collectionIDs,
    includeSubcollections: scope.includeSubcollections,
    tags: scope.tags,
    tagMode: scope.tagMode,
    tagMatch: scope.tagMatch,
    explicit,
    provided: scope.provided,
  };
}

async function baseCandidateIDs(libraryID: number): Promise<number[]> {
  const search = new Zotero.Search();
  (search as any).libraryID = libraryID;
  search.addCondition("itemType", "isNot", "attachment");
  search.addCondition("itemType", "isNot", "note");
  search.addCondition("itemType", "isNot", "annotation");
  let raw: any;
  try {
    raw = await search.search();
  } catch {
    throw new Error("contentSearch could not load candidate items");
  }
  if (!Array.isArray(raw)) {
    throw new Error("contentSearch returned an invalid candidate result");
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const value of raw) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error("contentSearch returned an invalid candidate result");
    }
    if (seen.has(value)) continue;
    seen.add(value);
    ids.push(value);
  }
  ids.sort((a, b) => a - b);
  return ids;
}

function tagMatches(itemTag: string, query: string, match: string): boolean {
  const left = itemTag.toLowerCase();
  const right = query.toLowerCase();
  switch (match) {
    case "contains":
      return left.includes(right);
    case "startsWith":
      return left.startsWith(right);
    case "exact":
    default:
      return left === right;
  }
}

function itemMatchesTags(item: any, scope: ScopeSummary): boolean {
  if (scope.tags.length === 0) return true;
  let tags: any;
  try {
    tags = item.getTags();
  } catch {
    throw new Error("contentSearch could not read candidate tags");
  }
  if (!Array.isArray(tags)) {
    throw new Error("contentSearch could not read candidate tags");
  }
  const names: string[] = [];
  for (const entry of tags) {
    if (typeof entry?.tag === "string") names.push(entry.tag);
  }
  if (scope.tagMode === "all") {
    return scope.tags.every((query) =>
      names.some((name) => tagMatches(name, query, scope.tagMatch)),
    );
  }
  return scope.tags.some((query) =>
    names.some((name) => tagMatches(name, query, scope.tagMatch)),
  );
}

async function loadItems(ids: number[]): Promise<Map<number, any>> {
  const loaded = new Map<number, any>();
  for (let index = 0; index < ids.length; index += 500) {
    const chunk = ids.slice(index, index + 500);
    let items: any;
    try {
      items = await Zotero.Items.getAsync(chunk);
    } catch {
      throw new Error("contentSearch could not load candidate items");
    }
    if (!Array.isArray(items)) {
      throw new Error("contentSearch returned an invalid candidate result");
    }
    const chunkIDs = new Set(chunk);
    for (const item of items) {
      let id: any;
      try {
        id = item?.id;
      } catch {
        throw new Error("contentSearch returned an invalid candidate result");
      }
      if (typeof id !== "number" || !chunkIDs.has(id)) {
        throw new Error("contentSearch returned an invalid candidate result");
      }
      loaded.set(id, item);
    }
    for (const id of chunk) {
      if (!loaded.has(id)) {
        throw new Error("contentSearch could not load all candidate items");
      }
    }
  }
  return loaded;
}

async function enumerateCandidates(
  libraryID: number,
  scope: ScopeSummary,
): Promise<{ ids: number[]; items: Map<number, any> }> {
  let ids = await baseCandidateIDs(libraryID);
  if (scope.provided.collections) {
    if (scope.collectionIDs.length === 0) return { ids: [], items: new Map() };
    const members = await collectionMembers(
      scope.collectionIDs,
      scope.includeSubcollections,
      libraryID,
    );
    ids = ids.filter((id) => members.has(id));
  }
  if (scope.provided.itemKeys) {
    if (scope.explicit.length === 0) return { ids: [], items: new Map() };
    const explicit = new Set(scope.explicit.map((entry) => entry.id));
    ids = ids.filter((id) => explicit.has(id));
  }
  if (scope.provided.tags && scope.tags.length === 0) {
    return { ids: [], items: new Map() };
  }
  if (ids.length === 0) return { ids: [], items: new Map() };
  // Load the candidate set once: deletion state and item type are verified
  // here, before any source is read, and the same objects feed the scan.
  const loaded = await loadItems(ids);
  // A reloaded object must still be the object the caller named. Comparing the
  // key here keeps a swapped item from passing unnoticed into the scan.
  const expectedKeys = new Map(
    scope.explicit.map((entry) => [entry.id, entry.key]),
  );
  for (const id of ids) {
    const expected = expectedKeys.get(id);
    if (expected === undefined) continue;
    const item = loaded.get(id);
    let key: any;
    try {
      key = item?.key;
    } catch {
      throw new Error("Conflicting contentSearch item identity");
    }
    if (typeof key !== "string" || key !== expected) {
      throw new Error("Conflicting contentSearch item identity");
    }
  }
  const filtered: number[] = [];
  const items = new Map<number, any>();
  for (const id of ids) {
    const item = loaded.get(id);
    let deleted: any;
    try {
      deleted = item?.deleted;
    } catch {
      throw new Error("contentSearch could not verify candidate state");
    }
    if (typeof deleted !== "boolean") {
      throw new Error("contentSearch could not verify candidate state");
    }
    if (deleted) continue;
    let regular = false;
    try {
      regular =
        typeof item?.isRegularItem === "function" &&
        item.isRegularItem() === true;
    } catch {
      throw new Error("contentSearch could not verify candidate type");
    }
    if (!regular) continue;
    if (scope.tags.length > 0 && !itemMatchesTags(item, scope)) continue;
    filtered.push(id);
    items.set(id, item);
  }
  return { ids: filtered, items };
}

/* ------------------------------------------------------------------ */
/* Source reading                                                      */
/* ------------------------------------------------------------------ */

function attachmentBasics(attachment: any): AttachmentBasics {
  let key = "";
  let contentType = "";
  let filename = "";
  let charset = "utf-8";
  let filePath = "";
  try {
    if (typeof attachment?.key === "string") key = attachment.key;
    if (typeof attachment?.attachmentContentType === "string") {
      contentType = attachment.attachmentContentType;
    }
    if (typeof attachment?.attachmentFilename === "string") {
      filename = attachment.attachmentFilename;
    }
    if (
      typeof attachment?.attachmentCharset === "string" &&
      attachment.attachmentCharset
    ) {
      charset = attachment.attachmentCharset;
    }
    const value =
      typeof attachment?.getFilePath === "function"
        ? attachment.getFilePath()
        : "";
    if (typeof value === "string") filePath = value;
  } catch {
    // Every missing field stays empty; the reader treats that as unavailable.
  }
  const isPdf =
    contentType.includes("pdf") ||
    filename.toLowerCase().endsWith(".pdf") ||
    filePath.toLowerCase().endsWith(".pdf");
  return { key, contentType, filename, charset, filePath, isPdf, type: "" };
}

function storageBasics(attachment: any, basics: AttachmentBasics): AttachmentBasics {
  const storageDirectory = (() => {
    try {
      return Zotero?.Attachments?.getStorageDirectory?.(attachment) ?? null;
    } catch {
      return null;
    }
  })();
  const storageRootDirectory = (() => {
    try {
      return storageDirectory?.parent ?? null;
    } catch {
      return null;
    }
  })();
  const pathOf = (entry: any): string | null => {
    try {
      return typeof entry?.path === "string" ? entry.path : null;
    } catch {
      return null;
    }
  };
  const boolFlagOf = (entry: any, method: string): boolean | null => {
    try {
      if (!entry || typeof entry[method] !== "function") return null;
      const value = entry[method]();
      return typeof value === "boolean" ? value : null;
    } catch {
      return null;
    }
  };
  const nativeFlag = (method: string): boolean | null => {
    try {
      const fn = attachment?.[method];
      if (typeof fn !== "function") return null;
      const value = fn.call(attachment);
      return typeof value === "boolean" ? value : null;
    } catch {
      return null;
    }
  };
  const linkMode = (() => {
    try {
      const value = attachment?.attachmentLinkMode;
      return typeof value === "number" ? value : null;
    } catch {
      return null;
    }
  })();
  return {
    ...basics,
    linkMode,
    isStored: nativeFlag("isStoredFileAttachment"),
    isLinked: nativeFlag("isLinkedFileAttachment"),
    storageDir: pathOf(storageDirectory),
    storageDirIsSymlink: boolFlagOf(storageDirectory, "isSymlink"),
    storageDirIsDirectory: boolFlagOf(storageDirectory, "isDirectory"),
    storageRoot: pathOf(storageRootDirectory),
    storageRootIsSymlink: boolFlagOf(storageRootDirectory, "isSymlink"),
    storageRootIsDirectory: boolFlagOf(storageRootDirectory, "isDirectory"),
  };
}

function isNotFound(error: any): boolean {
  const name = error?.name || "";
  const code = error?.code || "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    name === "NotFoundError" ||
    code === "ENOENT" ||
    /not\s*found|NS_ERROR_FILE_NOT_FOUND|no such file/i.test(message)
  );
}

function skippedRead(statusReason: string): SourceRead {
  return {
    status: "skipped",
    statusReason,
    text: "",
    source: "none",
    format: null,
    uncoveredParts: [],
    index: null,
    coverage: "unsupported",
    coverageReason: statusReason,
    pageMap: null,
    affectsVerdict: true,
    fallback: null,
  };
}

function readState(
  status: SourceReadStatus,
  statusReason: string,
  options: {
    text?: string;
    source?: string;
    format?: string | null;
    uncoveredParts?: string[];
    index?: SourceIndexCoverage | null;
    coverage?: CoverageState;
    coverageReason?: string;
    pageMap?: PageMap | null;
    affectsVerdict?: boolean;
    error?: string;
  } = {},
): SourceRead {
  const text = options.text ?? "";
  const index = options.index ?? null;
  let coverage = options.coverage;
  let coverageReason = options.coverageReason;
  if (!coverage) {
    const derived = deriveSourceCoverage({
      kind: "attachment",
      selection: "selected",
      selectionReason: "selected",
      readStatus: status,
      statusReason,
      source: options.source ?? "none",
      index: index ?? undefined,
      original: options.format
        ? {
            format: options.format,
            uncoveredParts: options.uncoveredParts ?? [],
          }
        : undefined,
    });
    coverage = derived.coverage;
    coverageReason = derived.reason;
    // An empty readable text proves nothing when the index itself admits that
    // only part of the source was stored: that is unknown, not "empty".
    if (
      status === "empty" &&
      index &&
      index.applicable &&
      index.status !== "complete"
    ) {
      coverage = "unknown";
      coverageReason = "empty_text_index_incomplete";
    }
  }
  return {
    status,
    statusReason,
    text,
    source: options.source ?? "none",
    format: options.format ?? null,
    uncoveredParts: options.uncoveredParts ?? [],
    index,
    coverage: coverage as CoverageState,
    coverageReason: coverageReason || statusReason,
    pageMap: options.pageMap ?? null,
    affectsVerdict: options.affectsVerdict !== false,
    fallback: null,
    ...(options.error ? { error: options.error } : {}),
  };
}

function buildPageMap(text: string, index: SourceIndexCoverage | null): PageMap | null {
  const boundaries = [0];
  let feeds = 0;
  for (let offset = 0; offset < text.length; offset++) {
    if (text.charCodeAt(offset) === 12) {
      feeds++;
      boundaries.push(offset + 1);
    }
  }
  if (feeds === 0) return null;
  const pages = feeds + 1;
  const indexed = index?.indexedPages;
  const total = index?.totalPages;
  if (indexed === pages) {
    return { boundaries, pages, basis: "indexed_pages" };
  }
  if (total === pages) {
    return { boundaries, pages, basis: "total_pages" };
  }
  return null;
}

function countFormFeeds(text: string): number {
  let feeds = 0;
  for (let offset = 0; offset < text.length; offset++) {
    if (text.charCodeAt(offset) === 12) feeds++;
  }
  return feeds;
}

function pageAt(map: PageMap | null, offset: number): number | null {
  if (!map) return null;
  let low = 0;
  let high = map.boundaries.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (map.boundaries[middle] <= offset) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  const page = high + 1;
  return page >= 1 && page <= map.pages ? page : null;
}

async function readCachedSource(
  attachment: any,
  type: "pdf" | "cached_text",
): Promise<SourceRead> {
  let cacheFile: any = null;
  try {
    cacheFile = Zotero.FullText?.getItemCacheFile?.(attachment);
  } catch {
    cacheFile = null;
  }
  const cachePath: string | undefined = cacheFile?.path;
  if (!cachePath) {
    const read = readState("unindexed", "no_fulltext_cache", {
      source: "none",
    });
    read.index =
      type === "pdf"
        ? await readPdfIndexCoverage(attachment, "unindexed")
        : null;
    if (read.index) {
      const derived = deriveSourceCoverage({
        kind: "attachment",
        selection: "selected",
        selectionReason: "selected",
        readStatus: "unindexed",
        statusReason: "no_fulltext_cache",
        source: "none",
        index: read.index,
      });
      read.coverage = derived.coverage;
      read.coverageReason = derived.reason;
    }
    return read;
  }
  let text = "";
  try {
    const cached =
      typeof IOUtils !== "undefined" && IOUtils.readUTF8
        ? await IOUtils.readUTF8(cachePath)
        : await Zotero.File.getContentsAsync(cachePath, "utf-8");
    text = typeof cached === "string" ? cached : String(cached ?? "");
  } catch (error) {
    if (isNotFound(error)) {
      const read = readState("unindexed", "cache_file_missing");
      read.index =
        type === "pdf"
          ? await readPdfIndexCoverage(attachment, "unindexed")
          : null;
      return read;
    }
    const message = error instanceof Error ? error.message : String(error ?? "");
    const read = readState("read_error", "cache_read_failed", { error: message });
    read.index =
      type === "pdf" ? await readPdfIndexCoverage(attachment, "read_error") : null;
    return read;
  }
  if (text.trim().length === 0) {
    const index =
      type === "pdf"
        ? await readPdfIndexCoverage(attachment, "empty")
        : await readCachedTextIndexCoverage(attachment, "empty", 0);
    const read = readState("empty", "empty_fulltext_cache", {
      text: "",
      source: "fulltext_cache",
      index,
    });
    if (type === "pdf") {
      // A blank cache with native pages is not proof that the PDF has no
      // searchable text; a scanned PDF can cache with no text layer. Coverage
      // stays undetermined instead of turning the target into a proven miss.
      read.coverage = "unknown";
      read.coverageReason = "pdf_empty_cache_unverified";
    }
    return read;
  }
  const index =
    type === "pdf"
      ? await readPdfIndexCoverage(attachment, "ok")
      : await readCachedTextIndexCoverage(attachment, "ok", text.length);
  const read = readState("ok", "cache_read", {
    text,
    source: "fulltext_cache",
    index,
  });
  read.pageMap = type === "pdf" ? buildPageMap(text, index) : null;
  // Explicit page delimiters that disagree with every native page count mean
  // the cached text and the index describe different page structures. That is
  // unknown coverage, not a complete read, and it never yields a guessed page.
  if (type === "pdf" && read.pageMap === null && countFormFeeds(text) > 0) {
    read.coverage = "unknown";
    read.coverageReason = "pdf_page_structure_mismatch";
  }
  return read;
}

function mapOriginalRead(read: any): SourceRead {
  const status = read.status as SourceReadStatus;
  if (status === "ok") {
    return readState("ok", "original_read", {
      text: read.text,
      source: read.source,
      format: read.format,
      uncoveredParts: read.uncoveredParts ?? [],
    });
  }
  if (status === "empty") {
    return readState("empty", read.statusReason || "empty_original", {
      source: read.source === "none" ? "none" : read.source,
      format: read.format,
      uncoveredParts: read.uncoveredParts ?? [],
    });
  }
  if (status === "missing_file") {
    return readState("missing_file", read.statusReason || "file_not_found", {
      format: read.format,
    });
  }
  if (status === "read_error") {
    return readState("read_error", read.statusReason || "file_read_failed", {
      format: read.format,
      error: read.error,
    });
  }
  return skippedRead(read.statusReason || "original_read_skipped");
}

async function readOriginalSource(attachment: any): Promise<SourceRead> {
  const basics = attachmentBasics(attachment);
  const storage = storageBasics(attachment, basics);
  try {
    const read = await readOriginalAttachment(storage);
    return mapOriginalRead(read);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return readState("read_error", "original_read_failed", {
      error: message,
    });
  }
}

function isNonTextAttachment(contentType: string, filename: string): boolean {
  const type = (contentType || "").toLowerCase();
  if (/^(image|audio|video)\//.test(type)) return true;
  const name = (filename || "").toLowerCase();
  return /\.(png|jpe?g|gif|webp|bmp|tiff?|svg|ico|mp3|wav|flac|aac|ogg|m4a|mp4|mov|avi|mkv|webm)$/.test(
    name,
  );
}

async function readAttachmentSource(
  attachment: any,
  originalFiles: boolean,
): Promise<SourceRead> {
  const basics = attachmentBasics(attachment);
  const contentType = basics.contentType;
  if (basics.isPdf) {
    // PDF text is available only through Zotero's existing cache; the original
    // PDF is never parsed or opened.
    return readCachedSource(attachment, "pdf");
  }
  if (isCachedTextMimeType(contentType)) {
    const plan = planOriginalFormat(basics);
    if (originalFiles && plan && plan.format === "html") {
      const original = await readOriginalSource(attachment);
      if (original.status === "ok" || original.status === "empty") {
        return original;
      }
      // A linked or missing original may still have a readable native cache;
      // the object is counted once, through the representation that worked.
      const cached = await readCachedSource(attachment, "cached_text");
      if (cached.status === "ok" || cached.status === "empty") {
        cached.fallback = {
          from: "original",
          status: original.status,
          statusReason: original.statusReason,
        };
        return cached;
      }
      return original;
    }
    return readCachedSource(attachment, "cached_text");
  }
  const plan = planOriginalFormat(basics);
  if (plan) {
    if (!originalFiles) {
      const read = skippedRead("original_files_disabled");
      read.coverage = "excluded";
      read.coverageReason = "original_files_disabled";
      read.affectsVerdict = false;
      return read;
    }
    return readOriginalSource(attachment);
  }
  if (isNonTextAttachment(contentType, basics.filename)) {
    const read = skippedRead("no_searchable_text");
    read.coverage = "unsupported";
    read.coverageReason = "no_searchable_text";
    read.affectsVerdict = false;
    return read;
  }
  return skippedRead("unsupported_content_type");
}

async function readNoteSource(note: any): Promise<SourceRead> {
  let html: any;
  try {
    html = note.getNote();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return readState("read_error", "note_read_failed", { error: message });
  }
  const noteHtml = typeof html === "string" ? html : "";
  if (noteHtml.trim().length === 0) {
    return readState("empty", "empty_note", { source: "note" });
  }
  let text = "";
  try {
    const settings = MCPSettingsService.getEffectiveSettings();
    text = TextFormatter.htmlToText(noteHtml, {
      preserveParagraphs: settings.preserveFormatting,
      preserveHeadings: settings.preserveHeadings,
      preserveLists: settings.preserveLists,
      preserveEmphasis: settings.preserveEmphasis,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return readState("read_error", "note_read_failed", { error: message });
  }
  if (!text || text.trim().length === 0) {
    return readState("empty", "empty_formatted_note", { source: "note" });
  }
  return readState("ok", "note_read", { text, source: "note" });
}

function readAbstractSource(item: any): SourceRead {
  let value: any;
  try {
    value = item.getField("abstractNote");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return readState("read_error", "abstract_read_failed", {
      error: message,
      affectsVerdict: true,
    });
  }
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) {
    return readState("empty", "no_abstract", {
      source: "abstract",
      coverage: "absent",
      coverageReason: "no_abstract",
      affectsVerdict: false,
    });
  }
  // get_content returns the trimmed abstract, so offsets must refer to that
  // exact text or a caller could not re-slice it.
  return readState("ok", "abstract_read", { text, source: "abstract" });
}

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&");
}

function compileTerms(groups: string[][]): CompiledTerm[] {
  const terms: CompiledTerm[] = [];
  for (let group = 0; group < groups.length; group++) {
    const groupTerms = groups[group];
    for (let termIndex = 0; termIndex < groupTerms.length; termIndex++) {
      const text = groupTerms[termIndex];
      terms.push({
        group,
        termIndex,
        text,
        regex: new RegExp(escapeRegExp(text), "giu"),
      });
    }
  }
  return terms;
}

interface TextScan {
  hits: Array<{
    group: number;
    termIndex: number;
    term: string;
    start: number;
    end: number;
  }>;
  matched: Set<string>;
  truncated: boolean;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Advance one complete code point past a match start. Norvig-style overlap
 * matching must never leave lastIndex inside a surrogate pair: the unicode
 * regex engine would then snap back to the same start and silently drop the
 * next occurrence.
 */
function nextCodePointIndex(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  if (
    isLowSurrogate(text.charCodeAt(index)) &&
    isHighSurrogate(text.charCodeAt(index - 1))
  ) {
    return index + 1;
  }
  return index;
}

function scanText(
  text: string,
  terms: CompiledTerm[],
  maxPerTerm: number,
): TextScan {
  const matched = new Set<string>();
  const hits: TextScan["hits"] = [];
  if (!text) return { hits, matched, truncated: false };
  let truncated = false;
  for (const term of terms) {
    const regex = term.regex;
    regex.lastIndex = 0;
    let found = 0;
    while (true) {
      const match = regex.exec(text);
      if (!match) break;
      if (found >= maxPerTerm) {
        // One more returnable occurrence exists than the quota allows.
        truncated = true;
        break;
      }
      matched.add(term.group + ":" + term.termIndex);
      hits.push({
        group: term.group,
        termIndex: term.termIndex,
        term: term.text,
        start: match.index,
        end: match.index + match[0].length,
      });
      found++;
      regex.lastIndex = nextCodePointIndex(text, match.index + 1);
      if (regex.lastIndex >= text.length) break;
    }
  }
  hits.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.group !== b.group) return a.group - b.group;
    return a.termIndex - b.termIndex;
  });
  return { hits, matched, truncated };
}

function snippetStartAt(text: string, value: number): number {
  let index = Math.max(0, Math.min(text.length, value));
  if (
    index > 0 &&
    index < text.length &&
    isLowSurrogate(text.charCodeAt(index)) &&
    isHighSurrogate(text.charCodeAt(index - 1))
  ) {
    index--;
  }
  return index;
}

function snippetEndAt(text: string, value: number): number {
  let index = Math.max(0, Math.min(text.length, value));
  if (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  ) {
    index++;
  }
  return index;
}

function buildHits(
  scan: TextScan,
  text: string,
  contextChars: number,
  limit: number,
  pageMap: PageMap | null,
): { hits: SourceHit[]; truncated: boolean } {
  const hits: SourceHit[] = [];
  const seen = new Set<string>();
  for (const hit of scan.hits) {
    // The same span may belong to several groups or terms. Every attribution
    // is kept; only an exact duplicate of the same attribution is collapsed.
    const identity =
      hit.group + ":" + hit.termIndex + ":" + hit.start + ":" + hit.end;
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (hits.length >= limit) break;
    // Context boundaries are widened to whole code points so a snippet is
    // always valid Unicode and still equals the exact text slice.
    const snippetStart = snippetStartAt(
      text,
      Math.max(0, hit.start - contextChars),
    );
    const snippetEnd = snippetEndAt(
      text,
      Math.min(text.length, hit.end + contextChars),
    );
    const page = pageAt(pageMap, hit.start);
    hits.push({
      group: hit.group,
      termIndex: hit.termIndex,
      term: hit.term,
      start: hit.start,
      end: hit.end,
      snippetStart,
      snippetEnd,
      snippet: text.slice(snippetStart, snippetEnd),
      page,
      pageKnown: page !== null,
    });
  }
  return {
    hits,
    truncated: scan.truncated || scan.hits.length > hits.length,
  };
}

/* ------------------------------------------------------------------ */
/* Target evaluation                                                   */
/* ------------------------------------------------------------------ */

function determinedCoverage(state: CoverageState): boolean {
  return (
    state === "covered" ||
    state === "empty" ||
    state === "absent" ||
    state === "excluded"
  );
}

interface EvaluationInput {
  terms: CompiledTerm[];
  config: NormalizedContentSearch;
}

async function evaluateTarget(
  item: any,
  libraryID: number,
  input: EvaluationInput,
): Promise<TargetEvaluation> {
  const target = validateContentTarget(item, libraryID);
  if (target.kind !== "regular_item") {
    throw new Error("contentSearch candidate is not a regular item");
  }
  const itemKey = target.identity.key;
  const sources: SourceResult[] = [];
  const termMatched = new Set<string>();
  let snippets = 0;
  let truncated = false;
  let coverageComplete = true;
  const requested = new Set(input.config.sources);
  const registry = createSourceIdentityRegistry();
  registry.register(target.identity.id, itemKey, libraryID);
  const plannedNotes: Array<{ id: number; key: string; note: any }> = [];
  const plannedAttachments: Array<{
    id: number;
    key: string;
    contentType: string | null;
    attachment: any;
  }> = [];

  // Validate every source this target will read before reading any body: a
  // duplicate key or a late wrong parent must never follow a successful read
  // of a sibling source.
  if (requested.has("notes")) {
    const noteIDs = await enumerateChildIDs(item, "notes", libraryID);
    noteIDs.sort((a, b) => a - b);
    for (const noteID of noteIDs) {
      const note = await loadValidatedChildNote(
        noteID,
        item,
        target.identity,
        libraryID,
      );
      let key = "";
      try {
        key = typeof note.key === "string" ? note.key : "";
      } catch {
        key = "";
      }
      if (!key) {
        throw new Error("Unable to determine contentSearch note identity");
      }
      registry.register(note.id, key, libraryID);
      plannedNotes.push({ id: noteID, key, note });
    }
  }
  if (requested.has("attachments")) {
    const attachmentIDs = await enumerateChildIDs(
      item,
      "attachments",
      libraryID,
    );
    attachmentIDs.sort((a, b) => a - b);
    for (const attachmentID of attachmentIDs) {
      const attachment = await loadValidatedChildAttachment(
        attachmentID,
        item,
        target.identity,
        libraryID,
        "regular_item",
      );
      let key = "";
      let contentType: string | null = null;
      try {
        key = typeof attachment.key === "string" ? attachment.key : "";
        contentType =
          typeof attachment.attachmentContentType === "string"
            ? attachment.attachmentContentType
            : null;
      } catch {
        key = "";
      }
      if (!key) {
        throw new Error(
          "Unable to determine contentSearch attachment identity",
        );
      }
      registry.register(attachment.id, key, libraryID);
      plannedAttachments.push({
        id: attachmentID,
        key,
        contentType,
        attachment,
      });
    }
  }

  const pushSource = (
    type: ContentSourceType,
    id: number | null,
    key: string,
    contentType: string | null,
    read: SourceRead,
  ) => {
    const text = read.text;
    const scan =
      read.status === "ok"
        ? scanText(text, input.terms, input.config.snippetsPerSource)
        : { hits: [], matched: new Set<string>(), truncated: false };
    const built = buildHits(
      scan,
      text,
      input.config.contextChars,
      input.config.snippetsPerSource,
      read.pageMap,
    );
    const remaining = Math.max(
      0,
      input.config.snippetsPerTarget - snippets,
    );
    const selected = built.hits.slice(0, remaining);
    const sourceTruncated =
      built.truncated || selected.length < built.hits.length;
    for (const identity of scan.matched) termMatched.add(identity);
    snippets += selected.length;
    if (sourceTruncated) truncated = true;
    if (read.affectsVerdict && !determinedCoverage(read.coverage)) {
      coverageComplete = false;
    }
    sources.push({
      ...read,
      type,
      id,
      key,
      parentKey: itemKey,
      contentType,
      textLength: text.length,
      hits: selected,
      hitCount: selected.length,
      truncated: sourceTruncated,
    });
  };

  if (requested.has("abstract")) {
    pushSource(
      "abstract",
      null,
      itemKey,
      null,
      readAbstractSource(item),
    );
  }

  for (const plan of plannedNotes) {
    pushSource("note", plan.id, plan.key, null, await readNoteSource(plan.note));
  }

  for (const plan of plannedAttachments) {
    pushSource(
      "attachment",
      plan.id,
      plan.key,
      plan.contentType,
      await readAttachmentSource(plan.attachment, input.config.originalFiles),
    );
  }

  // Group satisfaction is aggregated at the target level: the same term may
  // match one source, another term another source, but never one snippet.
  const groupsMatched: number[] = [];
  for (let group = 0; group < input.config.groups.length; group++) {
    const termCount = input.config.groups[group].length;
    let present = 0;
    for (let termIndex = 0; termIndex < termCount; termIndex++) {
      if (termMatched.has(group + ":" + termIndex)) present++;
    }
    const satisfied =
      input.config.withinGroup === "all"
        ? present === termCount
        : present > 0;
    if (satisfied) groupsMatched.push(group);
  }
  const hit =
    input.config.acrossGroups === "all"
      ? groupsMatched.length === input.config.groups.length
      : groupsMatched.length > 0;

  let verdict: TargetEvaluation["verdict"];
  if (hit) {
    verdict = "hit";
  } else if (!coverageComplete) {
    verdict = "undetermined";
  } else {
    verdict = "no_match";
  }

  const reasons: string[] = [];
  if (verdict === "undetermined") {
    for (const source of sources) {
      if (source.affectsVerdict && !determinedCoverage(source.coverage)) {
        const reason = source.type + ":" + source.coverageReason;
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }
  }

  return {
    verdict,
    groupsMatched,
    sources,
    snippets,
    truncated,
    coverageComplete,
    reasons,
  };
}

/* ------------------------------------------------------------------ */
/* Cursor                                                              */
/* ------------------------------------------------------------------ */

interface Aggregate {
  examined: number;
  matched: number;
  noMatch: number;
  undetermined: number;
  snippets: number;
  truncatedSources: number;
  sourceTotal: number;
  states: number[];
}

const AGGREGATE_STATES: CoverageState[] = [
  "covered",
  "partial",
  "unknown",
  "unindexed",
  "missing_file",
  "empty",
  "read_error",
  "excluded",
  "skipped_limit",
  "unsupported",
  "absent",
];

function emptyAggregate(): Aggregate {
  return {
    examined: 0,
    matched: 0,
    noMatch: 0,
    undetermined: 0,
    snippets: 0,
    truncatedSources: 0,
    sourceTotal: 0,
    states: AGGREGATE_STATES.map(() => 0),
  };
}

function fnv32(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Identity of the resolved candidate sequence. A cursor may only continue the
 * exact list it was issued for, so tag edits or collection changes between
 * pages are rejected instead of being applied to stale counts.
 */
function candidateSetHash(ids: number[]): string {
  const serialized = ids.join(",");
  return fnv32(serialized, 0x27d4eb2f) + fnv32(serialized, 0x165667b1);
}

function queryHash(config: NormalizedContentSearch, libraryID: number): string {
  const identity = {
    v: CONTENT_SEARCH_VERSION,
    lib: libraryID,
    groups: config.groups,
    within: config.withinGroup,
    across: config.acrossGroups,
    sources: config.sources,
    original: config.originalFiles,
    scope: config.scope,
    snippets: config.snippetsPerSource,
    targetSnippets: config.snippetsPerTarget,
    context: config.contextChars,
  };
  const serialized = JSON.stringify(identity);
  return fnv32(serialized, 0x811c9dc5) + fnv32(serialized, 0x9e3779b9);
}

function encodeCursor(
  libraryID: number,
  hash: string,
  candidates: string,
  after: number,
  aggregate: Aggregate,
): string {
  return (
    "v1." +
    encodeURIComponent(
      JSON.stringify({
        v: CONTENT_SEARCH_VERSION,
        lib: libraryID,
        qh: hash,
        cf: candidates,
        after,
        agg: [
          aggregate.examined,
          aggregate.matched,
          aggregate.noMatch,
          aggregate.undetermined,
          aggregate.snippets,
          aggregate.truncatedSources,
          aggregate.sourceTotal,
          aggregate.states,
        ],
      }),
    )
  );
}

function decodeCursor(
  cursor: string,
  libraryID: number,
  hash: string,
  candidatesHash: string,
  candidates: number[],
  snippetsPerTarget: number,
): { after: number; aggregate: Aggregate } {
  let payload: any;
  try {
    payload = JSON.parse(decodeURIComponent(cursor.replace(/^v1\./, "")));
  } catch {
    throw new Error("Invalid contentSearch cursor");
  }
  if (!isPlainObject(payload) || payload.v !== CONTENT_SEARCH_VERSION) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (payload.lib !== libraryID) {
    throw new Error("contentSearch cursor does not match this query");
  }
  if (payload.qh !== hash) {
    throw new Error("contentSearch cursor does not match this query");
  }
  if (payload.cf !== candidatesHash) {
    throw new Error(
      "contentSearch cursor no longer matches the candidate set",
    );
  }
  const after = payload.after;
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (!Array.isArray(payload.agg) || payload.agg.length !== 8) {
    throw new Error("Invalid contentSearch cursor");
  }
  const numbers = payload.agg.slice(0, 7);
  for (const value of numbers) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid contentSearch cursor");
    }
  }
  const states = payload.agg[7];
  if (!Array.isArray(states) || states.length !== AGGREGATE_STATES.length) {
    throw new Error("Invalid contentSearch cursor");
  }
  for (const value of states) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid contentSearch cursor");
    }
  }
  const [examined, matched, noMatch, undetermined, snippets, truncatedSources, sourceTotal] =
    numbers as [number, number, number, number, number, number, number];
  if (examined > candidates.length) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (examined === 0) {
    if (after !== 0) throw new Error("Invalid contentSearch cursor");
  } else if (candidates[examined - 1] !== after) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (matched + noMatch + undetermined !== examined) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (matched > examined || noMatch > examined || undetermined > examined) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (states.reduce((sum, value) => sum + value, 0) !== sourceTotal) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (truncatedSources > examined) {
    throw new Error("Invalid contentSearch cursor");
  }
  if (snippets > examined * snippetsPerTarget) {
    throw new Error("Invalid contentSearch cursor");
  }
  return {
    after,
    aggregate: {
      examined: numbers[0],
      matched: numbers[1],
      noMatch: numbers[2],
      undetermined: numbers[3],
      snippets: numbers[4],
      truncatedSources: numbers[5],
      sourceTotal: numbers[6],
      states: states.slice(),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

function echoQuery(config: NormalizedContentSearch, libraryID: number): Json {
  return {
    contentSearch: {
      groups: config.groups,
      withinGroup: config.withinGroup,
      acrossGroups: config.acrossGroups,
      sources: config.sources,
      originalFiles: config.originalFiles,
      scope: {
        ...(config.scope.provided.collections
          ? {
              collections: config.scope.collectionKeys,
              ...(config.scope.collectionIDs.length
                ? { collectionIDs: config.scope.collectionIDs }
                : {}),
              includeSubcollections: config.scope.includeSubcollections,
            }
          : {}),
        ...(config.scope.provided.tags
          ? {
              tags: config.scope.tags,
              tagMode: config.scope.tagMode,
              tagMatch: config.scope.tagMatch,
            }
          : {}),
        ...(config.scope.provided.itemKeys
          ? {
              itemKeys: config.scope.itemKeys,
              ...(config.scope.itemIDs.length
                ? { itemIDs: config.scope.itemIDs }
                : {}),
            }
          : {}),
      },
      snippetsPerSource: config.snippetsPerSource,
      snippetsPerTarget: config.snippetsPerTarget,
      contextChars: config.contextChars,
      scanLimit: config.scanLimit,
    },
    libraryID,
  };
}

export async function handleContentSearch(
  args: Json,
  options: { defaultLimit?: number } = {},
): Promise<Json> {
  const startedAt = Date.now();
  assertCompatibleArguments(args);
  const config = normalizeContentSearch(args.contentSearch);
  const libraryID = readLibraryID(args);
  const limit = parseLimit(args, options.defaultLimit ?? 100);

  const scope = await resolveScope(config.scope, libraryID);
  const { ids: candidates, items: candidateItems } = await enumerateCandidates(
    libraryID,
    scope,
  );
  const hash = queryHash(config, libraryID);
  const candidateIdentity = candidateSetHash(candidates);

  let after = 0;
  let aggregate = emptyAggregate();
  if (config.cursor) {
    const decoded = decodeCursor(
      config.cursor,
      libraryID,
      hash,
      candidateIdentity,
      candidates,
      config.snippetsPerTarget,
    );
    after = decoded.after;
    aggregate = decoded.aggregate;
  }

  const terms = compileTerms(config.groups);
  const results: Json[] = [];
  const undeterminedSamples: Array<{ key: string; reasons: string[] }> = [];
  let examinedThisCall = 0;
  let stoppedByLimit = false;
  let stoppedByBudget = false;

  for (const id of candidates) {
    if (id <= after) continue;
    if (results.length >= limit) {
      stoppedByLimit = true;
      break;
    }
    if (examinedThisCall >= config.scanLimit) {
      stoppedByBudget = true;
      break;
    }
    const item = candidateItems.get(id);
    if (!item) {
      throw new Error("contentSearch could not load all candidate items");
    }
    examinedThisCall++;
    after = id;
    aggregate.examined++;
    const evaluation = await evaluateTarget(item, libraryID, { terms, config });
    for (const source of evaluation.sources) {
      aggregate.sourceTotal++;
      const stateIndex = AGGREGATE_STATES.indexOf(source.coverage);
      if (stateIndex >= 0) aggregate.states[stateIndex]++;
    }
    if (evaluation.truncated) aggregate.truncatedSources++;
    if (evaluation.verdict === "hit") {
      aggregate.matched++;
      aggregate.snippets += evaluation.snippets;
      const formatted = formatItemBrief(item);
      formatted.targetKey = item.key;
      formatted.targetLibraryID = libraryID;
      formatted.contentMatch = {
        groupsMatched: evaluation.groupsMatched,
        groupsTotal: config.groups.length,
        sourceCount: evaluation.sources.length,
        coverage: evaluation.coverageComplete ? "complete" : "partial",
        truncated: evaluation.truncated,
        sources: evaluation.sources.map((source) => ({
          type: source.type,
          id: source.id,
          key: source.key,
          parentKey: source.parentKey,
          contentType: source.contentType,
          read: source.status,
          readReason: source.statusReason,
          coverage: source.coverage,
          coverageReason: source.coverageReason,
          sourceKind: source.source,
          format: source.format,
          uncoveredParts: source.uncoveredParts,
          textLength: source.textLength,
          index: source.index
            ? {
                applicable: source.index.applicable,
                metric: source.index.metric,
                status: source.index.status,
                indexedPages: source.index.indexedPages,
                totalPages: source.index.totalPages,
                indexedChars: source.index.indexedChars,
                totalChars: source.index.totalChars,
              }
            : null,
          pageMapping: source.pageMap ? "form_feed" : "unavailable",
          pageMappingBasis: source.pageMap ? source.pageMap.basis : null,
          fallback: source.fallback,
          hitCount: source.hitCount,
          truncated: source.truncated,
          hits: source.hits,
        })),
      };
      results.push(formatted);
    } else if (evaluation.verdict === "no_match") {
      aggregate.noMatch++;
    } else {
      aggregate.undetermined++;
      if (undeterminedSamples.length < 20) {
        undeterminedSamples.push({ key: item.key, reasons: evaluation.reasons });
      }
    }
    // Keep the native event loop responsive during a long scan.
    if (examinedThisCall > 0 && examinedThisCall % 10 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  const scanComplete = !stoppedByLimit && !stoppedByBudget;
  const notScanned = Math.max(0, candidates.length - aggregate.examined);
  if (
    aggregate.matched + aggregate.noMatch + aggregate.undetermined !==
    aggregate.examined
  ) {
    throw new Error("contentSearch could not verify scan totals");
  }
  if (aggregate.examined + notScanned !== candidates.length) {
    throw new Error("contentSearch could not verify candidate coverage");
  }
  if (
    aggregate.states.reduce((sum, value) => sum + value, 0) !==
    aggregate.sourceTotal
  ) {
    throw new Error("contentSearch could not verify source coverage");
  }
  const cursor = scanComplete
    ? null
    : encodeCursor(
        libraryID,
        hash,
        candidateIdentity,
        after,
        aggregate,
      );

  const stateCounts: Json = {};
  for (let index = 0; index < AGGREGATE_STATES.length; index++) {
    stateCounts[AGGREGATE_STATES[index]] = aggregate.states[index];
  }
  const coverageStatus =
    candidates.length === 0
      ? "empty_scope"
      : !scanComplete
        ? "incomplete"
        : aggregate.undetermined > 0
          ? "partial"
          : "complete";

  return {
    query: echoQuery(config, libraryID),
    pagination: {
      limit,
      offset: 0,
      total: results.length,
      hasMore: cursor !== null,
    },
    searchTime: Date.now() - startedAt + "ms",
    results,
    searchFeatures: ["contentSearch"],
    contentSearch: {
      version: CONTENT_SEARCH_VERSION,
      scope: {
        libraryID,
        collections: {
          requested: config.scope.provided.collections
            ? config.scope.collectionKeys.length || config.scope.collectionIDs.length
            : 0,
          includeSubcollections: config.scope.includeSubcollections,
          resolved: scope.collectionIDs.length,
        },
        tags: {
          requested: config.scope.provided.tags ? config.scope.tags.length : 0,
          tagMode: config.scope.tagMode,
          tagMatch: config.scope.tagMatch,
        },
        itemKeys: {
          requested: config.scope.provided.itemKeys
            ? config.scope.itemKeys.length || config.scope.itemIDs.length
            : 0,
        },
        candidates: candidates.length,
      },
      scan: {
        budget: config.scanLimit,
        examinedThisCall,
        examinedTotal: aggregate.examined,
        complete: scanComplete,
        notScanned,
      },
      totals: {
        targetsMatched: aggregate.matched,
        targetsNoMatch: aggregate.noMatch,
        targetsUndetermined: aggregate.undetermined,
        snippetsReturned: results.reduce(
          (sum: number, row: Json) =>
            sum +
            row.contentMatch.sources.reduce(
              (inner: number, source: Json) => inner + source.hitCount,
              0,
            ),
          0,
        ),
        snippetsTotal: aggregate.snippets,
        final: scanComplete,
      },
      coverage: {
        status: coverageStatus,
        scanComplete,
        complete: scanComplete && aggregate.undetermined === 0,
        sources: {
          total: aggregate.sourceTotal,
          ...stateCounts,
        },
        targets: {
          candidates: candidates.length,
          examined: aggregate.examined,
          matched: aggregate.matched,
          noMatch: aggregate.noMatch,
          undetermined: aggregate.undetermined,
          notScanned,
        },
      },
      undetermined: undeterminedSamples,
      continuation: cursor ? { cursor } : null,
    },
  };
}
