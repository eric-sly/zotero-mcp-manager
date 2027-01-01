/**
 * Read-only content coverage resolution for get_content.
 *
 * Validates item identity, library ownership, deletion state and parent/child
 * relations before any source is read, and derives index coverage from Zotero's
 * existing native fulltext metadata (never indexing, parsing or downloading).
 */

declare let Zotero: any;

export type CoverageState =
  | "covered"
  | "partial"
  | "unknown"
  | "unindexed"
  | "missing_file"
  | "empty"
  | "read_error"
  | "excluded"
  | "skipped_limit"
  | "unsupported"
  | "absent";

export type CoverageReadStatus =
  | "ok"
  | "empty"
  | "unindexed"
  | "missing_file"
  | "read_error"
  | "skipped"
  | "absent";

export type CoverageSelection =
  | "selected"
  | "excluded"
  | "skipped_limit"
  | "absent";

export type CoverageParentKind = "regular_item" | "note" | "attachment";

/**
 * Read-only index coverage for one source. PDFs use the native page counts
 * (metric "pages"); sources whose readable text comes from the Zotero fulltext
 * cache (HTML snapshots, EPUB) use the native character counts (metric
 * "chars"); other formats are not applicable. Page and character statistics are
 * never mixed into the same source.
 */
export interface SourceIndexCoverage {
  applicable: boolean;
  metric: "pages" | "chars" | "none";
  status: "complete" | "partial" | "unknown" | "unindexed" | "not_applicable";
  reason: string;
  indexedPages: number | null;
  totalPages: number | null;
  indexedChars: number | null;
  totalChars: number | null;
  nativeState: string | null;
  pageMapping: "unavailable";
  pageTextVerified: false;
}

/** Historical name kept for existing imports; the shape covers both metrics. */
export type PdfIndexCoverage = SourceIndexCoverage;
export type SourceIndexMetric = SourceIndexCoverage["metric"];

export interface CoverageReadInfo {
  attempted: boolean;
  status: CoverageReadStatus;
  statusReason?: string;
  source:
    | "abstract"
    | "file"
    | "fulltext_cache"
    | "html_file"
    | "note"
    | "webpage_snapshot"
    | "original_file"
    | "docx_body"
    | "none";
  textLength: number;
}

export interface CoverageSource {
  sourceId: string;
  kind: "abstract" | "attachment" | "note";
  libraryID: number;
  key: string;
  contentType?: string;
  targetKey: string;
  targetKind: "regular_item" | "note" | "attachment";
  parentKind: CoverageParentKind | null;
  parentKey: string | null;
  parentLibraryID: number | null;
  relation:
    | "field_of_target"
    | "child_of_target"
    | "child_attachment"
    | "standalone_attachment"
    | "child_note"
    | "standalone_note"
    | "attachment_of_note";
  access: "itemKey" | "attachmentKey";
  requested: boolean;
  selected: boolean;
  selection: CoverageSelection;
  selectionReason: string;
  read: CoverageReadInfo;
  /** Present when the text came from the attachment's own original file. */
  format?: string;
  formatSource?: string | null;
  scope?: "full_file" | "body_only" | "unsupported" | "none";
  uncoveredParts?: string[];
  lineEndings?: string;
  index?: SourceIndexCoverage;
  coverage: CoverageState;
  reason: string;
  response: {
    inThisResponse: boolean;
    returnedLength: number;
  };
}

export interface ContentCoverage {
  version: 1;
  target: {
    kind: "regular_item" | "note" | "attachment";
    key: string;
    libraryID: number;
    parent: {
      kind: CoverageParentKind;
      key: string;
      libraryID: number;
    } | null;
    standalone: boolean;
  };
  request: {
    mode: string;
    access: "itemKey" | "attachmentKey";
    include: {
      pdf: boolean;
      attachments: boolean;
      notes: boolean;
      abstract: boolean;
      webpage: boolean;
    };
    offset: number;
  };
  enumeration: {
    abstract: { status: "present" | "absent" | "not_applicable" | "error" };
    attachments: { status: "enumerated" | "not_applicable"; count: number };
    notes: { status: "enumerated" | "not_applicable"; count: number };
    webpage: {
      status:
        | "not_requested"
        | "not_applicable"
        | "no_url"
        | "read"
        | "no_snapshot";
    };
  };
  sources: CoverageSource[];
  counts: {
    total: number;
    present: number;
    requested: number;
    selected: number;
    readOk: number;
    covered: number;
    partial: number;
    unknown: number;
    unindexed: number;
    missingFile: number;
    empty: number;
    readError: number;
    excluded: number;
    skippedLimit: number;
    unsupported: number;
    absent: number;
  };
  index: {
    applicable: number;
    complete: number;
    partial: number;
    unknown: number;
    unindexed: number;
    fullyIndexed: boolean;
  };
  status: CoverageState;
  reason: string;
  reasons: string[];
  fullyCovered: boolean;
  response: {
    offset: number;
    totalLength: number;
    returnedLength: number;
    hasMore: boolean;
    nextOffset?: number;
    truncated: boolean;
    atEnd: boolean;
  };
}

export interface ParentIdentity {
  kind: CoverageParentKind;
  id: number;
  key: string;
  libraryID: number;
}

export interface TargetIdentity {
  id: number;
  key: string;
  libraryID: number;
}

