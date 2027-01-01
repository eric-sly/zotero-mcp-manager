/**
 * Batch task engine (2.2c/2.2d): controlled background chunks, per-target
 * write + independent read-back, crash-recovery via state observation,
 * classification (retryable / permanent / permission / conflict / unknown)
 * and task control actions.
 *
 * Invariants:
 * - A target is marked in_flight and persisted BEFORE any library write.
 * - After a write, an independent fresh read-back must equal the expected
 *   state; otherwise compensation is attempted and the target is not counted
 *   as verified.
 * - On recovery, an in_flight target is re-observed: initial state -> write,
 *   expected after state -> verified by read-back, anything else -> unknown
 *   (never silently treated as success).
 */

import {
  DEFAULT_BATCH_SIZE,
  batchIntentDigest,
  digest32,
  digestValue,
  fail,
  isBatchTaskError,
  isCallableObject,
  isPlainObject,
  normalizeBatchOperation,
  normalizeStoredOperation,
  parseBatchSelection,
  stableCanonical,
  type BatchSelection,
  type FailureKind,
  type NormalizedOperation,
  type TaskState,
} from "./batchTaskModel";
import {
  buildBatchPreview,
  buildNoteHtml,
  dateModifiedOf,
  fieldCurrentValue,
  fieldValidForType,
  loadItemData,
  lookupCollectionByKey,
  lookupItemByKey,
  observeNotes,
  readCanonicalTags,
  readCollectionIds,
  readFreshItem,
  readItemIdentity,
  readItemTypeID,
  requireEditableLibrary,
  resolveBatchLibrary,
} from "./batchTaskScope";
import {
  batchTaskHooks,
  computeCounts,
  effectiveState,
  makeRoomForTask,
  utf8ByteLength,
  normalizeStaleRunning,
  readBatchStore,
  summarizeTask,
  withStoreLock,
  writeBatchStore,
  type BatchStore,
  type BatchTarget,
  type BatchTaskRecord,
} from "./batchTaskStore";
import { isWriteEnabled } from "./toolAccess";
import {
  executeTagWrite,
  isTagWriteError,
  parseTagWriteRequest,
} from "./tagWrite";
import {
  handleAddItemsToCollection,
  handleRemoveItemsFromCollection,
} from "./apiHandlers";

type Json = Record<string, any>;

let PROCESS_RUN_ID = randomHex(16);
let batchShuttingDown = false;

export function isBatchTaskShuttingDown(): boolean {
  return batchShuttingDown;
}

/**
 * Called from the plugin shutdown hook before Zotero tears down its database
 * and caches. Stops the background pump, marks tasks owned by this process as
 * interrupted, and lets any in-flight target be resolved by read-back on the
 * next start instead of writing false conflicts during shutdown.
 */
export function shutdownBatchTasks(): void {
  if (batchShuttingDown) return;
  batchShuttingDown = true;
  clearBatchTaskPumpsForTests();
  try {
    const z = (globalThis as any).Zotero;
    if (!isCallableObject(z)) return;
    const store = readBatchStore(z);
    let changed = false;
    for (const task of store.tasks) {
      if (task.state === "running" && task.runId === PROCESS_RUN_ID) {
        task.state = "interrupted";
        task.runId = null;
        task.stateReason = "process_shutdown";
        task.updatedAt = nowIso();
        changed = true;
      }
    }
    if (changed) {
      writeBatchStore(z, store, { reason: "shutdown" });
    }
  } catch {
    // Shutdown must never throw; persisted pre-shutdown state remains recoverable.
  }
}

function randomHex(length: number): string {
  let out = "";
  while (out.length < length) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out;
}

export function currentRunId(): string {
  return PROCESS_RUN_ID;
}

function nowIso(): string {
  return new Date().toISOString();
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function getZ(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Zotero API is unavailable");
  }
  return z;
}

function requireWriteEnabled(): void {
  let enabled = false;
  try {
    enabled = isWriteEnabled();
  } catch {
    enabled = false;
  }
  if (!enabled) fail("write_disabled", "Write operations are disabled");
}

function scheduleNext(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms);
  const anyTimer = timer as any;
  if (anyTimer && typeof anyTimer.unref === "function") anyTimer.unref();
  return timer;
}

// ---------------------------------------------------------------------------
// Target observation and recovery classification
// ---------------------------------------------------------------------------

export interface TargetObservation {
  available: boolean;
  reasonCode: string | null;
  match: "initial" | "after" | "other";
  data: Json;
  afterInfo: Json;
  item: any | null;
}

function unavailable(reasonCode: string): TargetObservation {
  return {
    available: false,
    reasonCode,
    match: "other",
    data: {},
    afterInfo: {},
    item: null,
  };
}

export async function observeTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<TargetObservation> {
  const operation = task.operation as NormalizedOperation;
  let item: any = null;
  if (target.itemID !== null) {
    try {
      item = await readFreshItem(z, target.itemID);
    } catch {
      item = null;
    }
  }
  if (!item) {
    try {
      item = await lookupItemByKey(z, task.libraryID, target.key);
    } catch (error) {
      if (isBatchTaskError(error)) throw error;
      fail("native_api_unavailable", "Target lookup failed");
    }
  }
  if (!item) return unavailable("target_missing");
  let identity;
  try {
    identity = readItemIdentity(item);
  } catch {
    return unavailable("identity_mismatch");
  }
  if (identity.libraryID !== task.libraryID || identity.key !== target.key) {
    return unavailable("identity_mismatch");
  }
  if (identity.deleted) return unavailable("target_in_trash");
  if (!identity.regular) return unavailable("not_regular_item");

  if (operation.type === "add_note") {
    const html = buildNoteHtml(operation, target.requestId);
    const htmlDigest = digest32(html);
    const obs = await observeNotes(z, item, target.requestId, htmlDigest);
    if (obs.markerConflict) {
      return {
        available: true,
        reasonCode: "marker_content_mismatch",
        match: "other",
        data: { ...obs },
        afterInfo: {},
        item,
      };
    }
    const initialDigest = target.initial.stateDigest;
    const match =
      obs.stateDigest === initialDigest
        ? "initial"
        : obs.afterMatched
          ? "after"
          : "other";
    return {
      available: true,
      reasonCode: null,
      match,
      data: { ...obs },
      afterInfo: { noteKey: obs.noteKey, noteID: obs.noteID },
      item,
    };
  }

  if (operation.type === "add_tag" || operation.type === "remove_tag") {
    await loadItemData(item);
    const tags = readCanonicalTags(item);
    const stateDigest = digestValue(tags);
    const match =
      stateDigest === target.initial.stateDigest
        ? "initial"
        : stateDigest === target.after.stateDigest
          ? "after"
          : "other";
    return {
      available: true,
      reasonCode: null,
      match,
      data: { tags },
      afterInfo: {},
      item,
    };
  }

  if (
    operation.type === "add_to_collection" ||
    operation.type === "remove_from_collection"
  ) {
    let collection;
    try {
      collection = await lookupCollectionByKey(
        z,
        task.libraryID,
        operation.collectionKey,
      );
    } catch (error) {
      if (isBatchTaskError(error) && error.code === "collection_not_found") {
        return unavailable("collection_unavailable");
      }
      throw error;
    }
    await loadItemData(item);
    const ids = readCollectionIds(item);
    const stateDigest = digestValue(ids);
    const match =
      stateDigest === target.initial.stateDigest
        ? "initial"
        : stateDigest === target.after.stateDigest
          ? "after"
          : "other";
    return {
      available: true,
      reasonCode: null,
      match,
      data: { collectionIds: ids, collectionID: collection.id },
      afterInfo: {},
      item,
    };
  }

  // update_metadata
  await loadItemData(item);
  const itemTypeID = readItemTypeID(z, item);
  const values: Record<string, string> = {};
  for (const entry of (operation as Extract<NormalizedOperation, { type: "update_metadata" }>).fields) {
    if (!fieldValidForType(z, entry.field, itemTypeID)) {
      return unavailable("field_not_valid_for_type");
    }
    values[entry.field] = fieldCurrentValue(item, entry.field);
  }
  const dateModified = dateModifiedOf(item);
  const stateDigest = digestValue({ values, dateModified });
  const afterValuesMatch =
    stableCanonical(values) === stableCanonical(target.after.values ?? {});
  const match =
    stateDigest === target.initial.stateDigest
      ? "initial"
      : afterValuesMatch
        ? "after"
        : "other";
  return {
    available: true,
    reasonCode: null,
    match,
    data: { values, dateModified },
    afterInfo: {},
    item,
  };
}

