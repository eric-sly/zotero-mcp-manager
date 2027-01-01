/**
 * Batch task model (2.2): constants, strict request parsing, operation and
 * selection normalization, deterministic digests and shared helpers.
 *
 * This module is pure (no Zotero globals at import time, no I/O). All other
 * batch task modules build on these contracts.
 */

import {
  isProtectedTagName,
  normalizeTagName,
} from "./tagWrite";

type Json = Record<string, any>;

export const BATCH_TASK_PREF_KEY =
  "extensions.zotero.zotero-mcp-manager.batchTasks.v1";
export const BATCH_TASK_VERSION = 1;

export const MAX_BATCH_TARGETS = 1000;
export const MAX_BATCH_TASKS = 8;
export const MAX_TOTAL_TARGETS = 3000;
export const MAX_STORE_CHARS = 4000000;
/** Hard UTF-8 byte ceiling for the serialized batch task preference (margin below Gecko ~1 MiB pref string limit). */
export const MAX_STORE_BYTES = 1000000;
export const MAX_BATCH_SIZE = 25;
export const DEFAULT_BATCH_SIZE = 5;
export const MAX_OPERATION_TAGS = 20;
export const MAX_METADATA_FIELDS = 8;
export const MAX_NOTE_CONTENT_LENGTH = 100000;
export const MAX_NOTE_HTML_LENGTH = 200000;
export const MAX_METADATA_VALUE_LENGTH = 20000;
export const MAX_RESULT_PAGE = 500;
export const DEFAULT_RESULT_PAGE = 100;

export const BATCH_OPERATION_TYPES = [
  "add_note",
  "add_tag",
  "remove_tag",
  "add_to_collection",
  "remove_from_collection",
  "update_metadata",
] as const;

export type BatchOperationType = (typeof BATCH_OPERATION_TYPES)[number];

export const ALLOWED_METADATA_FIELDS = [
  "title",
  "abstractNote",
  "extra",
  "date",
  "publicationTitle",
  "DOI",
  "language",
  "shortTitle",
  "volume",
  "issue",
  "pages",
  "ISSN",
  "ISBN",
] as const;

export const PROTECTED_FIELDS = [
  "key",
  "itemType",
  "dateAdded",
  "dateModified",
  "creators",
  "tags",
  "collections",
  "relations",
  "deleted",
] as const;

export const TARGET_STATUSES = [
  "pending",
  "in_flight",
  "verified",
  "skipped",
  "failed",
  "conflict",
] as const;

export const TOTAL_CATEGORIES = [
  "verified",
  "failed",
  "skipped",
  "conflict",
  "unprocessed",
] as const;

export const FAILURE_KINDS = [
  "retryable",
  "permanent",
  "permission",
  "conflict",
  "unknown",
] as const;

export type TargetStatus = (typeof TARGET_STATUSES)[number];
export type FailureKind = (typeof FAILURE_KINDS)[number];
export type TaskState =
  | "pending"
  | "running"
  | "paused"
  | "interrupted"
  | "cancelled"
  | "completed"
  | "completed_with_errors"
  | "failed";

const HEX32 = /^[0-9a-f]{32}$/;
const TASK_ID = /^[a-f0-9]{16}$/;
const ZOTERO_KEY = /^[A-Za-z0-9]{8}$/;
const LIBRARY_REF_PATTERN = /^(user|group\/[1-9][0-9]*)$/;
const REQUEST_ID_PATTERN = /^bt\.[a-f0-9]{16}\.[0-9]{4}$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export class BatchTaskError extends Error {
  readonly code: string;
  readonly details: Json;

  constructor(code: string, message: string, details: Json = {}) {
    super(message);
    this.name = "BatchTaskError";
    this.code = code;
    this.details = details;
  }
}

export function isBatchTaskError(error: unknown): error is BatchTaskError {
  return error instanceof BatchTaskError;
}

export function fail(code: string, message: string, details: Json = {}): never {
  throw new BatchTaskError(code, message, details);
}