export const CONTENT_COVERAGE_ERRORS = {
  targetIdentity: "Invalid content target identity",
  targetLibrary: "Content target outside the selected library",
  targetDeletionState: "Unable to verify content target deletion state",
  targetDeleted: "Content target is in the trash",
  targetType: "Invalid content target type",
  attachmentRelation: "Invalid attachment relation",
  attachmentParentRelation: "Invalid attachment parent relation",
  attachmentParentMissing: "Attachment parent not found",
  attachmentParentLibrary: "Attachment parent outside the selected library",
  attachmentParentDeletionState: "Unable to verify attachment parent deletion state",
  attachmentParentDeleted: "Attachment parent is in the trash",
  attachmentParentType: "Invalid attachment parent type",
  noteRelation: "Invalid note relation",
  noteParentRelation: "Invalid note parent relation",
  noteParentMissing: "Note parent not found",
  noteParentLibrary: "Note parent outside the selected library",
  noteParentDeletionState: "Unable to verify note parent deletion state",
  noteParentDeleted: "Note parent is in the trash",
  noteParentType: "Invalid note parent type",
  attachmentsEnumeration: "Unable to read attachments for a content item",
  notesEnumeration: "Unable to read notes for a content item",
  sourceIdentity: "Conflicting content source identity",
  attribution: "Content coverage attribution mismatch",
} as const;

/**
 * Rejects two different objects that claim the same library-scoped key before
 * any source text is read, so no response can mix two objects under one
 * identity or count one source twice.
 */
export interface SourceIdentityRegistry {
  register(id: number, key: string, libraryID: number): void;
}

export function createSourceIdentityRegistry(): SourceIdentityRegistry {
  const seen = new Map<string, number>();
  return {
    register(id: number, key: string, libraryID: number): void {
      const identity = String(libraryID) + ":" + key;
      const existing = seen.get(identity);
      if (existing !== undefined && existing !== id) {
        throw new Error(CONTENT_COVERAGE_ERRORS.sourceIdentity);
      }
      seen.set(identity, id);
    },
  };
}

export function assertUniqueSourceIdentities(
  sources: Array<{ libraryID: number; key: string }>,
): void {
  const seen = new Set<string>();
  for (const source of sources) {
    const identity = String(source.libraryID) + ":" + source.key;
    if (seen.has(identity)) {
      throw new Error(CONTENT_COVERAGE_ERRORS.sourceIdentity);
    }
    seen.add(identity);
  }
}

function readProp(obj: any, prop: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: obj?.[prop] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function readParentRefs(
  item: any,
  relationError: string,
): { parentID: number | null; parentKey: string | null } {
  const ids: number[] = [];
  for (const prop of ["parentItemID", "parentID"]) {
    const r = readProp(item, prop);
    if (!r.ok) throw new Error(relationError);
    const value = r.value;
    if (value === undefined || value === null || value === false) continue;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error(relationError);
    }
    ids.push(value);
  }
  if (ids.length && ids.some((v) => v !== ids[0])) {
    throw new Error(relationError);
  }
  const keyResult = readProp(item, "parentKey");
  if (!keyResult.ok) throw new Error(relationError);
  let parentKey: string | null = null;
  const rawKey = keyResult.value;
  if (
    rawKey !== undefined &&
    rawKey !== null &&
    rawKey !== false &&
    rawKey !== ""
  ) {
    if (typeof rawKey !== "string") throw new Error(relationError);
    parentKey = rawKey;
  }
  return { parentID: ids[0] ?? null, parentKey };
}

function identityOf(
  item: any,
  libraryID: number,
  errors: {
    identity: string;
    library: string;
    deletionState: string;
    deleted?: string;
  },
): { id: number; key: string; libraryID: number; deleted: boolean } {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(errors.identity);
  }
  let id: any;
  let key: any;
  try {
    id = item.id;
    key = item.key;
  } catch {
    throw new Error(errors.identity);
  }
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof key !== "string" ||
    key.length === 0
  ) {
    throw new Error(errors.identity);
  }
  let lib: any;
  try {
    lib = item.libraryID;
  } catch {
    throw new Error(errors.library);
  }
  if (typeof lib !== "number" || !Number.isSafeInteger(lib) || lib <= 0) {
    throw new Error(errors.library);
  }
  if (lib !== libraryID) throw new Error(errors.library);
  let deleted: any;
  try {
    deleted = item.deleted;
  } catch {
    throw new Error(errors.deletionState);
  }
  if (typeof deleted !== "boolean") throw new Error(errors.deletionState);
  if (deleted) throw new Error(errors.deleted ?? errors.deletionState);
  return { id, key, libraryID: lib, deleted };
}

export function validateContentTarget(
  item: any,
  libraryID: number,
  expectedKey?: string,
): { identity: TargetIdentity; kind: "regular_item" | "note" | "attachment" } {
  const errors = {
    identity: CONTENT_COVERAGE_ERRORS.targetIdentity,
    library: CONTENT_COVERAGE_ERRORS.targetLibrary,
    deletionState: CONTENT_COVERAGE_ERRORS.targetDeletionState,
    deleted: CONTENT_COVERAGE_ERRORS.targetDeleted,
  };
  const identity = identityOf(item, libraryID, errors);
  // The object actually resolved must be the object that was requested: a
  // same-library lookup returning another key is an identity mismatch.
  if (expectedKey !== undefined && identity.key !== expectedKey) {
    throw new Error(errors.identity);
  }
  const flag = (method: string): boolean => {
    let fn: any;
    try {
      fn = item?.[method];
    } catch {
      throw new Error(CONTENT_COVERAGE_ERRORS.targetType);
    }
    if (typeof fn !== "function") return false;
    let value: any;
    try {
      value = fn.call(item);
    } catch {
      throw new Error(CONTENT_COVERAGE_ERRORS.targetType);
    }
    if (typeof value !== "boolean") {
      throw new Error(CONTENT_COVERAGE_ERRORS.targetType);
    }
    return value;
  };
  if (flag("isAnnotation")) {
    throw new Error(CONTENT_COVERAGE_ERRORS.targetType);
  }
  if (flag("isAttachment")) {
    return {
      identity: { id: identity.id, key: identity.key, libraryID },
      kind: "attachment",
    };
  }
  if (flag("isNote")) {
    return {
      identity: { id: identity.id, key: identity.key, libraryID },
      kind: "note",
    };
  }
  if (flag("isRegularItem")) {
    return {
      identity: { id: identity.id, key: identity.key, libraryID },
      kind: "regular_item",
    };
  }
  throw new Error(CONTENT_COVERAGE_ERRORS.targetType);
}