function resultBase(): Json {
  return {
    status: "failed" as const,
    reasonCode: null as string | null,
    failureKind: null as FailureKind | null,
    verified: false,
    changed: false,
    verifiedVia: null,
    errorCode: null as string | null,
    resultPatch: {} as Json,
  };
}

function verifiedUpdate(
  via: "write_readback" | "recovery_readback",
  resultPatch: Json,
): Json {
  return {
    ...resultBase(),
    status: "verified",
    verified: true,
    changed: true,
    verifiedVia: via,
    resultPatch,
  };
}

function skippedUpdate(reasonCode: string): Json {
  return {
    ...resultBase(),
    status: "skipped",
    reasonCode,
    changed: false,
  };
}

function conflictUpdate(reasonCode: string, resultPatch: Json = {}): Json {
  return {
    ...resultBase(),
    status: "conflict",
    reasonCode,
    failureKind: "conflict",
    errorCode: reasonCode,
    resultPatch,
  };
}

function failedUpdate(
  code: string,
  kind: FailureKind,
  resultPatch: Json = {},
): Json {
  return {
    ...resultBase(),
    status: "failed",
    reasonCode: code,
    failureKind: kind,
    errorCode: code,
    resultPatch,
  };
}

// ---------------------------------------------------------------------------
// Per-operation native write + independent read-back + compensation
// ---------------------------------------------------------------------------

async function freshWritableItem(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<any> {
  let fresh: any = null;
  if (target.itemID !== null) {
    try {
      fresh = await readFreshItem(z, target.itemID);
    } catch {
      fresh = null;
    }
  }
  if (!fresh) {
    fresh = await lookupItemByKey(z, task.libraryID, target.key);
    if (fresh) await loadItemData(fresh);
  }
  if (!fresh) fail("target_missing", "Target item is no longer available");
  const identity = readItemIdentity(fresh);
  if (
    identity.libraryID !== task.libraryID ||
    identity.key !== target.key ||
    (target.itemID !== null && identity.id !== target.itemID)
  ) {
    fail("identity_mismatch", "Target identity changed");
  }
  if (identity.deleted) fail("target_in_trash", "Target item is in the trash");
  if (!identity.regular) fail("not_regular_item", "Target is not a regular item");
  return fresh;
}

async function writeTagTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
  operation: Extract<NormalizedOperation, { type: "add_tag" | "remove_tag" }>,
): Promise<Json> {
  const action = operation.type === "add_tag" ? "add" : "remove";
  const tagsArg = operation.tags.map((entry) =>
    entry.typed ? { tag: entry.tag, type: entry.type } : entry.tag,
  );
  let result: Json;
  try {
    const req = parseTagWriteRequest({
      action,
      libraryID: task.libraryID,
      itemKey: target.key,
      tags: tagsArg,
    });
    result = await executeTagWrite(req);
  } catch (error) {
    if (isTagWriteError(error)) {
      const code = error.code;
      if (
        code === "library_not_editable" ||
        code === "library_permission_unknown"
      ) {
        return failedUpdate(code, "permission");
      }
      if (code === "target_missing" || code === "item_not_found") {
        return conflictUpdate("target_missing");
      }
      if (code === "tag_type_conflict") {
        return conflictUpdate("object_conflict");
      }
      if (code === "recovery_failed") {
        return failedUpdate("recovery_failed", "unknown", {
          note: "tag_write_recovery_unconfirmed",
        });
      }
      if (code === "native_api_shape_unexpected") {
        return failedUpdate(code, "permanent");
      }
      if (
        code === "native_api_unavailable" ||
        code === "write_failed" ||
        code === "readback_mismatch"
      ) {
        return failedUpdate(code, "retryable");
      }
      return failedUpdate("write_failed", "retryable");
    }
    return failedUpdate("write_failed", "retryable");
  }
  // Independent fresh read-back.
  let obs: TargetObservation;
  try {
    obs = await observeTarget(z, task, target);
  } catch {
    obs = unavailable("readback_failed");
  }
  if (obs.available && obs.match === "after") {
    return verifiedUpdate("write_readback", {
      changedFields: ["tags"],
      tagCountBefore: Array.isArray(target.initial.tags)
        ? target.initial.tags.length
        : null,
      tagCountAfter: Array.isArray(target.after.tags)
        ? target.after.tags.length
        : null,
    });
  }
  // Compensation: restore exact initial tags natively.
  const restored = await restoreTags(z, task, target);
  if (restored) return failedUpdate("readback_mismatch", "retryable");
  return failedUpdate("recovery_failed", "unknown", {
    note: "tag_write_compensation_unconfirmed",
  });
}

async function restoreTags(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<boolean> {
  try {
    const fresh = await freshWritableItem(z, task, target);
    const before = target.initial.tags;
    if (!Array.isArray(before)) return false;
    fresh.setTags(before.map((entry: any) => ({ tag: entry.tag, type: entry.type })));
    await fresh.saveTx();
    let readback: any = null;
    if (target.itemID !== null) {
      try {
        readback = await readFreshItem(z, target.itemID);
      } catch {
        readback = null;
      }
    }
    if (!readback) readback = await lookupItemByKey(z, task.libraryID, target.key);
    if (!readback) return false;
    const tags = readCanonicalTags(readback);
    return digestValue(tags) === target.initial.stateDigest;
  } catch {
    return false;
  }
}

async function writeCollectionTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
  operation: Extract<
    NormalizedOperation,
    { type: "add_to_collection" | "remove_from_collection" }
  >,
): Promise<Json> {
  const collectionKey = operation.collectionKey;
  const add = operation.type === "add_to_collection";
  try {
    const response = add
      ? await handleAddItemsToCollection(
          { 1: collectionKey },
          { itemKeys: [target.key], libraryID: task.libraryID },
        )
      : await handleRemoveItemsFromCollection(
          { 1: collectionKey },
          { itemKeys: [target.key], libraryID: task.libraryID },
        );
    if (response.status !== 200) {
      let obs: TargetObservation | null = null;
      try {
        obs = await observeTarget(z, task, target);
      } catch {
        obs = null;
      }
      if (obs && obs.available && obs.match === "after") {
        return verifiedUpdate("write_readback", { changedFields: ["collections"] });
      }
      if (obs && obs.available && obs.match === "initial") {
        return failedUpdate("write_failed", "retryable");
      }
      if (obs && obs.available) {
        return conflictUpdate("object_conflict");
      }
      return failedUpdate("write_failed", "retryable");
    }
  } catch {
    return failedUpdate("write_failed", "retryable");
  }
  let obs: TargetObservation;
  try {
    obs = await observeTarget(z, task, target);
  } catch {
    obs = unavailable("readback_failed");
  }
  if (obs.available && obs.match === "after") {
    return verifiedUpdate("write_readback", { changedFields: ["collections"] });
  }
  // Compensation: inverse membership call.
  let restored = false;
  try {
    const response = add
      ? await handleRemoveItemsFromCollection(
          { 1: collectionKey },
          { itemKeys: [target.key], libraryID: task.libraryID },
        )
      : await handleAddItemsToCollection(
          { 1: collectionKey },
          { itemKeys: [target.key], libraryID: task.libraryID },
        );
    restored = response.status === 200;
    if (restored) {
      const check = await lookupItemByKey(z, task.libraryID, target.key);
      restored =
        !!check && digestValue(readCollectionIds(check)) === target.initial.stateDigest;
    }
  } catch {
    restored = false;
  }
  if (restored) return failedUpdate("readback_mismatch", "retryable");
  return failedUpdate("recovery_failed", "unknown", {
    note: "collection_write_compensation_unconfirmed",
  });
}