export function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function safeRead(
  target: any,
  property: string,
): { ok: boolean; value: any } {
  try {
    return { ok: true, value: target?.[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

export function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

export function sortUTF16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Deterministic 32-hex digest used across the existing Manager modules. */
export function digest32(input: string): string {
  const s = String(input);
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < s.length; i++) {
    const k = s.charCodeAt(i);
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

/** Recursively key-sorted canonical JSON; undefined object members are skipped. */
export function stableCanonical(value: any): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((entry) => stableCanonical(entry)).join(",") + "]";
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort(sortUTF16);
  return (
    "{" +
    keys
      .map((key) => JSON.stringify(key) + ":" + stableCanonical(value[key]))
      .join(",") +
    "}"
  );
}

export function digestValue(value: any): string {
  return digest32(stableCanonical(value));
}

const ALLOWED_TOP_KEYS = new Set([
  "action",
  "taskId",
  "libraryID",
  "libraryRef",
  "operation",
  "selection",
  "expectedDigest",
  "batchSize",
  "autoRun",
  "rebuildFromTaskId",
  "failureKind",
  "errorCode",
  "targetKeys",
  "resultFilter",
  "offset",
  "limit",
]);

export type ReadAction =
  | "preview"
  | "list"
  | "status"
  | "results"
  | "rollback_preview";
export type ControlAction =
  | "start"
  | "resume"
  | "pause"
  | "cancel"
  | "retry"
  | "rollback";

export interface BatchSelection {
  itemKeys?: string[];
  collectionKey?: string;
  tag?: string;
  itemType?: string;
}

export interface NormalizedTag {
  tag: string;
  type: 0 | 1;
  typed: boolean;
}

export type NormalizedOperation =
  | { type: "add_note"; contentFormat: "html" | "markdown"; content: string }
  | { type: "add_tag" | "remove_tag"; tags: NormalizedTag[] }
  | {
      type: "add_to_collection" | "remove_from_collection";
      collectionKey: string;
    }
  | {
      type: "update_metadata";
      fields: Array<{ field: string; value: string }>;
    };

function invalid(message: string): never {
  fail("invalid_request", message);
}

function parseKeyValue(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !ZOTERO_KEY.test(raw)) {
    invalid(`${label} must be an 8-character Zotero key`);
  }
  return raw;
}

function parseBoundedString(
  raw: unknown,
  label: string,
  max: number,
  allowEmpty = false,
): string {
  if (typeof raw !== "string") invalid(`${label} must be a string`);
  if (raw.length > max) invalid(`${label} is too long`);
  if (!allowEmpty && raw.length === 0) invalid(`${label} must not be empty`);
  if (CONTROL_CHARS.test(raw) || LONE_SURROGATE.test(raw)) {
    invalid(`${label} contains invalid characters`);
  }
  return raw;
}

export function parseBatchSelection(raw: unknown): BatchSelection {
  if (!isPlainObject(raw)) invalid("selection must be an object");
  const allowed = new Set([
    "itemKeys",
    "collectionKey",
    "tag",
    "itemType",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key) || raw[key] === undefined) {
      invalid("selection contains an unsupported property");
    }
  }
  const selection: BatchSelection = {};
  if (hasOwn(raw, "itemKeys")) {
    if (!Array.isArray(raw.itemKeys)) invalid("selection.itemKeys must be an array");
    if (
      raw.itemKeys.length < 1 ||
      raw.itemKeys.length > MAX_BATCH_TARGETS
    ) {
      invalid(
        `selection.itemKeys must contain 1 to ${MAX_BATCH_TARGETS} keys`,
      );
    }
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const entry of raw.itemKeys) {
      const key = parseKeyValue(entry, "selection.itemKeys entry");
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    keys.sort(sortUTF16);
    selection.itemKeys = keys;
  }
  if (hasOwn(raw, "collectionKey")) {
    selection.collectionKey = parseKeyValue(
      raw.collectionKey,
      "selection.collectionKey",
    );
  }
  if (hasOwn(raw, "tag")) {
    const tag = normalizeTagName(raw.tag);
    if (tag === null) invalid("selection.tag is invalid");
    selection.tag = tag;
  }
  if (hasOwn(raw, "itemType")) {
    if (
      typeof raw.itemType !== "string" ||
      !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(raw.itemType)
    ) {
      invalid("selection.itemType must be a Zotero item type name");
    }
    selection.itemType = raw.itemType;
  }
  if (
    selection.itemKeys === undefined &&
    selection.collectionKey === undefined &&
    selection.tag === undefined &&
    selection.itemType === undefined
  ) {
    invalid("selection requires at least one criterion");
  }
  return selection;
}

export function normalizeBatchOperation(raw: unknown): NormalizedOperation {
  if (!isPlainObject(raw)) invalid("operation must be an object");
  const type = raw.type;
  if (
    typeof type !== "string" ||
    !(BATCH_OPERATION_TYPES as readonly string[]).includes(type)
  ) {
    invalid(
      "operation.type must be add_note, add_tag, remove_tag, add_to_collection, remove_from_collection or update_metadata",
    );
  }
  const allowedByType: Record<string, Set<string>> = {
    add_note: new Set(["type", "content", "contentFormat"]),
    add_tag: new Set(["type", "tags"]),
    remove_tag: new Set(["type", "tags"]),
    add_to_collection: new Set(["type", "collectionKey"]),
    remove_from_collection: new Set(["type", "collectionKey"]),
    update_metadata: new Set(["type", "fields"]),
  };
  const allowed = allowedByType[type];
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key) || raw[key] === undefined) {
      invalid("operation contains an unsupported property");
    }
  }
  if (type === "add_note") {
    const contentFormat = raw.contentFormat ?? "html";
    if (contentFormat !== "html" && contentFormat !== "markdown") {
      invalid("operation.contentFormat must be html or markdown");
    }
    if (typeof raw.content !== "string") {
      invalid("operation.content must be a string");
    }
    const content = raw.content;
    if (
      content.length < 1 ||
      content.length > MAX_NOTE_CONTENT_LENGTH ||
      content.trim().length === 0 ||
      CONTROL_CHARS.test(content) ||
      LONE_SURROGATE.test(content)
    ) {
      invalid("operation.content is invalid");
    }
    return { type, contentFormat, content };
  }
  if (type === "add_tag" || type === "remove_tag") {
    if (!Array.isArray(raw.tags)) invalid("operation.tags must be an array");
    if (raw.tags.length < 1 || raw.tags.length > MAX_OPERATION_TAGS) {
      invalid(`operation.tags must contain 1 to ${MAX_OPERATION_TAGS} tags`);
    }
    const seen = new Set<string>();
    const tags: NormalizedTag[] = [];
    for (const entry of raw.tags) {
      let tag: string | null;
      let tagType: 0 | 1 = 0;
      let typed = false;
      if (typeof entry === "string") {
        tag = normalizeTagName(entry);
      } else if (isPlainObject(entry)) {
        const keys = Object.keys(entry);
        if (
          keys.length !== 2 ||
          !hasOwn(entry, "tag") ||
          !hasOwn(entry, "type")
        ) {
          invalid("operation.tags objects must contain exactly tag and type");
        }
        tag = normalizeTagName(entry.tag);
        if (entry.type !== 0 && entry.type !== 1) {
          invalid("operation.tags type must be 0 or 1");
        }
        tagType = entry.type as 0 | 1;
        typed = true;
      } else {
        invalid("operation.tags entries must be strings or {tag,type} objects");
      }
      if (tag === null) invalid("operation.tags contains an invalid tag");
      if (isProtectedTagName(tag)) {
        fail(
          "protected_tag",
          "Protected MinerU tags cannot be modified by batch tasks",
        );
      }
      if (seen.has(tag)) invalid("operation.tags must be unique");
      seen.add(tag);
      tags.push({ tag, type: tagType, typed });
    }
    tags.sort((a, b) => {
      if (a.tag !== b.tag) return sortUTF16(a.tag, b.tag);
      if (a.type !== b.type) return a.type - b.type;
      return a.typed === b.typed ? 0 : a.typed ? -1 : 1;
    });
    return { type, tags };
  }
  if (type === "add_to_collection" || type === "remove_from_collection") {
    if (!hasOwn(raw, "collectionKey")) {
      invalid("operation.collectionKey is required");
    }
    return {
      type,
      collectionKey: parseKeyValue(
        raw.collectionKey,
        "operation.collectionKey",
      ),
    };
  }
  if (!Array.isArray(raw.fields)) {
    invalid("operation.fields must be an array");
  }
  if (raw.fields.length < 1 || raw.fields.length > MAX_METADATA_FIELDS) {
    invalid(`operation.fields must contain 1 to ${MAX_METADATA_FIELDS} fields`);
  }
  const seen = new Set<string>();
  const fields: Array<{ field: string; value: string }> = [];
  for (const entry of raw.fields) {
    if (!isPlainObject(entry)) invalid("operation.fields entries must be objects");
    const keys = Object.keys(entry);
    if (
      keys.length !== 2 ||
      !hasOwn(entry, "field") ||
      !hasOwn(entry, "value") ||
      typeof entry.field !== "string"
    ) {
      invalid("operation.fields entries must contain exactly field and value");
    }
    const field = entry.field;
    if ((PROTECTED_FIELDS as readonly string[]).includes(field)) {
      fail("protected_field", "Protected fields cannot be modified by batch tasks");
    }
    if (!(ALLOWED_METADATA_FIELDS as readonly string[]).includes(field)) {
      invalid("operation.fields contains an unsupported field");
    }
    if (seen.has(field)) invalid("operation.fields must be unique");
    seen.add(field);
    const value = parseBoundedString(
      entry.value,
      "operation.fields value",
      MAX_METADATA_VALUE_LENGTH,
      true,
    );
    fields.push({ field, value });
  }
  fields.sort((a, b) => sortUTF16(a.field, b.field));
  return { type: "update_metadata", fields };
}