async function loadItemByID(id: number): Promise<any | null> {
  const api = (Zotero as any).Items;
  if (typeof api?.getAsync !== "function") return null;
  let loaded: any;
  try {
    loaded = await api.getAsync([id]);
  } catch {
    return null;
  }
  if (!Array.isArray(loaded)) {
    if (loaded && typeof loaded === "object") {
      let itemID: any;
      try {
        itemID = loaded.id;
      } catch {
        return null;
      }
      return itemID === id ? loaded : null;
    }
    return null;
  }
  for (const item of loaded) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    let itemID: any;
    try {
      itemID = item.id;
    } catch {
      continue;
    }
    if (itemID === id) return item;
  }
  return null;
}

async function loadItemByKey(
  libraryID: number,
  key: string,
): Promise<any | null> {
  const api = (Zotero as any).Items;
  if (typeof api?.getByLibraryAndKeyAsync !== "function") return null;
  try {
    const item = await api.getByLibraryAndKeyAsync(libraryID, key);
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    return item;
  } catch {
    return null;
  }
}

function isEmbeddedImageAttachment(item: any): boolean {
  try {
    if (typeof item?.isEmbeddedImageAttachment === "function") {
      return item.isEmbeddedImageAttachment() === true;
    }
    return item?.attachmentLinkMode === 4;
  } catch {
    return false;
  }
}

export async function resolveAttachmentParent(
  attachment: any,
  libraryID: number,
): Promise<ParentIdentity | null> {
  const refs = readParentRefs(
    attachment,
    CONTENT_COVERAGE_ERRORS.attachmentParentRelation,
  );
  if (refs.parentID === null && refs.parentKey === null) return null;
  let parent: any = null;
  if (refs.parentID !== null) {
    parent = await loadItemByID(refs.parentID);
  } else if (refs.parentKey !== null) {
    parent = await loadItemByKey(libraryID, refs.parentKey);
  }
  if (!parent) {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentMissing);
  }
  const parentIdentity = identityOf(parent, libraryID, {
    identity: CONTENT_COVERAGE_ERRORS.attachmentParentRelation,
    library: CONTENT_COVERAGE_ERRORS.attachmentParentLibrary,
    deletionState: CONTENT_COVERAGE_ERRORS.attachmentParentDeletionState,
    deleted: CONTENT_COVERAGE_ERRORS.attachmentParentDeleted,
  });
  if (refs.parentID !== null && parentIdentity.id !== refs.parentID) {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentRelation);
  }
  if (refs.parentKey !== null && parentIdentity.key !== refs.parentKey) {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentRelation);
  }
  let kind: CoverageParentKind;
  const isAnnotation = (() => {
    try {
      return (
        typeof parent.isAnnotation === "function" &&
        parent.isAnnotation() === true
      );
    } catch {
      throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentType);
    }
  })();
  if (isAnnotation) {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentType);
  }
  const isRegular = (() => {
    try {
      return (
        typeof parent.isRegularItem === "function" &&
        parent.isRegularItem() === true
      );
    } catch {
      throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentType);
    }
  })();
  if (isRegular) {
    kind = "regular_item";
  } else {
    const isNote = (() => {
      try {
        return typeof parent.isNote === "function" && parent.isNote() === true;
      } catch {
        throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentType);
      }
    })();
    if (isNote && isEmbeddedImageAttachment(attachment)) {
      kind = "note";
    } else {
      throw new Error(CONTENT_COVERAGE_ERRORS.attachmentParentType);
    }
  }
  return {
    kind,
    id: parentIdentity.id,
    key: parentIdentity.key,
    libraryID: parentIdentity.libraryID,
  };
}

export async function resolveNoteParent(
  note: any,
  libraryID: number,
): Promise<ParentIdentity | null> {
  const refs = readParentRefs(
    note,
    CONTENT_COVERAGE_ERRORS.noteParentRelation,
  );
  if (refs.parentID === null && refs.parentKey === null) return null;
  let parent: any = null;
  if (refs.parentID !== null) {
    parent = await loadItemByID(refs.parentID);
  } else if (refs.parentKey !== null) {
    parent = await loadItemByKey(libraryID, refs.parentKey);
  }
  if (!parent) {
    throw new Error(CONTENT_COVERAGE_ERRORS.noteParentMissing);
  }
  const parentIdentity = identityOf(parent, libraryID, {
    identity: CONTENT_COVERAGE_ERRORS.noteParentRelation,
    library: CONTENT_COVERAGE_ERRORS.noteParentLibrary,
    deletionState: CONTENT_COVERAGE_ERRORS.noteParentDeletionState,
    deleted: CONTENT_COVERAGE_ERRORS.noteParentDeleted,
  });
  if (refs.parentID !== null && parentIdentity.id !== refs.parentID) {
    throw new Error(CONTENT_COVERAGE_ERRORS.noteParentRelation);
  }
  if (refs.parentKey !== null && parentIdentity.key !== refs.parentKey) {
    throw new Error(CONTENT_COVERAGE_ERRORS.noteParentRelation);
  }
  let annotation = false;
  try {
    annotation =
      typeof parent.isAnnotation === "function" &&
      parent.isAnnotation() === true;
  } catch {
    throw new Error(CONTENT_COVERAGE_ERRORS.noteParentType);
  }
  if (annotation) {
    throw new Error(CONTENT_COVERAGE_ERRORS.noteParentType);
  }
  let isAttachment = false;
  let isNote = false;
  try {
    isAttachment =
      typeof parent.isAttachment === "function" &&
      parent.isAttachment() === true;
    isNote = typeof parent.isNote === "function" && parent.isNote() === true;
  } catch {
    throw new Error(CONTENT_COVERAGE_ERRORS.noteParentType);
  }
  const kind: CoverageParentKind = isAttachment
    ? "attachment"
    : isNote
      ? "note"
      : "regular_item";
  return {
    kind,
    id: parentIdentity.id,
    key: parentIdentity.key,
    libraryID: parentIdentity.libraryID,
  };
}

