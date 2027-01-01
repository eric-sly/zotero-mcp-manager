/**
 * Batch task rollback (2.2e): preview-gated, conflict-aware restore.
 *
 * - Preview is strictly read-only and returns a deterministic digest.
 * - Execute requires a matching fresh preview digest (preview_stale otherwise).
 * - Every target is re-observed before restoring; anything that no longer
 *   matches the task's completed after-state is preserved as a conflict.
 * - For update_metadata the comparison is per field: non-conflicting fields
 *   are restored while later manual edits are preserved and reported.
 */

import {
  BatchTaskError,
  digest32,
  digestValue,
  fail,
  isBatchTaskError,
  isCallableObject,
  isPlainObject,
  stableCanonical,
  type NormalizedOperation,
} from "./batchTaskModel";
import {
  buildNoteHtml,
  fieldCurrentValue,
  fieldValidForType,
  loadItemData,
  lookupCollectionByKey,
  lookupItemByKey,
  readCanonicalTags,
  readCollectionIds,
  readFreshItem,
  readItemIdentity,
  readItemTypeID,
} from "./batchTaskScope";
import {
  computeCounts,
  effectiveState,
  normalizeStaleRunning,
  readBatchStore,
  sanitizeRollbackItem,
  withStoreLock,
  writeBatchStore,
  type BatchRollbackItem,
  type BatchTaskRecord,
  type BatchTarget,
} from "./batchTaskStore";
import {
  findTaskInStore,
  observeTarget,
  currentRunId,
} from "./batchTaskEngine";
import { isWriteEnabled } from "./toolAccess";
import {
  handleAddItemsToCollection,
  handleRemoveItemsFromCollection,
} from "./apiHandlers";

type Json = Record<string, any>;

interface RollbackPlanItem {
  index: number;
  key: string;
  plan: "restore" | "partial" | "unchanged" | "conflict" | "unrecoverable";
  reasonCode: string | null;
  restoreFields: string[];
  conflictFields: string[];
  noteID: number | null;
  noteKey: string | null;
  message?: string;
}

export interface RollbackPlan {
  taskId: string;
  taskState: string;
  previewDigest: string;
  items: RollbackPlanItem[];
  summary: Json;
}

