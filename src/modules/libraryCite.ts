/**
 * Read-only CSL citation, bibliography and in-memory export tool (library_cite).
 *
 * The module only calls native public read APIs (Styles, Cite, Translators,
 * Translate.Export with in-memory string output, Libraries, Groups, Items and
 * loadAllData). It never opens the database, never touches the network, never
 * writes preferences, styles, translators or library objects, and never
 * writes files: exports stay in memory as strings.
 */

type Json = Record<string, any>;

export const LIBRARY_CITE_VERSION = 1;

export const LIBRARY_CITE_ACTIONS = Object.freeze([
  "listStyles",
  "listTranslators",
  "citation",
  "bibliography",
  "export",
] as const);

export type LibraryCiteAction = (typeof LIBRARY_CITE_ACTIONS)[number];
export type LibraryCiteFormat = "text" | "html" | "bibtex" | "ris" | "csl-json";
export type LibraryCiteTranslatorType = "export" | "import" | "web" | "search";

export interface LibraryCiteErrorDetails {
  [key: string]: any;
}

export class LibraryCiteError extends Error {
  readonly code: string;
  readonly details: LibraryCiteErrorDetails;

  constructor(
    code: string,
    message: string,
    details: LibraryCiteErrorDetails = {},
  ) {
    super(message);
    this.name = "LibraryCiteError";
    this.code = code;
    this.details = details;
  }
}

export function isLibraryCiteError(error: unknown): error is LibraryCiteError {
  return error instanceof LibraryCiteError;
}

function fail(
  code: string,
  message: string,
  details: LibraryCiteErrorDetails = {},
): never {
  throw new LibraryCiteError(code, message, details);
}

const STYLE_PREFIX = "http://www.zotero.org/styles/";
const SHORT_STYLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FULL_STYLE_PATTERN =
  /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[A-Za-z0-9._~:\/?#\[\]@!$&'()*+,;=%-]+$/;
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const MAX_ITEM_KEYS = 50;
const MAX_KEY_LENGTH = 128;
const MAX_LIMIT = 100;
const MAX_OFFSET = 100000;

export const LIBRARY_CITE_EXPORT_TRANSLATORS = Object.freeze({
  bibtex: Object.freeze({
    translatorID: "9cb70025-a888-4a29-a210-93ec52da40d4",
    label: "BibTeX",
    target: "bib",
  }),
  ris: Object.freeze({
    translatorID: "32d59d2d-b65a-4da4-b0a3-bdd3cfb979e7",
    label: "RIS",
    target: "ris",
  }),
  "csl-json": Object.freeze({
    translatorID: "bc03b4fe-436d-4a1f-ba59-de4d2d7a63f7",
    label: "CSL JSON",
    target: "json",
  }),
});

const ALL_TOP_FIELDS = new Set([
  "action",
  "libraryID",
  "libraryRef",
  "style",
  "locale",
  "format",
  "itemKeys",
  "translatorType",
  "q",
  "limit",
  "offset",
]);

const ACTION_FIELDS: Record<LibraryCiteAction, Set<string>> = {
  listStyles: new Set(["action", "q", "limit", "offset"]),
  listTranslators: new Set([
    "action",
    "translatorType",
    "q",
    "limit",
    "offset",
  ]),
  citation: new Set([
    "action",
    "libraryID",
    "libraryRef",
    "style",
    "locale",
    "format",
    "itemKeys",
  ]),
  bibliography: new Set([
    "action",
    "libraryID",
    "libraryRef",
    "style",
    "locale",
    "format",
    "itemKeys",
  ]),
  export: new Set(["action", "libraryID", "libraryRef", "format", "itemKeys"]),
};

const TRANSLATOR_TYPE_BITS: readonly [number, LibraryCiteTranslatorType][] = [
  [1, "import"],
  [2, "export"],
  [4, "web"],
  [8, "search"],
];

export interface ParsedLibraryCiteRequest {
  action: LibraryCiteAction;
  libraryID?: number;
  libraryRef?: string;
  style?: string;
  locale?: string;
  format?: LibraryCiteFormat;
  itemKeys?: string[];
  translatorType?: LibraryCiteTranslatorType;
  q?: string;
  limit?: number;
  offset?: number;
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

function hasDisallowedCharacters(value: string): boolean {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return true;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return true;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isCleanString(
  value: unknown,
  minLength: number,
  maxLength: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minLength &&
    value.length <= maxLength &&
    value.trim() === value &&
    !hasDisallowedCharacters(value)
  );
}

function requireCleanString(
  value: unknown,
  minLength: number,
  maxLength: number,
): string {
  if (!isCleanString(value, minLength, maxLength)) {
    fail("invalid_request", "Invalid library_cite request");
  }
  return value;
}

function parsePositiveSafeInteger(value: unknown, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail("invalid_request", "Invalid library_cite request");
  }
  if (max !== undefined && value > max) {
    fail("invalid_request", "Invalid library_cite request");
  }
  return value;
}

function parseItemKeys(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ITEM_KEYS) {
    fail("invalid_request", "Invalid library_cite request");
  }
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isCleanString(entry, 1, MAX_KEY_LENGTH) || seen.has(entry)) {
      fail("invalid_request", "Invalid library_cite request");
    }
    seen.add(entry);
    keys.push(entry);
  }
  return keys;
}