function hasValidParentRefs(
  item: any,
  target: TargetIdentity,
  relationError: string,
): boolean {
  const refs = readParentRefs(item, relationError);
  if (refs.parentID === null && refs.parentKey === null) return false;
  if (refs.parentID !== null && refs.parentID !== target.id) return false;
  if (refs.parentKey !== null && refs.parentKey !== target.key) return false;
  return true;
}

export async function enumerateChildIDs(
  item: any,
  kind: "attachments" | "notes",
  libraryID: number,
): Promise<number[]> {
  void libraryID;
  const method = kind === "attachments" ? "getAttachments" : "getNotes";
  const error =
    kind === "attachments"
      ? CONTENT_COVERAGE_ERRORS.attachmentsEnumeration
      : CONTENT_COVERAGE_ERRORS.notesEnumeration;
  let fn: any;
  try {
    fn = item?.[method];
  } catch {
    throw new Error(error);
  }
  if (typeof fn !== "function") throw new Error(error);
  let ids: any;
  try {
    ids = fn.call(item);
  } catch {
    throw new Error(error);
  }
  if (!Array.isArray(ids)) throw new Error(error);
  const seen = new Set<number>();
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(error);
    }
    if (seen.has(id)) {
      throw new Error(
        kind === "attachments"
          ? CONTENT_COVERAGE_ERRORS.attachmentRelation
          : CONTENT_COVERAGE_ERRORS.noteRelation,
      );
    }
    seen.add(id);
  }
  return ids as number[];
}

export async function enumerateNoteAttachmentIDs(
  note: any,
  libraryID: number,
): Promise<{ status: "enumerated" | "not_applicable"; ids: number[] }> {
  void libraryID;
  let fn: any;
  try {
    fn = note?.getAttachments;
  } catch {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentsEnumeration);
  }
  if (typeof fn !== "function") {
    return { status: "not_applicable", ids: [] };
  }
  let ids: any;
  try {
    ids = fn.call(note);
  } catch {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentsEnumeration);
  }
  if (!Array.isArray(ids)) {
    throw new Error(CONTENT_COVERAGE_ERRORS.attachmentsEnumeration);
  }
  const result: number[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(CONTENT_COVERAGE_ERRORS.attachmentsEnumeration);
    }
    if (seen.has(id)) {
      throw new Error(CONTENT_COVERAGE_ERRORS.attachmentRelation);
    }
    seen.add(id);
    result.push(id);
  }
  return { status: "enumerated", ids: result };
}

export async function loadValidatedChildAttachment(
  id: number,
  target: any,
  targetIdentity: TargetIdentity,
  libraryID: number,
  targetKind: "regular_item" | "note",
): Promise<any> {
  const invalid = () => new Error(CONTENT_COVERAGE_ERRORS.attachmentRelation);
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw invalid();
  }
  const attachment = await loadItemByID(id);
  if (!attachment) throw invalid();
  let identity;
  try {
    identity = identityOf(attachment, libraryID, {
      identity: CONTENT_COVERAGE_ERRORS.attachmentRelation,
      library: CONTENT_COVERAGE_ERRORS.attachmentRelation,
      deletionState: CONTENT_COVERAGE_ERRORS.attachmentRelation,
      deleted: CONTENT_COVERAGE_ERRORS.attachmentRelation,
    });
  } catch {
    throw invalid();
  }
  if (identity.id !== id) throw invalid();
  let isAttachment = false;
  let isAnnotation = false;
  try {
    if (typeof attachment.isAttachment !== "function") throw new Error();
    isAttachment = attachment.isAttachment() === true;
    isAnnotation =
      typeof attachment.isAnnotation === "function" &&
      attachment.isAnnotation() === true;
  } catch {
    throw invalid();
  }
  if (!isAttachment || isAnnotation) throw invalid();
  if (!hasValidParentRefs(attachment, targetIdentity, CONTENT_COVERAGE_ERRORS.attachmentRelation)) {
    throw invalid();
  }
  if (targetKind === "note" && !isEmbeddedImageAttachment(attachment)) {
    throw invalid();
  }
  void target;
  return attachment;
}