/**
 * Re-validates a normalized operation as stored on a task record (2.2.0 or
 * later) and returns the same canonical shape produced by
 * normalizeBatchOperation. Throws invalid_request when the stored shape cannot
 * be verified; callers must refuse safely instead of guessing intent.
 */
export function normalizeStoredOperation(raw: unknown): NormalizedOperation {
  if (!isPlainObject(raw)) invalid("Stored operation is not an object");
  const type = raw.type;
  if (typeof type !== "string") invalid("Stored operation has no type");
  if (type === "add_note") {
    const keys = Object.keys(raw);
    if (
      keys.length !== 3 ||
      !keys.includes("type") ||
      !keys.includes("content") ||
      !keys.includes("contentFormat")
    ) {
      invalid("Stored add_note operation has an unexpected shape");
    }
    return normalizeBatchOperation({
      type,
      content: raw.content,
      contentFormat: raw.contentFormat,
    });
  }
  if (type === "add_tag" || type === "remove_tag") {
    const keys = Object.keys(raw);
    if (
      keys.length !== 2 ||
      !keys.includes("type") ||
      !Array.isArray(raw.tags)
    ) {
      invalid("Stored tag operation has an unexpected shape");
    }
    const rawTags: unknown[] = [];
    for (const entry of raw.tags) {
      if (!isPlainObject(entry)) invalid("Stored tag entry is not an object");
      const entryKeys = Object.keys(entry);
      if (
        entryKeys.length !== 3 ||
        !entryKeys.includes("tag") ||
        !entryKeys.includes("type") ||
        !entryKeys.includes("typed") ||
        typeof entry.typed !== "boolean"
      ) {
        invalid("Stored tag entry has an unexpected shape");
      }
      rawTags.push(entry.typed ? { tag: entry.tag, type: entry.type } : entry.tag);
    }
    const normalized = normalizeBatchOperation({ type, tags: rawTags });
    // The reconstructed raw form must canonicalize to the exact stored shape.
    if (
      normalized.type !== type ||
      !Array.isArray(normalized.tags) ||
      normalized.tags.length !== raw.tags.length ||
      normalized.tags.some((entry: any, index: number) => {
        const original = raw.tags[index];
        return (
          entry.tag !== original.tag ||
          entry.type !== original.type ||
          entry.typed !== original.typed
        );
      })
    ) {
      invalid("Stored tag operation does not normalize to the expected shape");
    }
    return normalized;
  }
  if (type === "add_to_collection" || type === "remove_from_collection") {
    const keys = Object.keys(raw);
    if (keys.length !== 2 || !keys.includes("type") || !keys.includes("collectionKey")) {
      invalid("Stored collection operation has an unexpected shape");
    }
    return normalizeBatchOperation({ type, collectionKey: raw.collectionKey });
  }
  if (type === "update_metadata") {
    const keys = Object.keys(raw);
    if (keys.length !== 2 || !keys.includes("type") || !Array.isArray(raw.fields)) {
      invalid("Stored metadata operation has an unexpected shape");
    }
    const normalized = normalizeBatchOperation({ type, fields: raw.fields });
    if (
      normalized.type !== "update_metadata" ||
      normalized.fields.length !== raw.fields.length ||
      normalized.fields.some((entry, index) => {
        const original = raw.fields[index];
        return !isPlainObject(original) || entry.field !== original.field || entry.value !== original.value;
      })
    ) {
      invalid("Stored metadata operation does not normalize to the expected shape");
    }
    return normalized;
  }
  invalid("Stored operation type is not supported");
}