async function restoreMetadata(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<boolean> {
  try {
    const fresh = await freshWritableItem(z, task, target);
    const beforeValues = target.initial.values as Record<string, string>;
    const changed = Array.isArray(target.after.changedFields)
      ? (target.after.changedFields as string[])
      : [];
    for (const field of changed) {
      fresh.setField(field, beforeValues[field] ?? "");
    }
    await fresh.saveTx();
    let check: any = null;
    if (target.itemID !== null) {
      try {
        check = await readFreshItem(z, target.itemID);
      } catch {
        check = null;
      }
    }
    if (!check) check = await lookupItemByKey(z, task.libraryID, target.key);
    if (!check) return false;
    const values: Record<string, string> = {};
    for (const field of changed) values[field] = fieldCurrentValue(check, field);
    for (const field of changed) {
      if (values[field] !== (beforeValues[field] ?? "")) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function writeMetadataTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
  operation: Extract<NormalizedOperation, { type: "update_metadata" }>,
): Promise<Json> {
  const changed = Array.isArray(target.after.changedFields)
    ? (target.after.changedFields as string[])
    : [];
  const afterValues = target.after.values as Record<string, string>;
  let fresh: any;
  try {
    fresh = await freshWritableItem(z, task, target);
    for (const field of changed) {
      fresh.setField(field, afterValues[field] ?? "");
    }
    await fresh.saveTx();
  } catch (error) {
    if (isBatchTaskError(error)) {
      if (error.code === "target_missing" || error.code === "target_in_trash" || error.code === "not_regular_item" || error.code === "identity_mismatch") {
        return conflictUpdate(
          error.code === "identity_mismatch" ? "object_conflict" : error.code,
        );
      }
      return failedUpdate("write_failed", "retryable");
    }
    let obs: TargetObservation | null = null;
    try {
      obs = await observeTarget(z, task, target);
    } catch {
      obs = null;
    }
    if (obs && obs.available && obs.match === "after") {
      return verifiedUpdate("write_readback", { changedFields: changed });
    }
    if (obs && obs.available && obs.match === "initial") {
      return failedUpdate("write_failed", "retryable");
    }
    const restored = await restoreMetadata(z, task, target);
    if (restored) return failedUpdate("write_failed", "retryable");
    return failedUpdate("recovery_failed", "unknown", {
      note: "metadata_write_compensation_unconfirmed",
    });
  }
  let obs: TargetObservation;
  try {
    obs = await observeTarget(z, task, target);
  } catch {
    obs = unavailable("readback_failed");
  }
  if (obs.available && obs.match === "after") {
    return verifiedUpdate("write_readback", { changedFields: changed });
  }
  const restored = await restoreMetadata(z, task, target);
  if (restored) return failedUpdate("readback_mismatch", "retryable");
  return failedUpdate("recovery_failed", "unknown", {
    note: "metadata_write_compensation_unconfirmed",
  });
}

async function removeCreatedNote(
  z: any,
  noteID: number,
  noteKey: string,
  libraryID: number,
): Promise<boolean> {
  try {
    let fresh: any = null;
    try {
      fresh = await readFreshItem(z, noteID);
    } catch {
      fresh = null;
    }
    if (!fresh) {
      const byKey = await lookupItemByKey(z, libraryID, noteKey);
      if (!byKey) return true;
      fresh = byKey;
    }
    try {
      if (typeof fresh.eraseTx === "function") {
        await fresh.eraseTx();
      } else if (typeof fresh.erase === "function") {
        await fresh.erase();
      } else if (typeof z.Items?.erase === "function") {
        await z.Items.erase([noteID]);
      } else {
        fresh.deleted = true;
        await fresh.saveTx();
      }
    } catch {
      return false;
    }
    let check: any = null;
    try {
      check = await readFreshItem(z, noteID);
    } catch {
      check = null;
    }
    if (!check) return true;
    const deleted = check.deleted === true;
    return deleted;
  } catch {
    return false;
  }
}

async function writeNoteTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
  operation: Extract<NormalizedOperation, { type: "add_note" }>,
): Promise<Json> {
  const html = buildNoteHtml(operation, target.requestId);
  let note: any;
  try {
    const ItemCtor = z.Item;
    if (typeof ItemCtor !== "function") {
      return failedUpdate("native_api_unavailable", "retryable");
    }
    note = new ItemCtor("note");
    if (!note || typeof note !== "object" || typeof note.setNote !== "function" || typeof note.saveTx !== "function") {
      return failedUpdate("native_api_unavailable", "retryable");
    }
    note.libraryID = task.libraryID;
    note.parentKey = target.key;
    if (note.setNote(html) !== true) {
      return failedUpdate("write_failed", "retryable");
    }
    await note.saveTx();
  } catch {
    let obs: TargetObservation | null = null;
    try {
      obs = await observeTarget(z, task, target);
    } catch {
      obs = null;
    }
    if (obs && obs.available && obs.match === "after") {
      return verifiedUpdate("write_readback", {
        changedFields: ["note"],
        ...obs.afterInfo,
      });
    }
    if (obs && obs.available && obs.match === "initial") {
      return failedUpdate("write_failed", "retryable");
    }
    if (obs && obs.available && obs.reasonCode === "marker_content_mismatch") {
      return conflictUpdate("marker_content_mismatch");
    }
    return failedUpdate("unknown_state", "unknown", { note: "note_save_outcome_unknown" });
  }
  let obs: TargetObservation;
  try {
    obs = await observeTarget(z, task, target);
  } catch {
    obs = unavailable("readback_failed");
  }
  if (obs.available && obs.match === "after") {
    return verifiedUpdate("write_readback", {
      changedFields: ["note"],
      noteKey: obs.afterInfo.noteKey,
      noteID: obs.afterInfo.noteID,
    });
  }
  // Read-back mismatch or error: remove the note we created, if identifiable.
  const createdKey =
    obs.available && typeof obs.afterInfo.noteKey === "string"
      ? obs.afterInfo.noteKey
      : typeof note?.key === "string"
        ? note.key
        : null;
  const createdID =
    obs.available && Number.isSafeInteger(obs.afterInfo.noteID)
      ? obs.afterInfo.noteID
      : Number.isSafeInteger(note?.id)
        ? note.id
        : null;
  if (createdKey !== null && createdID !== null) {
    const removed = await removeCreatedNote(z, createdID, createdKey, task.libraryID);
    if (removed) {
      let check: TargetObservation | null = null;
      try {
        check = await observeTarget(z, task, target);
      } catch {
        check = null;
      }
      if (check && check.available && check.match === "initial") {
        return failedUpdate("readback_mismatch", "retryable");
      }
    }
  }
  return failedUpdate("recovery_failed", "unknown", {
    note: "note_write_compensation_unconfirmed",
  });
}

export async function executeTargetUpdate(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<Json> {
  const operation = task.operation as NormalizedOperation;
  let obs: TargetObservation;
  try {
    obs = await observeTarget(z, task, target);
  } catch (error) {
    const code = isBatchTaskError(error) ? error.code : "readback_failed";
    if (
      code === "library_not_editable" ||
      code === "library_permission_unknown"
    ) {
      return failedUpdate(code, "permission");
    }
    if (code === "native_api_shape_unexpected") {
      return failedUpdate(code, "permanent", { causeCode: code });
    }
    return failedUpdate("readback_failed", "retryable", { causeCode: code });
  }
  if (!obs.available) {
    const reason = obs.reasonCode ?? "object_conflict";
    if (
      reason === "target_missing" ||
      reason === "target_in_trash" ||
      reason === "not_regular_item" ||
      reason === "identity_mismatch" ||
      reason === "collection_unavailable" ||
      reason === "field_not_valid_for_type"
    ) {
      return conflictUpdate(reason === "identity_mismatch" ? "object_conflict" : reason);
    }
    return failedUpdate("readback_failed", "retryable", { causeCode: reason });
  }
  if (obs.reasonCode === "marker_content_mismatch") {
    return conflictUpdate("marker_content_mismatch");
  }
  if (obs.match === "after") {
    if (target.attempts >= 2) {
      return verifiedUpdate("recovery_readback", {
        changedFields:
          operation.type === "add_note"
            ? ["note"]
            : operation.type === "add_tag" || operation.type === "remove_tag"
              ? ["tags"]
              : operation.type === "add_to_collection" ||
                  operation.type === "remove_from_collection"
                ? ["collections"]
                : Array.isArray(target.after.changedFields)
                  ? target.after.changedFields
                  : [],
        ...obs.afterInfo,
      });
    }
    return skippedUpdate("already_satisfied");
  }
  if (obs.match === "other") {
    if (target.attempts >= 2) {
      return failedUpdate("unknown_state", "unknown", {
        note: "recovery_state_matches_neither_initial_nor_expected",
      });
    }
    return conflictUpdate("object_conflict");
  }
  // match === "initial": perform the operation.
  if (operation.type === "add_note") {
    return await writeNoteTarget(z, task, target, operation);
  }
  if (operation.type === "add_tag" || operation.type === "remove_tag") {
    return await writeTagTarget(z, task, target, operation);
  }
  if (
    operation.type === "add_to_collection" ||
    operation.type === "remove_from_collection"
  ) {
    return await writeCollectionTarget(z, task, target, operation);
  }
  return await writeMetadataTarget(
    z,
    task,
    target,
    operation as Extract<NormalizedOperation, { type: "update_metadata" }>,
  );
}

function applyTargetUpdate(target: BatchTarget, update: Json): void {
  target.status = update.status;
  target.reasonCode = update.reasonCode ?? null;
  target.failureKind = update.failureKind ?? null;
  target.verified = update.verified === true;
  target.changed = typeof update.changed === "boolean" ? update.changed : null;
  target.verifiedVia = update.verifiedVia ?? null;
  target.verifiedAt = update.verified ? nowIso() : null;
  if (isPlainObject(update.resultPatch)) {
    target.result = { ...target.result, ...clone(update.resultPatch) };
  }
  if (
    (update.status === "failed" || update.status === "conflict") &&
    typeof update.errorCode === "string"
  ) {
    target.lastError = {
      code: update.errorCode,
      kind: update.failureKind ?? (update.status === "conflict" ? "conflict" : "permanent"),
      at: nowIso(),
    };
  } else {
    target.lastError = null;
  }
}

export function finalizeTaskState(task: BatchTaskRecord): void {
  const counts = computeCounts(task);
  if (counts.unprocessed !== 0) return;
  task.state = counts.failed === 0 && counts.conflict === 0 ? "completed" : "completed_with_errors";
  task.stateReason = null;
  task.runId = null;
}

// ---------------------------------------------------------------------------
// Background pump
// ---------------------------------------------------------------------------

const activePumps = new Map<string, ReturnType<typeof setTimeout>>();

export function schedulePump(taskId: string): void {
  if (!batchTaskHooks.autoPump) return;
  if (batchShuttingDown) return;
  if (activePumps.has(taskId)) return;
  const run = async () => {
    let stop = true;
    try {
      stop = await runBatchChunk(taskId);
    } catch {
      stop = true;
    }
    if (!stop && batchTaskHooks.autoPump) {
      const timer = scheduleNext(run, batchTaskHooks.tickMs);
      activePumps.set(taskId, timer);
    } else {
      activePumps.delete(taskId);
    }
  };
  const timer = scheduleNext(run, 0);
  activePumps.set(taskId, timer);
}

export function clearBatchTaskPumpsForTests(): void {
  for (const timer of activePumps.values()) {
    clearTimeout(timer);
  }
  activePumps.clear();
}

export function resetBatchTaskProcessForTests(): void {
  clearBatchTaskPumpsForTests();
  batchShuttingDown = false;
  PROCESS_RUN_ID = randomHex(16);
}

/**
 * Processes one chunk (up to task.batchSize targets). Returns true when the
 * pump should stop (task finished/paused/stopped/error) and false when more
 * pending targets remain.
 */
export async function runBatchChunk(taskId: string): Promise<boolean> {
  const z = getZ();
  let batchSize = DEFAULT_BATCH_SIZE;
  let processed = 0;
  let lastYieldAt = Date.now();
  while (true) {
    const step = await withStoreLock(() => {
      const store = readBatchStore(z);
      normalizeStaleRunning(store, PROCESS_RUN_ID);
      const task = store.tasks.find((entry) => entry.taskId === taskId);
      if (!task) return { stop: true as const };
      if (task.state !== "running" || task.runId !== PROCESS_RUN_ID) {
        return { stop: true as const };
      }
      if (batchShuttingDown) {
        return { stop: true as const };
      }
      let enabled = false;
      try {
        enabled = isWriteEnabled();
      } catch {
        enabled = false;
      }
      if (!enabled) {
        task.state = "paused";
        task.stateReason = "write_disabled";
        task.runId = null;
        task.updatedAt = nowIso();
        writeBatchStore(z, store, {
          reason: "pause_write_disabled",
          taskId,
        });
        return { stop: true as const };
      }
      let editable: boolean | null;
      try {
        editable = resolveBatchLibrary(z, { libraryID: task.libraryID }).editable;
      } catch {
        editable = null;
      }
      if (editable !== true) {
        task.state = "paused";
        task.stateReason =
          editable === null ? "library_permission_unknown" : "library_not_editable";
        task.runId = null;
        task.updatedAt = nowIso();
        writeBatchStore(z, store, { reason: "library_not_editable", taskId });
        return { stop: true as const };
      }
      // Pending targets are processed in order; an in_flight target left by
      // an interrupted process is recovered first (lowest index) by
      // re-observing actual library state before deciding whether to write.
      const next = task.targets.find(
        (entry) => entry.status === "pending" || entry.status === "in_flight",
      );
      if (!next) {
        if (task.state === "running") finalizeTaskState(task);
        task.updatedAt = nowIso();
        writeBatchStore(z, store, { reason: "finalize", taskId });
        return { stop: true as const };
      }
      next.status = "in_flight";
      next.attempts += 1;
      next.verified = false;
      next.verifiedVia = null;
      next.verifiedAt = null;
      next.lastError = null;
      task.updatedAt = nowIso();
      batchSize = task.batchSize;
      writeBatchStore(z, store, {
        reason: "in_flight",
        taskId,
        targetIndex: next.index,
      });
      return {
        stop: false as const,
        task: { ...clone({ ...task, targets: [] }), targets: [] },
        target: clone(next),
      };
    });
    if (step.stop) return true;
    processed += 1;
    const { task: taskSnapshot, target: targetSnapshot } = step;
    const hookInfo = {
      reason: "target",
      taskId,
      targetIndex: targetSnapshot.index,
    };
    try {
      if (batchTaskHooks.afterInFlightSave) {
        await batchTaskHooks.afterInFlightSave(hookInfo);
      }
      if (batchTaskHooks.beforeTargetWrite) {
        await batchTaskHooks.beforeTargetWrite(hookInfo);
      }
      const update = await executeTargetUpdate(z, taskSnapshot, targetSnapshot);
      if (batchTaskHooks.afterTargetWrite) {
        await batchTaskHooks.afterTargetWrite(hookInfo);
      }
      const stop = await withStoreLock(() => {
        if (batchShuttingDown) return true;
        const store = readBatchStore(z);
        const task = store.tasks.find((entry) => entry.taskId === taskId);
        if (!task) return true;
        const target = task.targets[targetSnapshot.index];
        if (
          !target ||
          target.key !== targetSnapshot.key ||
          target.status !== "in_flight" ||
          target.attempts !== targetSnapshot.attempts
        ) {
          return true;
        }
        applyTargetUpdate(target, update);
        task.updatedAt = nowIso();
        if (task.state === "running" && task.runId === PROCESS_RUN_ID) {
          const counts = computeCounts(task);
          if (counts.unprocessed === 0) finalizeTaskState(task);
        }
        try {
          writeBatchStore(z, store, {
            reason: "record_result",
            taskId,
            targetIndex: target.index,
          });
        } catch {
          // The in_flight marker stays persisted; recovery read-back on the
          // next resume resolves whether the write actually happened.
          return true;
        }
        return !(
          task.state === "running" &&
          task.runId === PROCESS_RUN_ID &&
          computeCounts(task).unprocessed > 0
        );
      });
      if (stop) return true;
      if (processed >= batchSize) return false;
      // Time-slice yields across long chunks so the UI/MCP event loop remains responsive
      // without paying a full OS timer tick (~15 ms on Windows) between every fast item.
      if (Date.now() - lastYieldAt >= 16) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYieldAt = Date.now();
      }
    } catch {
      if (batchShuttingDown) return true;
      // Unexpected engine error: mark the target unknown (never success).
      const recovered = await withStoreLock(() => {
        try {
          const store = readBatchStore(z);
          const task = store.tasks.find((entry) => entry.taskId === taskId);
          if (!task) return true;
          const target = task.targets[targetSnapshot.index];
          if (
            target &&
            target.status === "in_flight" &&
            target.attempts === targetSnapshot.attempts
          ) {
            applyTargetUpdate(
              target,
              failedUpdate("internal_error", "unknown"),
            );
            task.updatedAt = nowIso();
            const counts = computeCounts(task);
            if (task.state === "running" && counts.unprocessed === 0) {
              finalizeTaskState(task);
            }
            writeBatchStore(z, store, {
              reason: "record_result",
              taskId,
              targetIndex: target.index,
            });
          }
          return true;
        } catch {
          return true;
        }
      });
      if (recovered) return true;
    }
  }
}

// ---------------------------------------------------------------------------
// Control actions (called by batch_task_control handler)
// ---------------------------------------------------------------------------

function findTaskOrFail(store: BatchStore, taskId: string): BatchTaskRecord {
  const task = store.tasks.find((entry) => entry.taskId === taskId);
  if (!task) fail("task_not_found", "Batch task was not found");
  return task;
}

function summarizeAndReturn(
  task: BatchTaskRecord,
  extra: Json = {},
): Json {
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "execute",
    changed: true,
    ...extra,
    task: summarizeTask(task, PROCESS_RUN_ID),
    counts: computeCounts(task),
  };
}

// ---------------------------------------------------------------------------
// Start intent binding and explicit rebuild (2.2.1)
// ---------------------------------------------------------------------------

const REBUILDABLE_SOURCE_STATES: readonly TaskState[] = [
  "cancelled",
  "completed_with_errors",
  "failed",
];

interface StoredIntent {
  libraryID: number;
  operation: NormalizedOperation;
  selection: BatchSelection;
  digest: string;
}

/**
 * Derives the execution intent of a stored task from its persisted normalized
 * library/operation/selection. Works for 2.2.0 records as well; returns null
 * when the stored shape cannot be verified (callers must refuse safely).
 */
function storedTaskIntent(task: BatchTaskRecord): StoredIntent | null {
  try {
    const operation = normalizeStoredOperation(task.operation);
    const selection = parseBatchSelection(task.selection);
    return {
      libraryID: task.libraryID,
      operation,
      selection,
      digest: batchIntentDigest(task.libraryID, operation, selection),
    };
  } catch {
    return null;
  }
}

type ReplayLookup =
  | { kind: "match"; task: BatchTaskRecord }
  | { kind: "incompatible" }
  | { kind: "none" };

function lookupPlainReplay(
  store: BatchStore,
  expectedDigest: string,
  intentDigest: string,
): ReplayLookup {
  let incompatible = false;
  for (const entry of store.tasks) {
    if (entry.previewDigest !== expectedDigest) continue;
    if (entry.rollback?.state === "completed") continue;
    const intent = storedTaskIntent(entry);
    if (!intent) {
      incompatible = true;
      continue;
    }
    if (intent.digest === intentDigest) return { kind: "match", task: entry };
  }
  return incompatible ? { kind: "incompatible" } : { kind: "none" };
}

function lookupRebuildReplay(
  store: BatchStore,
  sourceTaskId: string,
  expectedDigest: string,
  intentDigest: string,
): ReplayLookup {
  let incompatible = false;
  for (const entry of store.tasks) {
    if (entry.rebuildOfTaskId !== sourceTaskId) continue;
    if (entry.previewDigest !== expectedDigest) continue;
    if (entry.rollback?.state === "completed") continue;
    const intent = storedTaskIntent(entry);
    if (!intent) {
      incompatible = true;
      continue;
    }
    if (intent.digest === intentDigest) return { kind: "match", task: entry };
  }
  return incompatible ? { kind: "incompatible" } : { kind: "none" };
}

function replayResponse(
  task: BatchTaskRecord,
  expectedDigest: string,
  extra: Json = {},
): Json {
  const state = effectiveState(task, PROCESS_RUN_ID);
  return {
    success: true,
    readOnly: false,
    executed: false,
    mode: "execute",
    action: "start",
    changed: false,
    alreadyExists: true,
    duplicatePrevented: true,
    previewDigest: expectedDigest,
    ...(state === "cancelled" ? { rebuildRequired: true } : {}),
    ...extra,
    task: summarizeTask(task, PROCESS_RUN_ID),
    counts: computeCounts(task),
  };
}

function remainingSourceTargets(source: BatchTaskRecord): {
  remaining: BatchTarget[];
  excludedCompleted: number;
} {
  const remaining: BatchTarget[] = [];
  let excludedCompleted = 0;
  for (const target of source.targets) {
    if (target.status === "verified" || target.status === "skipped") {
      excludedCompleted += 1;
    } else {
      remaining.push(target);
    }
  }
  return { remaining, excludedCompleted };
}

function resetTargetForRebuild(src: BatchTarget, index: number): BatchTarget {
  return {
    index,
    key: src.key,
    itemID: src.itemID,
    requestId: src.requestId,
    status: "pending",
    reasonCode: null,
    failureKind: null,
    attempts: 0,
    verified: false,
    changed: null,
    verifiedVia: null,
    initial: clone(src.initial),
    after: clone(src.after),
    result: {},
    lastError: null,
    verifiedAt: null,
  };
}

function changesForRebuild(
  operation: NormalizedOperation,
  target: BatchTarget,
): string[] {
  if (operation.type === "add_note") return ["note"];
  if (operation.type === "add_tag" || operation.type === "remove_tag") {
    return ["tags"];
  }
  if (
    operation.type === "add_to_collection" ||
    operation.type === "remove_from_collection"
  ) {
    return ["collections"];
  }
  return Array.isArray(target.after?.changedFields)
    ? [...target.after.changedFields]
    : [];
}

function validateRebuildSource(
  source: BatchTaskRecord,
  libraryID: number,
  operation: NormalizedOperation,
  selection: BatchSelection,
  intentDigest: string,
): void {
  const state = effectiveState(source, PROCESS_RUN_ID);
  if (source.rollback?.state === "completed") {
    fail(
      "invalid_state_transition",
      "Source task has a completed rollback; start a new task after a fresh preview",
      { state, rollbackState: "completed" },
    );
  }
  if (!REBUILDABLE_SOURCE_STATES.includes(state)) {
    fail(
      "invalid_state_transition",
      "Source task cannot be rebuilt from its current state",
      { state },
    );
  }
  const intent = storedTaskIntent(source);
  if (!intent) {
    fail(
      "task_record_incompatible",
      "Stored source task cannot be verified for rebuild; start a new task after a fresh preview",
    );
  }
  if (
    intent.libraryID !== libraryID ||
    intent.digest !== intentDigest ||
    stableCanonical(intent.operation) !== stableCanonical(operation) ||
    stableCanonical(intent.selection) !== stableCanonical(selection)
  ) {
    fail(
      "rebuild_source_mismatch",
      "Rebuild source task does not match the requested library, operation and selection",
    );
  }
}

export interface RebuildPreviewInternal {
  libraryID: number;
  sourceTaskId: string;
  sourceState: TaskState;
  sourceCounts: Json;
  sourcePreviewDigest: string;
  sourceExpectedCount: number;
  operation: NormalizedOperation;
  selection: BatchSelection;
  previewDigest: string;
  keysDigest: string;
  targets: BatchTarget[];
  publicItems: Json[];
  summary: Json;
  excludedCompleted: number;
}

async function assembleRebuildPreview(
  z: any,
  source: BatchTaskRecord,
  libraryID: number,
  operation: NormalizedOperation,
  selection: BatchSelection,
): Promise<RebuildPreviewInternal> {
  const { remaining, excludedCompleted } = remainingSourceTargets(source);
  if (remaining.length === 0) {
    fail("no_matching_targets", "Source task has no remaining targets to rebuild");
  }
  const targets: BatchTarget[] = [];
  const publicItems: Json[] = [];
  const observedForDigest: Json[] = [];
  for (let i = 0; i < remaining.length; i++) {
    const src = remaining[i];
    targets.push(resetTargetForRebuild(src, i));
    let obs: TargetObservation;
    try {
      obs = await observeTarget(z, source, src);
    } catch (error) {
      obs = unavailable(isBatchTaskError(error) ? error.code : "readback_failed");
    }
    const changes = changesForRebuild(operation, src);
    let planned: "change" | "no_change" | "conflict";
    let reasonCode: string | null = null;
    if (!obs.available) {
      planned = "conflict";
      reasonCode = obs.reasonCode ?? "object_conflict";
    } else if (obs.reasonCode === "marker_content_mismatch") {
      planned = "conflict";
      reasonCode = "marker_content_mismatch";
    } else if (obs.match === "initial") {
      planned = "change";
    } else if (obs.match === "after") {
      planned = "no_change";
      reasonCode = "already_applied";
    } else {
      planned = "conflict";
      reasonCode = "object_conflict";
    }
    publicItems.push({
      index: i,
      sourceIndex: src.index,
      sourceStatus: src.status,
      key: src.key,
      itemID: src.itemID,
      requestId: src.requestId,
      planned,
      reasonCode,
      changes,
    });
    observedForDigest.push(
      obs.available
        ? {
            available: true,
            match: obs.match,
            reasonCode: obs.reasonCode,
            dataDigest: digestValue(obs.data),
          }
        : { available: false, reasonCode: obs.reasonCode },
    );
  }
  const keys = remaining.map((target) => target.key);
  const keysDigest = digestValue(keys);
  const planDigest = digestValue({
    v: 2,
    kind: "rebuild",
    libraryID: source.libraryID,
    operation,
    selection,
    sourceTaskId: source.taskId,
    sourcePreviewDigest: source.previewDigest,
    keysDigest,
    targets: remaining.map((src, i) => ({
      index: i,
      sourceIndex: src.index,
      sourceStatus: src.status,
      key: src.key,
      itemID: src.itemID,
      requestId: src.requestId,
      planned: publicItems[i].planned,
      reasonCode: publicItems[i].reasonCode,
      changes: publicItems[i].changes,
      initial: src.initial,
      after: src.after,
      observed: observedForDigest[i],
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
    libraryID: source.libraryID,
    sourceTaskId: source.taskId,
    sourceState: effectiveState(source, PROCESS_RUN_ID),
    sourceCounts: computeCounts(source),
    sourcePreviewDigest: source.previewDigest,
    sourceExpectedCount: source.expectedCount,
    operation,
    selection,
    previewDigest: planDigest,
    keysDigest,
    targets,
    publicItems,
    summary,
    excludedCompleted,
  };
}

/** Read-only rebuild preview for an explicit rebuildFromTaskId request. */
export async function buildRebuildPreview(
  z: any,
  source: BatchTaskRecord,
  libraryID: number,
  operationRaw: unknown,
  selectionRaw: unknown,
): Promise<RebuildPreviewInternal> {
  const operation = normalizeBatchOperation(operationRaw);
  const selection = parseBatchSelection(selectionRaw);
  const intentDigest = batchIntentDigest(libraryID, operation, selection);
  validateRebuildSource(source, libraryID, operation, selection, intentDigest);
  return await assembleRebuildPreview(z, source, libraryID, operation, selection);
}

async function startRebuildTask(
  z: any,
  args: {
    libraryID: number;
    operation: NormalizedOperation;
    selection: BatchSelection;
    intentDigest: string;
    expectedDigest: string;
    batchSize: number;
    autoRun: boolean;
    sourceTaskId: string;
  },
): Promise<Json> {
  const early = await withStoreLock(() => {
    const store = readBatchStore(z);
    const found = lookupRebuildReplay(
      store,
      args.sourceTaskId,
      args.expectedDigest,
      args.intentDigest,
    );
    return found.kind === "match"
      ? { kind: "match" as const, task: clone(found.task) }
      : { kind: found.kind };
  });
  if (early.kind === "incompatible") {
    fail(
      "task_record_incompatible",
      "Stored rebuild task cannot be verified for this preview digest",
    );
  }
  if (early.kind === "match") {
    return replayResponse(early.task, args.expectedDigest, {
      scheduled: false,
      rebuildOfTaskId: args.sourceTaskId,
    });
  }
  const sourceSnapshot = await withStoreLock(() => {
    const store = readBatchStore(z);
    return clone(findTaskOrFail(store, args.sourceTaskId));
  });
  validateRebuildSource(
    sourceSnapshot,
    args.libraryID,
    args.operation,
    args.selection,
    args.intentDigest,
  );
  const preview = await assembleRebuildPreview(
    z,
    sourceSnapshot,
    args.libraryID,
    args.operation,
    args.selection,
  );
  if (preview.previewDigest !== args.expectedDigest) {
    fail("preview_stale", "Preview is stale; run batch_task preview again", {
      currentDigest: preview.previewDigest,
    });
  }
  const created = await withStoreLock(() => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, PROCESS_RUN_ID);
    const again = lookupRebuildReplay(
      store,
      args.sourceTaskId,
      args.expectedDigest,
      args.intentDigest,
    );
    if (again.kind === "incompatible") {
      fail(
        "task_record_incompatible",
        "Stored rebuild task cannot be verified for this preview digest",
      );
    }
    if (again.kind === "match") {
      return {
        task: clone(again.task),
        duplicate: true,
        pruned: [] as string[],
        excludedCompleted: 0,
        sourceState: effectiveState(again.task, PROCESS_RUN_ID),
      };
    }
    const source = findTaskOrFail(store, args.sourceTaskId);
    validateRebuildSource(
      source,
      args.libraryID,
      args.operation,
      args.selection,
      args.intentDigest,
    );
    const { remaining, excludedCompleted } = remainingSourceTargets(source);
    if (remaining.length === 0) {
      fail("no_matching_targets", "Source task has no remaining targets to rebuild");
    }
    if (
      preview.targets.length !== remaining.length ||
      preview.targets.some(
        (target, index) =>
          target.key !== remaining[index].key ||
          target.requestId !== remaining[index].requestId ||
          stableCanonical(target.initial) !== stableCanonical(remaining[index].initial) ||
          stableCanonical(target.after) !== stableCanonical(remaining[index].after),
      )
    ) {
      fail("preview_stale", "Preview is stale; run batch_task preview again", {
        currentDigest: preview.previewDigest,
      });
    }
    const sourceState = effectiveState(source, PROCESS_RUN_ID);
    let taskId = randomHex(16);
    while (store.tasks.some((entry) => entry.taskId === taskId)) {
      taskId = randomHex(16);
    }
    const now = nowIso();
    const task: BatchTaskRecord = {
      version: 1,
      taskId,
      createdAt: now,
      updatedAt: now,
      previewDigest: preview.previewDigest,
      operation: clone(preview.operation),
      selection: clone(preview.selection),
      libraryID: args.libraryID,
      batchSize: args.batchSize,
      state: args.autoRun ? "running" : "pending",
      stateReason: null,
      runId: args.autoRun ? PROCESS_RUN_ID : null,
      keysDigest: preview.keysDigest,
      expectedCount: remaining.length,
      targets: clone(preview.targets),
      rebuildOfTaskId: source.taskId,
      rollback: null,
    };
    const estimatedTaskBytes =
      utf8ByteLength(JSON.stringify(task)) + remaining.length * 500;
    const { pruned } = makeRoomForTask(
      store,
      remaining.length,
      [source.taskId],
      estimatedTaskBytes,
    );
    store.tasks.push(task);
    writeBatchStore(z, store, { reason: "create_rebuild_task", taskId });
    return {
      task: clone(task),
      duplicate: false,
      pruned,
      excludedCompleted,
      sourceState,
    };
  });
  if (created.duplicate) {
    return replayResponse(created.task, args.expectedDigest, {
      scheduled: false,
      rebuildOfTaskId: args.sourceTaskId,
    });
  }
  if (args.autoRun) schedulePump(created.task.taskId);
  return summarizeAndReturn(created.task, {
    action: "start",
    alreadyExists: false,
    duplicatePrevented: false,
    prunedTaskIds: created.pruned,
    previewDigest: args.expectedDigest,
    scheduled: args.autoRun,
    rebuildOfTaskId: args.sourceTaskId,
    rebuild: {
      sourceTaskId: args.sourceTaskId,
      sourceState: created.sourceState,
      remainingTargets: created.task.expectedCount,
      excludedCompletedTargets: created.excludedCompleted,
    },
  });
}

export async function startBatchTask(args: {
  libraryID?: number;
  libraryRef?: string;
  operation: unknown;
  selection: unknown;
  expectedDigest: string;
  batchSize: number;
  autoRun: boolean;
  rebuildFromTaskId?: string;
}): Promise<Json> {
  requireWriteEnabled();
  const z = getZ();
  const { libraryID } = requireEditableLibrary(z, {
    libraryID: args.libraryID,
    libraryRef: args.libraryRef,
  });
  // Validate structure before any store/library access.
  const operation = normalizeBatchOperation(args.operation);
  const selection = parseBatchSelection(args.selection);
  const intentDigest = batchIntentDigest(libraryID, operation, selection);
  if (args.rebuildFromTaskId !== undefined) {
    return await startRebuildTask(z, {
      libraryID,
      operation,
      selection,
      intentDigest,
      expectedDigest: args.expectedDigest,
      batchSize: args.batchSize,
      autoRun: args.autoRun,
      sourceTaskId: args.rebuildFromTaskId,
    });
  }

  // Duplicate submission of the same preview intent returns the existing task.
  // A digest match with a different library/operation/selection is NOT a
  // replay: it falls through to the fresh preview check (preview_stale).
  const early = await withStoreLock(() => {
    const store = readBatchStore(z);
    const found = lookupPlainReplay(store, args.expectedDigest, intentDigest);
    return found.kind === "match"
      ? { kind: "match" as const, task: clone(found.task) }
      : { kind: found.kind };
  });
  if (early.kind === "incompatible") {
    fail(
      "task_record_incompatible",
      "Stored task cannot be verified for this preview digest; start a new task after a fresh preview",
    );
  }
  if (early.kind === "match") {
    return replayResponse(early.task, args.expectedDigest, { scheduled: false });
  }
  const preview = await buildBatchPreview(z, libraryID, args.operation, args.selection);
  if (preview.planDigest !== args.expectedDigest) {
    fail("preview_stale", "Preview is stale; run batch_task preview again", {
      currentDigest: preview.planDigest,
    });
  }
  const created = await withStoreLock(() => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, PROCESS_RUN_ID);
    const again = lookupPlainReplay(store, args.expectedDigest, intentDigest);
    if (again.kind === "incompatible") {
      fail(
        "task_record_incompatible",
        "Stored task cannot be verified for this preview digest; start a new task after a fresh preview",
      );
    }
    if (again.kind === "match") {
      return { task: clone(again.task), duplicate: true, pruned: [] as string[] };
    }
    let taskId = randomHex(16);
    while (store.tasks.some((entry) => entry.taskId === taskId)) {
      taskId = randomHex(16);
    }
    const now = nowIso();
    const task: BatchTaskRecord = {
      version: 1,
      taskId,
      createdAt: now,
      updatedAt: now,
      previewDigest: preview.planDigest,
      operation: clone(preview.operation),
      selection: clone(preview.selection),
      libraryID,
      batchSize: args.batchSize,
      state: args.autoRun ? "running" : "pending",
      stateReason: null,
      runId: args.autoRun ? PROCESS_RUN_ID : null,
      keysDigest: preview.keysDigest,
      expectedCount: preview.targets.length,
      targets: clone(preview.targets),
      rebuildOfTaskId: null,
      rollback: null,
    };
    const estimatedTaskBytes =
      utf8ByteLength(JSON.stringify(task)) + preview.targets.length * 500;
    const { pruned } = makeRoomForTask(
      store,
      preview.targets.length,
      [],
      estimatedTaskBytes,
    );
    store.tasks.push(task);
    writeBatchStore(z, store, { reason: "create_task", taskId });
    return { task: clone(task), duplicate: false, pruned };
  });
  if (created.duplicate) {
    return replayResponse(created.task, args.expectedDigest, { scheduled: false });
  }
  if (args.autoRun) schedulePump(created.task.taskId);
  return summarizeAndReturn(created.task, {
    action: "start",
    alreadyExists: false,
    duplicatePrevented: false,
    prunedTaskIds: created.pruned,
    previewDigest: args.expectedDigest,
    scheduled: args.autoRun,
  });
}

export async function resumeBatchTask(taskId: string): Promise<Json> {
  requireWriteEnabled();
  const z = getZ();
  const result = await withStoreLock(() => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, PROCESS_RUN_ID);
    const task = findTaskOrFail(store, taskId);
    const state = effectiveState(task, PROCESS_RUN_ID);
    if (state === "running" && task.runId === PROCESS_RUN_ID) {
      return { task: clone(task), changed: false, alreadyRunning: true };
    }
    if (state !== "paused" && state !== "interrupted" && state !== "pending") {
      fail(
        "invalid_state_transition",
        "Task cannot be resumed from its current state",
        { state },
      );
    }
    requireEditableLibrary(z, { libraryID: task.libraryID });
    if (task.state === "interrupted") task.state = "paused";
    task.state = "running";
    task.runId = PROCESS_RUN_ID;
    task.stateReason = null;
    task.updatedAt = nowIso();
    writeBatchStore(z, store, { reason: "resume", taskId });
    return { task: clone(task), changed: true, alreadyRunning: false };
  });
  if (result.changed) schedulePump(taskId);
  return summarizeAndReturn(result.task, {
    action: "resume",
    alreadyRunning: result.alreadyRunning,
    scheduled: result.changed,
  });
}