function nowIso(): string {
  return new Date().toISOString();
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

async function freshReadByTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<any> {
  if (target.itemID !== null) {
    try {
      const fresh = await readFreshItem(z, target.itemID);
      if (fresh) return fresh;
    } catch {
      // fall through to key lookup
    }
  }
  return await lookupItemByKey(z, task.libraryID, target.key);
}

function emptyPlanItem(
  target: BatchTarget,
  plan: RollbackPlanItem["plan"],
  reasonCode: string | null,
): RollbackPlanItem {
  return {
    index: target.index,
    key: target.key,
    plan,
    reasonCode,
    restoreFields: [],
    conflictFields: [],
    noteID: null,
    noteKey: null,
  };
}

function changedFieldsOf(target: BatchTarget): string[] {
  return Array.isArray(target.after.changedFields)
    ? (target.after.changedFields as string[]).filter(
        (field) => typeof field === "string",
      )
    : [];
}

async function planRollbackTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<RollbackPlanItem> {
  const operation = task.operation as NormalizedOperation;
  if (target.status !== "verified" || target.verified !== true) {
    return emptyPlanItem(target, "unchanged", "not_verified");
  }
  if (operation.type === "add_note") {
    const htmlDigest = digest32(buildNoteHtml(operation, target.requestId));
    const noteID = Number.isSafeInteger(target.result?.noteID)
      ? (target.result.noteID as number)
      : null;
    const noteKey =
      typeof target.result?.noteKey === "string"
        ? (target.result.noteKey as string)
        : null;
    let note: any = null;
    if (noteID !== null) {
      try {
        note = await readFreshItem(z, noteID);
      } catch {
        note = null;
      }
    }
    if (!note && noteKey) {
      try {
        note = await lookupItemByKey(z, task.libraryID, noteKey);
      } catch {
        note = null;
      }
    }
    if (!note) return emptyPlanItem(target, "unchanged", "already_absent");
    if (note.deleted === true) {
      return emptyPlanItem(target, "unchanged", "already_absent");
    }
    if (typeof note.getNote !== "function") {
      return emptyPlanItem(target, "unrecoverable", "native_api_unavailable");
    }
    let html: unknown;
    try {
      html = note.getNote();
    } catch {
      return emptyPlanItem(target, "unrecoverable", "note_read_failed");
    }
    if (
      typeof html !== "string" ||
      digest32(html) !== htmlDigest ||
      !html.includes(`zm-batch-request:${target.requestId}-->`)
    ) {
      return {
        ...emptyPlanItem(target, "conflict", "note_modified"),
        conflictFields: ["note"],
      };
    }
    return {
      ...emptyPlanItem(target, "restore", null),
      restoreFields: ["note"],
      noteID: Number.isSafeInteger(note.id) ? note.id : noteID,
      noteKey: typeof note.key === "string" ? note.key : noteKey,
    };
  }
  if (operation.type === "update_metadata") {
    const changed = changedFieldsOf(target);
    const beforeValues = (target.initial.values ?? {}) as Record<string, string>;
    const afterValues = (target.after.values ?? {}) as Record<string, string>;
    let item: any;
    try {
      item = await freshReadByTarget(z, task, target);
    } catch {
      return emptyPlanItem(target, "unrecoverable", "target_unavailable");
    }
    if (!item) return emptyPlanItem(target, "unrecoverable", "target_missing");
    let identity;
    try {
      identity = readItemIdentity(item);
    } catch {
      return emptyPlanItem(target, "unrecoverable", "identity_mismatch");
    }
    if (identity.deleted) {
      return emptyPlanItem(target, "unrecoverable", "target_in_trash");
    }
    if (!identity.regular) {
      return emptyPlanItem(target, "unrecoverable", "not_regular_item");
    }
    await loadItemData(item);
    const itemTypeID = readItemTypeID(z, item);
    const restoreFields: string[] = [];
    const conflictFields: string[] = [];
    let allBefore = true;
    for (const field of changed) {
      if (!fieldValidForType(z, field, itemTypeID)) {
        return emptyPlanItem(target, "unrecoverable", "field_not_valid_for_type");
      }
      const current = fieldCurrentValue(item, field);
      const before = beforeValues[field] ?? "";
      const after = afterValues[field] ?? "";
      if (current === after) {
        restoreFields.push(field);
        allBefore = false;
      } else if (current === before) {
        // Already at the pre-task value.
      } else {
        conflictFields.push(field);
        allBefore = false;
      }
    }
    if (conflictFields.length > 0 && restoreFields.length > 0) {
      return {
        ...emptyPlanItem(target, "partial", "partial_conflict"),
        restoreFields,
        conflictFields,
      };
    }
    if (conflictFields.length > 0) {
      return {
        ...emptyPlanItem(target, "conflict", "field_modified_after_task"),
        conflictFields,
      };
    }
    if (restoreFields.length > 0) {
      return {
        ...emptyPlanItem(target, "restore", null),
        restoreFields,
      };
    }
    return emptyPlanItem(target, "unchanged", "already_before_task");
  }
  // Tags and collection membership: whole-item state comparison.
  let obs;
  try {
    obs = await observeTarget(z, task, target);
  } catch (error) {
    if (isBatchTaskError(error)) {
      return emptyPlanItem(target, "unrecoverable", error.code);
    }
    return emptyPlanItem(target, "unrecoverable", "readback_failed");
  }
  if (!obs.available) {
    if (obs.reasonCode === "target_missing") {
      return emptyPlanItem(target, "unrecoverable", "target_missing");
    }
    if (obs.reasonCode === "target_in_trash") {
      return emptyPlanItem(target, "unrecoverable", "target_in_trash");
    }
    if (obs.reasonCode === "not_regular_item") {
      return emptyPlanItem(target, "unrecoverable", "not_regular_item");
    }
    if (obs.reasonCode === "collection_unavailable") {
      return emptyPlanItem(target, "unrecoverable", "collection_unavailable");
    }
    return emptyPlanItem(target, "unrecoverable", obs.reasonCode ?? "readback_failed");
  }
  if (obs.match === "initial") {
    return emptyPlanItem(target, "unchanged", "already_before_task");
  }
  if (obs.match === "after") {
    if (
      operation.type === "add_tag" ||
      operation.type === "remove_tag"
    ) {
      return {
        ...emptyPlanItem(target, "restore", null),
        restoreFields: ["tags"],
      };
    }
    if (
      operation.type === "add_to_collection" ||
      operation.type === "remove_from_collection"
    ) {
      return {
        ...emptyPlanItem(target, "restore", null),
        restoreFields: ["collections"],
      };
    }
  }
  return emptyPlanItem(target, "conflict", "state_changed_after_task");
}

export async function buildRollbackPlan(
  z: any,
  task: BatchTaskRecord,
): Promise<RollbackPlan> {
  const items: RollbackPlanItem[] = [];
  for (const target of task.targets) {
    items.push(await planRollbackTarget(z, task, target));
  }
  const counts = {
    total: items.length,
    restorable: items.filter((item) => item.plan === "restore").length,
    partial: items.filter((item) => item.plan === "partial").length,
    unchanged: items.filter((item) => item.plan === "unchanged").length,
    conflict: items.filter((item) => item.plan === "conflict").length,
    unrecoverable: items.filter((item) => item.plan === "unrecoverable").length,
    fieldRestores: items.reduce(
      (sum, item) => sum + item.restoreFields.length,
      0,
    ),
  };
  const previewDigest = digestValue({
    v: 1,
    taskId: task.taskId,
    operationType: task.operation?.type ?? "unknown",
    items: items.map((item) => ({
      index: item.index,
      key: item.key,
      plan: item.plan,
      reasonCode: item.reasonCode,
      restoreFields: item.restoreFields,
      conflictFields: item.conflictFields,
      noteID: item.noteID,
    })),
  });
  return {
    taskId: task.taskId,
    taskState: effectiveState(task, currentRunId()),
    previewDigest,
    items,
    summary: counts,
  };
}

export async function previewRollbackTask(z: any, taskId: string): Promise<Json> {
  const store = readBatchStore(z);
  const task = findTaskInStore(store, taskId);
  const plan = await buildRollbackPlan(z, task);
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    action: "rollback_preview",
    taskId: task.taskId,
    taskState: plan.taskState,
    rollbackState: task.rollback?.state ?? null,
    previewDigest: plan.previewDigest,
    summary: plan.summary,
    items: plan.items.map((item) => ({
      index: item.index,
      key: item.key,
      plan: item.plan,
      reasonCode: item.reasonCode,
      restoreFields: [...item.restoreFields],
      conflictFields: [...item.conflictFields],
    })),
    policy: {
      previewRequired: true,
      preservesManualChanges: true,
      operations: {
        add_note: "trash_created_note_when_unchanged",
        add_tag: "restore_exact_tag_list_when_unchanged_since_task",
        remove_tag: "restore_exact_tag_list_when_unchanged_since_task",
        add_to_collection: "remove_membership_when_unchanged_since_task",
        remove_from_collection: "restore_membership_when_unchanged_since_task",
        update_metadata: "field_level_restore_preserving_later_manual_edits",
      },
    },
    warnings: [
      "rollback_is_not_undo_of_later_manual_edits",
      "operation_log_undo_does_not_apply_to_batch_tasks",
    ],
  };
}