/** Stable digest of the execution intent (library, operation and selection). */
export function batchIntentDigest(
  libraryID: number,
  operation: NormalizedOperation,
  selection: BatchSelection,
): string {
  return digestValue({ v: 1, libraryID, operation, selection });
}

function parseLibraryFields(args: Json): {
  libraryID?: number;
  libraryRef?: string;
} {
  const out: { libraryID?: number; libraryRef?: string } = {};
  if (hasOwn(args, "libraryID")) {
    if (
      typeof args.libraryID !== "number" ||
      !Number.isSafeInteger(args.libraryID) ||
      args.libraryID < 1
    ) {
      invalid("libraryID must be a positive safe integer");
    }
    out.libraryID = args.libraryID;
  }
  if (hasOwn(args, "libraryRef")) {
    if (
      typeof args.libraryRef !== "string" ||
      !LIBRARY_REF_PATTERN.test(args.libraryRef)
    ) {
      invalid("libraryRef must be user or group/<groupID>");
    }
    out.libraryRef = args.libraryRef;
  }
  return out;
}

function parseTaskIdValue(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !TASK_ID.test(raw)) {
    invalid(`${label} must be a 16-character lowercase hex string`);
  }
  return raw;
}

function parseTaskId(raw: unknown): string {
  return parseTaskIdValue(raw, "taskId");
}