export async function loadValidatedChildNote(
  id: number,
  target: any,
  targetIdentity: TargetIdentity,
  libraryID: number,
): Promise<any> {
  const invalid = () => new Error(CONTENT_COVERAGE_ERRORS.noteRelation);
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw invalid();
  }
  const note = await loadItemByID(id);
  if (!note) throw invalid();
  let identity;
  try {
    identity = identityOf(note, libraryID, {
      identity: CONTENT_COVERAGE_ERRORS.noteRelation,
      library: CONTENT_COVERAGE_ERRORS.noteRelation,
      deletionState: CONTENT_COVERAGE_ERRORS.noteRelation,
      deleted: CONTENT_COVERAGE_ERRORS.noteRelation,
    });
  } catch {
    throw invalid();
  }
  if (identity.id !== id) throw invalid();
  let isNote = false;
  let isAnnotation = false;
  try {
    if (typeof note.isNote !== "function") throw new Error();
    isNote = note.isNote() === true;
    isAnnotation =
      typeof note.isAnnotation === "function" && note.isAnnotation() === true;
  } catch {
    throw invalid();
  }
  if (!isNote || isAnnotation) throw invalid();
  if (!hasValidParentRefs(note, targetIdentity, CONTENT_COVERAGE_ERRORS.noteRelation)) {
    throw invalid();
  }
  void target;
  return note;
}

function mapNativeState(value: any): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  const ft = (Zotero as any).FullText;
  const pairs: Array<[string, string]> = [
    ["INDEX_STATE_UNAVAILABLE", "unavailable"],
    ["INDEX_STATE_UNINDEXED", "unindexed"],
    ["INDEX_STATE_PARTIAL", "partial"],
    ["INDEX_STATE_INDEXED", "indexed"],
    ["INDEX_STATE_QUEUED", "queued"],
  ];
  for (const [key, name] of pairs) {
    if (ft?.[key] !== undefined && value === ft[key]) return name;
  }
  switch (value) {
    case 0:
      return "unavailable";
    case 1:
      return "unindexed";
    case 2:
      return "partial";
    case 3:
      return "indexed";
    case 4:
      return "queued";
    default:
      return "unknown";
  }
}

interface NativeIndexState {
  name: string | null;
  error: "interface_absent" | "read_failed" | null;
}

/**
 * Zotero.FullText.getIndexedState() is the native verdict for the item's
 * searchable index: pages for PDFs, characters for cached text types. The
 * interface being absent and the call failing are different facts and are
 * reported separately.
 */
async function readNativeIndexState(attachment: any): Promise<NativeIndexState> {
  const ft = (Zotero as any).FullText;
  if (!ft || typeof ft.getIndexedState !== "function") {
    return { name: null, error: "interface_absent" };
  }
  try {
    return {
      name: mapNativeState(await ft.getIndexedState(attachment)),
      error: null,
    };
  } catch {
    return { name: null, error: "read_failed" };
  }
}

interface IndexVerdict {
  status: SourceIndexCoverage["status"];
  reason: string;
}

function stateIndexVerdict(state: NativeIndexState): IndexVerdict {
  if (state.error === "interface_absent") {
    return { status: "unknown", reason: "index_state_interface_absent" };
  }
  if (state.error === "read_failed") {
    return { status: "unknown", reason: "index_state_read_failed" };
  }
  switch (state.name) {
    case "indexed":
      // Positive native state only; the count verdict always stays primary.
      return { status: "complete", reason: "index_state_indexed" };
    case "partial":
      return { status: "partial", reason: "index_state_partial" };
    case "unindexed":
      return { status: "unindexed", reason: "index_state_unindexed" };
    case "queued":
      return { status: "unknown", reason: "index_state_queued" };
    case "unavailable":
      return { status: "unknown", reason: "index_state_unavailable" };
    default:
      return { status: "unknown", reason: "index_state_unrecognized" };
  }
}

/**
 * Combines the count-derived verdict with the native state, without ever
 * letting equal counts alone claim completeness:
 * - unusable counts keep their specific reason (the state adds no detail);
 * - a state interface problem, or any explicit negative, queued or
 *   unrecognized state, overrides a positive count verdict;
 * - a state that merely says "indexed" never overrides the finer counts.
 */
function composeIndexVerdict(
  countVerdict: IndexVerdict,
  state: NativeIndexState,
): IndexVerdict {
  const stateVerdict = stateIndexVerdict(state);
  if (countVerdict.status === "unknown") return countVerdict;
  if (state.error !== null) return stateVerdict;
  if (countVerdict.status === stateVerdict.status) return countVerdict;
  if (stateVerdict.status === "complete") return countVerdict;
  return stateVerdict;
}

function notApplicableIndex(reason: string): SourceIndexCoverage {
  return {
    applicable: false,
    metric: "none",
    status: "not_applicable",
    reason,
    indexedPages: null,
    totalPages: null,
    indexedChars: null,
    totalChars: null,
    nativeState: null,
    pageMapping: "unavailable",
    pageTextVerified: false,
  };
}

export function nonPdfIndexCoverage(): SourceIndexCoverage {
  return notApplicableIndex("non_pdf_format");
}

function indexBase(
  metric: "pages" | "chars",
  nativeState: string | null,
): SourceIndexCoverage {
  return {
    applicable: true,
    metric,
    status: "unknown",
    reason: "index_metadata_unavailable",
    indexedPages: null,
    totalPages: null,
    indexedChars: null,
    totalChars: null,
    nativeState,
    pageMapping: "unavailable",
    pageTextVerified: false,
  };
}

/**
 * Reads only Zotero's existing native read-only page metadata
 * (Zotero.FullText.getPages) plus getIndexedState; never indexes, parses or
 * downloads.
 */