export async function pauseBatchTask(taskId: string): Promise<Json> {
  requireWriteEnabled();
  const z = getZ();
  const result = await withStoreLock(() => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, PROCESS_RUN_ID);
    const task = findTaskOrFail(store, taskId);
    const state = effectiveState(task, PROCESS_RUN_ID);
    if (state === "paused") {
      return { task: clone(task), changed: false, extra: { alreadyPaused: true } };
    }
    if (state !== "running") {
      fail(
        "invalid_state_transition",
        "Task cannot be paused from its current state",
        { state },
      );
    }
    task.state = "paused";
    task.stateReason = "paused_by_user";
    task.runId = null;
    task.updatedAt = nowIso();
    writeBatchStore(z, store, { reason: "pause", taskId });
    return {
      task: clone(task),
      changed: true,
      extra: { pauseTakesEffectAfterCurrentTarget: true },
    };
  });
  return {
    ...summarizeAndReturn(result.task, {
      action: "pause",
      ...result.extra,
    }),
    changed: result.changed,
  };
}

export async function cancelBatchTask(taskId: string): Promise<Json> {
  requireWriteEnabled();
  const z = getZ();
  const result = await withStoreLock(() => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, PROCESS_RUN_ID);
    const task = findTaskOrFail(store, taskId);
    const state = effectiveState(task, PROCESS_RUN_ID);
    if (state === "cancelled") {
      return { task: clone(task), changed: false, extra: { alreadyCancelled: true } };
    }
    if (
      state !== "pending" &&
      state !== "running" &&
      state !== "paused" &&
      state !== "interrupted"
    ) {
      fail(
        "invalid_state_transition",
        "Finished tasks cannot be cancelled; use rollback instead",
        { state },
      );
    }
    task.state = "cancelled";
    task.stateReason = "cancelled_by_user";
    task.runId = null;
    task.updatedAt = nowIso();
    writeBatchStore(z, store, { reason: "cancel", taskId });
    return {
      task: clone(task),
      changed: true,
      extra: { unprocessedTargetsRemainUnprocessed: true },
    };
  });
  return {
    ...summarizeAndReturn(result.task, {
      action: "cancel",
      ...result.extra,
    }),
    changed: result.changed,
  };
}