function parseExpectedDigest(raw: unknown, required: boolean): string | undefined {
  if (raw === undefined) {
    if (required) invalid("expectedDigest is required for this action");
    return undefined;
  }
  if (typeof raw !== "string" || !HEX32.test(raw)) {
    invalid("expectedDigest must be 32 lowercase hexadecimal characters");
  }
  return raw;
}

function parsePaging(args: Json): { offset: number; limit: number } {
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? DEFAULT_RESULT_PAGE : args.limit;
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    invalid("offset must be a non-negative integer");
  }
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_RESULT_PAGE
  ) {
    invalid(`limit must be an integer between 1 and ${MAX_RESULT_PAGE}`);
  }
  return { offset, limit };
}

export interface ReadStatusRequest {
  action: "status" | "results";
  taskId: string;
  offset: number;
  limit: number;
  resultFilter?: "all" | (typeof TOTAL_CATEGORIES)[number];
}
export interface ReadPreviewRequest {
  action: "preview";
  libraryID?: number;
  libraryRef?: string;
  operation: unknown;
  selection: unknown;
  rebuildFromTaskId?: string;
}
export interface ReadTaskRequest {
  action: "list" | "rollback_preview";
  taskId?: string;
}
export type ParsedReadRequest =
  | ReadPreviewRequest
  | ReadTaskRequest
  | ReadStatusRequest;

