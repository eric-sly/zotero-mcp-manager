/**
 * Batch task persistence (2.2a): one fixed non-whitelisted local preference
 * key holds a bounded strict JSON store of tasks and per-target progress.
 *
 * - Fail-closed: corrupt or unexpected store content raises store_corrupt and
 *   is never silently overwritten.
 * - Bounded: at most MAX_BATCH_TASKS tasks, MAX_TOTAL_TARGETS targets and
 *   MAX_STORE_CHARS serialized characters; oldest finished tasks are pruned
 *   before a new task is accepted.
 * - No direct SQLite, no files, no network.
 */

import {
  BATCH_TASK_PREF_KEY,
  BATCH_TASK_VERSION,
  BatchTaskError,
  FAILURE_KINDS,
  MAX_BATCH_SIZE,
  MAX_BATCH_TARGETS,
  MAX_BATCH_TASKS,
  MAX_STORE_BYTES,
  MAX_STORE_CHARS,
  MAX_TOTAL_TARGETS,
  TOTAL_CATEGORIES,
  TARGET_STATUSES,
  fail,
  hasOwn,
  isPlainObject,
  safeRead,
  sortUTF16,
  isValidFailureKind,
  isValidTargetStatus,
  type FailureKind,
  type TargetStatus,
  type TaskState,
} from "./batchTaskModel";

export type BatchHookInfo = {
  reason: string;
  taskId?: string;
  targetIndex?: number;
};

/**
 * Test-only hooks. Production code leaves every hook at its default.
 * Tests use them to simulate save failures and controlled interruption
 * without touching prefs files, Zotero databases or processes.
 */
export const batchTaskHooks: {
  autoPump: boolean;
  tickMs: number;
  failSave: null | ((info: BatchHookInfo) => boolean);
  afterInFlightSave: null | ((info: BatchHookInfo) => Promise<void> | void);
  beforeTargetWrite: null | ((info: BatchHookInfo) => Promise<void> | void);
  afterTargetWrite: null | ((info: BatchHookInfo) => Promise<void> | void);
} = {
  autoPump: true,
  tickMs: 5,
  failSave: null,
  afterInFlightSave: null,
  beforeTargetWrite: null,
  afterTargetWrite: null,
};

export interface BatchTarget {
  index: number;
  key: string;
  itemID: number | null;
  requestId: string;
  status: TargetStatus;
  reasonCode: string | null;
  failureKind: FailureKind | null;
  attempts: number;
  verified: boolean;
  changed: boolean | null;
  verifiedVia: "write_readback" | "recovery_readback" | "existing_marker" | null;
  initial: Record<string, any>;
  after: Record<string, any>;
  result: Record<string, any>;
  lastError: { code: string; kind: FailureKind; at: string } | null;
  verifiedAt: string | null;
}

export interface BatchRollbackItem {
  index: number;
  key: string;
  status:
    | "restored"
    | "partial"
    | "unchanged"
    | "conflict"
    | "unrecoverable";
  reasonCode: string | null;
  restoredFields: string[];
  conflictFields: string[];
  preservedFields: string[];
  unrecoveredFields: string[];
}

export interface BatchTaskRecord {
  version: 1;
  taskId: string;
  createdAt: string;
  updatedAt: string;
  previewDigest: string;
  operation: Record<string, any>;
  selection: Record<string, any>;
  libraryID: number;
  batchSize: number;
  state: TaskState;
  stateReason: string | null;
  runId: string | null;
  keysDigest: string;
  expectedCount: number;
  targets: BatchTarget[];
  /** 2.2.1+: source task this task was explicitly rebuilt from (absent on 2.2.0 records). */
  rebuildOfTaskId?: string | null;
  rollback: null | {
    state: "completed" | "partial" | "failed";
    executedAt: string;
    previewDigest: string;
    counts: Record<string, number>;
    items: BatchRollbackItem[];
  };
}

export interface BatchStore {
  version: 1;
  tasks: BatchTaskRecord[];
}

const TASK_STATES: readonly TaskState[] = [
  "pending",
  "running",
  "paused",
  "interrupted",
  "cancelled",
  "completed",
  "completed_with_errors",
  "failed",
];

export const FINISHED_STATES: readonly TaskState[] = [
  "cancelled",
  "completed",
  "completed_with_errors",
  "failed",
];

