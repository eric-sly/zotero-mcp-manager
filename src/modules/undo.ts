/**
 * Undo tool (M13): preview-gated reversal for the four undo_tool routes
 * (write_library_settings.set, add_items_to_collection,
 * remove_items_from_collection and write_tag add / object-form remove).
 *
 * Preview is read-only. Execution revalidates the record state with a fresh
 * read-only probe, checks the 32-hex preview digest, runs the inverse through
 * the existing safe handlers, verifies the state probe equals beforeDigest and
 * compensates by replaying the original action when inverse execution or
 * readback fails. Non undo_tool categories report their native route without
 * side effects. No database, file, network or direct preference writes occur
 * in this module.
 */

import {
  PREFERENCES,
  handleWriteLibrarySettings,
} from "./librarySettings";
import {
  handleAddItemsToCollection,
  handleRemoveItemsFromCollection,
} from "./apiHandlers";
import { executeTagWrite, parseTagWriteRequest } from "./tagWrite";
import {
  findOperationRecord,
  generateOperationId,
  getUndoContext,
  markOperationUndone,
  probeCollectionMembershipDigest,
  probeItemTagsDigest,
  probePreferencesDigest,
} from "./operationLog";
import type {
  OperationRecord,
  UndoCollectionContext,
  UndoContext,
  UndoPreferenceContext,
  UndoTagContext,
} from "./operationLog";

type Json = Record<string, any>;
type PreferenceValue = boolean | string | number;

const HEX32 = /^[0-9a-f]{32}$/;
const TOP_KEYS = new Set(["action", "operationId", "expectedDigest"]);

export class UndoError extends Error {
  readonly code: string;
  readonly details: Json;

  constructor(code: string, message: string, details: Json = {}) {
    super(message);
    this.name = "UndoError";
    this.code = code;
    this.details = details;
  }
}

export function isUndoError(error: unknown): error is UndoError {
  return error instanceof UndoError;
}

function fail(code: string, message: string, details: Json = {}): never {
  throw new UndoError(code, message, details);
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

export interface ParsedUndoRequest {
  action: "preview" | "execute";
  operationId: string;
  expectedDigest?: string;
}

export function parseUndoRequest(input: unknown): ParsedUndoRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "undo expects a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!TOP_KEYS.has(key)) {
      fail("invalid_request", "undo contains an unsupported property");
    }
  }
  if (!hasOwn(input, "action") || (input.action !== "preview" && input.action !== "execute")) {
    fail("invalid_request", "action must be preview or execute");
  }
  if (hasOwn(input, "operationId") === false) {
    fail("invalid_request", "operationId is required");
  }
  if (typeof input.operationId !== "string" || !HEX32.test(input.operationId)) {
    fail("invalid_request", "operationId must be 32 lowercase hexadecimal characters");
  }
  let expectedDigest: string | undefined;
  if (hasOwn(input, "expectedDigest")) {
    if (typeof input.expectedDigest !== "string" || !HEX32.test(input.expectedDigest)) {
      fail("invalid_request", "expectedDigest must be 32 lowercase hexadecimal characters");
    }
    if (input.action !== "execute") {
      fail("invalid_request", "expectedDigest is only valid for execute");
    }
    expectedDigest = input.expectedDigest;
  }
  if (input.action === "execute" && expectedDigest === undefined) {
    fail("preview_required", "Preview is required before execution");
  }
  return { action: input.action, operationId: input.operationId, expectedDigest };
}

interface InversePlan {
  kind: "preferences" | "collection_membership" | "item_tags";
  targets: number;
  changes: number;
  inverseAction: "add" | "remove";
  inverseChanges: Record<string, PreferenceValue>;
  positiveChanges: Record<string, PreferenceValue>;
  changedKeys: string[];
}