export function parseBatchReadRequest(input: unknown): ParsedReadRequest {
  if (!isPlainObject(input)) {
    invalid("batch_task request must be a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_KEYS.has(key) || input[key] === undefined) {
      invalid("batch_task request contains an unsupported property");
    }
  }
  const action = input.action;
  if (typeof action !== "string") invalid("action is required");
  const keys = Object.keys(input).filter((key) => input[key] !== undefined);
  const only = (allowed: string[]) =>
    keys.every((key) => key === "action" || allowed.includes(key));
  if (action === "preview") {
    if (!only(["libraryID", "libraryRef", "operation", "selection", "rebuildFromTaskId"])) {
      invalid("preview request contains an unsupported property for this action");
    }
    if (!hasOwn(input, "operation") || !hasOwn(input, "selection")) {
      invalid("preview requires operation and selection");
    }
    const rebuildFromTaskId = hasOwn(input, "rebuildFromTaskId")
      ? parseTaskIdValue(input.rebuildFromTaskId, "rebuildFromTaskId")
      : undefined;
    return {
      action: "preview",
      ...parseLibraryFields(input),
      operation: input.operation,
      selection: input.selection,
      ...(rebuildFromTaskId !== undefined ? { rebuildFromTaskId } : {}),
    };
  }
  if (action === "list") {
    if (!only([])) invalid("list does not accept extra properties");
    return { action: "list" };
  }
  if (action === "rollback_preview") {
    if (!only(["taskId"])) {
      invalid("rollback_preview only accepts taskId");
    }
    return { action: "rollback_preview", taskId: parseTaskId(input.taskId) };
  }
  if (action === "status" || action === "results") {
    if (
      action === "status"
        ? !only(["taskId", "offset", "limit"])
        : !only(["taskId", "offset", "limit", "resultFilter"])
    ) {
      invalid("request contains an unsupported property for this action");
    }
    const taskId = parseTaskId(input.taskId);
    const paging = parsePaging(input);
    const filter =
      action === "results" ? (input.resultFilter ?? "all") : undefined;
    if (
      filter !== undefined &&
      filter !== "all" &&
      !(TOTAL_CATEGORIES as readonly string[]).includes(filter)
    ) {
      invalid(
        "resultFilter must be all, verified, failed, skipped, conflict or unprocessed",
      );
    }
    return {
      action,
      taskId,
      ...paging,
      ...(filter !== undefined ? { resultFilter: filter } : {}),
    } as ReadStatusRequest;
  }
  invalid("action must be preview, list, status, results or rollback_preview");
}

export interface ParsedControlRequest {
  action: ControlAction;
  taskId?: string;
  libraryID?: number;
  libraryRef?: string;
  operation?: unknown;
  selection?: unknown;
  expectedDigest?: string;
  batchSize?: number;
  autoRun?: boolean;
  rebuildFromTaskId?: string;
  failureKind?: FailureKind;
  errorCode?: string;
  targetKeys?: string[];
}