export async function readPdfIndexCoverage(
  attachment: any,
  readStatus: CoverageReadStatus,
): Promise<SourceIndexCoverage> {
  const ft = (Zotero as any).FullText;
  if (!ft || typeof ft.getPages !== "function") {
    return { ...indexBase("pages", null), reason: "index_metadata_unavailable" };
  }
  const state = await readNativeIndexState(attachment);
  const base = indexBase("pages", state.name);
  let row: any;
  try {
    row = await ft.getPages(attachment.id);
  } catch {
    return { ...base, reason: "index_metadata_read_failed" };
  }
  if (Array.isArray(row)) row = row[0];
  if (!row || typeof row !== "object") {
    const cacheObserved =
      readStatus === "ok" ||
      readStatus === "empty" ||
      readStatus === "read_error";
    if (cacheObserved) {
      return { ...base, reason: "cache_without_index_record" };
    }
    return { ...base, status: "unindexed", reason: "no_index_record" };
  }
  let rawIndexed: any;
  let rawTotal: any;
  try {
    // Native getPages() returns a proxied row with columns indexedPages and
    // totalPages AS total; a mock may expose totalPages directly. Probe with
    // the "in" operator so the proxy never throws for a missing column name.
    if ("indexedPages" in row) rawIndexed = row.indexedPages;
    if ("totalPages" in row) {
      rawTotal = row.totalPages;
    } else if ("total" in row) {
      rawTotal = row.total;
    }
  } catch {
    return { ...base, reason: "index_metadata_read_failed" };
  }
  const indexedValid =
    typeof rawIndexed === "number" &&
    Number.isSafeInteger(rawIndexed) &&
    rawIndexed >= 0;
  const totalValid =
    typeof rawTotal === "number" &&
    Number.isSafeInteger(rawTotal) &&
    rawTotal > 0;
  const indexedPages = indexedValid ? rawIndexed : null;
  const totalPages = totalValid ? rawTotal : null;
  const indexedMissing = rawIndexed === undefined || rawIndexed === null;
  const totalMissing = rawTotal === undefined || rawTotal === null;
  const countVerdict = ((): IndexVerdict => {
    if (indexedMissing && totalMissing) {
      return { status: "unknown", reason: "page_counts_missing" };
    }
    if (indexedMissing || totalMissing) {
      return { status: "unknown", reason: "page_counts_incomplete" };
    }
    if (!indexedValid || !totalValid) {
      return { status: "unknown", reason: "page_counts_invalid" };
    }
    if (indexedPages! > totalPages!) {
      return { status: "unknown", reason: "page_counts_inconsistent" };
    }
    if (indexedPages === totalPages) {
      return { status: "complete", reason: "pages_indexed_fully" };
    }
    if (indexedPages === 0) {
      return { status: "unindexed", reason: "no_pages_indexed" };
    }
    return { status: "partial", reason: "pages_partial" };
  })();
  return {
    ...base,
    ...composeIndexVerdict(countVerdict, state),
    indexedPages,
    totalPages,
  };
}

/**
 * True for MIME types whose readable text Zotero caches before indexing
 * (native isCachedMIMEType: PDF, HTML, EPUB); PDFs are handled separately.
 */
export function isCachedTextMimeType(contentType: string): boolean {
  try {
    const ft = (Zotero as any).FullText;
    if (typeof ft?.isCachedMIMEType !== "function") return false;
    return ft.isCachedMIMEType(contentType) === true;
  } catch {
    return false;
  }
}

interface CharsStatistics {
  row: any | null;
  error: "interface_absent" | "read_failed" | null;
}

/**
 * Native character statistics for cached text. Zotero exposes no public
 * character reader (its getChars() is module-private), so the same read-only
 * columns are queried directly: fulltextItems.indexedChars/totalChars.
 */
async function readCharsStatistics(itemID: number): Promise<CharsStatistics> {
  const db = (Zotero as any).DB;
  if (!db || typeof db.rowQueryAsync !== "function") {
    return { row: null, error: "interface_absent" };
  }
  let row: any;
  try {
    row = await db.rowQueryAsync(
      "SELECT indexedChars, totalChars AS total FROM fulltextItems WHERE itemID=?",
      itemID,
    );
  } catch {
    return { row: null, error: "read_failed" };
  }
  // rowQueryAsync resolves to a falsy value when no row exists.
  if (!row || typeof row !== "object") return { row: null, error: null };
  return { row, error: null };
}

/**
 * Coverage for a source whose readable text comes from the Zotero fulltext
 * cache (HTML snapshot, EPUB). The cache may hold only the prefix Zotero
 * indexed (fulltext.textMaxLength), so equality of the native character counts
 * decides completeness; the cache length and byte counts never do.
 */