function buildInversePlan(
  record: OperationRecord,
  context: UndoContext,
): InversePlan | null {
  if (context.kind === "preferences") {
    if (record.tool !== "write_library_settings") return null;
    const pref = context as UndoPreferenceContext;
    const changedKeys: string[] = [];
    for (const definition of PREFERENCES) {
      const key = definition.key;
      if (
        hasOwn(pref.beforeValues, key) &&
        hasOwn(pref.afterValues, key) &&
        pref.beforeValues[key] !== pref.afterValues[key]
      ) {
        changedKeys.push(key);
      }
    }
    const inverseChanges: Record<string, PreferenceValue> = {};
    const positiveChanges: Record<string, PreferenceValue> = {};
    for (const key of changedKeys) {
      inverseChanges[key] = pref.beforeValues[key];
      positiveChanges[key] = pref.afterValues[key];
    }
    return {
      kind: "preferences",
      targets: changedKeys.length,
      changes: changedKeys.length,
      inverseAction: "remove",
      inverseChanges,
      positiveChanges,
      changedKeys,
    };
  }
  if (context.kind === "collection_membership") {
    if (
      record.tool !== "add_items_to_collection" &&
      record.tool !== "remove_items_from_collection"
    ) {
      return null;
    }
    const coll = context as UndoCollectionContext;
    return {
      kind: "collection_membership",
      targets: coll.itemKeys.length,
      changes: coll.itemKeys.length,
      inverseAction: coll.tool === "add_items_to_collection" ? "remove" : "add",
      inverseChanges: {},
      positiveChanges: {},
      changedKeys: [],
    };
  }
  if (context.kind === "item_tags") {
    if (record.tool !== "write_tag") return null;
    const tags = context as UndoTagContext;
    return {
      kind: "item_tags",
      targets: 1,
      changes: tags.tags.length,
      inverseAction: tags.action === "add" ? "remove" : "add",
      inverseChanges: {},
      positiveChanges: {},
      changedKeys: [],
    };
  }
  return null;
}

function computeUndoDigest(
  record: OperationRecord,
  currentDigest: string,
  plan: InversePlan,
): string {
  return cyrb128Text(
    JSON.stringify({
      tool: "undo",
      action: "execute",
      operationId: record.operationId,
      category: "reversible",
      route: "undo_tool",
      beforeDigest: record.beforeDigest,
      afterDigest: record.afterDigest,
      currentDigest,
      plan: { targets: plan.targets, changes: plan.changes },
    }),
  );
}

async function probeContext(context: UndoContext): Promise<string | null> {
  try {
    if (context.kind === "preferences") {
      return await probePreferencesDigest();
    }
    if (context.kind === "collection_membership") {
      const coll = context as UndoCollectionContext;
      return await probeCollectionMembershipDigest({
        collectionKey: coll.collectionKey,
        itemKeys: coll.itemKeys,
        libraryID: coll.libraryID,
      });
    }
    if (context.kind === "item_tags") {
      const tags = context as UndoTagContext;
      return await probeItemTagsDigest({
        itemKey: tags.itemKey,
        itemID: tags.itemID,
        libraryID: tags.libraryID,
      });
    }
  } catch {
    return null;
  }
  return null;
}

interface ActionOutcome {
  ok: boolean;
  changed: boolean;
}

async function runSettingsChanges(
  changes: Record<string, PreferenceValue>,
): Promise<ActionOutcome> {
  try {
    if (Object.keys(changes).length === 0) {
      return { ok: true, changed: false };
    }
    const preview = await handleWriteLibrarySettings({ action: "set", changes });
    const digest =
      preview && typeof preview.previewDigest === "string" ? preview.previewDigest : null;
    if (!digest) return { ok: false, changed: false };
    const executed = await handleWriteLibrarySettings({
      action: "set",
      changes,
      execute: true,
      expectedDigest: digest,
    });
    if (!executed || executed.success !== true || executed.verified !== true || executed.readback !== true) {
      return { ok: false, changed: false };
    }
    return { ok: true, changed: executed.changed === true };
  } catch {
    return { ok: false, changed: false };
  }
}

async function runCollectionAction(
  action: "add" | "remove",
  context: UndoCollectionContext,
): Promise<ActionOutcome> {
  try {
    const response =
      action === "add"
        ? await handleAddItemsToCollection(
            { 1: context.collectionKey } as any,
            { itemKeys: [...context.itemKeys], libraryID: context.libraryID } as any,
          )
        : await handleRemoveItemsFromCollection(
            { 1: context.collectionKey } as any,
            { itemKeys: [...context.itemKeys], libraryID: context.libraryID } as any,
          );
    const status = typeof response?.status === "number" ? response.status : 500;
    if (status < 200 || status >= 300) return { ok: false, changed: false };
    let payload: any = null;
    try {
      payload = response.body ? JSON.parse(response.body) : response;
    } catch {
      return { ok: false, changed: false };
    }
    if (!isPlainObject(payload) || payload.success === false) {
      return { ok: false, changed: false };
    }
    return { ok: true, changed: true };
  } catch {
    return { ok: false, changed: false };
  }
}

function buildTagInput(
  action: "add" | "remove",
  tags: unknown[],
  context: UndoTagContext,
): any {
  const input: Json = { action, tags };
  if (context.itemKey !== undefined) input.itemKey = context.itemKey;
  if (context.itemID !== undefined) input.itemID = context.itemID;
  input.libraryID = context.libraryID;
  return input;
}

