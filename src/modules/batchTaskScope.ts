/**
 * Batch task scope, target snapshot and read-only planning (2.2b).
 *
 * Everything in this module is strictly read-only: it resolves the fixed
 * library/selection, observes each target's initial state, computes the
 * deterministic plan and per-target request ids, and derives the preview
 * digest used to reject stale previews before start.
 */

import {
  MAX_BATCH_TARGETS,
  BatchTaskError,
  digest32,
  digestValue,
  fail,
  hasOwn,
  isBatchTaskError,
  isPlainObject,
  normalizeBatchOperation,
  parseBatchSelection,
  requestIdForTarget,
  safeRead,
  sortUTF16,
  stableCanonical,
  type BatchSelection,
  type NormalizedOperation,
  type TargetStatus,
} from "./batchTaskModel";
import { markdownToNoteHtmlStrict } from "./noteWrite";
import { PROTECTED_TAG_NAMES } from "./tagWrite";
import type { BatchTarget } from "./batchTaskStore";

type Json = Record<string, any>;

export const PROTECTED_FIELDS_LIST = [
  "key",
  "itemType",
  "dateAdded",
  "dateModified",
  "creators",
  "tags",
  "collections",
  "relations",
  "deleted",
];

export function resolveBatchLibrary(
  z: any,
  fields: { libraryID?: number; libraryRef?: string },
): { libraryID: number; editable: boolean | null } {
  const libraries = safeRead(z, "Libraries");
  if (!libraries.ok || !libraries.value) {
    fail("native_api_unavailable", "Zotero library API is unavailable");
  }
  const lib = libraries.value;
  let userID: number | null = null;
  try {
    const raw = lib.userLibraryID;
    if (Number.isSafeInteger(raw) && raw > 0) userID = raw;
  } catch {
    userID = null;
  }
  if (userID === null) {
    fail("native_api_unavailable", "Zotero user library is unavailable");
  }
  let resolved = fields.libraryID ?? userID;
  if (fields.libraryRef !== undefined) {
    let refID: number | null;
    if (fields.libraryRef === "user") {
      refID = userID;
    } else {
      const groupID = Number(fields.libraryRef.slice(6));
      const groups = safeRead(z, "Groups");
      if (
        !groups.ok ||
        !groups.value ||
        typeof groups.value.getLibraryIDFromGroupID !== "function"
      ) {
        fail("native_api_unavailable", "Zotero group library API is unavailable");
      }
      try {
        const value = groups.value.getLibraryIDFromGroupID(groupID);
        refID = Number.isSafeInteger(value) && value > 0 ? value : null;
      } catch {
        refID = null;
      }
      if (refID === null) fail("unknown_library", "Group library was not found");
    }
    if (fields.libraryID !== undefined && fields.libraryID !== refID) {
      fail("conflicting_library", "libraryID and libraryRef refer to different libraries");
    }
    resolved = refID;
  }
  let library: any = null;
  try {
    library =
      typeof lib.get === "function" ? lib.get(resolved) : { libraryID: resolved };
  } catch {
    library = null;
  }
  if (!library || (library.libraryID !== undefined && library.libraryID !== resolved)) {
    fail("unknown_library", "Library was not found");
  }
  let editable: boolean | null = null;
  try {
    if (library.editable === true) editable = true;
    else if (library.editable === false) editable = false;
    else editable = null;
  } catch {
    editable = null;
  }
  return { libraryID: resolved, editable };
}

export function requireEditableLibrary(
  z: any,
  fields: { libraryID?: number; libraryRef?: string },
): { libraryID: number; editable: boolean } {
  const resolved = resolveBatchLibrary(z, fields);
  if (resolved.editable === null) {
    fail("library_permission_unknown", "Library write permission is unknown");
  }
  if (resolved.editable !== true) {
    fail("library_not_editable", "Selected library is read-only");
  }
  return { libraryID: resolved.libraryID, editable: true };
}

function itemsApi(z: any): any {
  const items = safeRead(z, "Items");
  if (!items.ok || !items.value) {
    fail("native_api_unavailable", "Zotero items API is unavailable");
  }
  return items.value;
}

export async function lookupItemByKey(
  z: any,
  libraryID: number,
  key: string,
): Promise<any | null> {
  const items = itemsApi(z);
  if (typeof items.getByLibraryAndKeyAsync === "function") {
    try {
      return (await items.getByLibraryAndKeyAsync(libraryID, key)) ?? null;
    } catch {
      fail("native_api_unavailable", "Item lookup failed");
    }
  }
  fail("native_api_unavailable", "Native item lookup API is unavailable");
}

