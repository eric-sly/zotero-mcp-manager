/**
 * MCP-facing batch task handlers (2.2): read-only queries/previews and
 * write-gated control actions. The server registers batch_task as a read tool
 * and batch_task_control as a default-hidden write tool via toolAccess.
 */

import {
  BatchTaskError,
  MAX_BATCH_TARGETS,
  batchTaskControlSchema,
  batchTaskReadSchema,
  fail,
  isCallableObject,
  parseBatchControlRequest,
  parseBatchReadRequest,
} from "./batchTaskModel";
import {
  BATCH_STORE_LIMITS,
  batchTaskHooks,
  computeCounts,
  effectiveState,
  hasOwnKey,
  publicTarget,
  readBatchStore,
  sortedTasksNewestFirst,
  summarizeTask,
  writeBatchStore,
  withStoreLock,
  readBatchStore as readStoreForTests,
  type BatchTaskRecord,
} from "./batchTaskStore";
import {
  PROTECTED_FIELDS_LIST,
  buildBatchPreview,
  operationDigest,
  operationPublic,
  publicPreview,
  resolveBatchLibrary,
} from "./batchTaskScope";
import { PROTECTED_TAG_NAMES } from "./tagWrite";
import {
  buildRebuildPreview,
  cancelBatchTask,
  currentRunId,
  pauseBatchTask,
  resetBatchTaskProcessForTests,
  resumeBatchTask,
  retryBatchTask,
  runBatchChunk,
  startBatchTask,
} from "./batchTaskEngine";
import {
  previewRollbackTask,
  rollbackBatchTask,
} from "./batchTaskRollback";
import { isWriteEnabled } from "./toolAccess";

export {
  batchTaskControlSchema,
  batchTaskReadSchema,
};

type Json = Record<string, any>;

function getZ(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Zotero API is unavailable");
  }
  return z;
}

function writesEnabledSafe(): boolean {
  try {
    return isWriteEnabled() === true;
  } catch {
    return false;
  }
}

function storeCapacitySummary(store: { tasks: any[] }): Json {
  const totalTargets = store.tasks.reduce(
    (sum, task) => sum + (Array.isArray(task.targets) ? task.targets.length : 0),
    0,
  );
  return {
    maxTasks: BATCH_STORE_LIMITS.tasks,
    currentTasks: store.tasks.length,
    maxTargetsPerTask: BATCH_STORE_LIMITS.targetsPerTask,
    maxTotalTargets: BATCH_STORE_LIMITS.totalTargets,
    currentTotalTargets: totalTargets,
    maxStoreChars: BATCH_STORE_LIMITS.storeChars,
    maxStoreBytes: BATCH_STORE_LIMITS.storeBytes,
    safePrefSoftBytes: BATCH_STORE_LIMITS.safePrefSoftBytes,
  };
}

export async function handleBatchTask(input: unknown): Promise<Json> {
  const request = parseBatchReadRequest(input);
  const z = getZ();

  if (request.action === "preview") {
    const lib = resolveBatchLibrary(z, {
      libraryID: request.libraryID,
      libraryRef: request.libraryRef,
    });
    if (request.rebuildFromTaskId !== undefined) {
      const store = readBatchStore(z);
      const source = store.tasks.find(
        (entry) => entry.taskId === request.rebuildFromTaskId,
      );
      if (!source) fail("task_not_found", "Batch task was not found");
      const preview = await buildRebuildPreview(
        z,
        source,
        lib.libraryID,
        request.operation,
        request.selection,
      );
      return {
        success: true,
        readOnly: true,
        executed: false,
        mode: "preview",
        version: 1,
        libraryID: preview.libraryID,
        libraryEditable: lib.editable,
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
        previewDigest: preview.previewDigest,
        rebuild: {
          sourceTaskId: preview.sourceTaskId,
          sourceState: preview.sourceState,
          sourceCounts: preview.sourceCounts,
          sourceExpectedCount: preview.sourceExpectedCount,
          remainingTargets: preview.targets.length,
          excludedCompletedTargets: preview.excludedCompleted,
        },
        items: preview.publicItems,
        warnings: [
          "preview_is_read_only",
          "rebuild_scope_is_source_remaining_targets",
          "new_items_after_source_are_not_included",
        ],
        writesEnabled: writesEnabledSafe(),
      };
    }
    const preview = await buildBatchPreview(
      z,
      lib.libraryID,
      request.operation,
      request.selection,
    );
    const out = publicPreview(z, preview, lib.editable);
    out.writesEnabled = writesEnabledSafe();
    out.previewDigest = preview.planDigest;
    return out;
  }

  if (request.action === "list") {
    const store = readBatchStore(z);
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      version: 1,
      writesEnabled: writesEnabledSafe(),
      store: {
        prefKeySuffix: "batchTasks.v1",
        recoveryBoundary:
          "tasks persist across Zotero restarts; running tasks become interrupted and never auto-resume",
      },
      capacity: storeCapacitySummary(store),
      tasks: sortedTasksNewestFirst(store).map((task) =>
        summarizeTask(task, currentRunId()),
      ),
    };
  }

  if (request.action === "status") {
    const store = readBatchStore(z);
    const task = store.tasks.find((entry) => entry.taskId === request.taskId);
    if (!task) fail("task_not_found", "Batch task was not found");
    const summary = summarizeTask(task, currentRunId());
    const page = task.targets.slice(request.offset, request.offset + request.limit);
    const end = request.offset + page.length;
    const taskCounts = computeCounts(task);
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      version: 1,
      writesEnabled: writesEnabledSafe(),
      task: summary,
      counts: taskCounts,
      countsReconcile: taskCounts.sumOk === 1,
      rollback: task.rollback
        ? {
            state: task.rollback.state,
            executedAt: task.rollback.executedAt,
            counts: { ...task.rollback.counts },
          }
        : null,
      pagination: {
        offset: request.offset,
        limit: request.limit,
        total: task.targets.length,
        nextOffset: end < task.targets.length ? end : null,
      },
      targets: page.map((target) =>
        publicTarget(target, { includeChanges: true }),
      ),
    };
  }

  if (request.action === "results") {
    const store = readBatchStore(z);
    const task = store.tasks.find((entry) => entry.taskId === request.taskId);
    if (!task) fail("task_not_found", "Batch task was not found");
    const filter = request.resultFilter ?? "all";
    const all = task.targets.map((target) => publicTarget(target, { includeChanges: true }));
    const filtered =
      filter === "all"
        ? all
        : all.filter((entry) => entry.category === filter);
    const page = filtered.slice(request.offset, request.offset + request.limit);
    const end = request.offset + page.length;
    const counts = computeCounts(task);
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      version: 1,
      taskId: task.taskId,
      state: effectiveState(task, currentRunId()),
      resultFilter: filter,
      counts: {
        total: counts.total,
        verified: counts.verified,
        failed: counts.failed,
        skipped: counts.skipped,
        conflict: counts.conflict,
        unprocessed: counts.unprocessed,
      },
      countsReconcile: counts.sumOk === 1,
      failed: all
        .filter((entry) => entry.category === "failed")
        .map((entry) => ({
          index: entry.index,
          key: entry.key,
          errorCode: entry.lastError?.code ?? entry.reasonCode,
          failureKind: entry.failureKind,
          attempts: entry.attempts,
        })),
      conflicts: all
        .filter((entry) => entry.category === "conflict")
        .map((entry) => ({
          index: entry.index,
          key: entry.key,
          reasonCode: entry.reasonCode,
          failureKind: entry.failureKind,
        })),
      pagination: {
        offset: request.offset,
        limit: request.limit,
        total: filtered.length,
        nextOffset: end < filtered.length ? end : null,
      },
      items: page,
    };
  }

  // rollback_preview
  return await previewRollbackTask(z, request.taskId as string);
}