async function runTagAction(
  action: "add" | "remove",
  tags: unknown[],
  context: UndoTagContext,
): Promise<ActionOutcome> {
  try {
    const parsed = parseTagWriteRequest(buildTagInput(action, tags, context));
    const result = await executeTagWrite(parsed);
    if (!result || result.success !== true) return { ok: false, changed: false };
    if (result.verified !== true || result.readback !== true) {
      return { ok: false, changed: false };
    }
    return { ok: true, changed: result.changed === true };
  } catch {
    return { ok: false, changed: false };
  }
}

async function compensate(
  record: OperationRecord,
  plan: InversePlan,
  context: UndoContext,
): Promise<boolean> {
  try {
    let outcome: ActionOutcome;
    if (plan.kind === "preferences") {
      if (Object.keys(plan.positiveChanges).length === 0) {
        const probe = await probeContext(context);
        return probe !== null && probe === record.afterDigest;
      }
      outcome = await runSettingsChanges(plan.positiveChanges);
    } else if (plan.kind === "collection_membership") {
      outcome = await runCollectionAction(
        plan.inverseAction === "remove" ? "add" : "remove",
        context as UndoCollectionContext,
      );
    } else {
      const tagContext = context as UndoTagContext;
      const positiveAction: "add" | "remove" =
        tagContext.action === "add" ? "add" : "remove";
      outcome = await runTagAction(positiveAction, tagContext.tags, tagContext);
    }
    if (!outcome.ok) return false;
    const probe = await probeContext(context);
    return probe !== null && probe === record.afterDigest;
  } catch {
    return false;
  }
}

async function failWithCompensation(
  originalCode: "write_failed" | "readback_mismatch",
  record: OperationRecord,
  plan: InversePlan,
  context: UndoContext,
): Promise<never> {
  const recovered = await compensate(record, plan, context);
  if (!recovered) {
    fail("recovery_failed", "Undo recovery did not restore the recorded post-operation state", {
      recovery: { attempted: true, recovered: false },
    });
  }
  if (originalCode === "write_failed") {
    fail("write_failed", "Inverse operation failed and the recorded post-operation state was restored", {
      recovery: { attempted: true, recovered: true },
    });
  }
  fail("readback_mismatch", "Undo readback did not match the recorded pre-operation state", {
    recovery: { attempted: true, recovered: true },
  });
}

function nativeHint(record: OperationRecord): Json {
  const action = record.action;
  if (record.tool === "write_metadata") {
    if (action.startsWith("metadata_write") || action.startsWith("type_change_write") || action.startsWith("related_write")) {
      return { nativeTool: "write_metadata", nativeAction: "undoPreview" };
    }
  }
  if (record.tool === "write_item") {
    if (action.startsWith("manual_create") || action.startsWith("bibliography_import")) {
      return { nativeTool: "write_item", nativeAction: "undoPreview" };
    }
  }
  return {};
}

function previewRouteResponse(record: OperationRecord): Json {
  const base: Json = {
    success: true,
    readOnly: true,
    executed: false,
    mode: "preview",
    action: "preview",
    version: 1,
    operationId: record.operationId,
    tool: record.tool,
    category: record.category,
    route: record.route,
  };
  if (record.route === "tool_native") {
    return {
      ...base,
      undoable: false,
      wouldChange: false,
      previewDigest: null,
      warnings: ["native_undo_via_tool"],
      ...nativeHint(record),
    };
  }
  if (record.route === "restore") {
    return {
      ...base,
      undoable: false,
      wouldChange: false,
      previewDigest: null,
      warnings: ["restore_from_trash_required"],
    };
  }
  if (record.route === "backup") {
    return {
      ...base,
      undoable: false,
      wouldChange: false,
      previewDigest: null,
      warnings: ["backup_only"],
    };
  }
  return base;
}

function validateUndoableRecord(
  record: OperationRecord,
  action: "preview" | "execute",
): void {
  if (
    record.mode !== "execute" ||
    record.outcome !== "success" ||
    record.category === "none" ||
    record.changed === false
  ) {
    fail("operation_not_executed", "Operation record is not an executed change");
  }
  if (record.undoState === "executed") {
    fail("undo_already_executed", "Operation record was already undone");
  }
  if (action === "execute" && record.route !== "undo_tool") {
    fail("undo_not_reversible", "Operation record cannot be undone by this tool", {
      category: record.category,
      route: record.route,
    });
  }
}