export async function readCachedTextIndexCoverage(
  attachment: any,
  readStatus: CoverageReadStatus,
  readTextLength: number | null,
): Promise<SourceIndexCoverage> {
  const state = await readNativeIndexState(attachment);
  const base = indexBase("chars", state.name);
  const stats = await readCharsStatistics(attachment.id);
  if (stats.error === "interface_absent") {
    return { ...base, reason: "chars_metadata_unavailable" };
  }
  if (stats.error === "read_failed") {
    return { ...base, reason: "chars_metadata_read_failed" };
  }
  if (!stats.row) {
    const cacheObserved =
      readStatus === "ok" ||
      readStatus === "empty" ||
      readStatus === "read_error";
    if (cacheObserved) {
      return { ...base, reason: "cache_without_index_record" };
    }
    return { ...base, status: "unindexed", reason: "no_index_record" };
  }
  let rawIndexed: any;
  let rawTotal: any;
  try {
    if ("indexedChars" in stats.row) rawIndexed = stats.row.indexedChars;
    if ("totalChars" in stats.row) {
      rawTotal = stats.row.totalChars;
    } else if ("total" in stats.row) {
      rawTotal = stats.row.total;
    }
  } catch {
    return { ...base, reason: "chars_metadata_read_failed" };
  }
  const indexedValid =
    typeof rawIndexed === "number" &&
    Number.isSafeInteger(rawIndexed) &&
    rawIndexed >= 0;
  const totalValid =
    typeof rawTotal === "number" &&
    Number.isSafeInteger(rawTotal) &&
    rawTotal > 0;
  const indexedChars = indexedValid ? rawIndexed : null;
  const totalChars = totalValid ? rawTotal : null;
  const indexedMissing = rawIndexed === undefined || rawIndexed === null;
  const totalMissing = rawTotal === undefined || rawTotal === null;
  const countVerdict = ((): IndexVerdict => {
    if (indexedMissing && totalMissing) {
      return { status: "unknown", reason: "char_counts_missing" };
    }
    if (indexedMissing || totalMissing) {
      return { status: "unknown", reason: "char_counts_incomplete" };
    }
    if (!indexedValid || !totalValid) {
      return { status: "unknown", reason: "char_counts_invalid" };
    }
    if (indexedChars! > totalChars!) {
      return { status: "unknown", reason: "char_counts_inconsistent" };
    }
    if (indexedChars === 0) {
      return { status: "unindexed", reason: "no_chars_indexed" };
    }
    // The indexed character count must agree with the text actually stored in
    // the cache; otherwise the cache was rewritten after indexing.
    if (
      readStatus === "ok" &&
      readTextLength !== null &&
      readTextLength !== indexedChars
    ) {
      return { status: "unknown", reason: "cache_length_mismatch" };
    }
    if (indexedChars === totalChars) {
      return { status: "complete", reason: "chars_indexed_fully" };
    }
    return { status: "partial", reason: "chars_partial" };
  })();
  return {
    ...base,
    ...composeIndexVerdict(countVerdict, state),
    indexedChars,
    totalChars,
  };
}

/**
 * Single entry point used by the coverage path: pdfs by page counts, cached
 * text types by character counts, everything else not applicable.
 */
export async function readAttachmentIndexCoverage(params: {
  attachment: any;
  isPdfAttachment: boolean;
  contentType: string;
  readStatus: CoverageReadStatus;
  readTextLength?: number | null;
}): Promise<SourceIndexCoverage> {
  if (params.isPdfAttachment) {
    return readPdfIndexCoverage(params.attachment, params.readStatus);
  }
  if (isCachedTextMimeType(params.contentType)) {
    return readCachedTextIndexCoverage(
      params.attachment,
      params.readStatus,
      params.readTextLength ?? null,
    );
  }
  return notApplicableIndex("non_pdf_format");
}

function coveredReason(rawSource: string): string {
  switch (rawSource) {
    case "abstract":
      return "abstract_read";
    case "note":
      return "note_read";
    case "webpage_snapshot":
      return "webpage_snapshot_read";
    case "html_file":
      return "html_file_read";
    case "fulltext_cache":
      return "fulltext_cache_read";
    case "file":
      return "text_file_read";
    default:
      return "content_read";
  }
}

export function deriveSourceCoverage(input: {
  kind: "abstract" | "attachment" | "note";
  selection: CoverageSelection;
  selectionReason: string;
  readStatus: CoverageReadStatus;
  statusReason?: string;
  source: string;
  index?: PdfIndexCoverage;
  original?: { format: string; uncoveredParts: string[] };
}): { coverage: CoverageState; reason: string } {
  if (input.selection === "absent") {
    return { coverage: "absent", reason: "no_abstract" };
  }
  if (input.selection === "excluded") {
    return { coverage: "excluded", reason: input.selectionReason };
  }
  if (input.selection === "skipped_limit") {
    return { coverage: "skipped_limit", reason: input.selectionReason };
  }
  const statusReason = input.statusReason || "";
  if (input.readStatus === "skipped") {
    if (
      statusReason === "unsupported_content_type" ||
      statusReason === "other_office_format"
    ) {
      return { coverage: "unsupported", reason: statusReason };
    }
    if (statusReason === "excluded_by_include_pdf") {
      return { coverage: "excluded", reason: "excluded_by_include_pdf" };
    }
    if (statusReason === "max_attachments_limit" || statusReason === "max_notes_limit") {
      return { coverage: "skipped_limit", reason: statusReason };
    }
    // A skip that the caller did not ask for is an eligibility refusal (an
    // attachment that is not its own storage file, an unsupported container, ...):
    // it is reported as unsupported, never as a caller-side exclusion.
    return { coverage: "unsupported", reason: statusReason || "skipped" };
  }
  if (input.readStatus === "absent") {
    return { coverage: "absent", reason: "no_abstract" };
  }
  if (input.readStatus === "missing_file") {
    return {
      coverage: "missing_file",
      reason: statusReason || "file_not_found",
    };
  }
  if (input.readStatus === "read_error") {
    return { coverage: "read_error", reason: statusReason || "read_failed" };
  }
  if (input.readStatus === "empty") {
    return { coverage: "empty", reason: statusReason || "empty_content" };
  }
  if (input.readStatus === "unindexed") {
    return { coverage: "unindexed", reason: statusReason || "unindexed" };
  }
  // readStatus === "ok"
  // Original-file reads are judged by their own extraction scope: a DOCX body
  // read never covers headers/footers/footnotes/comments/textboxes, and no
  // native index count may decide whether the original file was read whole.
  if (input.readStatus === "ok" && input.kind === "attachment" && input.original) {
    if (input.original.format === "docx") {
      if (input.original.uncoveredParts.length > 0) {
        return { coverage: "partial", reason: "docx_uncovered_parts" };
      }
      return { coverage: "covered", reason: "docx_body_read" };
    }
    switch (input.original.format) {
      case "markdown":
        return { coverage: "covered", reason: "original_markdown_read" };
      case "text":
        return { coverage: "covered", reason: "original_text_read" };
      case "html":
        return { coverage: "covered", reason: "html_file_read" };
      default:
        break;
    }
  }
  // The index axis decides coverage only when the readable text is the
  // converted text Zotero indexed (the fulltext cache). Text read from the
  // source file itself (HTML file or webpage snapshot) is covered by its own
  // read path, and the index stays informational for it.
  if (
    input.kind === "attachment" &&
    input.index &&
    input.index.applicable &&
    input.source === "fulltext_cache"
  ) {
    const chars = input.index.metric === "chars";
    switch (input.index.status) {
      case "complete":
        return {
          coverage: "covered",
          reason: chars
            ? "fulltext_cache_chars_complete"
            : "pdf_index_complete_cache_read",
        };
      case "partial":
        return {
          coverage: "partial",
          reason: chars ? "fulltext_cache_chars_partial" : "pdf_index_partial",
        };
      case "unknown":
        return {
          coverage: "unknown",
          reason: chars ? "fulltext_cache_chars_unknown" : "pdf_index_unknown",
        };
      case "unindexed":
        return {
          coverage: "unknown",
          reason: "fulltext_cache_readable_index_unindexed",
        };
      case "not_applicable":
        break;
    }
  }
  return { coverage: "covered", reason: coveredReason(input.source) };
}