export async function readFreshItem(z: any, id: number): Promise<any | null> {
  const items = itemsApi(z);
  if (typeof items.getAsync !== "function") {
    fail("native_api_unavailable", "Native fresh item read API is unavailable");
  }
  try {
    if (typeof items.unload === "function") {
      try {
        items.unload(id);
      } catch {
        // best effort; getAsync(noCache) is still requested below
      }
    }
    const fresh = await items.getAsync(id, { noCache: true });
    if (!fresh || typeof fresh !== "object") return null;
    if (typeof items.registerObject === "function") {
      try {
        items.registerObject(fresh);
      } catch {
        // cache registration is best effort
      }
    }
    if (typeof fresh.loadAllData === "function") {
      await fresh.loadAllData();
    }
    return fresh;
  } catch (error) {
    if (isBatchTaskError(error)) throw error;
    fail("native_api_unavailable", "Native fresh item read failed");
  }
}

export async function loadItemData(item: any): Promise<void> {
  if (item && typeof item.loadAllData === "function") {
    try {
      await item.loadAllData();
    } catch {
      fail("native_api_unavailable", "Item data could not be loaded");
    }
  }
}

export interface ItemIdentity {
  id: number;
  key: string;
  libraryID: number;
  deleted: boolean;
  regular: boolean;
}

export function readItemIdentity(item: any): ItemIdentity {
  const id = safeRead(item, "id");
  const key = safeRead(item, "key");
  const lib = safeRead(item, "libraryID");
  if (
    !id.ok ||
    !Number.isSafeInteger(id.value) ||
    id.value < 1 ||
    !key.ok ||
    typeof key.value !== "string" ||
    !/^[A-Za-z0-9]{8}$/.test(key.value) ||
    !lib.ok ||
    !Number.isSafeInteger(lib.value) ||
    lib.value < 1
  ) {
    fail("native_api_shape_unexpected", "Item identity has an unexpected shape");
  }
  let deleted = false;
  const deletedRead = safeRead(item, "deleted");
  if (deletedRead.ok && typeof deletedRead.value === "boolean") {
    deleted = deletedRead.value;
  }
  let regular = false;
  try {
    regular =
      typeof item.isRegularItem === "function" ? item.isRegularItem() === true : false;
  } catch {
    regular = false;
  }
  return {
    id: id.value,
    key: key.value,
    libraryID: lib.value,
    deleted,
    regular,
  };
}

export interface ResolvedTargetRef {
  index: number;
  key: string;
  item?: any;
  unavailableReason?: string;
}

export async function resolveSelectionTargets(
  z: any,
  libraryID: number,
  selection: BatchSelection,
): Promise<ResolvedTargetRef[]> {
  if (selection.itemKeys !== undefined) {
    let keys = [...selection.itemKeys];
    if (
      selection.collectionKey !== undefined ||
      selection.tag !== undefined ||
      selection.itemType !== undefined
    ) {
      const matching = new Set(
        (await resolveFilterTargets(z, libraryID, selection)).map((t) => t.key),
      );
      keys = keys.filter((key) => matching.has(key));
    }
    const targets: ResolvedTargetRef[] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const item = await lookupItemByKey(z, libraryID, key);
      if (!item) {
        targets.push({ index: i, key, unavailableReason: "target_missing" });
        continue;
      }
      const identity = readItemIdentity(item);
      if (identity.libraryID !== libraryID || identity.key !== key) {
        targets.push({ index: i, key, unavailableReason: "identity_mismatch" });
      } else if (identity.deleted) {
        targets.push({ index: i, key, item, unavailableReason: "target_in_trash" });
      } else if (!identity.regular) {
        targets.push({ index: i, key, item, unavailableReason: "not_regular_item" });
      } else {
        targets.push({ index: i, key, item });
      }
    }
    return targets;
  }
  return await resolveFilterTargets(z, libraryID, selection);
}