export async function retryBatchTask(args: {
  taskId: string;
  failureKind?: FailureKind;
  errorCode?: string;
  targetKeys?: string[];
}): Promise<Json> {
  requireWriteEnabled();
  const z = getZ();
  const result = await withStoreLock(() => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, PROCESS_RUN_ID);
    const task = findTaskOrFail(store, args.taskId);
    const state = effectiveState(task, PROCESS_RUN_ID);
    if (state === "running") {
      fail("task_running", "Pause or cancel the task before retrying targets");
    }
    if (state === "cancelled") {
      fail(
        "invalid_state_transition",
        "Cancelled tasks cannot be retried; start a new task for remaining targets",
        { state },
      );
    }
    requireEditableLibrary(z, { libraryID: task.libraryID });
    const wantedKeys = args.targetKeys ? new Set(args.targetKeys) : null;
    const selected: BatchTarget[] = [];
    for (const target of task.targets) {
      if (target.status !== "failed") continue;
      if (wantedKeys && !wantedKeys.has(target.key)) continue;
      if (args.failureKind && target.failureKind !== args.failureKind) continue;
      if (args.errorCode && target.lastError?.code !== args.errorCode) continue;
      selected.push(target);
    }
    if (selected.length === 0) {
      fail("no_matching_targets", "No failed targets match the retry filter");
    }
    for (const target of selected) {
      target.status = "pending";
      target.reasonCode = null;
      target.failureKind = null;
      target.lastError = null;
      target.verified = false;
      target.changed = null;
      target.verifiedVia = null;
      target.verifiedAt = null;
    }
    task.rollback = null;
    task.state = "running";
    task.stateReason = null;
    task.runId = PROCESS_RUN_ID;
    task.updatedAt = nowIso();
    writeBatchStore(z, store, { reason: "retry", taskId: task.taskId });
    return {
      task: clone(task),
      retriedCount: selected.length,
      retriedIndexes: selected.map((target) => target.index),
    };
  });
  schedulePump(args.taskId);
  return summarizeAndReturn(result.task, {
    action: "retry",
    retriedCount: result.retriedCount,
    scheduled: true,
  });
}

export function findTaskInStore(
  store: BatchStore,
  taskId: string,
): BatchTaskRecord {
  return findTaskOrFail(store, taskId);
}

export function computeTaskCounts(task: BatchTaskRecord): Json {
  return computeCounts(task);
}