export function finalizeContentCoverage(
  coverage: ContentCoverage,
  returnedBySource: Map<string, number>,
  responseInfo: {
    offset: number;
    totalLength: number;
    returnedLength: number;
    hasMore: boolean;
    nextOffset?: number;
  },
): ContentCoverage {
  // One library-scoped identity per source, so a legal source set always has
  // unique sourceIds, and every returned unit of text is attributed exactly once
  // to a source: per-source contributions must add up to this response's
  // returned length.
  assertUniqueSourceIdentities(coverage.sources);
  let attributedLength = 0;
  for (const value of returnedBySource.values()) {
    attributedLength += value;
  }
  if (attributedLength !== responseInfo.returnedLength) {
    throw new Error(CONTENT_COVERAGE_ERRORS.attribution);
  }
  const sources = coverage.sources.map((source) => {
    const returnedLength = returnedBySource.get(source.sourceId) || 0;
    return {
      ...source,
      response: {
        inThisResponse: returnedLength > 0,
        returnedLength,
      },
    };
  });
  const present = sources.filter((s) => s.coverage !== "absent");
  const countState = (state: CoverageState) =>
    sources.filter((s) => s.coverage === state).length;
  const counts = {
    total: sources.length,
    present: present.length,
    requested: sources.filter((s) => s.requested).length,
    selected: sources.filter((s) => s.selected).length,
    readOk: sources.filter((s) => s.read.status === "ok").length,
    covered: countState("covered"),
    partial: countState("partial"),
    unknown: countState("unknown"),
    unindexed: countState("unindexed"),
    missingFile: countState("missing_file"),
    empty: countState("empty"),
    readError: countState("read_error"),
    excluded: countState("excluded"),
    skippedLimit: countState("skipped_limit"),
    unsupported: countState("unsupported"),
    absent: countState("absent"),
  };
  const applicableIndex = sources.filter(
    (s) => s.index && s.index.applicable,
  );
  const countIndex = (state: PdfIndexCoverage["status"]) =>
    applicableIndex.filter((s) => s.index!.status === state).length;
  const completeIndex = countIndex("complete");
  const index = {
    applicable: applicableIndex.length,
    complete: completeIndex,
    partial: countIndex("partial"),
    unknown: countIndex("unknown"),
    unindexed: countIndex("unindexed"),
    fullyIndexed:
      applicableIndex.length > 0 && completeIndex === applicableIndex.length,
  };
  let status: CoverageState;
  let reason: string;
  let fullyCovered = false;
  if (present.length === 0) {
    status = "empty";
    reason = "no_content_sources";
  } else {
    const states = Array.from(new Set(present.map((s) => s.coverage)));
    if (states.length === 1 && states[0] === "covered") {
      status = "covered";
      reason = "all_sources_covered";
      fullyCovered = true;
    } else if (states.length === 1) {
      status = states[0];
      reason = counts.covered > 0 ? "partial_source_coverage" : "sources_not_covered";
    } else {
      status = "partial";
      reason = counts.covered > 0 ? "partial_source_coverage" : "sources_not_covered";
    }
  }
  const reasonSet = new Set<string>();
  for (const source of sources) {
    if (source.coverage === "absent") {
      // Keep the absence marker out of coverage reasons unless it is the
      // only source information.
      continue;
    }
    reasonSet.add(source.reason);
    if (source.index && source.index.applicable) {
      reasonSet.add(source.index.reason);
    }
  }
  if (!reasonSet.size) reasonSet.add("no_abstract");
  const reasons = Array.from(reasonSet).sort();
  const response: ContentCoverage["response"] = {
    offset: responseInfo.offset,
    totalLength: responseInfo.totalLength,
    returnedLength: responseInfo.returnedLength,
    hasMore: responseInfo.hasMore,
    ...(responseInfo.nextOffset !== undefined
      ? { nextOffset: responseInfo.nextOffset }
      : {}),
    truncated:
      responseInfo.offset > 0 ||
      responseInfo.returnedLength < responseInfo.totalLength,
    atEnd: !responseInfo.hasMore,
  };
  return {
    ...coverage,
    sources,
    counts,
    index,
    status,
    reason,
    reasons,
    fullyCovered,
    response,
  };
}