function parseStyleValue(value: unknown): string {
  if (!isCleanString(value, 1, 200)) {
    fail("invalid_request", "Invalid library_cite request");
  }
  if (!SHORT_STYLE_PATTERN.test(value) && !FULL_STYLE_PATTERN.test(value)) {
    fail("invalid_request", "Invalid library_cite request");
  }
  return value;
}

function parseLocaleValue(value: unknown): string {
  if (!isCleanString(value, 2, 35) || !LOCALE_PATTERN.test(value)) {
    fail("invalid_request", "Invalid library_cite request");
  }
  return value;
}

function parseQueryValue(value: unknown): string {
  return requireCleanString(value, 1, 128);
}

function parseLimitValue(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_LIMIT
  ) {
    fail("invalid_request", "Invalid library_cite request");
  }
  return value;
}

function parseOffsetValue(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_OFFSET
  ) {
    fail("invalid_request", "Invalid library_cite request");
  }
  return value;
}

export function parseLibraryCiteRequest(
  input: unknown,
): ParsedLibraryCiteRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "Invalid library_cite request");
  }
  const keys = Object.keys(input);
  for (const key of keys) {
    if (!ALL_TOP_FIELDS.has(key)) {
      fail("invalid_request", "Invalid library_cite request");
    }
  }
  const rawAction = input.action;
  if (
    typeof rawAction !== "string" ||
    !(LIBRARY_CITE_ACTIONS as readonly string[]).includes(rawAction)
  ) {
    fail("invalid_request", "Invalid library_cite request");
  }
  const action = rawAction as LibraryCiteAction;
  const allowed = ACTION_FIELDS[action];
  for (const key of keys) {
    if (!allowed.has(key)) {
      fail("invalid_request", "Invalid library_cite request");
    }
  }
  const parsed: ParsedLibraryCiteRequest = { action };
  if (hasOwn(input, "libraryID")) {
    parsed.libraryID = parsePositiveSafeInteger(input.libraryID);
  }
  if (hasOwn(input, "libraryRef")) {
    if (
      typeof input.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(input.libraryRef)
    ) {
      fail("invalid_request", "Invalid library_cite request");
    }
    parsed.libraryRef = input.libraryRef;
  }
  switch (action) {
    case "listStyles": {
      if (hasOwn(input, "q")) parsed.q = parseQueryValue(input.q);
      parsed.limit = hasOwn(input, "limit")
        ? parseLimitValue(input.limit)
        : MAX_LIMIT;
      parsed.offset = hasOwn(input, "offset")
        ? parseOffsetValue(input.offset)
        : 0;
      break;
    }
    case "listTranslators": {
      if (hasOwn(input, "translatorType")) {
        if (
          typeof input.translatorType !== "string" ||
          !["export", "import", "web", "search"].includes(input.translatorType)
        ) {
          fail("invalid_request", "Invalid library_cite request");
        }
        parsed.translatorType = input.translatorType as LibraryCiteTranslatorType;
      } else {
        parsed.translatorType = "export";
      }
      if (hasOwn(input, "q")) parsed.q = parseQueryValue(input.q);
      parsed.limit = hasOwn(input, "limit")
        ? parseLimitValue(input.limit)
        : MAX_LIMIT;
      parsed.offset = hasOwn(input, "offset")
        ? parseOffsetValue(input.offset)
        : 0;
      break;
    }
    case "citation":
    case "bibliography": {
      if (!hasOwn(input, "style")) {
        fail("invalid_request", "Invalid library_cite request");
      }
      parsed.style = parseStyleValue(input.style);
      if (!hasOwn(input, "itemKeys")) {
        fail("invalid_request", "Invalid library_cite request");
      }
      parsed.itemKeys = parseItemKeys(input.itemKeys);
      parsed.locale = hasOwn(input, "locale")
        ? parseLocaleValue(input.locale)
        : "en-US";
      if (hasOwn(input, "format")) {
        if (
          typeof input.format !== "string" ||
          !["text", "html"].includes(input.format)
        ) {
          fail("invalid_request", "Invalid library_cite request");
        }
        parsed.format = input.format as LibraryCiteFormat;
      } else {
        parsed.format = "text";
      }
      break;
    }
    case "export": {
      if (!hasOwn(input, "format")) {
        fail("invalid_request", "Invalid library_cite request");
      }
      if (
        typeof input.format !== "string" ||
        !["bibtex", "ris", "csl-json"].includes(input.format)
      ) {
        fail("invalid_request", "Invalid library_cite request");
      }
      parsed.format = input.format as LibraryCiteFormat;
      if (!hasOwn(input, "itemKeys")) {
        fail("invalid_request", "Invalid library_cite request");
      }
      parsed.itemKeys = parseItemKeys(input.itemKeys);
      break;
    }
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Native read API access
// ---------------------------------------------------------------------------

function isCallableObject(value: unknown): value is object {
  return (
    !!value &&
    (typeof value === "object" || typeof value === "function")
  );
}

function readApi(name: string): any {
  const z: any = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  return (z as any)[name];
}

function readApiObject(name: string): any {
  const value = readApi(name);
  if (!isCallableObject(value)) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  return value;
}

function safeRead(target: any, key: string): any {
  try {
    return target[key];
  } catch {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
}

async function ensureStyles(): Promise<any> {
  const styles = readApiObject("Styles");
  let ready = false;
  if (typeof styles.initialized === "function") {
    let value: any;
    try {
      value = styles.initialized();
    } catch {
      fail("native_api_unavailable", "Required native API is not available");
    }
    ready = value === true;
  }
  if (!ready) {
    if (typeof styles.init !== "function") {
      fail("native_api_unavailable", "Required native API is not available");
    }
    try {
      await styles.init();
    } catch {
      fail("native_api_unavailable", "Required native API is not available");
    }
  }
  return styles;
}

function readUserLibraryID(libraries: any): number {
  let value: any;
  try {
    value = libraries.userLibraryID;
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (!isPositiveSafeInteger(value)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  return value;
}

function resolveLibrary(parsed: ParsedLibraryCiteRequest): number {
  const libraries = readApiObject("Libraries");
  let resolved: number | undefined;
  if (parsed.libraryRef !== undefined) {
    if (parsed.libraryRef === "user") {
      resolved = readUserLibraryID(libraries);
    } else {
      const groupID = Number(parsed.libraryRef.slice("group/".length));
      const groups = readApiObject("Groups");
      if (typeof groups.getLibraryIDFromGroupID !== "function") {
        fail("native_api_unavailable", "Required native API is not available");
      }
      const mapped = (() => {
        let value: any;
        try {
          value = groups.getLibraryIDFromGroupID(groupID);
        } catch {
          fail("native_api_unavailable", "Required native API is not available");
        }
        return value;
      })();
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
  if (typeof libraries.get !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  let library: any;
  try {
    library = libraries.get(resolved);
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (library === false || library === undefined || library === null) {
    fail("unknown_library", "Library not found");
  }
  if (typeof library !== "object" || Array.isArray(library)) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  const libraryID = safeRead(library, "libraryID");
  if (!isPositiveSafeInteger(libraryID) || libraryID !== resolved) {
    fail("native_api_shape_unexpected", "Native API returned an unexpected shape");
  }
  return resolved;
}

interface LocatedItem {
  item: any;
  id: number;
  key: string;
}

async function locateItems(
  parsed: ParsedLibraryCiteRequest,
  libraryID: number,
): Promise<LocatedItem[]> {
  const itemsApi = readApiObject("Items");
  if (typeof itemsApi.getByLibraryAndKeyAsync !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  const located: LocatedItem[] = [];
  for (const key of parsed.itemKeys || []) {
    let item: any;
    try {
      item = await itemsApi.getByLibraryAndKeyAsync(libraryID, key);
    } catch {
      fail("native_api_unavailable", "Required native API is not available");
    }
    if (item === false) {
      fail("item_not_found", "Item not found in the selected library");
    }
    if (
      item === null ||
      item === undefined ||
      typeof item !== "object" ||
      Array.isArray(item)
    ) {
      fail(
        "native_api_shape_unexpected",
        "Native API returned an unexpected shape",
      );
    }
    const itemLibraryID = safeRead(item, "libraryID");
    const itemKey = safeRead(item, "key");
    const itemID = safeRead(item, "id");
    if (!isPositiveSafeInteger(itemID)) {
      fail(
        "native_api_shape_unexpected",
        "Native API returned an unexpected shape",
      );
    }
    if (itemLibraryID !== libraryID || itemKey !== key) {
      fail(
        "identity_mismatch",
        "Item identity does not match the requested library and key",
      );
    }
    const regularCheck = safeRead(item, "isRegularItem");
    if (typeof regularCheck !== "function") {
      fail("native_api_unavailable", "Required native API is not available");
    }
    let isRegular: any;
    try {
      isRegular = regularCheck.call(item);
    } catch {
      fail(
        "native_api_shape_unexpected",
        "Native API returned an unexpected shape",
      );
    }
    if (typeof isRegular !== "boolean") {
      fail(
        "native_api_shape_unexpected",
        "Native API returned an unexpected shape",
      );
    }
    if (isRegular !== true) {
      fail("not_a_regular_item", "Item is not a regular item");
    }
    const isDeleted = safeRead(item, "deleted");
    if (typeof isDeleted !== "boolean") {
      fail(
        "native_api_shape_unexpected",
        "Native API returned an unexpected shape",
      );
    }
    if (isDeleted) {
      fail("item_in_trash", "Item is in the trash");
    }
    const load = safeRead(item, "loadAllData");
    if (typeof load !== "function") {
      fail("native_api_unavailable", "Required native API is not available");
    }
    try {
      await load.call(item);
    } catch {
      fail(
        "native_api_shape_unexpected",
        "Native API returned an unexpected shape",
      );
    }
    located.push({ item, id: itemID, key });
  }
  return located;
}

interface StyleMetadata {
  styleId: string;
  title: string;
  class: "in-text" | "note";
  hasBibliography: boolean;
  locale: string | null;
  hidden: boolean;
  updated: string | null;
}

function readStyleMetadata(style: any): StyleMetadata {
  if (!style || typeof style !== "object" || Array.isArray(style)) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const styleId = safeRead(style, "styleID");
  if (typeof styleId !== "string" || styleId.length === 0) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const title = safeRead(style, "title");
  if (typeof title !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const styleClass = safeRead(style, "class");
  if (styleClass !== "in-text" && styleClass !== "note") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const hasBibliography = safeRead(style, "hasBibliography");
  if (typeof hasBibliography !== "boolean") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const locale = safeRead(style, "locale");
  if (locale !== null && typeof locale !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const hidden = safeRead(style, "hidden");
  if (typeof hidden !== "boolean") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const updated = safeRead(style, "updated");
  if (updated !== null && typeof updated !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  return {
    styleId,
    title,
    class: styleClass,
    hasBibliography,
    locale,
    hidden,
    updated,
  };
}

function compareStyleMetadata(left: StyleMetadata, right: StyleMetadata): number {
  const byTitle = left.title.localeCompare(right.title);
  if (byTitle !== 0) return byTitle;
  return left.styleId < right.styleId ? -1 : left.styleId > right.styleId ? 1 : 0;
}

function compareTranslatorMetadata(left: any, right: any): number {
  const byLabel = left.label.localeCompare(right.label);
  if (byLabel !== 0) return byLabel;
  return left.translatorID < right.translatorID
    ? -1
    : left.translatorID > right.translatorID
      ? 1
      : 0;
}

function readTranslatorMetadata(translator: any): {
  translatorID: string;
  label: string;
  target: string | null;
  types: LibraryCiteTranslatorType[];
} {
  if (!translator || typeof translator !== "object" || Array.isArray(translator)) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const translatorID = safeRead(translator, "translatorID");
  if (typeof translatorID !== "string" || translatorID.length === 0) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const label = safeRead(translator, "label");
  if (typeof label !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const target = safeRead(translator, "target");
  if (target !== null && typeof target !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const translatorType = safeRead(translator, "translatorType");
  if (
    typeof translatorType !== "number" ||
    !Number.isInteger(translatorType) ||
    translatorType < 0 ||
    translatorType > 15
  ) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const types: LibraryCiteTranslatorType[] = [];
  for (const [bit, name] of TRANSLATOR_TYPE_BITS) {
    if ((translatorType & bit) !== 0) types.push(name);
  }
  return { translatorID, label, target, types };
}

async function runListStyles(parsed: ParsedLibraryCiteRequest): Promise<Json> {
  const stylesApi = await ensureStyles();
  if (typeof stylesApi.getAll !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  let raw: any;
  try {
    raw = stylesApi.getAll();
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (!isCallableObject(raw) || Array.isArray(raw)) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const allMetadata: StyleMetadata[] = [];
  for (const key of Object.keys(raw)) {
    allMetadata.push(readStyleMetadata((raw as any)[key]));
  }
  let installedVisibleCount = 0;
  let installedHiddenCount = 0;
  for (const metadata of allMetadata) {
    if (metadata.hidden === true) installedHiddenCount++;
    else installedVisibleCount++;
  }
  const sorted = allMetadata
    .slice()
    .sort(compareStyleMetadata);
  const lowerQuery = parsed.q ? parsed.q.toLowerCase() : null;
  const filtered = lowerQuery
    ? sorted.filter(
        (metadata) =>
          metadata.title.toLowerCase().includes(lowerQuery) ||
          metadata.styleId.toLowerCase().includes(lowerQuery),
      )
    : sorted;
  const limit = parsed.limit ?? MAX_LIMIT;
  const offset = parsed.offset ?? 0;
  const page = filtered.slice(offset, offset + limit);
  const total = filtered.length;
  const returned = page.length;
  const hasMore = offset + returned < total;
  const nextOffset = hasMore ? offset + returned : null;
  const items = page.map((metadata) => ({
    styleId: metadata.styleId,
    title: metadata.title,
    class: metadata.class,
    hasBibliography: metadata.hasBibliography,
    locale: metadata.locale,
    hidden: metadata.hidden,
    updated: metadata.updated,
  }));
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "listStyles",
    version: LIBRARY_CITE_VERSION,
    styles: {
      total,
      installedCount: allMetadata.length,
      installedVisibleCount,
      installedHiddenCount,
      returned,
      offset,
      limit,
      hasMore,
      nextOffset,
      query: parsed.q ?? null,
      items,
    },
  };
}

async function runListTranslators(
  parsed: ParsedLibraryCiteRequest,
): Promise<Json> {
  const translatorsApi = readApiObject("Translators");
  if (typeof translatorsApi.getAllForType !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  const translatorType = parsed.translatorType ?? "export";
  let raw: any;
  try {
    raw = await translatorsApi.getAllForType(translatorType);
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (!Array.isArray(raw)) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const allMetadata = raw.map(readTranslatorMetadata);
  const sorted = allMetadata.slice().sort(compareTranslatorMetadata);
  const lowerQuery = parsed.q ? parsed.q.toLowerCase() : null;
  const filtered = lowerQuery
    ? sorted.filter(
        (metadata) =>
          metadata.label.toLowerCase().includes(lowerQuery) ||
          metadata.translatorID.toLowerCase().includes(lowerQuery),
      )
    : sorted;
  const limit = parsed.limit ?? MAX_LIMIT;
  const offset = parsed.offset ?? 0;
  const page = filtered.slice(offset, offset + limit);
  const total = filtered.length;
  const returned = page.length;
  const hasMore = offset + returned < total;
  const nextOffset = hasMore ? offset + returned : null;
  const items = page.map((metadata) => ({
    translatorID: metadata.translatorID,
    label: metadata.label,
    target: metadata.target,
    types: metadata.types,
  }));
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "listTranslators",
    version: LIBRARY_CITE_VERSION,
    translators: {
      translatorType,
      total,
      totalUnfiltered: allMetadata.length,
      returned,
      offset,
      limit,
      hasMore,
      nextOffset,
      query: parsed.q ?? null,
      items,
    },
  };
}

async function resolveStyle(styleValue: string): Promise<{
  styleId: string;
  style: any;
  getCiteProc: (...args: any[]) => any;
  hasBibliography: boolean;
}> {
  const stylesApi = await ensureStyles();
  const styleId = SHORT_STYLE_PATTERN.test(styleValue)
    ? STYLE_PREFIX + styleValue
    : styleValue;
  if (typeof stylesApi.get !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  let style: any;
  try {
    style = stylesApi.get(styleId);
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (style === false || style === undefined || style === null) {
    fail("style_not_found", "CSL style not found");
  }
  if (!style || typeof style !== "object" || Array.isArray(style)) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const metadata = readStyleMetadata(style);
  if (metadata.styleId !== styleId) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const getCiteProc = safeRead(style, "getCiteProc");
  if (typeof getCiteProc !== "function") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  return {
    styleId,
    style,
    getCiteProc,
    hasBibliography: metadata.hasBibliography,
  };
}

async function resolveLocale(requested: string): Promise<string> {
  const stylesApi = await ensureStyles();
  let locales: any;
  try {
    locales = stylesApi.locales;
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (!locales || typeof locales !== "object" || Array.isArray(locales)) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (Object.keys(locales).length === 0) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  let resolved: any = requested;
  if (typeof stylesApi.resolveLocale === "function") {
    try {
      resolved = stylesApi.resolveLocale(requested);
    } catch {
      fail("native_api_unavailable", "Required native API is not available");
    }
  }
  if (typeof resolved !== "string" || resolved.length === 0) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (!Object.prototype.hasOwnProperty.call(locales, resolved)) {
    fail("locale_unavailable", "Locale is not available");
  }
  if (resolved !== requested) {
    const requestedLanguage = requested.split("-")[0].toLowerCase();
    const languageAvailable = Object.keys(locales).some(
      (locale) => locale.split("-")[0].toLowerCase() === requestedLanguage,
    );
    if (!languageAvailable) {
      fail("locale_unavailable", "Locale is not available");
    }
  }
  return resolved;
}

async function createEngine(
  style: any,
  getCiteProc: (...args: any[]) => any,
  locale: string,
  format: "text" | "html",
): Promise<any> {
  let engine: any;
  try {
    engine = await getCiteProc.call(style, locale, format, {
      automaticJournalAbbreviations: false,
      cache: false,
    });
  } catch {
    fail("citation_failed", "Citation formatting failed");
  }
  if (!engine || typeof engine !== "object" || Array.isArray(engine)) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  const preview = safeRead(engine, "previewCitationCluster");
  if (typeof preview !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  return engine;
}

function releaseEngine(engine: any): void {
  try {
    const free = engine && (engine as any).free;
    if (typeof free === "function") {
      try {
        const pending = free.call(engine);
        if (pending && typeof pending.then === "function") {
          pending.then(undefined, () => undefined);
        }
      } catch {
        // Release failures must not change the result.
      }
    }
  } catch {
    // Ignore release failures.
  }
}

async function runCitation(parsed: ParsedLibraryCiteRequest): Promise<Json> {
  const libraryID = resolveLibrary(parsed);
  const located = await locateItems(parsed, libraryID);
  const resolvedStyle = await resolveStyle(parsed.style!);
  const locale = await resolveLocale(parsed.locale!);
  const format = parsed.format as "text" | "html";
  const engine = await createEngine(
    resolvedStyle.style,
    resolvedStyle.getCiteProc,
    locale,
    format,
  );
  let text: any;
  try {
    text = await engine.previewCitationCluster(
      {
        citationItems: located.map((entry) => ({ id: entry.id })),
        properties: {},
      },
      [],
      [],
      format,
    );
  } catch {
    fail("citation_failed", "Citation formatting failed");
  } finally {
    releaseEngine(engine);
  }
  if (typeof text !== "string" || text.length === 0) {
    fail("citation_failed", "Citation formatting failed");
  }
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "citation",
    version: LIBRARY_CITE_VERSION,
    format,
    styleId: resolvedStyle.styleId,
    locale,
    itemKeys: (parsed.itemKeys || []).slice(),
    itemCount: located.length,
    citation: text,
    textLength: text.length,
    textDigest: libraryCiteTextDigest(text),
  };
}

async function runBibliography(parsed: ParsedLibraryCiteRequest): Promise<Json> {
  const libraryID = resolveLibrary(parsed);
  const located = await locateItems(parsed, libraryID);
  const resolvedStyle = await resolveStyle(parsed.style!);
  const locale = await resolveLocale(parsed.locale!);
  const format = parsed.format as "text" | "html";
  const citeApi = readApiObject("Cite");
  const formatter = safeRead(citeApi, "makeFormattedBibliographyOrCitationList");
  if (typeof formatter !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  const engine = await createEngine(
    resolvedStyle.style,
    resolvedStyle.getCiteProc,
    locale,
    format,
  );
  let canFormat = true;
  for (const method of ["setOutputFormat", "updateItems"]) {
    let fn: any;
    try {
      fn = safeRead(engine, method);
    } catch (error) {
      releaseEngine(engine);
      throw error;
    }
    if (typeof fn !== "function") canFormat = false;
  }
  let text: any;
  if (!canFormat) {
    releaseEngine(engine);
    fail("native_api_unavailable", "Required native API is not available");
  }
  try {
    text = await formatter.call(
      citeApi,
      engine,
      located.map((entry) => entry.item),
      format,
      false,
    );
  } catch {
    fail("citation_failed", "Bibliography formatting failed");
  } finally {
    releaseEngine(engine);
  }
  if (typeof text !== "string" || text.length === 0) {
    fail("citation_failed", "Bibliography formatting failed");
  }
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "bibliography",
    version: LIBRARY_CITE_VERSION,
    format,
    styleId: resolvedStyle.styleId,
    locale,
    itemKeys: (parsed.itemKeys || []).slice(),
    itemCount: located.length,
    bibliography: text,
    textLength: text.length,
    textDigest: libraryCiteTextDigest(text),
    asCitationList: resolvedStyle.hasBibliography !== true,
  };
}

async function resolveExportTranslator(meta: {
  translatorID: string;
  label: string;
  target: string;
}): Promise<{ translator: any; translatorID: string; label: string; target: string | null }> {
  const translatorsApi = readApiObject("Translators");
  let ready = false;
  if (typeof translatorsApi.initialized === "function") {
    let value: any;
    try {
      value = translatorsApi.initialized();
    } catch {
      fail("native_api_unavailable", "Required native API is not available");
    }
    ready = value === true;
  }
  if (!ready) {
    if (typeof translatorsApi.init !== "function") {
      fail("native_api_unavailable", "Required native API is not available");
    }
    try {
      await translatorsApi.init();
    } catch {
      fail("native_api_unavailable", "Required native API is not available");
    }
  }
  if (typeof translatorsApi.get !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  let translator: any;
  try {
    translator = translatorsApi.get(meta.translatorID);
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (translator === false || translator === undefined || translator === null) {
    fail("translator_unavailable", "Translator is not available");
  }
  if (
    typeof translator !== "object" ||
    Array.isArray(translator)
  ) {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const translatorID = safeRead(translator, "translatorID");
  if (typeof translatorID !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  if (translatorID !== meta.translatorID) {
    fail("translator_unavailable", "Translator is not available");
  }
  const label = safeRead(translator, "label");
  if (typeof label !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  const target = safeRead(translator, "target");
  if (target !== null && typeof target !== "string") {
    fail(
      "native_api_shape_unexpected",
      "Native API returned an unexpected shape",
    );
  }
  return { translator, translatorID, label, target };
}

function getExportConstructor(): new () => any {
  const z: any = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  const translateApi = (z as any).Translate;
  if (!isCallableObject(translateApi)) {
    fail("native_api_unavailable", "Required native API is not available");
  }
  const ExportCtor = (translateApi as any).Export;
  if (typeof ExportCtor !== "function") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  return ExportCtor as new () => any;
}

async function runExport(parsed: ParsedLibraryCiteRequest): Promise<Json> {
  const libraryID = resolveLibrary(parsed);
  const located = await locateItems(parsed, libraryID);
  const format = parsed.format as "bibtex" | "ris" | "csl-json";
  const meta = LIBRARY_CITE_EXPORT_TRANSLATORS[format];
  const resolvedTranslator = await resolveExportTranslator(meta);
  const ExportCtor = getExportConstructor();
  let translation: any;
  try {
    translation = new ExportCtor();
  } catch {
    fail("native_api_unavailable", "Required native API is not available");
  }
  if (!translation || typeof translation !== "object") {
    fail("native_api_unavailable", "Required native API is not available");
  }
  for (const method of ["setItems", "setTranslator", "setDisplayOptions", "translate"]) {
    const fn = safeRead(translation, method);
    if (typeof fn !== "function") {
      fail("native_api_unavailable", "Required native API is not available");
    }
  }
  const items = located.map((entry) => entry.item);
  try {
    translation.setItems(items);
    translation.setTranslator(resolvedTranslator.translator);
    translation.setDisplayOptions({
      exportNotes: false,
      exportFileData: false,
      exportCharset: "UTF-8",
      useJournalAbbreviation: false,
    });
    await translation.translate();
  } catch {
    fail("export_failed", "Export failed");
  }
  let exportedText: any;
  try {
    exportedText = translation.string;
  } catch {
    fail("export_failed", "Export failed");
  }
  if (typeof exportedText !== "string" || exportedText.length === 0) {
    fail("export_failed", "Export failed");
  }
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "export",
    version: LIBRARY_CITE_VERSION,
    format,
    translatorId: resolvedTranslator.translatorID,
    translatorLabel: resolvedTranslator.label,
    target: resolvedTranslator.target,
    itemKeys: (parsed.itemKeys || []).slice(),
    itemCount: located.length,
    exportedText,
    textLength: exportedText.length,
    textDigest: libraryCiteTextDigest(exportedText),
  };
}

export async function handleLibraryCite(input: unknown): Promise<Json> {
  try {
    const parsed = parseLibraryCiteRequest(input);
    switch (parsed.action) {
      case "listStyles":
        return await runListStyles(parsed);
      case "listTranslators":
        return await runListTranslators(parsed);
      case "citation":
        return await runCitation(parsed);
      case "bibliography":
        return await runBibliography(parsed);
      case "export":
        return await runExport(parsed);
    }
  } catch (error) {
    if (isLibraryCiteError(error)) throw error;
    fail("internal_error", "Library cite failed");
  }
  fail("internal_error", "Library cite failed");
}

// ---------------------------------------------------------------------------
// UTF-8 SHA-256 (first 32 lowercase hex characters)
// ---------------------------------------------------------------------------

const SHA256_ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Encode(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index++) {
    let codePoint = text.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        index++;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLength = data.length * 8;
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data, 0);
  padded[data.length] = 0x80;
  const highBits = Math.floor(bitLength / 0x100000000);
  const lowBits = bitLength >>> 0;
  const lengthOffset = paddedLength - 8;
  padded[lengthOffset] = (highBits >>> 24) & 0xff;
  padded[lengthOffset + 1] = (highBits >>> 16) & 0xff;
  padded[lengthOffset + 2] = (highBits >>> 8) & 0xff;
  padded[lengthOffset + 3] = highBits & 0xff;
  padded[lengthOffset + 4] = (lowBits >>> 24) & 0xff;
  padded[lengthOffset + 5] = (lowBits >>> 16) & 0xff;
  padded[lengthOffset + 6] = (lowBits >>> 8) & 0xff;
  padded[lengthOffset + 7] = lowBits & 0xff;
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const schedule = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index++) {
      const base = offset + index * 4;
      schedule[index] =
        ((padded[base] << 24) |
          (padded[base + 1] << 16) |
          (padded[base + 2] << 8) |
          padded[base + 3]) >>>
        0;
    }
    for (let index = 16; index < 64; index++) {
      const w15 = schedule[index - 15];
      const w2 = schedule[index - 2];
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3);
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10);
      schedule[index] = (schedule[index - 16] + s0 + schedule[index - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index++) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + choice + SHA256_ROUND_CONSTANTS[index] + schedule[index]) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  const output = new Uint8Array(32);
  for (let index = 0; index < 8; index++) {
    output[index * 4] = (hash[index] >>> 24) & 0xff;
    output[index * 4 + 1] = (hash[index] >>> 16) & 0xff;
    output[index * 4 + 2] = (hash[index] >>> 8) & 0xff;
    output[index * 4 + 3] = hash[index] & 0xff;
  }
  return output;
}

export function libraryCiteTextDigest(text: string): string {
  const safeText = typeof text === "string" ? text : String(text);
  const digest = sha256Bytes(utf8Encode(safeText));
  let hex = "";
  for (let index = 0; index < digest.length; index++) {
    hex += digest[index].toString(16).padStart(2, "0");
  }
  return hex.slice(0, 32);
}