async function trashNote(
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
    if (!fresh) return true;
    if (fresh.deleted === true) return true;
    try {
      if (typeof z.Items?.trashTx === "function") {
        await z.Items.trashTx([noteID]);
      } else {
        fresh.deleted = true;
        await fresh.saveTx();
      }
    } catch {
      try {
        fresh.deleted = true;
        await fresh.saveTx();
      } catch {
        return false;
      }
    }
    let check: any = null;
    try {
      check = await readFreshItem(z, noteID);
    } catch {
      check = null;
    }
    if (!check) return true;
    if (check.deleted === true) return true;
    try {
      const byKey = await lookupItemByKey(z, libraryID, noteKey);
      return !byKey || byKey.deleted === true;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

async function rollbackTagTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<BatchRollbackItem> {
  const base: BatchRollbackItem = {
    index: target.index,
    key: target.key,
    status: "unrecoverable",
    reasonCode: null,
    restoredFields: [],
    conflictFields: [],
    preservedFields: [],
    unrecoveredFields: [],
  };
  let obs;
  try {
    obs = await observeTarget(z, task, target);
  } catch {
    return { ...base, status: "unrecoverable", reasonCode: "readback_failed" };
  }
  if (!obs.available) {
    return {
      ...base,
      status: obs.reasonCode === "target_missing" ||
        obs.reasonCode === "target_in_trash" ||
        obs.reasonCode === "not_regular_item"
        ? "unrecoverable"
        : "unrecoverable",
      reasonCode: obs.reasonCode,
    };
  }
  if (obs.match === "initial") {
    return { ...base, status: "unchanged", reasonCode: "already_before_task" };
  }
  if (obs.match !== "after") {
    return {
      ...base,
      status: "conflict",
      reasonCode: "state_changed_after_task",
      conflictFields: ["tags"],
      preservedFields: ["tags"],
      unrecoveredFields: ["tags"],
    };
  }
  try {
    const fresh = await lookupItemByKey(z, task.libraryID, target.key);
    if (!fresh) {
      return { ...base, status: "unrecoverable", reasonCode: "target_missing" };
    }
    await loadItemData(fresh);
    const before = target.initial.tags as Array<{ tag: string; type: 0 | 1 }>;
    fresh.setTags(before.map((entry) => ({ tag: entry.tag, type: entry.type })));
    await fresh.saveTx();
    let readback: any = null;
    try {
      readback = await freshReadByTarget(z, task, target);
    } catch {
      readback = null;
    }
    if (!readback) {
      return {
        ...base,
        status: "unrecoverable",
        reasonCode: "rollback_readback_failed",
        unrecoveredFields: ["tags"],
      };
    }
    const tags = readCanonicalTags(readback);
    if (digestValue(tags) === target.initial.stateDigest) {
      return { ...base, status: "restored", restoredFields: ["tags"] };
    }
    return {
      ...base,
      status: "unrecoverable",
      reasonCode: "rollback_readback_mismatch",
      unrecoveredFields: ["tags"],
    };
  } catch {
    return {
      ...base,
      status: "unrecoverable",
      reasonCode: "rollback_write_failed",
      unrecoveredFields: ["tags"],
    };
  }
}

async function rollbackCollectionTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<BatchRollbackItem> {
  const base: BatchRollbackItem = {
    index: target.index,
    key: target.key,
    status: "unrecoverable",
    reasonCode: null,
    restoredFields: [],
    conflictFields: [],
    preservedFields: [],
    unrecoveredFields: [],
  };
  const operation = task.operation as NormalizedOperation;
  if (
    operation.type !== "add_to_collection" &&
    operation.type !== "remove_from_collection"
  ) {
    return { ...base, status: "unrecoverable", reasonCode: "invalid_operation" };
  }
  let obs;
  try {
    obs = await observeTarget(z, task, target);
  } catch {
    return { ...base, status: "unrecoverable", reasonCode: "readback_failed" };
  }
  if (!obs.available) {
    return { ...base, status: "unrecoverable", reasonCode: obs.reasonCode };
  }
  if (obs.match === "initial") {
    return { ...base, status: "unchanged", reasonCode: "already_before_task" };
  }
  if (obs.match !== "after") {
    return {
      ...base,
      status: "conflict",
      reasonCode: "state_changed_after_task",
      conflictFields: ["collections"],
      preservedFields: ["collections"],
      unrecoveredFields: ["collections"],
    };
  }
  const wasAdd = operation.type === "add_to_collection";
  try {
    const response = wasAdd
      ? await handleRemoveItemsFromCollection(
          { 1: operation.collectionKey },
          { itemKeys: [target.key], libraryID: task.libraryID },
        )
      : await handleAddItemsToCollection(
          { 1: operation.collectionKey },
          { itemKeys: [target.key], libraryID: task.libraryID },
        );
    if (response.status !== 200) {
      return {
        ...base,
        status: "unrecoverable",
        reasonCode: "rollback_write_failed",
        unrecoveredFields: ["collections"],
      };
    }
    let check: any = null;
    try {
      check = await freshReadByTarget(z, task, target);
    } catch {
      check = null;
    }
    if (check && digestValue(readCollectionIds(check)) === target.initial.stateDigest) {
      return { ...base, status: "restored", restoredFields: ["collections"] };
    }
    return {
      ...base,
      status: "unrecoverable",
      reasonCode: "rollback_readback_mismatch",
      unrecoveredFields: ["collections"],
    };
  } catch {
    return {
      ...base,
      status: "unrecoverable",
      reasonCode: "rollback_write_failed",
      unrecoveredFields: ["collections"],
    };
  }
}

async function rollbackMetadataTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<BatchRollbackItem> {
  const changed = changedFieldsOf(target);
  const beforeValues = (target.initial.values ?? {}) as Record<string, string>;
  const afterValues = (target.after.values ?? {}) as Record<string, string>;
  const base: BatchRollbackItem = {
    index: target.index,
    key: target.key,
    status: "unchanged",
    reasonCode: null,
    restoredFields: [],
    conflictFields: [],
    preservedFields: [],
    unrecoveredFields: [],
  };
  let item: any;
  try {
    item = await freshReadByTarget(z, task, target);
  } catch {
    return { ...base, status: "unrecoverable", reasonCode: "target_unavailable", unrecoveredFields: changed };
  }
  if (!item) {
    return { ...base, status: "unrecoverable", reasonCode: "target_missing", unrecoveredFields: changed };
  }
  let identity;
  try {
    identity = readItemIdentity(item);
  } catch {
    return { ...base, status: "unrecoverable", reasonCode: "identity_mismatch", unrecoveredFields: changed };
  }
  if (identity.deleted) {
    return { ...base, status: "unrecoverable", reasonCode: "target_in_trash", unrecoveredFields: changed };
  }
  if (!identity.regular) {
    return { ...base, status: "unrecoverable", reasonCode: "not_regular_item", unrecoveredFields: changed };
  }
  await loadItemData(item);
  const itemTypeID = readItemTypeID(z, item);
  const restoreNow: string[] = [];
  const conflict: string[] = [];
  const already: string[] = [];
  for (const field of changed) {
    if (!fieldValidForType(z, field, itemTypeID)) {
      return {
        ...base,
        status: "unrecoverable",
        reasonCode: "field_not_valid_for_type",
        unrecoveredFields: changed,
      };
    }
    const current = fieldCurrentValue(item, field);
    const before = beforeValues[field] ?? "";
    const after = afterValues[field] ?? "";
    if (current === after) restoreNow.push(field);
    else if (current === before) already.push(field);
    else conflict.push(field);
  }
  if (restoreNow.length === 0) {
    if (conflict.length > 0) {
      const allConflict = conflict.length > 0 && already.length >= 0;
      return {
        ...base,
        status: allConflict ? "conflict" : "unchanged",
        reasonCode: "field_modified_after_task",
        conflictFields: conflict,
        preservedFields: conflict,
        unrecoveredFields: conflict,
        restoredFields: [],
      };
    }
    return {
      ...base,
      status: "unchanged",
      reasonCode: "already_before_task",
      restoredFields: already,
    };
  }
  try {
    const fresh = await readFreshItem(z, target.itemID as number);
    const writable =
      fresh && fresh.key === target.key && fresh.deleted !== true ? fresh : item;
    for (const field of restoreNow) {
      writable.setField(field, beforeValues[field] ?? "");
    }
    await writable.saveTx();
    let check: any = null;
    try {
      check = await freshReadByTarget(z, task, target);
    } catch {
      check = null;
    }
    if (!check) {
      return {
        ...base,
        status: "unrecoverable",
        reasonCode: "rollback_readback_failed",
        conflictFields: conflict,
        preservedFields: conflict,
        unrecoveredFields: [...conflict, ...restoreNow],
      };
    }
    const restoredFields: string[] = [...already];
    const unrecovered: string[] = [];
    const remainingConflict: string[] = [];
    for (const field of changed) {
      const current = fieldCurrentValue(check, field);
      const before = beforeValues[field] ?? "";
      if (conflict.includes(field)) {
        if (current === beforeValues[field]) {
          // Manual edit happened to equal the before value; treat as restored.
          restoredFields.push(field);
        } else {
          remainingConflict.push(field);
        }
        continue;
      }
      if (current === before) restoredFields.push(field);
      else unrecovered.push(field);
    }
    const preservedFields = [...remainingConflict];
    let status: BatchRollbackItem["status"];
    if (unrecovered.length > 0) status = "unrecoverable";
    else if (restoredFields.length > 0 && remainingConflict.length > 0) status = "partial";
    else if (remainingConflict.length > 0) status = "conflict";
    else if (restoredFields.length > 0) status = "restored";
    else status = "unchanged";
    return {
      index: target.index,
      key: target.key,
      status,
      reasonCode:
        status === "partial"
          ? "partial_conflict"
          : status === "conflict"
            ? "field_modified_after_task"
            : status === "unrecoverable"
              ? "rollback_readback_mismatch"
              : null,
      restoredFields: [...new Set(restoredFields)].sort(),
      conflictFields: [...remainingConflict].sort(),
      preservedFields,
      unrecoveredFields: [...new Set(unrecovered)].sort(),
    };
  } catch {
    return {
      ...base,
      status: "unrecoverable",
      reasonCode: "rollback_write_failed",
      conflictFields: conflict,
      preservedFields: conflict,
      unrecoveredFields: [...conflict, ...restoreNow],
    };
  }
}

async function rollbackNoteTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
): Promise<BatchRollbackItem> {
  const operation = task.operation as NormalizedOperation;
  const base: BatchRollbackItem = {
    index: target.index,
    key: target.key,
    status: "unrecoverable",
    reasonCode: null,
    restoredFields: [],
    conflictFields: [],
    preservedFields: [],
    unrecoveredFields: [],
  };
  if (operation.type !== "add_note") {
    return { ...base, status: "unrecoverable", reasonCode: "invalid_operation" };
  }
  const htmlDigest = digest32(buildNoteHtml(operation, target.requestId));
  const noteID = Number.isSafeInteger(target.result?.noteID)
    ? (target.result.noteID as number)
    : null;
  const noteKey =
    typeof target.result?.noteKey === "string" ? target.result.noteKey : null;
  if (noteID === null || noteKey === null) {
    return {
      ...base,
      status: "unrecoverable",
      reasonCode: "note_identity_missing",
      unrecoveredFields: ["note"],
    };
  }
  let note: any = null;
  try {
    note = await readFreshItem(z, noteID);
  } catch {
    note = null;
  }
  if (!note) {
    try {
      note = await lookupItemByKey(z, task.libraryID, noteKey);
    } catch {
      note = null;
    }
  }
  if (!note || note.deleted === true) {
    return { ...base, status: "unchanged", reasonCode: "already_absent" };
  }
  let html: unknown;
  try {
    html = note.getNote();
  } catch {
    return { ...base, status: "unrecoverable", reasonCode: "note_read_failed", unrecoveredFields: ["note"] };
  }
  if (typeof html !== "string" || digest32(html) !== htmlDigest) {
    return {
      ...base,
      status: "conflict",
      reasonCode: "note_modified",
      conflictFields: ["note"],
      preservedFields: ["note"],
      unrecoveredFields: ["note"],
    };
  }
  const trashed = await trashNote(z, noteID, noteKey, task.libraryID);
  if (trashed) {
    return { ...base, status: "restored", restoredFields: ["note"] };
  }
  return {
    ...base,
    status: "unrecoverable",
    reasonCode: "note_trash_failed",
    unrecoveredFields: ["note"],
  };
}

async function executeRollbackTarget(
  z: any,
  task: BatchTaskRecord,
  target: BatchTarget,
  plan: RollbackPlanItem,
): Promise<BatchRollbackItem> {
  const operation = task.operation as NormalizedOperation;
  if (
    plan.plan === "unchanged" ||
    plan.plan === "conflict" ||
    plan.plan === "unrecoverable"
  ) {
    const base: BatchRollbackItem = {
      index: target.index,
      key: target.key,
      status:
        plan.plan === "unrecoverable"
          ? "unrecoverable"
          : plan.plan === "conflict"
            ? "conflict"
            : "unchanged",
      reasonCode: plan.reasonCode,
      restoredFields: [],
      conflictFields: plan.conflictFields,
      preservedFields: plan.conflictFields,
      unrecoveredFields: plan.plan === "unrecoverable" ? changedFieldsOf(target) : [],
    };
    return base;
  }
  if (operation.type === "add_note") {
    return await rollbackNoteTarget(z, task, target);
  }
  if (operation.type === "add_tag" || operation.type === "remove_tag") {
    return await rollbackTagTarget(z, task, target);
  }
  if (
    operation.type === "add_to_collection" ||
    operation.type === "remove_from_collection"
  ) {
    return await rollbackCollectionTarget(z, task, target);
  }
  return await rollbackMetadataTarget(z, task, target);
}

function rollbackCounts(items: BatchRollbackItem[]): Record<string, number> {
  return {
    total: items.length,
    restored: items.filter((item) => item.status === "restored").length,
    partial: items.filter((item) => item.status === "partial").length,
    conflict: items.filter((item) => item.status === "conflict").length,
    unchanged: items.filter((item) => item.status === "unchanged").length,
    unrecoverable: items.filter((item) => item.status === "unrecoverable").length,
    restoredFields: items.reduce((sum, item) => sum + item.restoredFields.length, 0),
    conflictFields: items.reduce((sum, item) => sum + item.conflictFields.length, 0),
  };
}

export async function rollbackBatchTask(
  taskId: string,
  expectedDigest: string,
): Promise<Json> {
  requireWriteEnabled();
  const z = getZ();
  return await withStoreLock(async () => {
    const store = readBatchStore(z);
    normalizeStaleRunning(store, currentRunId());
    const task = findTaskInStore(store, taskId);
    const state = effectiveState(task, currentRunId());
    if (state === "running") {
      fail("task_running", "Pause or cancel the task before rolling it back");
    }
    const plan = await buildRollbackPlan(z, task);
    if (plan.previewDigest !== expectedDigest) {
      fail("preview_stale", "Rollback preview is stale; run batch_task rollback_preview again", {
        currentDigest: plan.previewDigest,
      });
    }
    const results: BatchRollbackItem[] = [];
    let anyChange = false;
    for (const planItem of plan.items) {
      const target = task.targets[planItem.index];
      const result = await executeRollbackTarget(z, task, target, planItem);
      if (result.status === "restored" || result.status === "partial") anyChange = true;
      results.push(sanitizeRollbackItem(result));
    }
    const counts = rollbackCounts(results);
    const rollbackState: "completed" | "partial" | "failed" =
      counts.unrecoverable > 0
        ? counts.restored + counts.partial > 0
          ? "partial"
          : "failed"
        : "completed";
    task.rollback = {
      state: rollbackState,
      executedAt: nowIso(),
      previewDigest: plan.previewDigest,
      counts,
      items: results,
    };
    task.updatedAt = nowIso();
    writeBatchStore(z, store, { reason: "rollback", taskId });
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "execute",
      action: "rollback",
      changed: anyChange,
      taskId,
      previewDigest: plan.previewDigest,
      expectedDigest,
      rollbackState,
      taskState: effectiveState(task, currentRunId()),
      counts,
      taskCounts: computeCounts(task),
      items: results,
      warnings: [
        "conflicting_or_manually_modified_items_are_preserved",
        "operation_log_undo_does_not_apply_to_batch_tasks",
      ],
    };
  });
}