async function resolveFilterTargets(
  z: any,
  libraryID: number,
  selection: BatchSelection,
): Promise<ResolvedTargetRef[]> {
  const items = itemsApi(z);
  if (typeof items.getAll !== "function") {
    fail("native_api_unavailable", "Native item enumeration API is unavailable");
  }
  let all: any[];
  try {
    all = await items.getAll(libraryID, false, false, false);
  } catch {
    fail("native_api_unavailable", "Items could not be enumerated");
  }
  if (!Array.isArray(all)) {
    fail("native_api_shape_unexpected", "Item enumeration returned an unexpected shape");
  }
  let collectionID: number | null = null;
  if (selection.collectionKey !== undefined) {
    const collection = await lookupCollectionByKey(
      z,
      libraryID,
      selection.collectionKey,
      true,
    );
    collectionID = collection.id;
  }
  const itemTypeID =
    selection.itemType !== undefined
      ? resolveItemTypeID(z, selection.itemType)
      : null;
  const wantedTag =
    selection.tag !== undefined ? selection.tag.normalize("NFC") : null;
  const seen = new Set<string>();
  const rows: Array<{ key: string; item: any }> = [];
  for (const item of all) {
    if (!item || typeof item !== "object") continue;
    let identity: ItemIdentity;
    try {
      identity = readItemIdentity(item);
    } catch {
      continue;
    }
    if (
      identity.libraryID !== libraryID ||
      identity.deleted ||
      !identity.regular ||
      seen.has(identity.key)
    ) {
      continue;
    }
    if (collectionID !== null || wantedTag !== null) {
      await loadItemData(item);
    }
    if (collectionID !== null) {
      const ids = readCollectionIds(item);
      if (!ids.includes(collectionID)) continue;
    }
    if (wantedTag !== null) {
      const tags = readCanonicalTags(item);
      if (!tags.some((entry) => entry.tag === wantedTag)) continue;
    }
    if (itemTypeID !== null) {
      if (readItemTypeID(z, item) !== itemTypeID) continue;
    }
    seen.add(identity.key);
    rows.push({ key: identity.key, item });
  }
  rows.sort((a, b) => sortUTF16(a.key, b.key));
  if (rows.length > MAX_BATCH_TARGETS) {
    fail("capacity_exceeded", "Selection exceeds the maximum batch target count", {
      matched: rows.length,
      maximum: MAX_BATCH_TARGETS,
    });
  }
  return rows.map((row, index) => ({ index, key: row.key, item: row.item }));
}

function resolveItemTypeID(z: any, name: string): number {
  const types = safeRead(z, "ItemTypes");
  if (
    !types.ok ||
    !types.value ||
    typeof types.value.getID !== "function"
  ) {
    fail("native_api_unavailable", "Zotero item type API is unavailable");
  }
  let id: unknown;
  try {
    id = types.value.getID(name);
  } catch {
    id = null;
  }
  if (!Number.isSafeInteger(id) || (id as number) < 1) {
    fail("invalid_request", "Unknown item type in selection");
  }
  return id as number;
}

export function readItemTypeID(z: any, item: any): number | null {
  const direct = safeRead(item, "itemTypeID");
  if (direct.ok && Number.isSafeInteger(direct.value) && direct.value > 0) {
    return direct.value;
  }
  const name = safeRead(item, "itemType");
  if (name.ok && typeof name.value === "string") {
    try {
      const types = z.ItemTypes;
      const id = typeof types?.getID === "function" ? types.getID(name.value) : null;
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    } catch {
      return null;
    }
  }
  return null;
}

export interface CanonicalTag {
  tag: string;
  type: 0 | 1;
}

