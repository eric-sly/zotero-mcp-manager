/**
 * Write-operation audit log, recovery capability table, safe summary
 * derivation and read-only state probes for operation_log (M13).
 *
 * Records are strictly sanitized fixed-shape objects kept in an in-memory
 * ring plus one fixed plugin preference key holding a JSON array of the
 * latest records. All preference persistence is fail-safe and only runs
 * while writes are enabled. No library records, files, databases, network
 * or dynamic code paths are used here.
 */

import {
  PREFERENCES,
  PLUGIN_PREFIX,
  isValidPreferenceValue,
  readPreferenceState,
} from "./librarySettings";
import { isWriteEnabled } from "./toolAccess";

type Json = Record<string, any>;

export const OPERATION_LOG_PREF_KEY =
  "extensions.zotero.zotero-mcp-manager.operationLog.records.v1";

const MAX_MEMORY_RECORDS = 200;
const MAX_PERSISTED_RECORDS = 80;
const MAX_TARGETS = 50;
const MAX_READBACK_ITEMS = 50;
const MAX_FAILURES = 20;
const MAX_COUNT_VALUE = 1000000;
const MAX_UNDO_CONTEXTS = 50;
const MAX_ZIP_KEYS = 100;

export const WRITE_TOOL_NAMES: readonly string[] = [
  "create_collection",
  "update_collection",
  "delete_collection",
  "add_items_to_collection",
  "remove_items_from_collection",
  "write_note",
  "write_tag",
  "write_metadata",
  "write_item",
  "write_saved_search",
  "write_library_tag",
  "note_write",
  "note_write_batch",
  "annotate_pdf",
  "reader_open",
  "library_delete",
  "write_library_settings",
  "undo",
  "record_paper_decisions",
  "batch_task_control",
  "papervault_export",
];
const WRITE_TOOL_SET = new Set(WRITE_TOOL_NAMES);

const PREFERENCE_NAMES = new Set(PREFERENCES.map((p) => p.key));
const PREFERENCE_BY_KEY = new Map(PREFERENCES.map((p) => [p.key, p]));

const HEX32 = /^[0-9a-f]{32}$/;
const ZOTERO_KEY = /^[A-Za-z0-9]{8}$/;
const ACTION_TOKEN = /^[a-z_]{1,32}$/;
const CODE_TOKEN = /^[a-z0-9_]{1,64}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type OperationCategory =
  | "reversible"
  | "trash_restorable"
  | "backup_only"
  | "none";
export type OperationRoute =
  | "undo_tool"
  | "tool_native"
  | "restore"
  | "backup"
  | "none";

export class OperationLogError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OperationLogError";
    this.code = code;
  }
}

export function isOperationLogError(error: unknown): error is OperationLogError {
  return error instanceof OperationLogError;
}