export function parseBatchControlRequest(input: unknown): ParsedControlRequest {
  if (!isPlainObject(input)) {
    invalid("batch_task_control request must be a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_KEYS.has(key) || input[key] === undefined) {
      invalid("batch_task_control request contains an unsupported property");
    }
  }
  const action = input.action;
  const keys = Object.keys(input).filter((key) => input[key] !== undefined);
  const only = (allowed: string[]) =>
    keys.every((key) => key === "action" || allowed.includes(key));
  if (action === "start") {
    if (
      !only([
        "libraryID",
        "libraryRef",
        "operation",
        "selection",
        "expectedDigest",
        "batchSize",
        "autoRun",
        "rebuildFromTaskId",
      ])
    ) {
      invalid("start request contains an unsupported property");
    }
    if (!hasOwn(input, "operation") || !hasOwn(input, "selection")) {
      invalid("start requires operation and selection");
    }
    const rebuildFromTaskId = hasOwn(input, "rebuildFromTaskId")
      ? parseTaskIdValue(input.rebuildFromTaskId, "rebuildFromTaskId")
      : undefined;
    const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
    if (
      typeof batchSize !== "number" ||
      !Number.isSafeInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > MAX_BATCH_SIZE
    ) {
      invalid(`batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}`);
    }
    const autoRun = input.autoRun ?? true;
    if (typeof autoRun !== "boolean") invalid("autoRun must be a boolean");
    return {
      action: "start",
      ...parseLibraryFields(input),
      operation: input.operation,
      selection: input.selection,
      expectedDigest: parseExpectedDigest(input.expectedDigest, true),
      batchSize,
      autoRun,
      ...(rebuildFromTaskId !== undefined ? { rebuildFromTaskId } : {}),
    };
  }
  if (action === "resume" || action === "pause" || action === "cancel") {
    if (!only(["taskId"])) invalid(`${action} only accepts taskId`);
    return { action, taskId: parseTaskId(input.taskId) };
  }
  if (action === "retry") {
    if (!only(["taskId", "failureKind", "errorCode", "targetKeys"])) {
      invalid("retry contains an unsupported property");
    }
    const out: ParsedControlRequest = {
      action: "retry",
      taskId: parseTaskId(input.taskId),
    };
    if (hasOwn(input, "failureKind")) {
      if (
        typeof input.failureKind !== "string" ||
        !(FAILURE_KINDS as readonly string[]).includes(input.failureKind)
      ) {
        invalid("failureKind is invalid");
      }
      out.failureKind = input.failureKind as FailureKind;
    }
    if (hasOwn(input, "errorCode")) {
      if (
        typeof input.errorCode !== "string" ||
        !/^[a-z][a-z0-9_]{1,63}$/.test(input.errorCode)
      ) {
        invalid("errorCode must be a stable lowercase code");
      }
      out.errorCode = input.errorCode;
    }
    if (hasOwn(input, "targetKeys")) {
      if (
        !Array.isArray(input.targetKeys) ||
        input.targetKeys.length < 1 ||
        input.targetKeys.length > MAX_BATCH_TARGETS
      ) {
        invalid("targetKeys must be a non-empty array of item keys");
      }
      const seen = new Set<string>();
      const list: string[] = [];
      for (const key of input.targetKeys) {
        const parsed = parseKeyValue(key, "targetKeys entry");
        if (!seen.has(parsed)) {
          seen.add(parsed);
          list.push(parsed);
        }
      }
      list.sort(sortUTF16);
      out.targetKeys = list;
    }
    return out;
  }
  if (action === "rollback") {
    if (!only(["taskId", "expectedDigest"])) {
      invalid("rollback only accepts taskId and expectedDigest");
    }
    return {
      action: "rollback",
      taskId: parseTaskId(input.taskId),
      expectedDigest: parseExpectedDigest(input.expectedDigest, true),
    };
  }
  invalid(
    "action must be start, resume, pause, cancel, retry or rollback",
  );
}

export function requestIdForTarget(scopeDigest: string, index: number): string {
  const requestId = `bt.${scopeDigest.slice(0, 16)}.${String(index).padStart(4, "0")}`;
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new Error("invalid request id");
  }
  return requestId;
}

export function isValidTargetStatus(value: unknown): value is TargetStatus {
  return (
    typeof value === "string" &&
    (TARGET_STATUSES as readonly string[]).includes(value)
  );
}

export function isValidFailureKind(value: unknown): value is FailureKind {
  return (
    typeof value === "string" && (FAILURE_KINDS as readonly string[]).includes(value)
  );
}

const OPERATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["type"],
  properties: {
    type: { type: "string", enum: [...BATCH_OPERATION_TYPES] },
    content: {
      type: "string",
      minLength: 1,
      maxLength: MAX_NOTE_CONTENT_LENGTH,
    },
    contentFormat: { type: "string", enum: ["html", "markdown"] },
    tags: {
      type: "array",
      minItems: 1,
      maxItems: MAX_OPERATION_TAGS,
      items: {
        anyOf: [
          { type: "string", minLength: 1, maxLength: 255 },
          {
            type: "object",
            additionalProperties: false,
            required: ["tag", "type"],
            properties: {
              tag: { type: "string", minLength: 1, maxLength: 255 },
              type: { type: "integer", enum: [0, 1] },
            },
          },
        ],
      },
    },
    collectionKey: { type: "string", pattern: "^[A-Za-z0-9]{8}$" },
    fields: {
      type: "array",
      minItems: 1,
      maxItems: MAX_METADATA_FIELDS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["field", "value"],
        properties: {
          field: { type: "string", enum: [...ALLOWED_METADATA_FIELDS] },
          value: {
            type: "string",
            maxLength: MAX_METADATA_VALUE_LENGTH,
          },
        },
      },
    },
  },
};

const SELECTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    itemKeys: {
      type: "array",
      minItems: 1,
      maxItems: MAX_BATCH_TARGETS,
      uniqueItems: true,
      items: { type: "string", pattern: "^[A-Za-z0-9]{8}$" },
    },
    collectionKey: { type: "string", pattern: "^[A-Za-z0-9]{8}$" },
    tag: { type: "string", minLength: 1, maxLength: 255 },
    itemType: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9-]{0,63}$" },
  },
};

const LIBRARY_PROPERTIES = {
  libraryID: { type: "integer", minimum: 1 },
  libraryRef: {
    type: "string",
    pattern: "^(user|group/[1-9][0-9]*)$",
  },
};

export const batchTaskReadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["preview", "list", "status", "results", "rollback_preview"],
      description:
        "Required action: preview (read-only plan and digest), list, status, results or rollback_preview.",
    },
    taskId: {
      type: "string",
      pattern: "^[a-f0-9]{16}$",
      description: "Required for status, results and rollback_preview.",
    },
    ...LIBRARY_PROPERTIES,
    operation: {
      ...OPERATION_SCHEMA,
      description:
        "Required for preview: add_note, add_tag, remove_tag, add_to_collection, remove_from_collection or update_metadata.",
    },
    selection: {
      ...SELECTION_SCHEMA,
      description:
        "Required for preview: fixed target criteria (itemKeys, collectionKey, tag, itemType; combined criteria are intersected).",
    },
    rebuildFromTaskId: {
      type: "string",
      pattern: "^[a-f0-9]{16}$",
      description:
        "preview only (optional): preview the remaining targets of a cancelled (or completed_with_errors/failed) task as an explicit rebuild; returns a rebuild previewDigest for batch_task_control start with the same rebuildFromTaskId.",
    },
    resultFilter: {
      type: "string",
      enum: ["all", ...TOTAL_CATEGORIES],
      description: "results only: category filter (default all).",
    },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: MAX_RESULT_PAGE },
  },
};

export const batchTaskControlSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["start", "resume", "pause", "cancel", "retry", "rollback"],
      description:
        "Required action: start, resume, pause, cancel, retry or rollback.",
    },
    taskId: {
      type: "string",
      pattern: "^[a-f0-9]{16}$",
      description: "Required for resume, pause, cancel, retry and rollback.",
    },
    ...LIBRARY_PROPERTIES,
    operation: OPERATION_SCHEMA,
    selection: SELECTION_SCHEMA,
    expectedDigest: {
      type: "string",
      pattern: "^[0-9a-f]{32}$",
      description:
        "Required for start (fresh batch_task preview digest) and rollback (fresh rollback_preview digest).",
    },
    batchSize: {
      type: "integer",
      minimum: 1,
      maximum: MAX_BATCH_SIZE,
      description: `Optional targets per chunk (default ${DEFAULT_BATCH_SIZE}).`,
    },
    autoRun: {
      type: "boolean",
      description:
        "Optional (default true). False creates a pending task that starts on resume.",
    },
    rebuildFromTaskId: {
      type: "string",
      pattern: "^[a-f0-9]{16}$",
      description:
        "start only (optional): explicit rebuild intent. Must name a cancelled (or completed_with_errors/failed) task whose library, operation and selection match this request; expectedDigest must be the rebuild previewDigest from batch_task preview with the same rebuildFromTaskId. Creates a new task for the source task's remaining targets without touching completed targets. Replaying the same rebuild request returns the same new task; plain start replays never revive a cancelled task.",
    },
    failureKind: {
      type: "string",
      enum: [...FAILURE_KINDS],
      description: "retry only: only retry failed targets of this failure kind.",
    },
    errorCode: {
      type: "string",
      pattern: "^[a-z][a-z0-9_]{1,63}$",
      description: "retry only: only retry failed targets with this stable code.",
    },
    targetKeys: {
      type: "array",
      minItems: 1,
      maxItems: MAX_BATCH_TARGETS,
      uniqueItems: true,
      items: { type: "string", pattern: "^[A-Za-z0-9]{8}$" },
      description: "retry only: restrict retry to these target keys.",
    },
  },
};