export async function handleUndo(
  input: unknown,
  currentOperationId?: string | null,
): Promise<Json> {
  const parsed = parseUndoRequest(input);
  const record = findOperationRecord(parsed.operationId);
  if (!record) {
    fail("operation_not_found", "Operation record was not found");
  }
  validateUndoableRecord(record, parsed.action);

  if (parsed.action === "preview") {
    if (record.route === "tool_native" || record.route === "restore" || record.route === "backup") {
      return previewRouteResponse(record);
    }
    if (record.route !== "undo_tool") {
      fail("undo_not_reversible", "Operation record has no automatic undo route", {
        category: record.category,
        route: record.route,
      });
    }
    const context = getUndoContext(record.operationId);
    if (!context) {
      fail("undo_context_unavailable", "In-memory undo context is unavailable");
    }
    if (
      typeof record.beforeDigest !== "string" ||
      !HEX32.test(record.beforeDigest) ||
      typeof record.afterDigest !== "string" ||
      !HEX32.test(record.afterDigest)
    ) {
      fail("undo_state_unavailable", "Recorded state digests are unavailable");
    }
    const plan = buildInversePlan(record, context);
    if (!plan) {
      fail("undo_state_unavailable", "Undo context does not match the recorded operation");
    }
    const currentDigest = await probeContext(context);
    if (currentDigest === null) {
      fail("undo_state_unavailable", "Current state probe is unavailable");
    }
    if (currentDigest !== record.afterDigest) {
      fail("undo_conflict", "Current state differs from the recorded post-operation state", {
        currentDigest,
        expectedDigest: record.afterDigest,
      });
    }
    const previewDigest = computeUndoDigest(record, currentDigest, plan);
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      action: "preview",
      version: 1,
      operationId: record.operationId,
      tool: record.tool,
      category: "reversible",
      route: "undo_tool",
      undoable: true,
      wouldChange: true,
      previewDigest,
      counts: { targets: plan.targets, changed: plan.changes },
      warnings: [],
    };
  }

  // execute
  const context = getUndoContext(record.operationId);
  if (!context) {
    fail("undo_context_unavailable", "In-memory undo context is unavailable");
  }
  if (
    typeof record.beforeDigest !== "string" ||
    !HEX32.test(record.beforeDigest) ||
    typeof record.afterDigest !== "string" ||
    !HEX32.test(record.afterDigest)
  ) {
    fail("undo_state_unavailable", "Recorded state digests are unavailable");
  }
  const plan = buildInversePlan(record, context);
  if (!plan) {
    fail("undo_state_unavailable", "Undo context does not match the recorded operation");
  }
  const currentDigest = await probeContext(context);
  if (currentDigest === null) {
    fail("undo_state_unavailable", "Current state probe is unavailable");
  }
  if (currentDigest !== record.afterDigest) {
    fail("undo_conflict", "Current state differs from the recorded post-operation state", {
      currentDigest,
      expectedDigest: record.afterDigest,
    });
  }
  const previewDigest = computeUndoDigest(record, currentDigest, plan);
  if (parsed.expectedDigest !== previewDigest) {
    fail("preview_stale", "Undo preview digest is stale", {
      currentDigest: previewDigest,
    });
  }

  let inverse: ActionOutcome;
  if (plan.kind === "preferences") {
    inverse = await runSettingsChanges(plan.inverseChanges);
  } else if (plan.kind === "collection_membership") {
    inverse = await runCollectionAction(
      plan.inverseAction,
      context as UndoCollectionContext,
    );
  } else {
    const tagContext = context as UndoTagContext;
    inverse = await runTagAction(plan.inverseAction, tagContext.tags, tagContext);
  }
  if (!inverse.ok) {
    return await failWithCompensation("write_failed", record, plan, context);
  }
  const freshDigest = await probeContext(context);
  if (freshDigest === null || freshDigest !== record.beforeDigest) {
    return await failWithCompensation("readback_mismatch", record, plan, context);
  }
  const undoOperationId =
    typeof currentOperationId === "string" && HEX32.test(currentOperationId)
      ? currentOperationId
      : generateOperationId();
  markOperationUndone(record.operationId, undoOperationId);
  const changed = inverse.changed === false ? false : true;
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "execute",
    version: 1,
    operationId: record.operationId,
    tool: record.tool,
    category: "reversible",
    route: "undo_tool",
    changed,
    verified: true,
    readback: true,
    counts: {
      targets: plan.targets,
      changed: changed ? plan.changes : 0,
      verified: plan.targets,
    },
    recovery: { attempted: false, recovered: false },
    warnings: [],
  };
}