export function readCanonicalTags(item: any): CanonicalTag[] {
  let raw: unknown;
  try {
    raw = typeof item.getTags === "function" ? item.getTags() : null;
  } catch {
    fail("native_api_shape_unexpected", "Item tags could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
  }
  const seen = new Set<string>();
  const out: CanonicalTag[] = [];
  for (const row of raw) {
    const tag = safeRead(row, "tag");
    const type = safeRead(row, "type");
    if (
      !tag.ok ||
      typeof tag.value !== "string" ||
      tag.value.length === 0 ||
      tag.value.length > 255
    ) {
      fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
    }
    let normalizedType: 0 | 1;
    if (
      type.value === undefined ||
      type.value === null ||
      type.value === 0 ||
      type.value === "0"
    ) {
      normalizedType = 0;
    } else if (type.value === 1 || type.value === "1") {
      normalizedType = 1;
    } else {
      fail("native_api_shape_unexpected", "Item tags had an unexpected shape");
    }
    const normalized = String(tag.value).normalize("NFC");
    if (seen.has(normalized)) {
      fail("native_api_shape_unexpected", "Item tags contain duplicates");
    }
    seen.add(normalized);
    out.push({ tag: normalized, type: normalizedType });
  }
  out.sort(tagsCompare);
  return out;
}

export function tagsCompare(a: CanonicalTag, b: CanonicalTag): number {
  if (a.tag !== b.tag) return sortUTF16(a.tag, b.tag);
  return a.type - b.type;
}

export function readCollectionIds(item: any): number[] {
  let raw: unknown;
  try {
    raw = typeof item.getCollections === "function" ? item.getCollections() : null;
  } catch {
    fail("native_api_shape_unexpected", "Item collection membership could not be read");
  }
  if (!Array.isArray(raw)) {
    fail("native_api_shape_unexpected", "Item collections had an unexpected shape");
  }
  const ids: number[] = [];
  for (const id of raw) {
    if (!Number.isSafeInteger(id) || id < 1) {
      fail("native_api_shape_unexpected", "Item collections had an unexpected shape");
    }
    if (!ids.includes(id)) ids.push(id);
  }
  ids.sort((a, b) => a - b);
  return ids;
}

export interface CollectionRef {
  id: number;
  key: string;
  deleted: boolean;
}

export async function lookupCollectionByKey(
  z: any,
  libraryID: number,
  key: string,
  asInvalidRequest = false,
): Promise<CollectionRef> {
  const collections = safeRead(z, "Collections");
  if (!collections.ok || !collections.value) {
    fail("native_api_unavailable", "Zotero collections API is unavailable");
  }
  const api = collections.value;
  let raw: any = null;
  try {
    if (typeof api.getByLibraryAndKeyAsync === "function") {
      raw = await api.getByLibraryAndKeyAsync(libraryID, key);
    } else if (typeof api.getByLibraryAndKey === "function") {
      raw = await api.getByLibraryAndKey(libraryID, key);
    } else {
      fail("native_api_unavailable", "Native collection lookup API is unavailable");
    }
  } catch (error) {
    if (isBatchTaskError(error)) throw error;
    fail("native_api_unavailable", "Collection lookup failed");
  }
  if (!raw || typeof raw !== "object") {
    if (asInvalidRequest) fail("invalid_request", "Target collection was not found");
    fail("collection_not_found", "Target collection was not found");
  }
  const id = safeRead(raw, "id");
  const collKey = safeRead(raw, "key");
  let deleted = false;
  const delRead = safeRead(raw, "deleted");
  if (delRead.ok && typeof delRead.value === "boolean") deleted = delRead.value;
  if (
    !Number.isSafeInteger(id.value) ||
    id.value < 1 ||
    !collKey.ok ||
    typeof collKey.value !== "string"
  ) {
    fail("native_api_shape_unexpected", "Collection identity had an unexpected shape");
  }
  if (deleted) {
    if (asInvalidRequest) fail("invalid_request", "Target collection is in the trash");
    fail("collection_not_found", "Target collection is in the trash");
  }
  return { id: id.value as number, key: collKey.value as string, deleted };
}

export function noteMarker(requestId: string): string {
  return `<!--zm-batch-request:${requestId}-->`;
}

export function buildNoteHtml(
  operation: Extract<NormalizedOperation, { type: "add_note" }>,
  requestId: string,
): string {
  let base: string;
  if (operation.contentFormat === "markdown") {
    try {
      base = markdownToNoteHtmlStrict(operation.content);
    } catch (error) {
      if (error instanceof Error) fail("invalid_request", "Note content could not be converted");
      throw error;
    }
    if (!base) fail("invalid_request", "Note content could not be converted");
  } else {
    base = operation.content;
  }
  base = base.trim();
  if (!/<[A-Za-z][^<>]*>/.test(base)) {
    fail("invalid_request", "Note content must contain an HTML element");
  }
  const html = noteMarker(requestId) + base;
  if (html.length > 200000) {
    fail("invalid_request", "Final note HTML is too long");
  }
  return html;
}

export interface NoteObservation {
  stateDigest: string;
  afterMatched: boolean;
  markerMatched: boolean;
  markerConflict: boolean;
  noteKey: string | null;
  noteID: number | null;
  noteDigest: string | null;
  noteCount: number;
}

export async function observeNotes(
  z: any,
  item: any,
  requestId: string,
  expectedHtmlDigest: string | null,
): Promise<NoteObservation> {
  await loadItemData(item);
  let noteIDs: unknown;
  try {
    noteIDs = typeof item.getNotes === "function" ? item.getNotes() : [];
  } catch {
    fail("native_api_shape_unexpected", "Child notes could not be read");
  }
  if (!Array.isArray(noteIDs)) {
    fail("native_api_shape_unexpected", "Child notes had an unexpected shape");
  }
  const sorted = [...noteIDs]
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .sort((a, b) => (a as number) - (b as number)) as number[];
  const entries: Array<[string, string]> = [];
  let markerNoteKey: string | null = null;
  let markerNoteID: number | null = null;
  let markerNoteDigest: string | null = null;
  const marker = `zm-batch-request:${requestId}-->`;
  for (const noteID of sorted) {
    let note: any;
    try {
      note = await readFreshItem(z, noteID);
    } catch (error) {
      if (isBatchTaskError(error)) throw error;
      fail("native_api_unavailable", "Child note could not be read");
    }
    if (!note) continue;
    const deleted = safeRead(note, "deleted");
    if (deleted.ok && deleted.value === true) continue;
    const keyRead = safeRead(note, "key");
    if (typeof note.getNote !== "function") {
      fail("native_api_shape_unexpected", "Child note API is unavailable");
    }
    let html: unknown;
    try {
      html = note.getNote();
    } catch {
      fail("native_api_shape_unexpected", "Child note content could not be read");
    }
    if (typeof html !== "string") {
      fail("native_api_shape_unexpected", "Child note content had an unexpected shape");
    }
    const digest = digest32(html);
    const key = typeof keyRead.value === "string" ? keyRead.value : String(noteID);
    entries.push([key, digest]);
    if (html.includes(marker)) {
      markerNoteKey = key;
      markerNoteID = noteID;
      markerNoteDigest = digest;
    }
  }
  entries.sort((a, b) => sortUTF16(a[0], b[0]));
  const stateDigest = digestValue(entries);
  const markerMatched = markerNoteKey !== null;
  const afterMatched =
    markerMatched &&
    expectedHtmlDigest !== null &&
    markerNoteDigest === expectedHtmlDigest;
  return {
    stateDigest,
    afterMatched,
    markerMatched,
    markerConflict: markerMatched && !afterMatched,
    noteKey: markerNoteKey,
    noteID: markerNoteID,
    noteDigest: markerNoteDigest,
    noteCount: entries.length,
  };
}

export function computeExpectedTags(
  action: "add" | "remove",
  before: CanonicalTag[],
  requested: Array<{ tag: string; type: 0 | 1; typed: boolean }>,
): { after: CanonicalTag[]; conflict: string | null } {
  if (action === "add") {
    const map = new Map<string, 0 | 1>();
    for (const entry of before) map.set(entry.tag, entry.type);
    for (const entry of requested) {
      if (map.has(entry.tag)) {
        if (map.get(entry.tag) !== entry.type) {
          return { after: before, conflict: "tag_type_conflict" };
        }
      } else {
        map.set(entry.tag, entry.type);
      }
    }
    const after = [...map.entries()]
      .map(([tag, type]) => ({ tag, type }))
      .sort(tagsCompare);
    return { after, conflict: null };
  }
  const removeAny = new Set<string>();
  const removeTyped = new Map<string, 0 | 1>();
  for (const entry of requested) {
    if (entry.typed) removeTyped.set(entry.tag, entry.type);
    else removeAny.add(entry.tag);
  }
  const after = before
    .filter((entry) => {
      if (removeAny.has(entry.tag)) return false;
      if (removeTyped.has(entry.tag) && removeTyped.get(entry.tag) === entry.type) {
        return false;
      }
      return true;
    })
    .sort(tagsCompare);
  return { after, conflict: null };
}

export function fieldCurrentValue(item: any, field: string): string {
  let value: unknown;
  try {
    value = item.getField(field);
  } catch {
    fail("native_api_shape_unexpected", "Item field could not be read");
  }
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") return String(value);
  return value;
}

export function dateModifiedOf(item: any): string | null {
  const read = safeRead(item, "dateModified");
  if (read.ok && typeof read.value === "string") return read.value;
  return null;
}

export function fieldValidForType(
  z: any,
  field: string,
  itemTypeID: number | null,
): boolean {
  const api = safeRead(z, "ItemFields");
  if (!api.ok || !api.value) {
    fail("native_api_unavailable", "Zotero item field API is unavailable");
  }
  const fields = api.value;
  if (
    typeof fields.getID !== "function" ||
    typeof fields.isValidForType !== "function"
  ) {
    fail("native_api_unavailable", "Zotero item field API is unavailable");
  }
  let fieldID: unknown;
  try {
    fieldID = fields.getID(field);
  } catch {
    fieldID = null;
  }
  if (!Number.isSafeInteger(fieldID) || (fieldID as number) < 1) return false;
  if (itemTypeID === null) return false;
  try {
    return fields.isValidForType(fieldID as number, itemTypeID) === true;
  } catch {
    fail("native_api_shape_unexpected", "Item field validity could not be checked");
  }
}

export function makeTarget(
  index: number,
  key: string,
  itemID: number | null,
  requestId: string,
  status: TargetStatus,
  reasonCode: string | null,
  initial: Json,
  after: Json,
  result: Json = {},
): BatchTarget {
  return {
    index,
    key,
    itemID,
    requestId,
    status,
    reasonCode,
    failureKind:
      status === "conflict"
        ? "conflict"
        : status === "failed"
          ? "permanent"
          : null,
    attempts: 0,
    verified: status === "verified",
    changed: null,
    verifiedVia: status === "verified" ? "existing_marker" : null,
    initial,
    after,
    result,
    lastError: null,
    verifiedAt: status === "verified" ? new Date().toISOString() : null,
  };
}

export interface PlannedTarget {
  target: BatchTarget;
  publicItem: Json;
}

function publicPlanned(
  index: number,
  key: string,
  itemID: number | null,
  requestId: string,
  planned: "change" | "no_change" | "conflict",
  reasonCode: string | null,
  changes: string[] = [],
): Json {
  return {
    index,
    key,
    itemID,
    requestId,
    planned,
    reasonCode,
    changes,
  };
}

async function planSingleTarget(
  z: any,
  libraryID: number,
  operation: NormalizedOperation,
  ref: ResolvedTargetRef,
  requestId: string,
): Promise<PlannedTarget> {
  const { index, key } = ref;
  if (ref.unavailableReason || !ref.item) {
    const reason = ref.unavailableReason ?? "target_missing";
    return {
      target: makeTarget(
        index,
        key,
        null,
        requestId,
        "conflict",
        reason,
        {},
        {},
      ),
      publicItem: publicPlanned(index, key, null, requestId, "conflict", reason),
    };
  }
  const item = ref.item;
  const identity = readItemIdentity(item);
  const itemID = identity.id;

  if (operation.type === "add_note") {
    const html = buildNoteHtml(operation, requestId);
    const htmlDigest = digest32(html);
    const obs = await observeNotes(z, item, requestId, htmlDigest);
    const initial = { stateDigest: obs.stateDigest, noteCount: obs.noteCount };
    const after = { htmlDigest, marker: noteMarker(requestId) };
    if (obs.markerConflict) {
      return {
        target: makeTarget(
          index,
          key,
          itemID,
          requestId,
          "conflict",
          "marker_content_mismatch",
          initial,
          after,
        ),
        publicItem: publicPlanned(
          index,
          key,
          itemID,
          requestId,
          "conflict",
          "marker_content_mismatch",
        ),
      };
    }
    if (obs.afterMatched) {
      return {
        target: makeTarget(
          index,
          key,
          itemID,
          requestId,
          "skipped",
          "already_applied",
          initial,
          after,
          { noteKey: obs.noteKey, noteID: obs.noteID, changedFields: ["note"] },
        ),
        publicItem: publicPlanned(
          index,
          key,
          itemID,
          requestId,
          "no_change",
          "already_applied",
          ["note"],
        ),
      };
    }
    return {
      target: makeTarget(
        index,
        key,
        itemID,
        requestId,
        "pending",
        null,
        initial,
        after,
      ),
      publicItem: publicPlanned(index, key, itemID, requestId, "change", null, [
        "note",
      ]),
    };
  }

  if (operation.type === "add_tag" || operation.type === "remove_tag") {
    await loadItemData(item);
    const before = readCanonicalTags(item);
    const action = operation.type === "add_tag" ? "add" : "remove";
    const { after, conflict } = computeExpectedTags(action, before, operation.tags);
    const initial = { tags: before, stateDigest: digestValue(before) };
    const afterData = { tags: after, stateDigest: digestValue(after) };
    if (conflict) {
      return {
        target: makeTarget(
          index,
          key,
          itemID,
          requestId,
          "conflict",
          conflict,
          initial,
          afterData,
        ),
        publicItem: publicPlanned(index, key, itemID, requestId, "conflict", conflict),
      };
    }
    const changed = digestValue(before) !== digestValue(after);
    if (!changed) {
      return {
        target: makeTarget(
          index,
          key,
          itemID,
          requestId,
          "skipped",
          "no_change",
          initial,
          afterData,
        ),
        publicItem: publicPlanned(
          index,
          key,
          itemID,
          requestId,
          "no_change",
          "no_change",
        ),
      };
    }
    return {
      target: makeTarget(
        index,
        key,
        itemID,
        requestId,
        "pending",
        null,
        initial,
        afterData,
      ),
      publicItem: publicPlanned(index, key, itemID, requestId, "change", null, [
        "tags",
      ]),
    };
  }

  if (
    operation.type === "add_to_collection" ||
    operation.type === "remove_from_collection"
  ) {
    const collection = await lookupCollectionByKey(
      z,
      libraryID,
      operation.collectionKey,
      true,
    );
    await loadItemData(item);
    const beforeIds = readCollectionIds(item);
    const has = beforeIds.includes(collection.id);
    const afterIds = has
      ? beforeIds
      : [...beforeIds, collection.id].sort((a, b) => a - b);
    const nextIds = has
      ? beforeIds.filter((id) => id !== collection.id)
      : beforeIds;
    const initial = {
      collectionIds: beforeIds,
      stateDigest: digestValue(beforeIds),
      collectionID: collection.id,
      collectionKey: collection.key,
    };
    const afterData = {
      collectionIds:
        operation.type === "add_to_collection" ? afterIds : nextIds,
      stateDigest: digestValue(
        operation.type === "add_to_collection" ? afterIds : nextIds,
      ),
      collectionID: collection.id,
      collectionKey: collection.key,
    };
    if (beforeIds.length === afterData.collectionIds.length) {
      return {
        target: makeTarget(
          index,
          key,
          itemID,
          requestId,
          "skipped",
          "no_change",
          initial,
          afterData,
        ),
        publicItem: publicPlanned(
          index,
          key,
          itemID,
          requestId,
          "no_change",
          "no_change",
        ),
      };
    }
    return {
      target: makeTarget(
        index,
        key,
        itemID,
        requestId,
        "pending",
        null,
        initial,
        afterData,
      ),
      publicItem: publicPlanned(index, key, itemID, requestId, "change", null, [
        "collections",
      ]),
    };
  }

  // update_metadata
  const itemTypeID = readItemTypeID(z, item);
  const values: Record<string, string> = {};
  const afterValues: Record<string, string> = {};
  const changedFields: string[] = [];
  let invalidField: string | null = null;
  const metadataOp = operation as Extract<NormalizedOperation, { type: "update_metadata" }>;
  for (const entry of metadataOp.fields) {
    if (!fieldValidForType(z, entry.field, itemTypeID)) {
      invalidField = entry.field;
      break;
    }
    const current = fieldCurrentValue(item, entry.field);
    values[entry.field] = current;
    afterValues[entry.field] = entry.value;
    if (current !== entry.value) changedFields.push(entry.field);
  }
  if (invalidField !== null) {
    return {
      target: makeTarget(
        index,
        key,
        itemID,
        requestId,
        "skipped",
        "field_not_valid_for_type",
        {},
        {},
        { changedFields: [] },
      ),
      publicItem: publicPlanned(
        index,
        key,
        itemID,
        requestId,
        "no_change",
        "field_not_valid_for_type",
      ),
    };
  }
  const dateModified = dateModifiedOf(item);
  const initial = {
    values,
    dateModified,
    stateDigest: digestValue({ values, dateModified }),
  };
  const afterData = { values: afterValues, changedFields };
  if (changedFields.length === 0) {
    return {
      target: makeTarget(
        index,
        key,
        itemID,
        requestId,
        "skipped",
        "no_change",
        initial,
        afterData,
        { changedFields: [] },
      ),
      publicItem: publicPlanned(
        index,
        key,
        itemID,
        requestId,
        "no_change",
        "no_change",
      ),
    };
  }
  return {
    target: makeTarget(
      index,
      key,
      itemID,
      requestId,
      "pending",
      null,
      initial,
      afterData,
      { changedFields },
    ),
    publicItem: publicPlanned(
      index,
      key,
      itemID,
      requestId,
      "change",
      null,
      changedFields,
    ),
  };
}

export interface BatchPreviewInternal {
  libraryID: number;
  operation: NormalizedOperation;
  selection: BatchSelection;
  scopeDigest: string;
  planDigest: string;
  keysDigest: string;
  targets: BatchTarget[];
  publicItems: Json[];
  summary: Json;
}

export async function buildBatchPreview(
  z: any,
  libraryID: number,
  operationRaw: unknown,
  selectionRaw: unknown,
): Promise<BatchPreviewInternal> {
  const operation = normalizeBatchOperation(operationRaw);
  const selection = parseBatchSelection(selectionRaw);
  const resolved = await resolveSelectionTargets(z, libraryID, selection);
  if (resolved.length === 0) {
    fail("invalid_request", "Selection matched no targets");
  }
  if (resolved.length > MAX_BATCH_TARGETS) {
    fail("capacity_exceeded", "Selection exceeds the maximum batch target count");
  }
  const keys = resolved.map((entry) => entry.key);
  const scopeDigest = digestValue({
    v: 1,
    libraryID,
    operation,
    selection,
    keys,
  });
  const targets: BatchTarget[] = [];
  const publicItems: Json[] = [];
  for (let i = 0; i < resolved.length; i++) {
    const requestId = requestIdForTarget(scopeDigest, i);
    const planned = await planSingleTarget(
      z,
      libraryID,
      operation,
      resolved[i],
      requestId,
    );
    targets.push(planned.target);
    publicItems.push(planned.publicItem);
  }
  const keysDigest = digestValue(keys);
  const planDigest = digestValue({
    v: 1,
    libraryID,
    operation,
    selection,
    keysDigest,
    targets: targets.map((target) => ({
      key: target.key,
      itemID: target.itemID,
      requestId: target.requestId,
      status: target.status,
      reasonCode: target.reasonCode,
      initial: target.initial,
      after: target.after,
      result: target.result,
    })),
  });
  const summary = {
    total: publicItems.length,
    plannedChange: publicItems.filter((item) => item.planned === "change").length,
    noChange: publicItems.filter((item) => item.planned === "no_change").length,
    conflict: publicItems.filter((item) => item.planned === "conflict").length,
    estimatedAffected: publicItems.filter((item) => item.planned === "change").length,
    irreversible: 0,
  };
  return {
    libraryID,
    operation,
    selection,
    scopeDigest,
    planDigest,
    keysDigest,
    targets,
    publicItems,
    summary,
  };
}

export function publicPreview(
  z: any,
  preview: BatchPreviewInternal,
  libraryEditable: boolean | null,
): Json {
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    version: 1,
    libraryID: preview.libraryID,
    libraryEditable,
    operation: operationPublic(preview.operation),
    selection: preview.selection,
    snapshot: {
      expectedCount: preview.targets.length,
      uniqueKeys: preview.targets.length,
      keysDigest: preview.keysDigest,
      capturedAt: new Date().toISOString(),
    },
    summary: preview.summary,
    protectedFields: [...PROTECTED_FIELDS_LIST],
    protectedTags: [...PROTECTED_TAG_NAMES],
    irreversibleItems: [],
    rollback: {
      supported: true,
      previewRequired: true,
      conflictPolicy: "preserve_later_manual_changes",
    },
    unsupportedOperations: ["delete", "merge", "permanent_erase"],
    limits: {
      maxTargets: MAX_BATCH_TARGETS,
      operationContentDigest: operationDigest(preview.operation),
    },
    previewDigest: preview.planDigest,
    items: preview.publicItems,
    warnings: [
      "preview_is_read_only",
      "start_requires_matching_expectedDigest",
      "new_items_after_start_are_not_included",
    ],
  };
}