export function categoryOfStatus(
  status: TargetStatus,
): (typeof TOTAL_CATEGORIES)[number] {
  if (status === "pending" || status === "in_flight") return "unprocessed";
  return status;
}

export function computeCounts(task: BatchTaskRecord): Record<string, number> {
  const counts: Record<string, number> = {
    total: task.targets.length,
    verified: 0,
    failed: 0,
    skipped: 0,
    conflict: 0,
    unprocessed: 0,
  };
  for (const target of task.targets) {
    counts[categoryOfStatus(target.status)] += 1;
  }
  counts.sumOk =
    counts.verified + counts.failed + counts.skipped + counts.conflict + counts.unprocessed ===
      counts.total &&
    counts.total === task.expectedCount
      ? 1
      : 0;
  return counts;
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function validateTarget(raw: unknown, index: number): BatchTarget {
  if (!isPlainObject(raw)) fail("store_corrupt", "Task target is corrupted");
  const t = raw as Record<string, any>;
  if (
    t.index !== index ||
    typeof t.key !== "string" ||
    !/^[A-Za-z0-9]{8}$/.test(t.key) ||
    !(t.itemID === null || (Number.isSafeInteger(t.itemID) && t.itemID > 0)) ||
    typeof t.requestId !== "string" ||
    !/^bt\.[a-f0-9]{16}\.[0-9]{4}$/.test(t.requestId) ||
    !isValidTargetStatus(t.status) ||
    !(t.reasonCode === null || typeof t.reasonCode === "string") ||
    !(t.failureKind === null || isValidFailureKind(t.failureKind)) ||
    typeof t.attempts !== "number" ||
    !Number.isSafeInteger(t.attempts) ||
    t.attempts < 0 ||
    typeof t.verified !== "boolean" ||
    !(t.changed === null || typeof t.changed === "boolean") ||
    !(
      t.verifiedVia === null ||
      t.verifiedVia === "write_readback" ||
      t.verifiedVia === "recovery_readback" ||
      t.verifiedVia === "existing_marker"
    ) ||
    !isPlainObject(t.initial) ||
    !isPlainObject(t.after) ||
    !isPlainObject(t.result) ||
    !(t.lastError === null ||
      (isPlainObject(t.lastError) &&
        typeof t.lastError.code === "string" &&
        isValidFailureKind(t.lastError.kind) &&
        isTimestamp(t.lastError.at))) ||
    !(t.verifiedAt === null || isTimestamp(t.verifiedAt))
  ) {
    fail("store_corrupt", "Task target has an unexpected shape");
  }
  return raw as BatchTarget;
}

function validateStoredTask(raw: unknown, seenIds: Set<string>): BatchTaskRecord {
  if (!isPlainObject(raw)) fail("store_corrupt", "Task record is corrupted");
  const task = raw as Record<string, any>;
  if (
    task.version !== 1 ||
    typeof task.taskId !== "string" ||
    !/^[a-f0-9]{16}$/.test(task.taskId) ||
    seenIds.has(task.taskId) ||
    !isTimestamp(task.createdAt) ||
    !isTimestamp(task.updatedAt) ||
    typeof task.previewDigest !== "string" ||
    !/^[0-9a-f]{32}$/.test(task.previewDigest) ||
    !isPlainObject(task.operation) ||
    typeof task.operation.type !== "string" ||
    !isPlainObject(task.selection) ||
    !Number.isSafeInteger(task.libraryID) ||
    task.libraryID < 1 ||
    !Number.isSafeInteger(task.batchSize) ||
    task.batchSize < 1 ||
    task.batchSize > MAX_BATCH_SIZE ||
    typeof task.state !== "string" ||
    !TASK_STATES.includes(task.state as TaskState) ||
    !(task.stateReason === null || typeof task.stateReason === "string") ||
    !(task.runId === null || typeof task.runId === "string") ||
    typeof task.keysDigest !== "string" ||
    !/^[0-9a-f]{32}$/.test(task.keysDigest) ||
    !Number.isSafeInteger(task.expectedCount) ||
    task.expectedCount < 1 ||
    task.expectedCount > MAX_BATCH_TARGETS ||
    !Array.isArray(task.targets) ||
    task.targets.length !== task.expectedCount ||
    task.targets.length > MAX_BATCH_TARGETS ||
    !(
      task.rollback === null ||
      (isPlainObject(task.rollback) &&
        ["completed", "partial", "failed"].includes(task.rollback.state) &&
        isTimestamp(task.rollback.executedAt) &&
        typeof task.rollback.previewDigest === "string" &&
        isPlainObject(task.rollback.counts) &&
        Array.isArray(task.rollback.items))
    ) ||
    !(
      task.rebuildOfTaskId === undefined ||
      task.rebuildOfTaskId === null ||
      (typeof task.rebuildOfTaskId === "string" &&
        /^[a-f0-9]{16}$/.test(task.rebuildOfTaskId) &&
        task.rebuildOfTaskId !== task.taskId)
    )
  ) {
    fail("store_corrupt", "Task record has an unexpected shape");
  }
  seenIds.add(task.taskId);
  const keys = new Set<string>();
  for (let i = 0; i < task.targets.length; i++) {
    const target = validateTarget(task.targets[i], i);
    if (keys.has(target.key)) fail("store_corrupt", "Task targets contain duplicate keys");
    keys.add(target.key);
  }
  const counts = computeCounts(raw as BatchTaskRecord);
  if (counts.sumOk !== 1) {
    fail("store_corrupt", "Task category counts do not reconcile");
  }
  if (
    (task.state === "completed" || task.state === "completed_with_errors") &&
    counts.unprocessed !== 0
  ) {
    fail("store_corrupt", "Finished task still has unresolved targets");
  }
  return raw as BatchTaskRecord;
}

let cachedStoreRaw: string | null = null;

export function parseStoreRaw(raw: unknown): BatchStore {
  if (raw === undefined || raw === null) {
    return { version: 1, tasks: [] };
  }
  if (typeof raw !== "string") {
    fail("store_corrupt", "Batch task store has an unexpected type");
  }
  if (raw === "") {
    return { version: 1, tasks: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("store_corrupt", "Batch task store is not valid JSON");
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== BATCH_TASK_VERSION ||
    !Array.isArray(parsed.tasks) ||
    parsed.tasks.length > MAX_BATCH_TASKS
  ) {
    fail("store_corrupt", "Batch task store has an unexpected shape");
  }
  const tasks: BatchTaskRecord[] = [];
  const seenIds = new Set<string>();
  for (const entry of parsed.tasks) {
    tasks.push(validateStoredTask(entry, seenIds));
  }
  let totalTargets = 0;
  for (const task of tasks) totalTargets += task.targets.length;
  if (totalTargets > MAX_TOTAL_TARGETS) {
    fail("store_corrupt", "Batch task store exceeds the target budget");
  }
  cachedStoreRaw = raw;
  return { version: 1, tasks };
}

function getPrefs(z: any): any {
  const read = safeRead(z, "Prefs");
  if (!read.ok || !read.value) fail("store_unavailable", "Preference API is unavailable");
  return read.value;
}

export function readBatchStore(z: any): BatchStore {
  const prefs = getPrefs(z);
  let getFn: any;
  try {
    getFn = prefs.get;
  } catch {
    getFn = undefined;
  }
  if (typeof getFn !== "function") {
    fail("store_unavailable", "Preference read API is unavailable");
  }
  let raw: unknown;
  try {
    raw = getFn.call(prefs, BATCH_TASK_PREF_KEY, true);
  } catch {
    fail("store_unavailable", "Batch task store could not be read");
  }
  if (typeof raw === "string" && raw.length > 0 && raw === cachedStoreRaw) {
    try {
      return JSON.parse(raw) as BatchStore;
    } catch {
      cachedStoreRaw = null;
    }
  }
  return parseStoreRaw(raw);
}

const UTF8_ENCODER = new TextEncoder();

/** Exact UTF-8 byte length of a serialized string (Gecko preference strings are byte-bounded). */
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export function serializeStore(store: BatchStore): string {
  const text = JSON.stringify(store);
  const bytes = utf8ByteLength(text);
  if (text.length > MAX_STORE_CHARS || bytes > MAX_STORE_BYTES) {
    fail("capacity_exceeded", "Batch task store size limit would be exceeded", {
      maxStoreChars: MAX_STORE_CHARS,
      maxStoreBytes: MAX_STORE_BYTES,
      storeChars: text.length,
      storeBytes: bytes,
    });
  }
  return text;
}

export function writeBatchStore(
  z: any,
  store: BatchStore,
  info: BatchHookInfo,
): void {
  const prefs = getPrefs(z);
  let setFn: any;
  let getFn: any;
  try {
    setFn = prefs.set;
    getFn = prefs.get;
  } catch {
    setFn = undefined;
    getFn = undefined;
  }
  if (typeof setFn !== "function" || typeof getFn !== "function") {
    fail("store_unavailable", "Preference write API is unavailable");
  }
  if (batchTaskHooks.failSave && batchTaskHooks.failSave(info)) {
    fail("write_failed", "Batch task store save failed", { persisted: false });
  }
  const serialized = serializeStore(store);
  let error = false;
  try {
    setFn.call(prefs, BATCH_TASK_PREF_KEY, serialized, true);
  } catch {
    error = true;
  }
  if (error) {
    fail("write_failed", "Batch task store save failed", { persisted: false });
  }
  let readback: unknown;
  try {
    readback = getFn.call(prefs, BATCH_TASK_PREF_KEY, true);
  } catch {
    readback = null;
  }
  if (readback !== serialized) {
    cachedStoreRaw = null;
    fail("write_failed", "Batch task store read-back did not match", {
      persisted: false,
    });
  }
  cachedStoreRaw = serialized;
}

let lockTail: Promise<any> = Promise.resolve();

/**
 * Serializes every store read-modify-write and control action in this plugin
 * process. Library writes themselves run outside the lock so long native
 * calls do not block status/control requests for other tasks.
 */
export function withStoreLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = lockTail.then(fn, fn);
  lockTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function effectiveState(task: BatchTaskRecord, runId: string): TaskState {
  if (task.state === "running" && task.runId !== runId) return "interrupted";
  return task.state;
}

/**
 * Normalizes tasks left "running" by an earlier plugin process to
 * "interrupted" so nothing executes automatically after a restart.
 */
export function normalizeStaleRunning(store: BatchStore, runId: string): boolean {
  let changed = false;
  for (const task of store.tasks) {
    if (task.state === "running" && task.runId !== runId) {
      task.state = "interrupted";
      task.stateReason = task.stateReason ?? "process_restarted";
      task.runId = null;
      changed = true;
    }
  }
  return changed;
}

/**
 * Drops oldest finished tasks until the new task fits the budget. Running,
 * paused, interrupted and pending tasks are never pruned automatically.
 */
// Soft budget in UTF-8 bytes (not JS UTF-16 code units) so CJK/emoji task payloads
// cannot cross the Gecko preference byte ceiling while char-based math still thinks
// there is room. 750 KB leaves 250 KB headroom below MAX_STORE_BYTES for per-target
// progress growth of an active 1000-target task.
export const SAFE_PREF_SOFT_BYTES = 750_000;

export function makeRoomForTask(
  store: BatchStore,
  newTargetCount: number,
  protectTaskIds: readonly string[] = [],
  estimatedNewTaskBytes = 0,
): { pruned: string[] } {
  if (newTargetCount < 1 || newTargetCount > MAX_BATCH_TARGETS) {
    fail("capacity_exceeded", "Task target count exceeds the per-task limit");
  }
  const protectedIds = new Set(protectTaskIds);
  const pruned: string[] = [];
  const totalTargets = () =>
    store.tasks.reduce((sum, task) => sum + task.targets.length, 0);
  const estimatedBytes = Math.max(0, estimatedNewTaskBytes);
  const projectedBytes = () =>
    utf8ByteLength(JSON.stringify(store)) + estimatedBytes;
  const candidates = () =>
    store.tasks
      .map((task, position) => ({ task, position }))
      .filter(
        ({ task }) =>
          FINISHED_STATES.includes(task.state) && !protectedIds.has(task.taskId),
      )
      .sort((a, b) => {
        const ta = Date.parse(a.task.updatedAt);
        const tb = Date.parse(b.task.updatedAt);
        return ta !== tb ? ta - tb : a.position - b.position;
      });
  while (
    store.tasks.length >= MAX_BATCH_TASKS ||
    totalTargets() + newTargetCount > MAX_TOTAL_TARGETS ||
    (estimatedBytes > 0 &&
      store.tasks.length > 0 &&
      projectedBytes() > SAFE_PREF_SOFT_BYTES)
  ) {
    const next = candidates()[0];
    if (!next) {
      fail(
        "capacity_exceeded",
        "Batch task capacity is full and no finished task can be pruned",
        {
          maxTasks: MAX_BATCH_TASKS,
          maxTotalTargets: MAX_TOTAL_TARGETS,
          maxStoreChars: MAX_STORE_CHARS,
          maxStoreBytes: MAX_STORE_BYTES,
          safePrefSoftBytes: SAFE_PREF_SOFT_BYTES,
          projectedBytes: projectedBytes(),
          estimatedTaskBytes: estimatedBytes,
        },
      );
    }
    pruned.push(next.task.taskId);
    store.tasks.splice(next.position, 1);
  }
  return { pruned };
}

export function summarizeTask(
  task: BatchTaskRecord,
  runId: string,
): Record<string, any> {
  const counts = computeCounts(task);
  const state = effectiveState(task, runId);
  return {
    taskId: task.taskId,
    state,
    stateReason: task.stateReason,
    operation: task.operation?.type ?? "unknown",
    libraryID: task.libraryID,
    batchSize: task.batchSize,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    expectedCount: task.expectedCount,
    counts: {
      total: counts.total,
      verified: counts.verified,
      failed: counts.failed,
      skipped: counts.skipped,
      conflict: counts.conflict,
      unprocessed: counts.unprocessed,
    },
    countsReconcile: counts.sumOk === 1,
    rebuildOfTaskId:
      typeof task.rebuildOfTaskId === "string" ? task.rebuildOfTaskId : null,
    rollback: task.rollback
      ? {
          state: task.rollback.state,
          executedAt: task.rollback.executedAt,
          counts: { ...task.rollback.counts },
        }
      : null,
  };
}

export function publicTarget(
  target: BatchTarget,
  options: { includeChanges?: boolean } = {},
): Record<string, any> {
  const out: Record<string, any> = {
    index: target.index,
    key: target.key,
    requestId: target.requestId,
    status: target.status,
    category: categoryOfStatus(target.status),
    reasonCode: target.reasonCode,
    failureKind: target.failureKind,
    attempts: target.attempts,
    verified: target.verified,
    changed: target.changed,
    verifiedVia: target.verifiedVia,
    verifiedAt: target.verifiedAt,
    lastError: target.lastError ? { ...target.lastError } : null,
  };
  if (options.includeChanges) {
    const fields = target.result?.changedFields;
    if (Array.isArray(fields)) out.changedFields = [...fields];
    if (typeof target.result?.noteKey === "string") out.noteKey = target.result.noteKey;
  }
  return out;
}

export function sanitizeRollbackItem(raw: unknown): BatchRollbackItem {
  if (!isPlainObject(raw)) {
    fail("store_corrupt", "Rollback result item is corrupted");
  }
  const item = raw as Record<string, any>;
  const statuses = ["restored", "partial", "unchanged", "conflict", "unrecoverable"];
  const fieldList = (value: unknown) =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
      ? [...value]
      : [];
  if (
    !Number.isSafeInteger(item.index) ||
    typeof item.key !== "string" ||
    !statuses.includes(item.status)
  ) {
    fail("store_corrupt", "Rollback result item has an unexpected shape");
  }
  return {
    index: item.index,
    key: item.key,
    status: item.status,
    reasonCode: typeof item.reasonCode === "string" ? item.reasonCode : null,
    restoredFields: fieldList(item.restoredFields),
    conflictFields: fieldList(item.conflictFields),
    preservedFields: fieldList(item.preservedFields),
    unrecoveredFields: fieldList(item.unrecoveredFields),
  };
}

export function hasOwnKey(obj: object, key: string): boolean {
  return hasOwn(obj, key);
}

export const BATCH_STORE_LIMITS = {
  tasks: MAX_BATCH_TASKS,
  targetsPerTask: MAX_BATCH_TARGETS,
  totalTargets: MAX_TOTAL_TARGETS,
  storeChars: MAX_STORE_CHARS,
  storeBytes: MAX_STORE_BYTES,
  safePrefSoftBytes: SAFE_PREF_SOFT_BYTES,
  batchSizeMax: MAX_BATCH_SIZE,
  failureKinds: [...FAILURE_KINDS],
  targetStatuses: [...TARGET_STATUSES],
};

export function assertValidTaskOrThrow(task: unknown): BatchTaskRecord {
  const seen = new Set<string>();
  return validateStoredTask(task, seen);
}

export function sortedTasksNewestFirst(store: BatchStore): BatchTaskRecord[] {
  return [...store.tasks].sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (ta !== tb) return tb - ta;
    return sortUTF16(b.taskId, a.taskId);
  });
}

export function throwBatchError(code: string, message: string, details: Record<string, any> = {}): never {
  throw new BatchTaskError(code, message, details);
}