export async function handleBatchTaskControl(input: unknown): Promise<Json> {
  const enabled = writesEnabledSafe();
  if (!enabled) {
    fail("write_disabled", "Write operations are disabled");
  }
  const request = parseBatchControlRequest(input);
  if (request.action === "start") {
    return await startBatchTask({
      libraryID: request.libraryID,
      libraryRef: request.libraryRef,
      operation: request.operation,
      selection: request.selection,
      expectedDigest: request.expectedDigest as string,
      batchSize: request.batchSize as number,
      autoRun: request.autoRun as boolean,
      ...(request.rebuildFromTaskId !== undefined
        ? { rebuildFromTaskId: request.rebuildFromTaskId }
        : {}),
    });
  }
  if (request.action === "resume") {
    return await resumeBatchTask(request.taskId as string);
  }
  if (request.action === "pause") {
    return await pauseBatchTask(request.taskId as string);
  }
  if (request.action === "cancel") {
    return await cancelBatchTask(request.taskId as string);
  }
  if (request.action === "retry") {
    return await retryBatchTask({
      taskId: request.taskId as string,
      failureKind: request.failureKind,
      errorCode: request.errorCode,
      targetKeys: request.targetKeys,
    });
  }
  return await rollbackBatchTask(
    request.taskId as string,
    request.expectedDigest as string,
  );
}

export function safeBatchTaskErrorData(error: unknown): Json | null {
  if (!(error instanceof BatchTaskError)) return null;
  const data: Json = { code: error.code };
  const details = error.details && typeof error.details === "object" ? error.details : {};
  if (
    typeof details.currentDigest === "string" &&
    /^[0-9a-f]{32}$/.test(details.currentDigest)
  ) {
    data.currentDigest = details.currentDigest;
  }
  return data;
}

export function resetBatchTaskForTests(): void {
  resetBatchTaskProcessForTests();
}

export {
  runBatchChunk,
  resetBatchTaskProcessForTests,
  currentRunId,
  shutdownBatchTasks,
  isBatchTaskShuttingDown,
} from "./batchTaskEngine";
export {
  batchTaskHooks,
  SAFE_PREF_SOFT_BYTES,
  serializeStore,
  utf8ByteLength,
  makeRoomForTask,
} from "./batchTaskStore";
export { buildRollbackPlan as buildBatchRollbackPlanForTests } from "./batchTaskRollback";

export {
  BATCH_TASK_PREF_KEY,
  BATCH_TASK_VERSION,
  MAX_BATCH_SIZE,
  MAX_BATCH_TARGETS,
  MAX_BATCH_TASKS,
  MAX_STORE_BYTES,
  MAX_STORE_CHARS,
  MAX_TOTAL_TARGETS,
} from "./batchTaskModel";

export { readStoreForTests, writeBatchStore, withStoreLock };

export function batchTaskHasOwnConvenience(obj: object, key: string): boolean {
  return hasOwnKey(obj, key);
}