export function operationDigest(operation: NormalizedOperation): string {
  return digest32(stableCanonical(operation));
}

export function operationPublic(operation: NormalizedOperation): Json {
  if (operation.type === "add_note") {
    const html =
      operation.contentFormat === "markdown"
        ? markdownToNoteHtmlStrict(operation.content)
        : operation.content;
    return {
      type: operation.type,
      contentFormat: operation.contentFormat,
      contentLength: operation.content.length,
      contentDigest: digest32(operation.content),
      htmlDigest: digest32(html.trim()),
    };
  }
  if (operation.type === "add_tag" || operation.type === "remove_tag") {
    return {
      type: operation.type,
      tags: operation.tags.map((entry) => ({
        tag: entry.tag,
        type: entry.type,
        ...(entry.typed ? { typed: true } : {}),
      })),
    };
  }
  if (
    operation.type === "add_to_collection" ||
    operation.type === "remove_from_collection"
  ) {
    return { type: operation.type, collectionKey: operation.collectionKey };
  }
  const metadataOp = operation as Extract<NormalizedOperation, { type: "update_metadata" }>;
  return {
    type: metadataOp.type,
    fields: metadataOp.fields.map((entry) => ({ ...entry })),
  };
}

export function isNoteOperation(
  operation: Json,
): operation is { type: "add_note"; contentFormat: "html" | "markdown"; content: string } {
  return operation?.type === "add_note";
}

export function hasExpectedAfter(operation: Json): boolean {
  return (
    operation?.type === "add_tag" ||
    operation?.type === "remove_tag" ||
    operation?.type === "add_to_collection" ||
    operation?.type === "remove_from_collection"
  );
}