function fail(code: string, message: string): never {
  throw new OperationLogError(code, message);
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

function safeRead(target: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: target[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

// Real Zotero plugin runtimes expose callable objects (typeof "function")
// for globalThis.Zotero and several native sub-APIs. Native objects accept
// both ordinary objects and callable objects; null/primitives are rejected.
function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

function sortUTF16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function cyrb128Text(input: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function safeCode(value: unknown): string | null {
  return typeof value === "string" && CODE_TOKEN.test(value) ? value : null;
}

function safeDigest(value: unknown): string | null {
  return typeof value === "string" && HEX32.test(value) ? value : null;
}

function safeAction(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (ACTION_TOKEN.test(value)) return value;
  const mapped: Record<string, string> = {
    undoPreview: "undo_preview",
    undoExecute: "undo_execute",
    importFile: "import_file",
    linkFile: "link_file",
    linkUrl: "link_url",
    importSnapshot: "import_snapshot",
    findPdf: "find_pdf",
  };
  return hasOwn(mapped, value) ? mapped[value] : null;
}

function boundedToken(prefix: string, action: unknown): string {
  const normalized = safeAction(action);
  if (!normalized) return "unknown";
  const joined = prefix + "_" + normalized;
  return joined.length <= 32 ? joined : joined.slice(0, 32);
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function clampCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value) || value < 0) return null;
  return Math.min(value, MAX_COUNT_VALUE);
}

// ---------------------------------------------------------------------------
// Fixed recovery capability table. Branch tokens match record.action tokens
// where applicable; three category tables describe success-execute-change
// rows only.
// ---------------------------------------------------------------------------

export interface RecoveryCapabilityRow {
  tool: string;
  branch: string;
  category: OperationCategory;
  route: OperationRoute;
}

function row(
  tool: string,
  branch: string,
  category: OperationCategory,
  route: OperationRoute,
): RecoveryCapabilityRow {
  return { tool, branch, category, route };
}

const REVERSIBLE_ROWS: readonly RecoveryCapabilityRow[] = [
  row("write_library_settings", "set", "reversible", "undo_tool"),
  row("add_items_to_collection", "legacy", "reversible", "undo_tool"),
  row("remove_items_from_collection", "legacy", "reversible", "undo_tool"),
  row("write_tag", "add", "reversible", "undo_tool"),
  row("write_tag", "remove_object", "reversible", "undo_tool"),
  row("write_metadata", "metadata_write_execute", "reversible", "tool_native"),
  row("write_metadata", "type_change_write_execute", "reversible", "tool_native"),
  row("write_metadata", "related_write_execute", "reversible", "tool_native"),
  row("write_item", "manual_create_execute", "reversible", "tool_native"),
  row("write_item", "bibliography_import_execute", "reversible", "tool_native"),
];

const TRASH_RESTORABLE_ROWS: readonly RecoveryCapabilityRow[] = [
  row("create_collection", "legacy", "trash_restorable", "restore"),
  row("delete_collection", "legacy_trash", "trash_restorable", "restore"),
  row("write_note", "create", "trash_restorable", "restore"),
  row("write_item", "attachment_ops_import_file", "trash_restorable", "restore"),
  row("write_item", "attachment_ops_link_file", "trash_restorable", "restore"),
  row("write_item", "attachment_ops_link_url", "trash_restorable", "restore"),
  row("write_item", "attachment_ops_import_snapshot", "trash_restorable", "restore"),
  row("write_item", "attachment_ops_trash", "trash_restorable", "restore"),
  row("write_item", "legacy_create", "trash_restorable", "restore"),
  row("write_item", "legacy_import", "trash_restorable", "restore"),
  row("write_saved_search", "create", "trash_restorable", "restore"),
  row("write_saved_search", "delete", "trash_restorable", "restore"),
  row("note_write", "create", "trash_restorable", "restore"),
  row("note_write_batch", "create", "trash_restorable", "restore"),
  row("library_delete", "trash", "trash_restorable", "restore"),
];

const BACKUP_ONLY_ROWS: readonly RecoveryCapabilityRow[] = [
  row("update_collection", "legacy", "backup_only", "backup"),
  row("delete_collection", "legacy_permanent", "backup_only", "backup"),
  row("write_note", "update", "backup_only", "backup"),
  row("write_note", "append", "backup_only", "backup"),
  row("write_tag", "remove_string", "backup_only", "backup"),
  row("write_tag", "set", "backup_only", "backup"),
  row("write_metadata", "legacy", "backup_only", "backup"),
  row("write_item", "attachment_ops_rename", "backup_only", "backup"),
  row("write_item", "attachment_ops_relocate", "backup_only", "backup"),
  row("write_item", "attachment_ops_reparent", "backup_only", "backup"),
  row("write_item", "attachment_ops_detach", "backup_only", "backup"),
  row("write_item", "legacy_reparent", "backup_only", "backup"),
  row("write_saved_search", "update", "backup_only", "backup"),
  row("write_library_tag", "rename", "backup_only", "backup"),
  row("write_library_tag", "merge", "backup_only", "backup"),
  row("write_library_tag", "delete", "backup_only", "backup"),
  row("write_library_tag", "color", "backup_only", "backup"),
  row("write_library_tag", "sort", "backup_only", "backup"),
  row("note_write", "update", "backup_only", "backup"),
  row("note_write", "append", "backup_only", "backup"),
  row("note_write_batch", "update", "backup_only", "backup"),
  row("note_write_batch", "append", "backup_only", "backup"),
  row("annotate_pdf", "update", "backup_only", "backup"),
  row("library_delete", "merge", "backup_only", "backup"),
  row("record_paper_decisions", "record", "backup_only", "backup"),
  row("batch_task_control", "task_control", "backup_only", "backup"),
  row("papervault_export", "export", "backup_only", "backup"),
  row("papervault_export", "resume", "backup_only", "backup"),
];

const UNDO_TOOL_ROUTES: readonly { tool: string; branch: string }[] = [
  { tool: "write_library_settings", branch: "set" },
  { tool: "add_items_to_collection", branch: "legacy" },
  { tool: "remove_items_from_collection", branch: "legacy" },
  { tool: "write_tag", branch: "add" },
  { tool: "write_tag", branch: "remove_object" },
];

const CAPABILITY_NOTES: readonly string[] = [
  "records_memory_latest_200",
  "records_pref_latest_80",
  "write_disabled_records_none",
  "restore_from_trash_native",
  "native_undo_via_tool",
  "backup_only_no_automatic_undo",
  "undo_context_in_memory_only",
  "undo_tool_requires_context_and_fresh_probe",
  "preference_record_key_not_whitelisted",
];

export function getRecoveryCapabilities(): Json {
  return {
    reversible: REVERSIBLE_ROWS.map((r) => ({ ...r })),
    trash_restorable: TRASH_RESTORABLE_ROWS.map((r) => ({ ...r })),
    backup_only: BACKUP_ONLY_ROWS.map((r) => ({ ...r })),
    undo_tool_routes: UNDO_TOOL_ROUTES.map((r) => ({ ...r })),
  };
}

// ---------------------------------------------------------------------------
// Record model and classification
// ---------------------------------------------------------------------------

export interface OperationPreviewSummary {
  performed: boolean;
  digest: string | null;
  matched: boolean | null;
  wouldChange: boolean | null;
}

export interface OperationCounts {
  targets: number;
  changed: number;
  created: number;
  updated: number;
  removed: number;
  trashed: number;
  restored: number;
  skipped: number;
  failed: number;
  verified: number;
}

export interface OperationTarget {
  kind:
    | "item"
    | "collection"
    | "savedSearch"
    | "annotation"
    | "attachment"
    | "note"
    | "preference"
    | "relation"
    | "operation"
    | "other";
  key?: string;
  id?: number;
}

export interface OperationReadback {
  verified: boolean | null;
  itemCount: number;
  verifiedCount: number;
  items: Array<{ index: number; verified: boolean; code: string | null }>;
}

export interface OperationFailure {
  code: string;
  count: number;
}

export interface OperationRecord {
  version: 1;
  operationId: string;
  sequence: number;
  tool: string;
  action: string;
  mode: "preview" | "execute";
  outcome: "success" | "rejected" | "failed";
  stableCode: string | null;
  category: OperationCategory;
  route: OperationRoute;
  undoState: "available" | "executed" | "not_applicable";
  preview: OperationPreviewSummary;
  changed: boolean | null;
  counts: OperationCounts;
  targets: OperationTarget[];
  readback: OperationReadback;
  failures: OperationFailure[];
  beforeDigest: string | null;
  afterDigest: string | null;
  createdAt: string;
  undoneAt: string | null;
  undoneBy: string | null;
}

const REJECT_CODES = new Set([
  "invalid_request",
  "invalid_tag",
  "invalid_content",
  "invalid_field_choice",
  "preview_required",
  "preview_stale",
  "forbidden_preference",
  "invalid_preference_value",
  "duplicate_tag",
  "tag_type_conflict",
  "protected_object",
  "protected_tag",
  "undo_conflict",
  "undo_not_reversible",
  "operation_not_found",
  "operation_not_executed",
  "undo_already_executed",
  "undo_context_unavailable",
  "undo_state_unavailable",
  "native_api_unavailable",
  "target_unavailable",
  "capacity_exceeded",
]);

function isStrictTagObject(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !hasOwn(value, "tag") || !hasOwn(value, "type")) {
    return false;
  }
  return (
    typeof value.tag === "string" &&
    value.tag.trim().length > 0 &&
    value.tag.length <= 255 &&
    (value.type === 0 || value.type === 1)
  );
}

function tagListAllObjects(tags: unknown): boolean {
  return (
    Array.isArray(tags) &&
    tags.length > 0 &&
    tags.every((entry) => isStrictTagObject(entry))
  );
}

function resolveRequestAction(tool: string, request: unknown, data: unknown): string {
  const req = isPlainObject(request) ? request : {};
  const dataObj = isPlainObject(data) ? data : {};
  const rawAction = typeof req.action === "string" ? req.action : null;
  switch (tool) {
    case "create_collection":
    case "update_collection":
    case "add_items_to_collection":
    case "remove_items_from_collection":
      return "legacy";
    case "delete_collection": {
      const permanent =
        req.permanent === true ||
        dataObj.mode === "permanent" ||
        dataObj.permanentlyDeleted === true;
      return permanent ? "legacy_permanent" : "legacy_trash";
    }
    case "write_note":
    case "write_saved_search":
    case "write_library_tag":
    case "note_write":
    case "annotate_pdf": {
      const token = safeAction(rawAction);
      return token ?? "unknown";
    }
    case "write_tag": {
      if (rawAction === "add") return "add";
      if (rawAction === "set") return "set";
      if (rawAction === "remove") {
        if (tagListAllObjects(req.tags)) return "remove_object";
        return "remove_string";
      }
      return safeAction(rawAction) ?? "unknown";
    }
    case "write_metadata": {
      if (isPlainObject(req.metadataWrite)) {
        return boundedToken("metadata_write", req.metadataWrite.action);
      }
      if (isPlainObject(req.typeChangeWrite)) {
        return boundedToken("type_change_write", req.typeChangeWrite.action);
      }
      if (isPlainObject(req.relatedWrite)) {
        return boundedToken("related_write", req.relatedWrite.action);
      }
      return "legacy";
    }
    case "write_item": {
      if (isPlainObject(req.manualCreate)) {
        return boundedToken("manual_create", req.manualCreate.action);
      }
      if (isPlainObject(req.bibliographyImport)) {
        return boundedToken("bibliography_import", req.bibliographyImport.action);
      }
      if (isPlainObject(req.attachmentOps)) {
        const mapped = safeAction(req.attachmentOps.action);
        if (
          mapped &&
          [
            "import_file",
            "link_file",
            "link_url",
            "import_snapshot",
            "find_pdf",
            "rename",
            "relocate",
            "reparent",
            "detach",
            "trash",
          ].includes(mapped)
        ) {
          return "attachment_ops_" + mapped;
        }
        return "attachment_ops_unknown";
      }
      const token = safeAction(rawAction);
      return token ? "legacy_" + token : "legacy_unknown";
    }
    case "note_write_batch": {
      const items = Array.isArray(req.items) ? req.items : [];
      if (items.length === 0) return "unknown";
      const actions = items.map((item) =>
        isPlainObject(item) && typeof item.action === "string" ? item.action : "",
      );
      if (actions.every((a) => a === "create")) return "create";
      if (actions.every((a) => a === "update")) return "update";
      if (actions.every((a) => a === "append")) return "append";
      return "batch_mixed";
    }
    case "reader_open":
      return "open";
    case "library_delete":
      return safeAction(rawAction) ?? "unknown";
    case "write_library_settings":
      return "set";
    case "undo":
      return rawAction === "preview" || rawAction === "execute"
        ? rawAction
        : "unknown";
    case "record_paper_decisions":
      return "record";
    case "batch_task_control":
      if (rawAction === "pause" || rawAction === "cancel") {
        return safeAction(rawAction) ?? "unknown";
      }
      return "task_control";
    case "papervault_export":
      return rawAction === "resume" ? "resume" : "export";
    default:
      return "unknown";
  }
}

function verifiedCountOf(data: Json): number {
  const top = data.verifiedCount;
  if (typeof top === "number" && Number.isFinite(top) && top > 0) return top;
  if (isPlainObject(data.summary)) {
    const nested = data.summary.verifiedCount;
    if (typeof nested === "number" && Number.isFinite(nested) && nested > 0) {
      return nested;
    }
  }
  return 0;
}

function classifyBatchAction(request: Json): {
  action: string;
  category: OperationCategory;
  route: OperationRoute;
} {
  const items = Array.isArray(request.items) ? request.items : [];
  if (items.length === 0) {
    return { action: "unknown", category: "none", route: "none" };
  }
  const actions = items.map((item) =>
    isPlainObject(item) && typeof item.action === "string" ? item.action : "",
  );
  if (actions.every((a) => a === "create")) {
    return { action: "create", category: "trash_restorable", route: "restore" };
  }
  if (
    actions.some((a) => a === "update" || a === "append") &&
    actions.every((a) => a === "create" || a === "update" || a === "append")
  ) {
    return { action: "batch_mixed", category: "backup_only", route: "backup" };
  }
  return { action: "unknown", category: "none", route: "none" };
}

export interface OperationClassification {
  action: string;
  category: OperationCategory;
  route: OperationRoute;
}

export interface ClassifyOperationInput {
  tool: string;
  request: unknown;
  data: unknown;
  outcome: "success" | "rejected" | "failed";
  mode: "preview" | "execute";
  changed: boolean | null;
}

/**
 * Pure fixed-table classifier from the contract. Ordering: outcome/mode/
 * changed gates first, then one fixed row per tool request branch.
 */
export function classifyOperation(input: ClassifyOperationInput): OperationClassification {
  const { tool, request, data, outcome, mode, changed } = input;
  const req = isPlainObject(request) ? request : {};
  const dataObj = isPlainObject(data) ? data : {};
  const action = resolveRequestAction(tool, request, data);
  const none: OperationClassification = { action, category: "none", route: "none" };
  if (outcome !== "success" || mode !== "execute" || changed === false) {
    return none;
  }
  switch (tool) {
    case "create_collection":
      return { action, category: "trash_restorable", route: "restore" };
    case "update_collection": {
      if (req["deleted"] === false || dataObj.restored === true) {
        return none;
      }
      return { action, category: "backup_only", route: "backup" };
    }
    case "delete_collection": {
      const permanent =
        req.permanent === true ||
        dataObj.mode === "permanent" ||
        dataObj.permanentlyDeleted === true;
      if (permanent) {
        return { action, category: "backup_only", route: "backup" };
      }
      return { action, category: "trash_restorable", route: "restore" };
    }
    case "add_items_to_collection":
    case "remove_items_from_collection":
      return { action, category: "reversible", route: "undo_tool" };
    case "write_note": {
      if (req.action === "create") {
        return { action, category: "trash_restorable", route: "restore" };
      }
      if (req.action === "update" || req.action === "append") {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "write_tag": {
      if (req.action === "add") {
        return { action, category: "reversible", route: "undo_tool" };
      }
      if (req.action === "remove") {
        if (tagListAllObjects(req.tags)) {
          return { action, category: "reversible", route: "undo_tool" };
        }
        return { action, category: "backup_only", route: "backup" };
      }
      if (req.action === "set") {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "write_metadata": {
      if (isPlainObject(req.metadataWrite)) {
        return req.metadataWrite.action === "execute"
          ? { action, category: "reversible", route: "tool_native" }
          : none;
      }
      if (isPlainObject(req.typeChangeWrite)) {
        return req.typeChangeWrite.action === "execute"
          ? { action, category: "reversible", route: "tool_native" }
          : none;
      }
      if (isPlainObject(req.relatedWrite)) {
        return req.relatedWrite.action === "execute"
          ? { action, category: "reversible", route: "tool_native" }
          : none;
      }
      return { action, category: "backup_only", route: "backup" };
    }
    case "write_item": {
      if (isPlainObject(req.manualCreate)) {
        return req.manualCreate.action === "execute"
          ? { action, category: "reversible", route: "tool_native" }
          : none;
      }
      if (isPlainObject(req.bibliographyImport)) {
        return req.bibliographyImport.action === "execute" &&
          verifiedCountOf(dataObj) > 0
          ? { action, category: "reversible", route: "tool_native" }
          : none;
      }
      if (isPlainObject(req.attachmentOps)) {
        const op = req.attachmentOps.action;
        if (
          op === "importFile" ||
          op === "linkFile" ||
          op === "linkUrl" ||
          op === "importSnapshot" ||
          op === "trash"
        ) {
          return { action, category: "trash_restorable", route: "restore" };
        }
        if (
          op === "rename" ||
          op === "relocate" ||
          op === "reparent" ||
          op === "detach"
        ) {
          return { action, category: "backup_only", route: "backup" };
        }
        return none;
      }
      if (req.action === "create" || req.action === "import") {
        return { action, category: "trash_restorable", route: "restore" };
      }
      if (req.action === "reparent") {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "write_saved_search": {
      if (req.action === "create" || req.action === "delete") {
        return { action, category: "trash_restorable", route: "restore" };
      }
      if (req.action === "update") {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "write_library_tag": {
      if (
        req.action === "rename" ||
        req.action === "merge" ||
        req.action === "delete" ||
        req.action === "color" ||
        req.action === "sort"
      ) {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "note_write": {
      if (req.action === "create") {
        return { action, category: "trash_restorable", route: "restore" };
      }
      if (req.action === "update" || req.action === "append") {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "note_write_batch": {
      const batch = classifyBatchAction(req);
      return { action: batch.action, category: batch.category, route: batch.route };
    }
    case "annotate_pdf":
      return req.action === "update" || dataObj.action === "update"
        ? { action, category: "backup_only", route: "backup" }
        : none;
    case "reader_open":
      return none;
    case "library_delete": {
      if (req.action === "trash") {
        return { action, category: "trash_restorable", route: "restore" };
      }
      if (req.action === "merge") {
        return { action, category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "write_library_settings":
      return changed === true
        ? { action: "set", category: "reversible", route: "undo_tool" }
        : none;
    case "undo":
      return none;
    case "record_paper_decisions":
      return { action: "record", category: "backup_only", route: "backup" };
    case "batch_task_control": {
      if (req.action === "pause" || req.action === "cancel") return none;
      if (
        req.action === "start" ||
        req.action === "resume" ||
        req.action === "retry" ||
        req.action === "rollback"
      ) {
        return { action: "task_control", category: "backup_only", route: "backup" };
      }
      return none;
    }
    case "papervault_export":
      return req.action === "execute" || req.action === "resume"
        ? {
            action: req.action === "resume" ? "resume" : "export",
            category: "backup_only",
            route: "backup",
          }
        : none;
    default:
      return none;
  }
}

// ---------------------------------------------------------------------------
// Safe summary derivation
// ---------------------------------------------------------------------------

const TARGET_KEY_FIELDS: readonly [string, OperationTarget["kind"]][] = [
  ["itemKey", "item"],
  ["itemKeys", "item"],
  ["collectionKey", "collection"],
  ["collectionKeys", "collection"],
  ["parentKey", "item"],
  ["parentCollectionKey", "collection"],
  ["noteKey", "note"],
  ["noteKeys", "note"],
  ["attachmentKey", "attachment"],
  ["attachmentKeys", "attachment"],
  ["annotationKey", "annotation"],
  ["annotationKeys", "annotation"],
  ["savedSearchKey", "savedSearch"],
];
const TARGET_ID_FIELDS: readonly [string, OperationTarget["kind"]][] = [
  ["itemID", "item"],
  ["itemIDs", "item"],
  ["collectionID", "collection"],
];
const TARGET_KINDS = new Set([
  "item",
  "collection",
  "savedSearch",
  "annotation",
  "attachment",
  "note",
  "preference",
  "relation",
  "operation",
  "other",
]);

export function extractSafeTargets(tool: string, request: unknown): OperationTarget[] {
  const targets: OperationTarget[] = [];
  const seen = new Set<string>();
  const add = (kind: OperationTarget["kind"], key?: unknown, id?: unknown) => {
    if (targets.length >= MAX_TARGETS || !TARGET_KINDS.has(kind)) return;
    const out: OperationTarget = { kind };
    if (typeof key === "string") {
      const allowed =
        ZOTERO_KEY.test(key) ||
        PREFERENCE_NAMES.has(key) ||
        HEX32.test(key);
      if (!allowed) return;
      out.key = key;
    } else if (typeof id === "number") {
      if (!Number.isSafeInteger(id) || id <= 0) return;
      out.id = id;
    } else {
      return;
    }
    const sig = JSON.stringify(out);
    if (seen.has(sig)) return;
    seen.add(sig);
    targets.push(out);
  };
  try {
    if (!isPlainObject(request)) return targets;
    for (const [field, kind] of TARGET_KEY_FIELDS) {
      if (!hasOwn(request, field)) continue;
      const value = request[field];
      if (Array.isArray(value)) {
        for (const entry of value) add(kind, entry);
      } else {
        add(kind, value);
      }
    }
    for (const [field, kind] of TARGET_ID_FIELDS) {
      if (!hasOwn(request, field)) continue;
      const value = request[field];
      if (Array.isArray(value)) {
        for (const entry of value) add(kind, undefined, entry);
      } else {
        add(kind, undefined, value);
      }
    }
    if (hasOwn(request, "libraryID")) {
      add("other", undefined, request.libraryID);
    }
    if (tool === "write_library_settings" && isPlainObject(request.changes)) {
      for (const definition of PREFERENCES) {
        if (hasOwn(request.changes, definition.key)) {
          add("preference", definition.key);
        }
      }
    }
    if (tool === "write_item" && isPlainObject(request.manualCreate)) {
      const record = request.manualCreate.record;
      if (isPlainObject(record) && Array.isArray(record.collectionKeys)) {
        for (const key of record.collectionKeys) add("collection", key);
      }
    }
    if (tool === "undo" && typeof request.operationId === "string") {
      add("operation", request.operationId);
    }
    if (tool === "record_paper_decisions" && Array.isArray(request.decisions)) {
      for (const entry of request.decisions) {
        if (isPlainObject(entry) && hasOwn(entry, "itemKey")) {
          add("item", entry.itemKey);
        }
      }
    }
  } catch {
    return targets;
  }
  return targets;
}

const COUNT_FIELD_MAP: readonly [string, keyof OperationCounts][] = [
  ["created", "created"],
  ["updated", "updated"],
  ["deleted", "removed"],
  ["removed", "removed"],
  ["trashed", "trashed"],
  ["restored", "restored"],
  ["skipped", "skipped"],
  ["failed", "failed"],
  ["failureCount", "failed"],
  ["verified", "verified"],
  ["verifiedCount", "verified"],
  ["changed", "changed"],
  ["changedCount", "changed"],
  ["wouldChangeCount", "changed"],
  ["targets", "targets"],
  ["itemCount", "targets"],
  ["targetCount", "targets"],
];

export function extractSafeCounts(
  data: unknown,
  targets: OperationTarget[],
  changed: boolean | null,
): OperationCounts {
  const counts: OperationCounts = {
    targets: 0,
    changed: 0,
    created: 0,
    updated: 0,
    removed: 0,
    trashed: 0,
    restored: 0,
    skipped: 0,
    failed: 0,
    verified: 0,
  };
  try {
    const source = isPlainObject(data) ? data : {};
    const containers: Json[] = [source];
    for (const name of ["counts", "summary", "affected", "deleted", "permanent", "plan"]) {
      if (isPlainObject(source[name])) containers.push(source[name]);
    }
    for (const container of containers) {
      for (const [field, key] of COUNT_FIELD_MAP) {
        if (!hasOwn(container, field)) continue;
        const value = clampCount(container[field]);
        if (value === null) continue;
        if (value > counts[key]) counts[key] = value;
      }
    }
    counts.targets = Math.max(counts.targets, Array.isArray(targets) ? targets.length : 0);
    counts.targets = Math.min(counts.targets, MAX_COUNT_VALUE);
    if (changed === true && counts.changed === 0) counts.changed = 1;
    if (changed === false) counts.changed = 0;
  } catch {
    // fail-safe: keep defaults
  }
  return counts;
}

function isReadbackEntry(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    hasOwn(value, "verified") ||
    hasOwn(value, "readBackVerified") ||
    hasOwn(value, "readback") ||
    hasOwn(value, "status")
  );
}

function readbackVerifiedOf(entry: Json): boolean {
  if (typeof entry.verified === "boolean") return entry.verified;
  if (typeof entry.readBackVerified === "boolean") return entry.readBackVerified;
  if (typeof entry.readback === "boolean") return entry.readback;
  if (typeof entry.status === "string") return entry.status === "verified";
  return false;
}

function readbackCodeOf(entry: Json): string | null {
  return (
    safeCode(entry.errorCode) ??
    safeCode(entry.code) ??
    safeCode(entry.stableCode) ??
    null
  );
}

export function extractSafeReadback(
  data: unknown,
  stableCode: string | null,
): OperationReadback {
  const empty: OperationReadback = {
    verified: null,
    itemCount: 0,
    verifiedCount: 0,
    items: [],
  };
  try {
    if (!isPlainObject(data)) return empty;
    const seenArrays = new Set<unknown[]>();
    const arrays: unknown[][] = [];
    const consider = (value: unknown) => {
      if (!Array.isArray(value) || seenArrays.has(value)) return;
      if (value.length === 0) return;
      if (value.some((entry) => isReadbackEntry(entry))) {
        seenArrays.add(value);
        arrays.push(value);
      }
    };
    for (const key of Object.keys(data)) consider(data[key]);
    if (isPlainObject(data.readback)) consider(data.readback.items);
    if (isPlainObject(data.verification)) consider(data.verification.items);
    if (arrays.length === 0) {
      let top: boolean | null = null;
      if (typeof data.verified === "boolean") top = data.verified;
      else if (typeof data.readBackVerified === "boolean") top = data.readBackVerified;
      else if (typeof data.readback === "boolean") top = data.readback;
      if (top === null) return empty;
      return {
        verified: top,
        itemCount: 1,
        verifiedCount: top ? 1 : 0,
        items: [{ index: 0, verified: top, code: stableCode }],
      };
    }
    let total = 0;
    let verifiedTotal = 0;
    const items: Array<{ index: number; verified: boolean; code: string | null }> = [];
    for (const array of arrays) {
      for (const entry of array) {
        if (!isPlainObject(entry) || !isReadbackEntry(entry)) continue;
        const verified = readbackVerifiedOf(entry);
        if (verified) verifiedTotal += 1;
        if (items.length < MAX_READBACK_ITEMS) {
          items.push({ index: total, verified, code: readbackCodeOf(entry) });
        }
        total += 1;
      }
    }
    if (total === 0) return empty;
    return {
      verified: verifiedTotal === total,
      itemCount: total,
      verifiedCount: verifiedTotal,
      items,
    };
  } catch {
    return empty;
  }
}

const ITEM_FAILURE_CODES: Record<string, string> = {
  failed: "item_failed",
  conflict: "item_conflict",
  uncertain: "item_uncertain",
  skipped: "item_skipped",
};

export function extractSafeFailures(
  data: unknown,
  stableCode: string | null,
): OperationFailure[] {
  const counts = new Map<string, number>();
  const bump = (code: string | null) => {
    if (!code) return;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  };
  try {
    bump(safeCode(stableCode));
    if (isPlainObject(data)) {
      for (const name of ["failures", "errors", "conflicts", "diagnostics"]) {
        const list = data[name];
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (isPlainObject(entry)) bump(safeCode(entry.code));
        }
      }
      if (Array.isArray(data.items)) {
        for (const entry of data.items) {
          if (!isPlainObject(entry)) continue;
          const status = entry.status;
          if (typeof status !== "string" || !hasOwn(ITEM_FAILURE_CODES, status)) {
            continue;
          }
          bump(ITEM_FAILURE_CODES[status]);
        }
      }
    }
  } catch {
    // fail-safe
  }
  return [...counts.entries()]
    .sort((a, b) => sortUTF16(a[0], b[0]))
    .slice(0, MAX_FAILURES)
    .map(([code, count]) => ({ code, count }));
}

export function extractSafePreview(
  request: unknown,
  data: unknown,
  outcome: "success" | "rejected" | "failed",
  mode: "preview" | "execute",
  changed: boolean | null,
  stableCode: string | null,
): OperationPreviewSummary {
  try {
    const req = isPlainObject(request) ? request : {};
    const obj = isPlainObject(data) ? data : {};
    const requestDigest = hasOwn(req, "expectedDigest");
    const dataPreview =
      hasOwn(obj, "previewDigest") ||
      hasOwn(obj, "wouldChange") ||
      obj.mode === "preview";
    const performed = requestDigest || dataPreview;
    const digest = safeDigest(obj.previewDigest) ?? (requestDigest ? safeDigest(req.expectedDigest) : null);
    let matched: boolean | null = null;
    if (digest !== null) {
      if (outcome === "success" && mode === "execute") matched = true;
      else if (stableCode === "preview_stale") matched = false;
    }
    let wouldChange: boolean | null = null;
    if (typeof obj.wouldChange === "boolean") wouldChange = obj.wouldChange;
    else if (outcome === "success" && mode === "execute") wouldChange = changed === true;
    return { performed, digest, matched, wouldChange };
  } catch {
    return { performed: false, digest: null, matched: null, wouldChange: null };
  }
}

// ---------------------------------------------------------------------------
// In-memory ring, fixed-key persistence and undo contexts (memory only)
// ---------------------------------------------------------------------------

const memoryRecords: OperationRecord[] = [];
let nextSequence = 0;
let idCounter = 0;
const undoContexts = new Map<string, UndoContext>();

export interface UndoPreferenceContext {
  kind: "preferences";
  beforeValues: Record<string, boolean | string | number>;
  afterValues: Record<string, boolean | string | number>;
}

export interface UndoCollectionContext {
  kind: "collection_membership";
  tool: "add_items_to_collection" | "remove_items_from_collection";
  collectionKey: string;
  itemKeys: string[];
  libraryID: number;
}

export interface UndoTagContext {
  kind: "item_tags";
  action: "add" | "remove";
  tags: unknown[];
  itemKey?: string;
  itemID?: number;
  libraryID: number;
}

export type UndoContext =
  | UndoPreferenceContext
  | UndoCollectionContext
  | UndoTagContext;

export function resetOperationLogStateForTests(): void {
  memoryRecords.length = 0;
  nextSequence = 0;
  idCounter = 0;
  undoContexts.clear();
}

export function getUndoContext(operationId: string): UndoContext | null {
  return undoContexts.get(operationId) ?? null;
}

function storeUndoContext(operationId: string, context: UndoContext): void {
  try {
    if (!undoContexts.has(operationId) && undoContexts.size >= MAX_UNDO_CONTEXTS) {
      const oldest = undoContexts.keys().next();
      if (!oldest.done) undoContexts.delete(oldest.value);
    }
    undoContexts.set(operationId, context);
  } catch {
    // fail-safe
  }
}

function readPrefsApi(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) return null;
  const read = safeRead(z, "Prefs");
  if (!read.ok || !isCallableObject(read.value)) return null;
  return read.value;
}

function readRecordPreferenceRaw(): unknown {
  try {
    const prefs = readPrefsApi();
    if (!prefs || typeof prefs.get !== "function") return undefined;
    return prefs.get(OPERATION_LOG_PREF_KEY, true);
  } catch {
    return undefined;
  }
}

function safeTargetsFromStored(value: unknown): OperationTarget[] {
  if (!Array.isArray(value)) return [];
  const out: OperationTarget[] = [];
  for (const entry of value) {
    if (out.length >= MAX_TARGETS) break;
    if (!isPlainObject(entry)) continue;
    const kind = entry.kind;
    if (typeof kind !== "string" || !TARGET_KINDS.has(kind)) continue;
    const target: OperationTarget = { kind: kind as OperationTarget["kind"] };
    if (typeof entry.key === "string") {
      if (
        !ZOTERO_KEY.test(entry.key) &&
        !PREFERENCE_NAMES.has(entry.key) &&
        !HEX32.test(entry.key)
      ) {
        continue;
      }
      target.key = entry.key;
    } else if (typeof entry.id === "number") {
      if (!Number.isSafeInteger(entry.id) || entry.id <= 0) continue;
      target.id = entry.id;
    } else {
      continue;
    }
    out.push(target);
  }
  return out;
}

function sanitizeStoredRecord(raw: unknown): OperationRecord | null {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== 1) return null;
  if (typeof raw.operationId !== "string" || !HEX32.test(raw.operationId)) return null;
  if (!Number.isSafeInteger(raw.sequence) || raw.sequence < 1) return null;
  if (typeof raw.tool !== "string" || !WRITE_TOOL_SET.has(raw.tool)) return null;
  const action =
    raw.action === null || raw.action === undefined
      ? "unknown"
      : typeof raw.action === "string" && ACTION_TOKEN.test(raw.action)
        ? raw.action
        : "unknown";
  if (raw.mode !== "preview" && raw.mode !== "execute") return null;
  if (raw.outcome !== "success" && raw.outcome !== "rejected" && raw.outcome !== "failed") return null;
  const stableCode = raw.stableCode === null || raw.stableCode === undefined ? null : safeCode(raw.stableCode);
  if (raw.stableCode !== null && raw.stableCode !== undefined && stableCode === null) return null;
  if (!["reversible", "trash_restorable", "backup_only", "none"].includes(raw.category)) return null;
  if (!["undo_tool", "tool_native", "restore", "backup", "none"].includes(raw.route)) return null;
  if (!["available", "executed", "not_applicable"].includes(raw.undoState)) return null;
  if (!isPlainObject(raw.preview)) return null;
  const preview: OperationPreviewSummary = {
    performed: raw.preview.performed === true,
    digest: safeDigest(raw.preview.digest),
    matched: typeof raw.preview.matched === "boolean" ? raw.preview.matched : null,
    wouldChange: typeof raw.preview.wouldChange === "boolean" ? raw.preview.wouldChange : null,
  };
  const changed = typeof raw.changed === "boolean" ? raw.changed : null;
  const storedCounts = isPlainObject(raw.counts) ? raw.counts : {};
  const counts: OperationCounts = {
    targets: clampCount(storedCounts.targets) ?? 0,
    changed: clampCount(storedCounts.changed) ?? 0,
    created: clampCount(storedCounts.created) ?? 0,
    updated: clampCount(storedCounts.updated) ?? 0,
    removed: clampCount(storedCounts.removed) ?? 0,
    trashed: clampCount(storedCounts.trashed) ?? 0,
    restored: clampCount(storedCounts.restored) ?? 0,
    skipped: clampCount(storedCounts.skipped) ?? 0,
    failed: clampCount(storedCounts.failed) ?? 0,
    verified: clampCount(storedCounts.verified) ?? 0,
  };
  const targets = safeTargetsFromStored(raw.targets);
  const storedReadback = isPlainObject(raw.readback) ? raw.readback : {};
  const rbItems: Array<{ index: number; verified: boolean; code: string | null }> = [];
  if (Array.isArray(storedReadback.items)) {
    for (const item of storedReadback.items.slice(0, MAX_READBACK_ITEMS)) {
      if (!isPlainObject(item)) continue;
      if (!Number.isInteger(item.index) || item.index < 0) continue;
      if (typeof item.verified !== "boolean") continue;
      rbItems.push({
        index: item.index,
        verified: item.verified,
        code: item.code === null ? null : safeCode(item.code),
      });
    }
  }
  const readback: OperationReadback = {
    verified: typeof storedReadback.verified === "boolean" ? storedReadback.verified : null,
    itemCount: clampCount(storedReadback.itemCount) ?? rbItems.length,
    verifiedCount: clampCount(storedReadback.verifiedCount) ?? rbItems.filter((i) => i.verified).length,
    items: rbItems,
  };
  const failures: OperationFailure[] = [];
  if (Array.isArray(raw.failures)) {
    for (const failure of raw.failures.slice(0, MAX_FAILURES)) {
      if (!isPlainObject(failure)) continue;
      const code = safeCode(failure.code);
      const count = clampCount(failure.count);
      if (!code || count === null || count < 1) continue;
      failures.push({ code, count });
    }
  }
  const beforeDigest = safeDigest(raw.beforeDigest);
  const afterDigest = safeDigest(raw.afterDigest);
  const createdAt =
    typeof raw.createdAt === "string" && ISO_TIMESTAMP.test(raw.createdAt)
      ? raw.createdAt
      : null;
  const undoneAt =
    raw.undoneAt === null || raw.undoneAt === undefined
      ? null
      : typeof raw.undoneAt === "string" && ISO_TIMESTAMP.test(raw.undoneAt)
        ? raw.undoneAt
        : undefined;
  const undoneBy =
    raw.undoneBy === null || raw.undoneBy === undefined
      ? null
      : safeDigest(raw.undoneBy);
  if (createdAt === null || undoneAt === undefined || (raw.undoneBy !== null && raw.undoneBy !== undefined && undoneBy === null)) {
    return null;
  }
  return {
    version: 1,
    operationId: raw.operationId,
    sequence: raw.sequence,
    tool: raw.tool,
    action,
    mode: raw.mode,
    outcome: raw.outcome,
    stableCode,
    category: raw.category,
    route: raw.route,
    undoState: raw.undoState,
    preview,
    changed,
    counts,
    targets,
    readback,
    failures,
    beforeDigest,
    afterDigest,
    createdAt,
    undoneAt,
    undoneBy,
  };
}

function parsePersistedRecords(raw: unknown): OperationRecord[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out: OperationRecord[] = [];
  for (const entry of parsed) {
    const record = sanitizeStoredRecord(entry);
    if (record) out.push(record);
  }
  out.sort((a, b) => a.sequence - b.sequence);
  return out;
}

function readMergedRecords(): OperationRecord[] {
  const merged = new Map<string, OperationRecord>();
  for (const record of parsePersistedRecords(readRecordPreferenceRaw())) {
    merged.set(record.operationId, record);
  }
  for (const record of memoryRecords) {
    merged.set(record.operationId, record);
  }
  return [...merged.values()];
}

export function findOperationRecord(operationId: string): OperationRecord | null {
  for (let i = memoryRecords.length - 1; i >= 0; i--) {
    if (memoryRecords[i].operationId === operationId) return memoryRecords[i];
  }
  const persisted = parsePersistedRecords(readRecordPreferenceRaw());
  for (let i = persisted.length - 1; i >= 0; i--) {
    if (persisted[i].operationId === operationId) return persisted[i];
  }
  return null;
}

export function generateOperationId(): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    idCounter += 1;
    const seed = [
      Date.now(),
      idCounter,
      nextSequence,
      Math.random(),
      Math.random(),
      memoryRecords.length,
      attempt,
    ].join("|");
    const candidate = cyrb128Text(seed);
    if (
      !memoryRecords.some((r) => r.operationId === candidate) &&
      !undoContexts.has(candidate)
    ) {
      return candidate;
    }
  }
  return cyrb128Text(String(Date.now()) + "|" + Math.random() + "|" + idCounter);
}

function allocateSequence(): number {
  if (nextSequence === 0) {
    let maxSequence = 0;
    for (const record of parsePersistedRecords(readRecordPreferenceRaw())) {
      if (record.sequence > maxSequence) maxSequence = record.sequence;
    }
    nextSequence = maxSequence + 1;
  }
  const value = nextSequence;
  nextSequence += 1;
  return value;
}

function writePersistedRecords(records: OperationRecord[]): void {
  try {
    const prefs = readPrefsApi();
    if (!prefs || typeof prefs.set !== "function") return;
    prefs.set(OPERATION_LOG_PREF_KEY, JSON.stringify(records), true);
  } catch {
    // fail-safe persistence
  }
}

function persistMemoryTail(): void {
  try {
    const merged = new Map<string, OperationRecord>();
    for (const record of parsePersistedRecords(readRecordPreferenceRaw())) {
      merged.set(record.operationId, record);
    }
    for (const record of memoryRecords) {
      merged.set(record.operationId, record);
    }
    const latest = [...merged.values()]
      .sort((a, b) => a.sequence - b.sequence)
      .slice(-MAX_PERSISTED_RECORDS)
      .map((record) => ({ ...record }));
    writePersistedRecords(latest);
  } catch {
    // fail-safe persistence
  }
}

function appendRecord(record: OperationRecord): void {
  memoryRecords.push(record);
  if (memoryRecords.length > MAX_MEMORY_RECORDS) {
    memoryRecords.splice(0, memoryRecords.length - MAX_MEMORY_RECORDS);
  }
  persistMemoryTail();
}

export function markOperationUndone(
  operationId: string,
  undoOperationId: string,
): boolean {
  const undoneAt = new Date().toISOString();
  let marked = false;
  for (const record of memoryRecords) {
    if (record.operationId === operationId) {
      record.undoState = "executed";
      record.undoneAt = undoneAt;
      record.undoneBy = undoOperationId;
      marked = true;
    }
  }
  try {
    const persisted = parsePersistedRecords(readRecordPreferenceRaw());
    let persistedMarked = false;
    for (const record of persisted) {
      if (record.operationId === operationId) {
        record.undoState = "executed";
        record.undoneAt = undoneAt;
        record.undoneBy = undoOperationId;
        persistedMarked = true;
      }
    }
    if (persistedMarked) {
      writePersistedRecords(persisted);
      marked = true;
    }
  } catch {
    // fail-safe
  }
  return marked;
}

// ---------------------------------------------------------------------------
// Read-only probes
// ---------------------------------------------------------------------------

export async function probePreferencesDigest(): Promise<string | null> {
  try {
    const z = (globalThis as any).Zotero;
    if (!isCallableObject(z)) return null;
    const state = readPreferenceState(z);
    return cyrb128Text(
      JSON.stringify(state.items.map((item) => [item.key, item.value, item.valid])),
    );
  } catch {
    return null;
  }
}

interface CollectionProbeState {
  digest: string;
  libraryID: number;
  collectionKey: string;
  itemKeys: string[];
}

async function probeCollectionState(input: unknown): Promise<CollectionProbeState | null> {
  try {
    if (!isPlainObject(input)) return null;
    const z = (globalThis as any).Zotero;
    if (!isCallableObject(z)) return null;
    const itemsApi = safeRead(z, "Items");
    const collectionsApi = safeRead(z, "Collections");
    const librariesApi = safeRead(z, "Libraries");
    if (
      !itemsApi.ok ||
      !collectionsApi.ok ||
      !librariesApi.ok ||
      typeof itemsApi.value?.getByLibraryAndKeyAsync !== "function" ||
      typeof collectionsApi.value?.getByLibraryAndKeyAsync !== "function"
    ) {
      return null;
    }
    const collectionKey = input.collectionKey;
    if (typeof collectionKey !== "string" || !ZOTERO_KEY.test(collectionKey)) {
      return null;
    }
    const rawKeys = input.itemKeys;
    if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > 500) {
      return null;
    }
    const itemKeys: string[] = [];
    for (const key of rawKeys) {
      if (typeof key !== "string" || !ZOTERO_KEY.test(key)) return null;
      itemKeys.push(key);
    }
    let libraryID: number | null = positiveSafeInteger(input.libraryID);
    if (libraryID === null) {
      const userID = safeRead(librariesApi.value, "userLibraryID");
      libraryID = userID.ok ? positiveSafeInteger(userID.value) : null;
    }
    if (libraryID === null) return null;
    let collection: any = null;
    try {
      collection = await collectionsApi.value.getByLibraryAndKeyAsync(
        libraryID,
        collectionKey,
      );
    } catch {
      return null;
    }
    let collectionId: number | null = null;
    if (collection) {
      const idRead = safeRead(collection, "id");
      collectionId = idRead.ok ? positiveSafeInteger(idRead.value) : null;
      if (collectionId === null) return null;
    }
    const rows: Array<[string, boolean, boolean, boolean]> = [];
    for (const key of itemKeys) {
      let item: any = null;
      try {
        item = await itemsApi.value.getByLibraryAndKeyAsync(libraryID, key);
      } catch {
        return null;
      }
      let exists = false;
      let isDeleted = false;
      let member = false;
      if (item) {
        const libRead = safeRead(item, "libraryID");
        if (libRead.ok && libRead.value !== undefined && libRead.value !== libraryID) {
          return null;
        }
        exists = true;
        const delRead = safeRead(item, "deleted");
        if (!delRead.ok) return null;
        isDeleted = delRead.value === true;
        if (typeof item.getCollections !== "function") return null;
        let collections: any;
        try {
          collections = item.getCollections();
        } catch {
          return null;
        }
        if (!Array.isArray(collections)) return null;
        member = collectionId !== null && collections.includes(collectionId);
      }
      rows.push([key, exists, isDeleted, member]);
    }
    return {
      digest: cyrb128Text(JSON.stringify(rows)),
      libraryID,
      collectionKey,
      itemKeys,
    };
  } catch {
    return null;
  }
}

export async function probeCollectionMembershipDigest(
  input: unknown,
): Promise<string | null> {
  const state = await probeCollectionState(input);
  return state ? state.digest : null;
}

interface TagProbeState {
  digest: string;
  itemKey: string | null;
  itemID: number | null;
  libraryID: number;
}

async function probeTagState(input: unknown): Promise<TagProbeState | null> {
  try {
    if (!isPlainObject(input)) return null;
    const z = (globalThis as any).Zotero;
    if (!isCallableObject(z)) return null;
    const itemsApi = safeRead(z, "Items");
    const librariesApi = safeRead(z, "Libraries");
    if (!itemsApi.ok || !librariesApi.ok || !itemsApi.value) return null;
    let libraryID: number | null = positiveSafeInteger(input.libraryID);
    if (libraryID === null) {
      const userID = safeRead(librariesApi.value, "userLibraryID");
      libraryID = userID.ok ? positiveSafeInteger(userID.value) : null;
    }
    if (libraryID === null) return null;
    let item: any = null;
    let itemKey: string | null = null;
    let itemID: number | null = null;
    if (typeof input.itemKey === "string" && ZOTERO_KEY.test(input.itemKey)) {
      if (typeof itemsApi.value.getByLibraryAndKeyAsync !== "function") return null;
      try {
        item = await itemsApi.value.getByLibraryAndKeyAsync(libraryID, input.itemKey);
      } catch {
        return null;
      }
      if (!item) return null;
      const libRead = safeRead(item, "libraryID");
      if (libRead.ok && libRead.value !== undefined && libRead.value !== libraryID) {
        return null;
      }
      itemKey = input.itemKey;
    } else if (positiveSafeInteger(input.itemID) !== null) {
      const requestedId = input.itemID as number;
      if (typeof itemsApi.value.getAsync !== "function") return null;
      try {
        item = await itemsApi.value.getAsync(requestedId);
      } catch {
        return null;
      }
      if (!item) return null;
      const idRead = safeRead(item, "id");
      if (idRead.ok && idRead.value !== undefined && idRead.value !== requestedId) {
        return null;
      }
      const libRead = safeRead(item, "libraryID");
      if (libRead.ok && libRead.value !== undefined && libRead.value !== libraryID) {
        return null;
      }
      itemID = requestedId;
    } else {
      return null;
    }
    if (typeof item.getTags !== "function") return null;
    let rawTags: any;
    try {
      rawTags = item.getTags();
    } catch {
      return null;
    }
    if (!Array.isArray(rawTags)) return null;
    const pairs: Array<[string, number]> = [];
    for (const entry of rawTags) {
      // Real Zotero getTags() rows are native cross-compartment records whose
      // prototype is not this realm's Object.prototype; accept any non-array
      // object and read tag/type safely instead of strict isPlainObject.
      if (!(typeof entry === "object" && entry !== null && !Array.isArray(entry))) return null;
      const tagRead = safeRead(entry, "tag");
      if (!tagRead.ok || typeof tagRead.value !== "string" || tagRead.value.length === 0) return null;
      const typeRead = safeRead(entry, "type");
      if (!typeRead.ok) return null;
      const rawType = typeRead.value;
      let type: number;
      if (rawType === 1 || rawType === "1") type = 1;
      else if (rawType === 0 || rawType === "0" || rawType === undefined || rawType === null) type = 0;
      else return null;
      pairs.push([tagRead.value, type]);
    }
    pairs.sort((a, b) => sortUTF16(a[0], b[0]) || a[1] - b[1]);
    return {
      digest: cyrb128Text(JSON.stringify(pairs)),
      itemKey,
      itemID,
      libraryID,
    };
  } catch {
    return null;
  }
}

export async function probeItemTagsDigest(input: unknown): Promise<string | null> {
  const state = await probeTagState(input);
  return state ? state.digest : null;
}

// ---------------------------------------------------------------------------
// Handle operation_log
// ---------------------------------------------------------------------------

const OP_LOG_KEYS = new Set([
  "action",
  "operationId",
  "limit",
  "offset",
  "tool",
  "category",
  "outcome",
]);
const CATEGORY_VALUES = new Set(["reversible", "trash_restorable", "backup_only", "none"]);
const OUTCOME_VALUES = new Set(["success", "rejected", "failed"]);

export async function handleOperationLog(input: unknown): Promise<Json> {
  if (!isPlainObject(input)) {
    fail("invalid_request", "operation_log expects a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!OP_LOG_KEYS.has(key)) {
      fail("invalid_request", "operation_log contains an unsupported property");
    }
  }
  let action: "list" | "capabilities" = "list";
  if (hasOwn(input, "action")) {
    if (input.action !== "list" && input.action !== "capabilities") {
      fail("invalid_request", "action must be list or capabilities");
    }
    action = input.action;
  }
  if (action === "capabilities") {
    if (Object.keys(input).length !== 1) {
      fail("invalid_request", "capabilities does not accept filter or pagination fields");
    }
    const categories = getRecoveryCapabilities();
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "operation_log",
      version: 1,
      action: "capabilities",
      categories,
      notes: [...CAPABILITY_NOTES],
    };
  }
  let operationId: string | null = null;
  if (hasOwn(input, "operationId")) {
    if (typeof input.operationId !== "string" || !HEX32.test(input.operationId)) {
      fail("invalid_request", "operationId must be 32 lowercase hexadecimal characters");
    }
    operationId = input.operationId;
    for (const key of ["limit", "offset", "tool", "category", "outcome"]) {
      if (hasOwn(input, key)) {
        fail("invalid_request", "operationId cannot be combined with filters or pagination");
      }
    }
  }
  let limit = 20;
  if (hasOwn(input, "limit")) {
    if (
      typeof input.limit !== "number" ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 50
    ) {
      fail("invalid_request", "limit must be an integer between 1 and 50");
    }
    limit = input.limit;
  }
  let offset = 0;
  if (hasOwn(input, "offset")) {
    if (
      typeof input.offset !== "number" ||
      !Number.isInteger(input.offset) ||
      input.offset < 0 ||
      input.offset > 10000
    ) {
      fail("invalid_request", "offset must be an integer between 0 and 10000");
    }
    offset = input.offset;
  }
  let tool: string | null = null;
  if (hasOwn(input, "tool")) {
    if (typeof input.tool !== "string" || !WRITE_TOOL_SET.has(input.tool)) {
      fail("invalid_request", "tool must be one of the registered write tools");
    }
    tool = input.tool;
  }
  let category: string | null = null;
  if (hasOwn(input, "category")) {
    if (typeof input.category !== "string" || !CATEGORY_VALUES.has(input.category)) {
      fail("invalid_request", "category is not a recovery category");
    }
    category = input.category;
  }
  let outcome: string | null = null;
  if (hasOwn(input, "outcome")) {
    if (typeof input.outcome !== "string" || !OUTCOME_VALUES.has(input.outcome)) {
      fail("invalid_request", "outcome is not a valid outcome");
    }
    outcome = input.outcome;
  }
  let records = readMergedRecords();
  if (operationId !== null) {
    const found = records.filter((r) => r.operationId === operationId);
    if (found.length === 0) {
      fail("operation_not_found", "Operation record was not found");
    }
    records = found;
  }
  const filtered = records.filter((record) => {
    if (tool !== null && record.tool !== tool) return false;
    if (category !== null && record.category !== category) return false;
    if (outcome !== null && record.outcome !== outcome) return false;
    return true;
  });
  filtered.sort((a, b) => b.sequence - a.sequence);
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "operation_log",
    version: 1,
    action: "list",
    records: {
      total,
      returned: page.length,
      offset,
      limit,
      hasMore: offset + page.length < total,
      items: page,
    },
  };
}

// ---------------------------------------------------------------------------
// Write bypass summary and probes
// ---------------------------------------------------------------------------

interface BeforeCapture {
  beforeDigest: string | null;
  preferences?: {
    beforeValues: Record<string, boolean | string | number>;
    afterValues: Record<string, boolean | string | number>;
  };
  collection?: {
    kind: "collection_membership";
    tool: "add_items_to_collection" | "remove_items_from_collection";
    collectionKey: string;
    itemKeys: string[];
    libraryID: number;
  };
  tags?: {
    kind: "item_tags";
    action: "add" | "remove";
    tags: unknown[];
    itemKey?: string;
    itemID?: number;
    libraryID: number;
  };
}

function resolveProbeLibraryID(request: Json): number | null {
  try {
    const z = (globalThis as any).Zotero;
    if (!isCallableObject(z)) return null;
    if (hasOwn(request, "libraryID")) {
      return positiveSafeInteger(request.libraryID);
    }
    const libraries = safeRead(z, "Libraries");
    if (!libraries.ok || !libraries.value) return null;
    if (hasOwn(request, "libraryRef")) {
      if (request.libraryRef === "user") {
        const userID = safeRead(libraries.value, "userLibraryID");
        return userID.ok ? positiveSafeInteger(userID.value) : null;
      }
      if (typeof request.libraryRef === "string" && /^group\/[1-9][0-9]*$/.test(request.libraryRef)) {
        const groups = safeRead(z, "Groups");
        if (!groups.ok || typeof groups.value?.getLibraryIDFromGroupID !== "function") {
          return null;
        }
        const groupID = Number(request.libraryRef.slice(6));
        try {
          return positiveSafeInteger(groups.value.getLibraryIDFromGroupID(groupID));
        } catch {
          return null;
        }
      }
      return null;
    }
    const userID = safeRead(libraries.value, "userLibraryID");
    return userID.ok ? positiveSafeInteger(userID.value) : null;
  } catch {
    return null;
  }
}

function copyPlainChanges(
  changes: Json,
): Record<string, boolean | string | number> | null {
  const out: Record<string, boolean | string | number> = {};
  for (const definition of PREFERENCES) {
    if (!hasOwn(changes, definition.key)) continue;
    const value = changes[definition.key];
    if (!isValidPreferenceValue(definition, value)) return null;
    out[definition.key] = value;
  }
  return out;
}

async function captureBefore(tool: string, request: unknown): Promise<BeforeCapture> {
  const empty: BeforeCapture = { beforeDigest: null };
  try {
    if (!isPlainObject(request)) return empty;
    if (tool === "write_library_settings") {
      if (request.action !== "set" || !isPlainObject(request.changes)) return empty;
      const keys = Object.keys(request.changes);
      if (keys.length < 1 || keys.length > PREFERENCES.length) return empty;
      if (!keys.every((key) => PREFERENCE_BY_KEY.has(key))) return empty;
      const requested = copyPlainChanges(request.changes);
      if (!requested) return empty;
      const z = (globalThis as any).Zotero;
      if (!isCallableObject(z)) return empty;
      let state: ReturnType<typeof readPreferenceState>;
      try {
        state = readPreferenceState(z);
      } catch {
        return empty;
      }
      const beforeDigest = cyrb128Text(
        JSON.stringify(state.items.map((item) => [item.key, item.value, item.valid])),
      );
      const beforeValues: Record<string, boolean | string | number> = {};
      for (const definition of PREFERENCES) {
        if (!hasOwn(requested, definition.key)) continue;
        const current = state.byKey.get(definition.key);
        beforeValues[definition.key] = current
          ? current.value
          : definition.defaultValue;
      }
      return {
        beforeDigest,
        preferences: { beforeValues, afterValues: requested },
      };
    }
    if (tool === "add_items_to_collection" || tool === "remove_items_from_collection") {
      if (typeof request.collectionKey !== "string" || !ZOTERO_KEY.test(request.collectionKey)) {
        return empty;
      }
      if (!Array.isArray(request.itemKeys) || request.itemKeys.length === 0) return empty;
      if (!request.itemKeys.every((key: unknown) => typeof key === "string" && ZOTERO_KEY.test(key))) {
        return empty;
      }
      const libraryID = resolveProbeLibraryID(request);
      if (libraryID === null) return empty;
      const probe = await probeCollectionState({
        collectionKey: request.collectionKey,
        itemKeys: request.itemKeys,
        libraryID,
      });
      if (!probe) return empty;
      return {
        beforeDigest: probe.digest,
        collection: {
          kind: "collection_membership",
          tool,
          collectionKey: probe.collectionKey,
          itemKeys: [...probe.itemKeys],
          libraryID: probe.libraryID,
        },
      };
    }
    if (tool === "write_tag") {
      if (request.action !== "add" && request.action !== "remove") return empty;
      const allowedKeys = new Set([
        "action",
        "tags",
        "scope",
        "libraryID",
        "libraryRef",
        "itemKey",
        "itemID",
      ]);
      if (Object.keys(request).some((key) => !allowedKeys.has(key))) return empty;
      if (hasOwn(request, "scope")) return empty;
      if (!Array.isArray(request.tags) || request.tags.length < 1 || request.tags.length > MAX_ZIP_KEYS) {
        return empty;
      }
      if (request.action === "remove" && !tagListAllObjects(request.tags)) {
        return empty;
      }
      if (
        hasOwn(request, "itemKey") &&
        (typeof request.itemKey !== "string" ||
          request.itemKey.trim().length === 0 ||
          request.itemKey.length > 128)
      ) {
        return empty;
      }
      if (hasOwn(request, "itemID") && positiveSafeInteger(request.itemID) === null) {
        return empty;
      }
      if (
        hasOwn(request, "libraryRef") &&
        (typeof request.libraryRef !== "string" ||
          !/^(user|group\/[1-9][0-9]*)$/.test(request.libraryRef))
      ) {
        return empty;
      }
      if (hasOwn(request, "libraryID") && positiveSafeInteger(request.libraryID) === null) {
        return empty;
      }
      const validTags = request.tags.every((entry: unknown) => {
        if (typeof entry === "string") {
          return entry.trim().length > 0 && entry.length <= 255;
        }
        return isStrictTagObject(entry);
      });
      if (!validTags) return empty;
      const libraryID = resolveProbeLibraryID(request);
      if (libraryID === null) return empty;
      let itemKey: string | undefined;
      let itemID: number | undefined;
      if (typeof request.itemKey === "string" && ZOTERO_KEY.test(request.itemKey)) {
        itemKey = request.itemKey;
      } else if (positiveSafeInteger(request.itemID) !== null) {
        itemID = request.itemID as number;
      } else {
        return empty;
      }
      const probe = await probeTagState({ itemKey, itemID, libraryID });
      if (!probe) return empty;
      return {
        beforeDigest: probe.digest,
        tags: {
          kind: "item_tags",
          action: request.action,
          tags: JSON.parse(JSON.stringify(request.tags)),
          ...(itemKey !== undefined ? { itemKey } : {}),
          ...(itemID !== undefined ? { itemID } : {}),
          libraryID: probe.libraryID,
        },
      };
    }
  } catch {
    return empty;
  }
  return empty;
}

interface AnalyzedResponse {
  data: Json | null;
  outcome: "success" | "rejected" | "failed";
  mode: "preview" | "execute";
  stableCode: string | null;
}

function analyzeResponse(response: any): AnalyzedResponse {
  try {
    if (response && isPlainObject(response.error)) {
      const err = response.error;
      const stableCode = isPlainObject(err.data) ? safeCode(err.data.code) : null;
      const outcome = stableCode
        ? REJECT_CODES.has(stableCode)
          ? "rejected"
          : "failed"
        : "failed";
      return { data: null, outcome, mode: "execute", stableCode };
    }
    let data: Json | null = null;
    const content = response?.result?.content;
    if (Array.isArray(content) && content[0] && typeof content[0].text === "string") {
      try {
        const parsed = JSON.parse(content[0].text);
        if (isPlainObject(parsed)) data = parsed;
      } catch {
        data = null;
      }
    }
    if (!data) {
      return { data: null, outcome: "success", mode: "execute", stableCode: null };
    }
    const stableCode =
      (isPlainObject(data.error) ? safeCode(data.error.code) : null) ??
      safeCode(data.code);
    const mode: "preview" | "execute" =
      data.mode === "preview" || data.readOnly === true || data.executed === false
        ? "preview"
        : "execute";
    let outcome: "success" | "rejected" | "failed";
    if (stableCode) {
      outcome = mode === "preview" || REJECT_CODES.has(stableCode) ? "rejected" : "failed";
    } else if (data.success === false) {
      outcome = "failed";
    } else {
      outcome = "success";
    }
    return { data, outcome, mode, stableCode };
  } catch {
    return { data: null, outcome: "failed", mode: "execute", stableCode: null };
  }
}

async function captureAfter(
  tool: string,
  request: unknown,
  before: BeforeCapture,
  outcome: AnalyzedResponse["outcome"],
  mode: AnalyzedResponse["mode"],
): Promise<{ beforeDigest: string | null; afterDigest: string | null; afterProbe?: unknown }> {
  try {
    if (outcome !== "success") return { beforeDigest: null, afterDigest: null };
    if (tool === "write_library_settings") {
      if (mode === "preview") {
        return { beforeDigest: before.beforeDigest, afterDigest: before.beforeDigest };
      }
      if (mode === "execute") {
        const afterProbe = await probePreferencesDigest();
        if (before.beforeDigest && afterProbe) {
          return { beforeDigest: before.beforeDigest, afterDigest: afterProbe };
        }
        return { beforeDigest: null, afterDigest: null };
      }
      return { beforeDigest: null, afterDigest: null };
    }
    if (
      (tool === "add_items_to_collection" || tool === "remove_items_from_collection") &&
      before.collection
    ) {
      if (mode !== "execute") return { beforeDigest: null, afterDigest: null };
      const afterProbe = await probeCollectionState({
        collectionKey: before.collection.collectionKey,
        itemKeys: before.collection.itemKeys,
        libraryID: before.collection.libraryID,
      });
      if (before.beforeDigest && afterProbe) {
        return { beforeDigest: before.beforeDigest, afterDigest: afterProbe.digest };
      }
      return { beforeDigest: null, afterDigest: null };
    }
    if (tool === "write_tag" && before.tags) {
      if (mode !== "execute") return { beforeDigest: null, afterDigest: null };
      const afterProbe = await probeTagState({
        itemKey: before.tags.itemKey,
        itemID: before.tags.itemID,
        libraryID: before.tags.libraryID,
      });
      if (before.beforeDigest && afterProbe) {
        return { beforeDigest: before.beforeDigest, afterDigest: afterProbe.digest };
      }
      return { beforeDigest: null, afterDigest: null };
    }
    return { beforeDigest: null, afterDigest: null };
  } catch {
    return { beforeDigest: null, afterDigest: null };
  } finally {
    void request;
  }
}

export function isWriteToolForOperationLog(tool: unknown): boolean {
  return typeof tool === "string" && WRITE_TOOL_SET.has(tool);
}

/**
 * Server bypass: only active when writes are enabled and the invoked tool is
 * one of the 18 registered write tools. The original response object is
 * always returned unchanged. Disabled calls never access preferences or the
 * library because runWithOperationLog returns invoke() before probing.
 */
export async function runWithOperationLog(
  request: any,
  invoke: (operationId: string | null) => Promise<any>,
): Promise<any> {
  const name = request?.params?.name;
  if (!isWriteToolForOperationLog(name)) return invoke(null);
  let enabled = false;
  try {
    enabled = isWriteEnabled();
  } catch {
    enabled = false;
  }
  if (!enabled) return invoke(null);
  const operationId = generateOperationId();
  let before: BeforeCapture = { beforeDigest: null };
  try {
    before = await captureBefore(name, request?.params?.arguments);
  } catch {
    before = { beforeDigest: null };
  }
  let response: any = null;
  let thrown: unknown = null;
  try {
    response = await invoke(operationId);
  } catch (error) {
    thrown = error;
  }
  try {
    const analyzed = thrown
      ? {
          data: null,
          outcome: "failed" as const,
          mode: "execute" as const,
          stableCode: "internal_error",
        }
      : analyzeResponse(response);
    const args = request?.params?.arguments;
    const changedBool =
      analyzed.data && typeof analyzed.data.changed === "boolean"
        ? analyzed.data.changed
        : null;
    const classification = classifyOperation({
      tool: name,
      request: args,
      data: analyzed.data,
      outcome: analyzed.outcome,
      mode: analyzed.mode,
      changed: changedBool,
    });
    const action =
      typeof classification.action === "string" && ACTION_TOKEN.test(classification.action)
        ? classification.action
        : "unknown";
    let changed: boolean | null = changedBool;
    if (
      changed === null &&
      analyzed.outcome === "success" &&
      analyzed.mode === "execute" &&
      classification.category !== "none"
    ) {
      changed = true;
    }
    const probes = await captureAfter(
      name,
      args,
      before,
      analyzed.outcome,
      analyzed.mode,
    );
    if (
      classification.category === "reversible" &&
      analyzed.outcome === "success" &&
      analyzed.mode === "execute" &&
      changed !== false
    ) {
      if (name === "write_library_settings" && before.preferences) {
        storeUndoContext(operationId, {
          kind: "preferences",
          beforeValues: { ...before.preferences.beforeValues },
          afterValues: { ...before.preferences.afterValues },
        });
      } else if (
        (name === "add_items_to_collection" || name === "remove_items_from_collection") &&
        before.collection
      ) {
        storeUndoContext(operationId, {
          ...before.collection,
          itemKeys: [...before.collection.itemKeys],
        });
      } else if (name === "write_tag" && before.tags) {
        storeUndoContext(operationId, {
          ...before.tags,
          tags: JSON.parse(JSON.stringify(before.tags.tags)),
        });
      }
    }
    const targets = extractSafeTargets(name, args);
    const counts = extractSafeCounts(analyzed.data, targets, changed);
    const readback = extractSafeReadback(analyzed.data, analyzed.stableCode);
    const failures = extractSafeFailures(analyzed.data, analyzed.stableCode);
    const preview = extractSafePreview(
      args,
      analyzed.data,
      analyzed.outcome,
      analyzed.mode,
      changed,
      analyzed.stableCode,
    );
    const undoState =
      classification.category === "reversible" &&
      analyzed.outcome === "success" &&
      analyzed.mode === "execute"
        ? "available"
        : "not_applicable";
    const record: OperationRecord = {
      version: 1,
      operationId,
      sequence: allocateSequence(),
      tool: name,
      action,
      mode: analyzed.mode,
      outcome: analyzed.outcome,
      stableCode: analyzed.stableCode,
      category: classification.category,
      route: classification.route,
      undoState,
      preview,
      changed,
      counts,
      targets,
      readback,
      failures,
      beforeDigest: probes.beforeDigest,
      afterDigest: probes.afterDigest,
      createdAt: new Date().toISOString(),
      undoneAt: null,
      undoneBy: null,
    };
    appendRecord(record);
  } catch {
    // fail-safe: never change tool responses or throw from logging
  }
  if (thrown) throw thrown;
  return response;
}
