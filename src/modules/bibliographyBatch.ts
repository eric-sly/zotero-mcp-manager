/**
 * M04d · protected small-batch bibliography import.
 *
 * write_item.bibliographyImport is strictly exclusive with legacy write_item
 * actions and manualCreate. It reuses the M04c parser/mapper (full batch), the
 * M04a validation/dedupe engine and the M04b single-item transaction,
 * independent read-back and same-session undo primitives.
 *
 * Actions:
 *   prepare      -> re-parse the complete raw input, validate explicit
 *                   1-based sourceIndex selection, return the complete plan
 *                   and, when eligible, a session-bound single-use expiring
 *                   approval bound to the complete selection, normalized
 *                   content, collections, risks and request identifier.
 *   execute      -> consume the approval; each executable selected item is
 *                   created in its own native transaction with fresh pre-save
 *                   revalidation and independent persisted read-back. Outcomes
 *                   are isolated per item; uncertain outcomes are never
 *                   retried automatically.
 *   status       -> read-only progress query for a session request.
 *   abort        -> controlled abort; verified items are kept and not undone.
 *   retryPrepare -> fresh re-approval for failed rows whose transaction is
 *                   confirmed uncommitted; uncertain/verified rows are never
 *                   retried.
 *   undoPreview / undoExecute -> per verified item protected recoverable trash
 *                   matching the M04b complete-snapshot conflict rules.
 *
 * All state lives in this server instance (session) memory. Raw input text or
 * bytes are never stored (only a digest); approval and undo tokens are stored
 * as digests, never plaintext. Nothing is persisted across restart.
 */

import { CreationCoordinator } from "./creationCoordinator";
import { parseBibliographyImportFull, isBibliographyPreviewError } from "./bibliographyPreview";
import {
  createIndexedDedupeProvider,
  getDedupeEvidence,
  previewImportDetailed,
} from "./previewImport";
import { nativeMetadataSchema } from "./metadataPreview";
import {
  acquireDetachedNativeItem,
  cloneJson,
  defaultToken,
  digestString,
  readUnsavedState,
} from "./metadataWrite";
import {
  assessApproval,
  assertCollectionsLiveSync,
  buildNormalizedPayload,
  computeDedupeBindingDigest,
  computePayloadDigest,
  inspectLibrarySync,
  inspectPersistedItem,
  isManualCreateError,
  positiveInteger,
  REQUIRED_READ_METHODS,
  resolveCollectionsFresh,
  safeRead,
  safeWriteEnabled,
  sameCollectionList,
  verifyCreatedState,
} from "./manualCreate";
import type { CollectionIdentity, NormalizedPayload } from "./manualCreate";

type Json = Record<string, any>;

export const BIBLIOGRAPHY_BATCH_VERSION = 1;
export const MAX_BATCH_SELECTED = 10;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_UNDO_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_UNDO_TOKEN_TTL_MS = 10 * 60 * 1000;

export class BibliographyBatchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BibliographyBatchError";
    this.code = code;
  }
}

export function isBibliographyBatchError(
  error: unknown,
): error is BibliographyBatchError {
  return error instanceof BibliographyBatchError;
}

function fail(code: string, message: string): BibliographyBatchError {
  return new BibliographyBatchError(code, message);
}

function conflictFail(code: string, message: string): BibliographyBatchError {
  return Object.assign(fail(code, message), { failureKind: "conflict" });
}

function itemFail(code: string, message: string): BibliographyBatchError {
  return Object.assign(fail(code, message), { failureKind: "failed" });
}

function isPlainObject(value: unknown): value is Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function requireOpaqueString(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f\s]/.test(value)
  ) {
    throw fail(
      "invalid_request",
      field + " must be a non-empty opaque token string",
    );
  }
  return value;
}

function validateSelection(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw fail("invalid_selection", "selection must be an array of sourceIndex values");
  }
  if (raw.length === 0) {
    throw fail("invalid_selection", "selection must not be empty");
  }
  if (raw.length > MAX_BATCH_SELECTED) {
    throw fail(
      "selection_limit_exceeded",
      "selection exceeds the maximum batch size of " + MAX_BATCH_SELECTED,
    );
  }
  const seen = new Set<number>();
  const list: number[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== "number" ||
      !Number.isSafeInteger(entry) ||
      entry < 1
    ) {
      throw fail(
        "invalid_selection_index",
        "selection must contain positive integer sourceIndex values",
      );
    }
    if (seen.has(entry)) {
      throw fail(
        "duplicate_selection_index",
        "selection must not contain duplicate sourceIndex values",
      );
    }
    seen.add(entry);
    list.push(entry);
  }
  list.sort((a, b) => a - b);
  return list;
}

export type BibliographyBatchAction =
  | "prepare"
  | "execute"
  | "status"
  | "abort"
  | "retryPrepare"
  | "undoPreview"
  | "undoExecute";

export interface ParsedBibliographyBatchRequest {
  action: BibliographyBatchAction;
  input?: Json;
  selection?: number[];
  approvalToken?: string;
  requestId?: string;
  operationId?: string;
  undoToken?: string;
}

const PREPARE_KEYS = new Set([
  "action",
  "libraryID",
  "format",
  "text",
  "bytes",
  "encoding",
  "collectionKeys",
  "selection",
]);

export function bibliographyBatchEnvelopeFailureResult(error: unknown): Json {
  const code = isBibliographyBatchError(error) ? error.code : "invalid_request";
  const message = isBibliographyBatchError(error)
    ? error.message
    : "Protected bibliography import request is invalid";
  return {
    success: false,
    version: BIBLIOGRAPHY_BATCH_VERSION,
    mode: "protected_bibliography_import",
    action: "bibliography_import",
    status: "rejected",
    executed: false,
    created: false,
    approvalIssued: false,
    error: { code, message },
  };
}

export function parseBibliographyBatchEnvelope(
  raw: unknown,
): ParsedBibliographyBatchRequest {
  if (!isPlainObject(raw)) {
    throw fail("invalid_request", "bibliographyImport must be an object");
  }
  const action = raw.action;
  if (
    action !== "prepare" &&
    action !== "execute" &&
    action !== "status" &&
    action !== "abort" &&
    action !== "retryPrepare" &&
    action !== "undoPreview" &&
    action !== "undoExecute"
  ) {
    throw fail(
      "invalid_request",
      "bibliographyImport.action is invalid",
    );
  }
  if (action === "prepare") {
    for (const key of Object.keys(raw)) {
      if (!PREPARE_KEYS.has(key)) {
        throw fail(
          "invalid_request",
          "bibliographyImport.prepare contains an unsupported property",
        );
      }
    }
    const input: Json = {};
    for (const key of [
      "libraryID",
      "format",
      "text",
      "bytes",
      "encoding",
      "collectionKeys",
    ]) {
      if (hasOwn(raw, key)) input[key] = cloneJson(raw[key]);
    }
    if (!hasOwn(raw, "selection")) {
      throw fail("invalid_selection", "bibliographyImport.prepare requires selection");
    }
    const selection = validateSelection(raw.selection);
    return { action, input, selection };
  }
  if (action === "execute") {
    for (const key of Object.keys(raw)) {
      if (key !== "action" && key !== "approvalToken") {
        throw fail(
          "invalid_request",
          "bibliographyImport.execute contains an unsupported property",
        );
      }
    }
    return {
      action,
      approvalToken: requireOpaqueString(
        raw.approvalToken,
        "bibliographyImport.approvalToken",
      ),
    };
  }
  if (action === "status" || action === "abort" || action === "retryPrepare") {
    for (const key of Object.keys(raw)) {
      if (key !== "action" && key !== "requestId") {
        throw fail(
          "invalid_request",
          "bibliographyImport." + action + " contains an unsupported property",
        );
      }
    }
    return {
      action,
      requestId: requireOpaqueString(
        raw.requestId,
        "bibliographyImport.requestId",
      ),
    };
  }
  if (action === "undoPreview") {
    for (const key of Object.keys(raw)) {
      if (key !== "action" && key !== "operationId") {
        throw fail(
          "invalid_request",
          "bibliographyImport.undoPreview contains an unsupported property",
        );
      }
    }
    return {
      action,
      operationId: requireOpaqueString(
        raw.operationId,
        "bibliographyImport.operationId",
      ),
    };
  }
  for (const key of Object.keys(raw)) {
    if (key !== "action" && key !== "undoToken") {
      throw fail(
        "invalid_request",
        "bibliographyImport.undoExecute contains an unsupported property",
      );
    }
  }
  return {
    action: "undoExecute",
    undoToken: requireOpaqueString(
      raw.undoToken,
      "bibliographyImport.undoToken",
    ),
  };
}

export interface BibliographyBatchServiceOptions {
  now?: () => number;
  token?: () => string;
  approvalTtlMs?: number;
  undoTtlMs?: number;
  undoTokenTtlMs?: number;
  coordinator?: CreationCoordinator;
}

interface BatchItem {
  sourceIndex: number;
  selected: true;
  prepareOutcome: "eligible" | "skipped";
  prepareReasons: string[];
  executable: boolean;
  envelope: Json | null;
  normalized: NormalizedPayload | null;
  payloadDigest: string | null;
  dedupeBindingDigest: string | null;
  itemType: string | null;
  itemTypeID: number | null;
  warnings: string[];
  status: "unprocessed" | "skipped" | "verified" | "conflict" | "failed" | "uncertain";
  reasonCodes: string[];
  committed: boolean | null;
  retryable: boolean;
  rollbackVerified: boolean;
  itemKey: string | null;
  itemID: number | null;
  readBackVerified: boolean;
  failureCategory: string | null;
  attemptCount: number;
  operationIdDigest: string | null;
  undoState: "none" | "available" | "executing" | "undone" | "unverified";
  undoExpiresAt: number | null;
  lastAttemptAt: number | null;
}

interface BatchApproval {
  tokenDigest: string;
  stage: "issued" | "executing" | "consumed" | "expired" | "aborted";
  requestId: string;
  kind: "initial" | "retry";
  approvedSourceIndexes: number[];
  batchDigest: string;
  inputDigest: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  rejectionCode: string | null;
}

interface BatchRecord {
  requestId: string;
  status:
    | "prepared"
    | "running"
    | "completed"
    | "partial"
    | "failed"
    | "uncertain"
    | "aborted"
    | "expired";
  libraryID: number;
  libraryType: string;
  collections: CollectionIdentity[];
  inputDigest: string;
  selection: number[];
  items: Map<number, BatchItem>;
  notSelectedCount: number;
  totalRecords: number;
  intraBatchComplete: boolean;
  warnings: string[];
  createdAt: number;
  approvalExpiresAt: number;
  executed: boolean;
  abortRequested: boolean;
  activeApprovalDigest: string | null;
  retryInProgress: boolean;
  retryCancelRequested: boolean;
  attempts: number;
  finishedAt: number | null;
  createdKeys: Set<string>;
}

interface UndoOperation {
  operationIdDigest: string;
  requestId: string;
  sourceIndex: number;
  itemID: number;
  itemKey: string;
  libraryID: number;
  libraryType: string;
  itemTypeID: number;
  itemType: string;
  payloadDigest: string;
  collections: CollectionIdentity[];
  collectionKeys: string[];
  snapshot: Json;
  snapshotDigest: string;
  createdAt: number;
  expiresAt: number;
  undoState: "available" | "executing" | "undone" | "unverified";
}

interface UndoRecord {
  tokenDigest: string;
  operationDigest: string;
  stage: "issued" | "executing" | "used";
  createdAt: number;
  expiresAt: number;
  snapshotDigest: string;
}

const SUMMARY_KEYS = ["verified", "skipped", "conflict", "failed", "uncertain", "unprocessed"] as const;

function uniqueCodes(list: string[]): string[] {
  const out: string[] = [];
  for (const code of list) {
    if (typeof code === "string" && code.length > 0 && !out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

function compactDedupe(dedupe: Json | undefined): Json | null {
  if (!dedupe || typeof dedupe !== "object") return null;
  return {
    status: dedupe.status ?? "unknown",
    complete: dedupe.complete === true,
    risk: cloneJson(dedupe.risk || { level: "unknown", reasons: [] }),
    candidateTotal: dedupe.candidateTotal ?? null,
    scannedCount: dedupe.scannedCount ?? null,
    unreadableCount: dedupe.unreadableCount ?? null,
    malformedCandidateDoiCount: dedupe.malformedCandidateDoiCount ?? null,
    incompleteReasons: Array.isArray(dedupe.incompleteReasons)
      ? [...dedupe.incompleteReasons]
      : [],
    exactActiveCount: dedupe.exact?.active?.totalCount ?? 0,
    exactTrashedCount: dedupe.exact?.trashed?.totalCount ?? 0,
    weakActiveCount: dedupe.weak?.active?.totalCount ?? 0,
    weakTrashedCount: dedupe.weak?.trashed?.totalCount ?? 0,
  };
}

function buildEnvelopeForRevalidation(
  preview: Json,
  libraryID: number,
): Json {
  const record = preview.record || {};
  const creators = Array.isArray(record.creators)
    ? record.creators.map((creator: Json) =>
        creator && creator.kind === "organization"
          ? { creatorType: String(creator.creatorType || ""), name: String(creator.name || "") }
          : {
              creatorType: String(creator?.creatorType || ""),
              firstName: String(creator?.firstName || ""),
              lastName: String(creator?.lastName || ""),
            },
      )
    : [];
  return {
    libraryID,
    itemType: String(record.itemType || ""),
    fields: cloneJson(record.fields || {}),
    creators,
    tags: Array.isArray(record.tags) ? [...record.tags] : [],
    collectionKeys: Array.isArray(record.collectionKeys)
      ? [...record.collectionKeys]
      : [],
  };
}

export class BibliographyBatchService {
  private readonly approvals = new Map<string, BatchApproval>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly operations = new Map<string, UndoOperation>();
  private readonly undoApprovals = new Map<string, UndoRecord>();
  private readonly unresolvedUncertain = new Map<string, Json>();
  private readonly coordinator: CreationCoordinator;
  private readonly now: () => number;
  private readonly tokenGenerator: () => string;
  private readonly approvalTtlMs: number;
  private readonly undoTtlMs: number;
  private readonly undoTokenTtlMs: number;

  constructor(options: BibliographyBatchServiceOptions = {}) {
    this.coordinator = options.coordinator || new CreationCoordinator();
    this.now = options.now || (() => Date.now());
    this.tokenGenerator = options.token || defaultToken;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.undoTtlMs = options.undoTtlMs ?? DEFAULT_UNDO_TTL_MS;
    this.undoTokenTtlMs = options.undoTokenTtlMs ?? DEFAULT_UNDO_TOKEN_TTL_MS;
  }

  private nextToken(): string {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      let token: unknown;
      try {
        token = this.tokenGenerator();
      } catch {
        throw fail(
          "token_generation_unavailable",
          "A secure token could not be generated",
        );
      }
      if (
        typeof token !== "string" ||
        token.length === 0 ||
        token.length > 256 ||
        /[\u0000-\u001f\u007f\s]/.test(token)
      ) {
        throw fail(
          "token_generation_unavailable",
          "A secure token could not be generated",
        );
      }
      const digest = digestString(token);
      if (
        !this.approvals.has(digest) &&
        !this.operations.has(digest) &&
        !this.undoApprovals.has(digest)
      ) {
        return token;
      }
    }
    throw fail(
      "token_generation_unavailable",
      "A unique token could not be generated",
    );
  }

  private computeInputDigest(raw: Json): string {
    return digestString(
      JSON.stringify({
        libraryID: raw.libraryID ?? null,
        format: raw.format ?? null,
        encoding: raw.encoding ?? null,
        collectionKeys: raw.collectionKeys ?? [],
        text: typeof raw.text === "string" ? raw.text : null,
        bytes: Array.isArray(raw.bytes) ? raw.bytes : null,
      }),
    );
  }

  private batchDigest(params: {
    requestId: string;
    inputDigest: string;
    libraryID: number;
    selection: number[];
    collections: CollectionIdentity[];
    items: Array<Json>;
    warnings: string[];
    intraBatchComplete: boolean;
  }): string {
    const collections = [...params.collections]
      .map((c) => [c.key, c.id, c.libraryID])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return digestString(
      JSON.stringify({
        requestId: params.requestId,
        inputDigest: params.inputDigest,
        libraryID: params.libraryID,
        selection: params.selection,
        collections,
        warnings: params.warnings,
        intraBatchComplete: params.intraBatchComplete,
        items: params.items,
      }),
    );
  }

  private summarize(batch: BatchRecord): Json {
    const counts: Record<string, number> = {
      verified: 0,
      skipped: 0,
      conflict: 0,
      failed: 0,
      uncertain: 0,
      unprocessed: 0,
    };
    for (const item of batch.items.values()) {
      counts[item.status] = (counts[item.status] || 0) + 1;
    }
    const selectedTotal = batch.selection.length;
    const totalClassified =
      counts.verified +
      counts.skipped +
      counts.conflict +
      counts.failed +
      counts.uncertain +
      counts.unprocessed;
    return {
      totalRecords: batch.totalRecords,
      selectedTotal,
      eligibleSelectedCount: [...batch.items.values()].filter(
        (i) => i.prepareOutcome === "eligible",
      ).length,
      skippedSelectedCount: counts.skipped,
      notSelectedCount: batch.notSelectedCount,
      verifiedCount: counts.verified,
      skippedCount: counts.skipped,
      conflictCount: counts.conflict,
      failedCount: counts.failed,
      uncertainCount: counts.uncertain,
      unprocessedCount: counts.unprocessed,
      countsConserved:
        totalClassified === selectedTotal &&
        selectedTotal + batch.notSelectedCount === batch.totalRecords,
    };
  }

  private retryableIndexes(batch: BatchRecord): number[] {
    const out: number[] = [];
    for (const item of batch.items.values()) {
      if (
        item.status === "failed" &&
        item.committed === false &&
        item.retryable === true
      ) {
        out.push(item.sourceIndex);
      }
    }
    out.sort((a, b) => a - b);
    return out;
  }

  private itemView(item: BatchItem, operationId?: string): Json {
    const view: Json = {
      sourceIndex: item.sourceIndex,
      status: item.status,
      reasonCodes: [...item.reasonCodes],
      committed: item.committed,
      retryable: item.retryable,
      rollbackVerified: item.rollbackVerified === true,
      failureCategory: item.failureCategory,
      itemKey: item.itemKey,
      itemID: item.itemID,
      libraryID: item.normalized ? item.normalized.libraryID : null,
      itemType: item.itemType,
      itemTypeID: item.itemTypeID,
      payloadDigest: item.payloadDigest,
      attemptCount: item.attemptCount,
      independentReadBack: item.status === "verified",
      readBackVerified: item.readBackVerified === true,
      undo: {
        available:
          item.status === "verified" && item.undoState === "available",
        undoState: item.undoState,
        expiresAt:
          item.undoExpiresAt !== null
            ? new Date(item.undoExpiresAt).toISOString()
            : null,
      },
    };
    if (typeof operationId === "string") view.operationId = operationId;
    return view;
  }

  private batchView(batch: BatchRecord): Json {
    const items = [...batch.items.values()]
      .sort((a, b) => a.sourceIndex - b.sourceIndex)
      .map((item) => this.itemView(item));
    return {
      requestId: batch.requestId,
      status: batch.status,
      libraryID: batch.libraryID,
      libraryType: batch.libraryType,
      collections: batch.collections.map((c) => ({ ...c })),
      inputDigest: batch.inputDigest,
      selection: [...batch.selection],
      createdAt: new Date(batch.createdAt).toISOString(),
      approvalExpiresAt: new Date(batch.approvalExpiresAt).toISOString(),
      executed: batch.executed,
      abortRequested: batch.abortRequested,
      intraBatchComplete: batch.intraBatchComplete,
      warnings: [...batch.warnings],
      summary: this.summarize(batch),
      retryableSourceIndexes: this.retryableIndexes(batch),
      countsConserved: this.summarize(batch).countsConserved,
      items,
    };
  }

  private determineFinalStatus(batch: BatchRecord): BatchRecord["status"] {
    const s = this.summarize(batch);
    if (
      batch.abortRequested &&
      s.unprocessedCount > 0
    ) {
      return "aborted";
    }
    if (
      s.failedCount === 0 &&
      s.conflictCount === 0 &&
      s.uncertainCount === 0 &&
      s.unprocessedCount === 0
    ) {
      return s.verifiedCount > 0 || s.skippedCount > 0 ? "completed" : "failed";
    }
    if (
      s.uncertainCount > 0 &&
      s.verifiedCount === 0 &&
      s.conflictCount === 0 &&
      s.failedCount === 0 &&
      s.unprocessedCount === 0
    ) {
      return "uncertain";
    }
    if (s.verifiedCount > 0) return "partial";
    return "failed";
  }

  private preparationBlocked(
    core: Json,
    collectionKeys: string[],
    blockerCodes: string[],
    view: Json,
    errorCode: string,
    errorMessage: string,
  ): Json {
    return {
      success: false,
      version: BIBLIOGRAPHY_BATCH_VERSION,
      mode: "protected_bibliography_import",
      action: "bibliography_import_prepare",
      status: "blocked",
      executed: false,
      created: false,
      readOnly: false,
      approvalIssued: false,
      approvalToken: null,
      requestId: view.requestId ?? null,
      blockerCodes: uniqueCodes(blockerCodes),
      approvalBlockers: uniqueCodes(blockerCodes).map((code) => ({ code })),
      error: { code: errorCode, message: errorMessage },
      ...view,
      blockers: uniqueCodes(blockerCodes).map((code) => ({ code })),
    };
  }

  async prepare(input: Json, selection: number[]): Promise<Json> {
    const inputDigest = this.computeInputDigest(input);
    let core: Json;
    try {
      core = await parseBibliographyImportFull(input);
    } catch (error) {
      const code = isBibliographyPreviewError(error)
        ? error.code
        : "preview_failed";
      return {
        success: false,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_prepare",
        status: "rejected",
        executed: false,
        created: false,
        readOnly: false,
        approvalIssued: false,
        approvalToken: null,
        error: {
          code,
          message:
            "Protected bibliography import preparation was rejected (" + code + ")",
        },
      };
    }

    const records: Json[] = core.records;
    const totalRecords = records.length;
    const selectionSet = new Set(selection);

    if (selection.some((idx) => idx < 1 || idx > totalRecords)) {
      return {
        success: false,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_prepare",
        status: "rejected",
        executed: false,
        created: false,
        readOnly: false,
        approvalIssued: false,
        approvalToken: null,
        error: {
          code: "selection_out_of_range",
          message:
            "selection contains a sourceIndex outside the parsed batch range",
        },
        selection: [...selection],
        totalRecords,
      };
    }

    let libraryID: number | null = null;
    for (const record of records) {
      const candidate =
        record && record.preview && record.preview.target
          ? positiveInteger(record.preview.target.libraryID)
          : null;
      if (candidate !== null) {
        libraryID = candidate;
        break;
      }
    }
    if (libraryID === null) {
      const fallback = positiveInteger((Zotero as any)?.Libraries?.userLibraryID);
      if (fallback === null) {
        return {
          success: false,
          version: BIBLIOGRAPHY_BATCH_VERSION,
          mode: "protected_bibliography_import",
          action: "bibliography_import_prepare",
          status: "blocked",
          executed: false,
          created: false,
          readOnly: false,
          approvalIssued: false,
          approvalToken: null,
          blockerCodes: ["library_unverifiable"],
          approvalBlockers: [{ code: "library_unverifiable" }],
          error: {
            code: "library_unverifiable",
            message: "Target library could not be verified",
          },
        };
      }
      libraryID = fallback;
    }

    // Full-batch intra-batch duplicate selection ambiguity check.
    const selectionAmbiguityCodes: string[] = [];
    for (const idx of selection) {
      const record = records[idx - 1];
      const candidates = Array.isArray(record?.intraBatch?.candidates)
        ? record.intraBatch.candidates
        : [];
      for (const cand of candidates) {
        if (
          cand &&
          cand.classification === "exact_doi_match" &&
          selectionSet.has(cand.sourceIndex)
        ) {
          if (!selectionAmbiguityCodes.includes("intra_batch_duplicate_selection_ambiguous")) {
            selectionAmbiguityCodes.push("intra_batch_duplicate_selection_ambiguous");
          }
        }
      }
    }

    let env: ReturnType<typeof inspectLibrarySync> | null = null;
    let collections: CollectionIdentity[] | null = null;
    let environmentErrorCode: string | null = null;
    try {
      env = inspectLibrarySync(libraryID);
      collections = await resolveCollectionsFresh(
        libraryID,
        core.request.collectionKeys || [],
      );
      const after = inspectLibrarySync(libraryID);
      if (after.libraryType !== env.libraryType) {
        throw fail(
          "library_identity_mismatch",
          "Target library identity changed during preparation",
        );
      }
      env = after;
      if (!safeWriteEnabled()) {
        throw fail("write_gate_disabled", "Manager write operations are disabled");
      }
    } catch (error) {
      environmentErrorCode = isManualCreateError(error)
        ? error.code
        : "environment_unverifiable";
    }

    const selectionAmbiguous = selectionAmbiguityCodes.length > 0;
    const warnings: string[] = [];
    if (!core.intra.allComplete) warnings.push("intra_batch_dedupe_incomplete");
    if (selectionAmbiguous) warnings.push("intra_batch_duplicate_selection_ambiguous");

    const planRecords: Json[] = [];
    const batchItems: BatchItem[] = [];
    const confirmations: Json[] = [];
    let eligibleSelectedCount = 0;
    let skippedSelectedCount = 0;
    let notSelectedCount = 0;

    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      const sourceIndex = i + 1;
      const selected = selectionSet.has(sourceIndex);
      const preview: Json | null = record.preview || null;
      const evidence = preview ? getDedupeEvidence(preview.dedupe) : null;
      const assessment = preview
        ? assessApproval(preview, evidence)
        : null;
      const reasonList: string[] = [];

      if (!selected) {
        notSelectedCount += 1;
      }

      if (record.status === "parse_error") {
        reasonList.push("parse_error");
      } else if (record.status === "needs_review") {
        reasonList.push("needs_review");
      } else if (!preview || preview.status !== "preview_ready") {
        reasonList.push("record_not_ready");
        const blockerCodes = [
          ...(Array.isArray(record.blockerCodes) ? record.blockerCodes : []),
          ...(preview && Array.isArray(preview.blockerCodes)
            ? preview.blockerCodes
            : []),
        ];
        for (const code of blockerCodes) reasonList.push(String(code));
        if (reasonList.length === 1) reasonList.push("record_blocked");
      }

      if (preview) {
        if (preview.record?.valid !== true) reasonList.push("record_invalid");
        if (preview.target?.valid !== true) reasonList.push("target_invalid");
        const missing = Array.isArray(preview.missing?.required)
          ? preview.missing.required
          : [];
        if (missing.length > 0) {
          reasonList.push("missing_required_fields");
          if (missing.some((name: unknown) => String(name).toLowerCase() === "title" || String(name).toLowerCase() === "casename")) {
            reasonList.push("missing_title");
          }
        }
        if (Array.isArray(record.unmapped) && record.unmapped.length > 0) {
          reasonList.push("unmapped_source_data");
        }
        if (Array.isArray(record.sourceConflicts) && record.sourceConflicts.length > 0) {
          reasonList.push("source_conflict");
        }
        if (assessment) {
          for (const code of assessment.blockerCodes) reasonList.push(code);
        }
        const intraCandidates = Array.isArray(record.intraBatch?.candidates)
          ? record.intraBatch.candidates
          : [];
        const weakCandidates = intraCandidates.filter(
          (c: Json) => c && c.classification !== "exact_doi_match",
        );
        if (weakCandidates.length > 0) {
          reasonList.push("intra_batch_weak_candidate");
          if (weakCandidates.some((c: Json) => c.classification === "conference_journal_version")) {
            reasonList.push("intra_batch_conference_journal_version");
          }
          if (weakCandidates.some((c: Json) => c.classification === "same_title_different_work")) {
            reasonList.push("intra_batch_same_title_conflict");
          }
          if (
            weakCandidates.some(
              (c: Json) =>
                Array.isArray(c.conflicts) &&
                c.conflicts.some((x: unknown) => /doi|identifier/i.test(String(x))),
            )
          ) {
            reasonList.push("intra_batch_identifier_conflict");
          }
        }
        const exactCandidates = intraCandidates.filter(
          (c: Json) => c && c.classification === "exact_doi_match",
        );
        if (
          exactCandidates.some((c: Json) => selectionSet.has(c.sourceIndex))
        ) {
          reasonList.push("intra_batch_duplicate_selection_ambiguous");
        }
        if (record.intraBatch?.complete === false) {
          // Disclosed and bound as a confirmation; bad records remain isolated
          // and cannot themselves become executable.
          reasonList.push("intra_batch_dedupe_incomplete_disclosure");
        }
        if (assessment && assessment.blockerCodes.length === 0) {
          // Only meaningful for records otherwise potentially ready.
        }
        let normalizedPayload: NormalizedPayload | null = null;
        let payloadDigest: string | null = null;
        try {
          normalizedPayload = buildNormalizedPayload(
            preview,
            collections || [],
          );
          payloadDigest = computePayloadDigest(preview.record);
        } catch {
          normalizedPayload = null;
          payloadDigest = null;
        }
        if (selected && payloadDigest) {
          const key = this.coordinator.payloadKey(libraryID, payloadDigest);
          if (this.coordinator.getCreatedPayload(key)) {
            reasonList.push("duplicate_existing_creation");
          }
          if (this.unresolvedUncertain.has(key)) {
            reasonList.push("unresolved_uncertain_creation");
          }
        }
        if (environmentErrorCode) reasonList.push(environmentErrorCode);
        if (selectionAmbiguous) {
          reasonList.push("intra_batch_duplicate_selection_ambiguous");
        }
      } else if (environmentErrorCode) {
        reasonList.push(environmentErrorCode);
      }

      // Strip informational disclosure code from blocking reasons.
      const blockingReasons = uniqueCodes(
        reasonList.filter(
          (code) => code !== "intra_batch_dedupe_incomplete_disclosure",
        ),
      );
      const disclosures: string[] = [];
      if (selected && preview && record.intraBatch?.complete === false) {
        disclosures.push("intra_batch_dedupe_incomplete");
      }
      if (
        selected &&
        preview &&
        Array.isArray(record.intraBatch?.candidates) &&
        record.intraBatch.candidates.some(
          (c: Json) => c && c.classification === "exact_doi_match",
        ) &&
        !blockingReasons.includes("intra_batch_duplicate_selection_ambiguous")
      ) {
        disclosures.push("intra_batch_exact_duplicate_representative");
      }
      if (
        selected &&
        preview &&
        Array.isArray(record.parserDifferences) &&
        record.parserDifferences.length > 0
      ) {
        disclosures.push("parser_differences_present");
      }
      if (
        selected &&
        preview &&
        Array.isArray(record.warnings) &&
        record.warnings.length > 0
      ) {
        disclosures.push("record_warnings_present");
      }

      let outcome: string;
      let executable = false;
      if (!selected) {
        outcome = "not_selected";
      } else if (blockingReasons.length === 0) {
        outcome = "eligible";
        executable = true;
        eligibleSelectedCount += 1;
      } else {
        outcome = "skipped";
        skippedSelectedCount += 1;
      }

      if (selected && executable && disclosures.length > 0) {
        confirmations.push({
          sourceIndex,
          codes: uniqueCodes(disclosures),
        });
      }

      if (selected) {
        const normalized = preview?.record
          ? {
              itemType: preview.record.itemType,
              itemTypeID: preview.record.itemTypeID,
              fields: cloneJson(preview.record.fields || {}),
              creators: cloneJson(preview.record.creators || []),
              tags: Array.isArray(preview.record.tags)
                ? [...preview.record.tags]
                : [],
              collectionKeys: Array.isArray(preview.record.collectionKeys)
                ? [...preview.record.collectionKeys]
                : [],
            }
          : null;
        const payloadDigest = preview?.record
          ? computePayloadDigest(preview.record)
          : null;
        const dedupeBindingDigest = evidence
          ? computeDedupeBindingDigest(evidence)
          : null;
        let envelope: Json | null = null;
        let normalizedPayload: NormalizedPayload | null = null;
        if (preview?.record && collections && env) {
          try {
            normalizedPayload = buildNormalizedPayload(preview, collections);
            envelope = buildEnvelopeForRevalidation(preview, libraryID);
          } catch {
            normalizedPayload = null;
            envelope = null;
          }
        }
        const planRecord: Json = {
          sourceIndex,
          status: record.status,
          selected: true,
          outcome,
          executable,
          reasons: blockingReasons.map((code) => ({ code })),
          reasonCodes: blockingReasons,
          disclosures: uniqueCodes(disclosures),
          itemType: preview?.record?.itemType ?? null,
          normalized,
          normalizedDigest: payloadDigest,
          payloadDigest,
          fieldCount: normalized ? Object.keys(normalized.fields).length : 0,
          creatorsCount: normalized ? normalized.creators.length : 0,
          tagsCount: normalized ? normalized.tags.length : 0,
          libraryDedupe: selected
            ? cloneJson(preview?.dedupe || null)
            : compactDedupe(preview?.dedupe),
          intraBatch: cloneJson(record.intraBatch || null),
          warnings: Array.isArray(record.warnings)
            ? [...record.warnings]
            : [],
          blockerCodes: Array.isArray(record.blockerCodes)
            ? [...record.blockerCodes]
            : [],
          differences: {
            sourceConflicts: Array.isArray(record.sourceConflicts)
              ? cloneJson(record.sourceConflicts)
              : [],
            parserDifferences: Array.isArray(record.parserDifferences)
              ? cloneJson(record.parserDifferences)
              : [],
            unmappedCount: Array.isArray(record.unmapped)
              ? record.unmapped.length
              : 0,
            unmapped: selected && Array.isArray(record.unmapped)
              ? cloneJson(record.unmapped)
              : [],
          },
          format: record.format,
          location: record.location,
        };
        planRecords.push(planRecord);

        const batchItem: BatchItem = {
          sourceIndex,
          selected: true,
          prepareOutcome: outcome === "eligible" ? "eligible" : "skipped",
          prepareReasons: [...blockingReasons],
          executable,
          envelope,
          normalized: normalizedPayload,
          payloadDigest,
          dedupeBindingDigest,
          itemType: preview?.record?.itemType ?? null,
          itemTypeID:
            preview?.record?.itemTypeID !== undefined
              ? positiveInteger(preview.record.itemTypeID)
              : null,
          warnings: Array.isArray(record.warnings)
            ? [...record.warnings]
            : [],
          status: outcome === "eligible" ? "unprocessed" : "skipped",
          reasonCodes:
            outcome === "eligible" ? [] : [...blockingReasons],
          committed: false,
          retryable: false,
          rollbackVerified: outcome === "eligible",
          itemKey: null,
          itemID: null,
          readBackVerified: false,
          failureCategory: outcome === "eligible" ? null : "eligibility",
          attemptCount: 0,
          operationIdDigest: null,
          undoState: "none",
          undoExpiresAt: null,
          lastAttemptAt: null,
        };
        batchItems.push(batchItem);
      } else {
        planRecords.push({
          sourceIndex,
          status: record.status,
          selected: false,
          outcome: "not_selected",
          executable: false,
          reasons: [{ code: "not_in_selection" }],
          reasonCodes: ["not_in_selection"],
          disclosures: [],
          itemType: preview?.record?.itemType ?? null,
          normalized: null,
          normalizedDigest: null,
          payloadDigest: null,
          fieldCount: 0,
          creatorsCount: 0,
          tagsCount: 0,
          libraryDedupe: compactDedupe(preview?.dedupe),
          intraBatch: cloneJson(record.intraBatch || null),
          warnings: Array.isArray(record.warnings)
            ? [...record.warnings]
            : [],
          blockerCodes: Array.isArray(record.blockerCodes)
            ? [...record.blockerCodes]
            : [],
          differences: {
            sourceConflicts: Array.isArray(record.sourceConflicts)
              ? cloneJson(record.sourceConflicts)
              : [],
            parserDifferences: Array.isArray(record.parserDifferences)
              ? cloneJson(record.parserDifferences)
              : [],
            unmappedCount: Array.isArray(record.unmapped)
              ? record.unmapped.length
              : 0,
            unmapped: [],
          },
          format: record.format,
          location: record.location,
        });
      }
    }

    const blockerCodes: string[] = [];
    if (environmentErrorCode) blockerCodes.push(environmentErrorCode);
    for (const code of selectionAmbiguityCodes) blockerCodes.push(code);
    if (eligibleSelectedCount === 0) blockerCodes.push("no_eligible_selection");

    const statusCounts = {
      readyCount: 0,
      incompleteCount: 0,
      blockedCount: 0,
      parseErrorCount: 0,
      needsReviewCount: 0,
    };
    for (const record of records) {
      if (record.status === "preview_ready") statusCounts.readyCount += 1;
      else if (record.status === "preview_incomplete") statusCounts.incompleteCount += 1;
      else if (record.status === "blocked") statusCounts.blockedCount += 1;
      else if (record.status === "parse_error") statusCounts.parseErrorCount += 1;
      else if (record.status === "needs_review") statusCounts.needsReviewCount += 1;
    }
    const collectionsView: Json[] = (collections || []).map((c) => ({
      key: c.key,
      id: c.id,
      libraryID: c.libraryID,
      valid: true,
    }));
    if (collectionsView.length === 0 && Array.isArray(core.request.collectionKeys)) {
      for (const key of core.request.collectionKeys) {
        if (!collectionsView.some((c: Json) => c.key === key)) {
          collectionsView.push({ key, id: null, libraryID: libraryID, valid: false });
        }
      }
    }
    const viewBase: Json = {
      input: {
        format: core.format,
        formatRequested: core.formatRequested,
        encoding: core.decoded.encoding,
        encodingRequested: core.decoded.encodingRequested,
        bom: core.decoded.bom,
        byteLength: core.decoded.byteLength,
        charLength: core.decoded.charLength,
        inputDigest,
      },
      selection: [...selection],
      target: {
        libraryID,
        libraryType: env ? env.libraryType : null,
        deleted: false,
        hasTrash: env ? env.hasTrash : null,
        editableVerified: env ? env.editable : null,
        writeGate: { enabled: safeWriteEnabled() },
      },
      collections: collectionsView,
      records: planRecords,
      requiresConfirmation: confirmations,
      warnings,
      summary: {
        totalRecords,
        processedRecordCount: totalRecords,
        selectedTotal: selection.length,
        eligibleSelectedCount,
        skippedSelectedCount,
        notSelectedCount,
        readyCount: statusCounts.readyCount,
        incompleteCount: statusCounts.incompleteCount,
        blockedCount: statusCounts.blockedCount,
        parseErrorCount: statusCounts.parseErrorCount,
        needsReviewCount: statusCounts.needsReviewCount,
        intraBatchComplete: core.intra.allComplete,
        intraBatchExactPairCount: core.intra.exactPairs,
        intraBatchWeakPairCount: core.intra.weakPairs,
        intraBatchConflictPairCount: core.intra.conflictPairs,
        intraBatchCandidateRecordCount: core.intra.candidateRecordCount,
        libraryScanCount: core.stats?.scanCount ?? 0,
        searchCount: core.stats?.searchCount ?? 0,
        itemLoadCalls: core.stats?.itemLoadCalls ?? 0,
        candidateScannedCount: core.stats?.candidateScannedCount ?? 0,
        candidateLoadedCount: core.stats?.candidateLoadedCount ?? 0,
        batchLimit: MAX_BATCH_SELECTED,
        batchLimitSeparateFromPagination: true,
        countsConserved:
          selection.length + notSelectedCount === totalRecords &&
          eligibleSelectedCount + skippedSelectedCount === selection.length,
      },
      reversible: {
        method: "native_trash",
        recoverable: true,
        permanent: false,
        perItemUndo: true,
        collectionRetained: true,
        undoWindowMs: this.undoTtlMs,
        undoTokenTtlMs: this.undoTokenTtlMs,
      },
      blockers: [],
      blockerCodes: uniqueCodes(blockerCodes),
      approvalBlockers: uniqueCodes(blockerCodes).map((code) => ({ code })),
    };

    if (blockerCodes.length > 0) {
      return this.preparationBlocked(
        core,
        core.request.collectionKeys || [],
        blockerCodes,
        viewBase,
        uniqueCodes(blockerCodes)[0] || "preparation_blocked",
        "Protected bibliography import preparation is blocked; no approval was issued",
      );
    }

    if (!env || !collections) {
      return this.preparationBlocked(
        core,
        core.request.collectionKeys || [],
        ["environment_unverifiable"],
        viewBase,
        "environment_unverifiable",
        "Protected bibliography import preparation is blocked; no approval was issued",
      );
    }

    const requestId = this.nextToken();
    const approvalToken = this.nextToken();
    const approvalDigest = digestString(approvalToken);
    const createdAt = this.now();
    const expiresAt = createdAt + this.approvalTtlMs;

    const batchItemsMap = new Map<number, BatchItem>();
    for (const item of batchItems) batchItemsMap.set(item.sourceIndex, item);
    const itemsSnapshot = batchItems
      .slice()
      .sort((a, b) => a.sourceIndex - b.sourceIndex)
      .map((item) => ({
        sourceIndex: item.sourceIndex,
        outcome: item.prepareOutcome,
        reasons: [...item.prepareReasons],
        payloadDigest: item.payloadDigest,
        dedupeBindingDigest: item.dedupeBindingDigest,
        itemType: item.itemType,
        warnings: [...item.warnings],
      }));
    const batchDigest = this.batchDigest({
      requestId,
      inputDigest,
      libraryID,
      selection,
      collections,
      items: itemsSnapshot,
      warnings,
      intraBatchComplete: core.intra.allComplete,
    });
    const approvedSourceIndexes = batchItems
      .filter((item) => item.executable)
      .map((item) => item.sourceIndex)
      .sort((a, b) => a - b);
    const approval: BatchApproval = {
      tokenDigest: approvalDigest,
      stage: "issued",
      requestId,
      kind: "initial",
      approvedSourceIndexes,
      batchDigest,
      inputDigest,
      createdAt,
      expiresAt,
      consumedAt: null,
      rejectionCode: null,
    };
    this.approvals.set(approvalDigest, approval);
    const batch: BatchRecord = {
      requestId,
      status: "prepared",
      libraryID,
      libraryType: env.libraryType,
      collections: collections.map((c) => ({ ...c })),
      inputDigest,
      selection: [...selection],
      items: batchItemsMap,
      notSelectedCount,
      totalRecords,
      intraBatchComplete: core.intra.allComplete,
      warnings,
      createdAt,
      approvalExpiresAt: expiresAt,
      executed: false,
      abortRequested: false,
      activeApprovalDigest: approvalDigest,
      retryInProgress: false,
      retryCancelRequested: false,
      attempts: 0,
      finishedAt: null,
      createdKeys: new Set<string>(),
    };
    this.batches.set(requestId, batch);

    return {
      success: true,
      version: BIBLIOGRAPHY_BATCH_VERSION,
      mode: "protected_bibliography_import",
      action: "bibliography_import_prepare",
      status: "prepared",
      executed: false,
      created: false,
      readOnly: false,
      approvalIssued: true,
      approvalConsumed: false,
      approvalToken,
      requestId,
      inputDigest,
      batchDigest,
      issuedAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      ...viewBase,
    };
  }

  private rejection(
    action: string,
    code: string,
    message: string,
    status = "rejected",
    extra: Json = {},
  ): Json {
    return {
      success: false,
      version: BIBLIOGRAPHY_BATCH_VERSION,
      mode: "protected_bibliography_import",
      action,
      status,
      executed: false,
      created: false,
      approvalConsumed: false,
      error: { code, message },
      ...extra,
    };
  }

  private approvalRejectionReason(approval: BatchApproval): string {
    if (approval.stage === "expired") return "approval_expired";
    if (approval.stage === "aborted") return "approval_aborted";
    if (approval.stage === "consumed") return "approval_already_used";
    if (approval.stage === "executing") return "approval_in_use";
    return "approval_conflict";
  }

  private alreadyUsedResult(approval: BatchApproval, code: string): Json {
    const status =
      code === "approval_expired"
        ? "expired"
        : code === "approval_aborted"
          ? "cancelled"
          : "rejected";
    const extra: Json = {
      requestId: approval.requestId,
      approvalConsumed: approval.stage === "consumed" || approval.stage === "executing",
    };
    if (code === "approval_already_used" || code === "approval_expired") {
      extra.replay = true;
    }
    const batch = this.batches.get(approval.requestId);
    if (batch) extra.batch = this.batchView(batch);
    return this.rejection(
      "bibliography_import_execute",
      code,
      code === "approval_expired"
        ? "The bibliography import approval has expired"
        : code === "approval_aborted"
          ? "The bibliography import approval was aborted"
          : code === "approval_in_use"
            ? "The bibliography import approval is already executing"
            : "The bibliography import approval was already used",
      status,
      extra,
    );
  }

  async execute(args: { approvalToken: string }): Promise<Json> {
    const token = String(args.approvalToken);
    const digest = digestString(token);
    const approval = this.approvals.get(digest);
    if (!approval) {
      return this.rejection(
        "bibliography_import_execute",
        "unknown_approval",
        "Unknown bibliography import approval",
      );
    }
    if (approval.stage === "consumed" || approval.stage === "executing") {
      return this.alreadyUsedResult(
        approval,
        approval.stage === "executing" ? "approval_in_use" : "approval_already_used",
      );
    }
    if (approval.stage === "expired") {
      return this.alreadyUsedResult(approval, "approval_expired");
    }
    if (approval.stage === "aborted") {
      return this.alreadyUsedResult(approval, "approval_aborted");
    }
    const batch = this.batches.get(approval.requestId);
    if (!batch) {
      return this.rejection(
        "bibliography_import_execute",
        "unknown_request",
        "The bibliography import request is not available in this session",
      );
    }
    if (this.now() > approval.expiresAt) {
      approval.stage = "expired";
      approval.rejectionCode = "approval_expired";
      if (batch.activeApprovalDigest === digest) {
        batch.activeApprovalDigest = null;
        if (batch.status === "prepared") batch.status = "expired";
      }
      batch.finishedAt = this.now();
      return this.alreadyUsedResult(approval, "approval_expired");
    }
    if (batch.abortRequested) {
      approval.stage = "aborted";
      batch.status = "aborted";
      return this.alreadyUsedResult(approval, "approval_aborted");
    }
    if (batch.activeApprovalDigest !== digest) {
      return this.rejection(
        "bibliography_import_execute",
        "approval_conflict",
        "The bibliography import approval is no longer active",
      );
    }

    // Synchronously claim the approval before any await so concurrent execute
    // calls for the same token cannot both start.
    approval.stage = "executing";
    batch.activeApprovalDigest = null;
    batch.status = "running";
    batch.executed = true;
    batch.attempts += 1;
    approval.consumedAt = this.now();
    const newOperationIds = new Map<number, string>();
    const attemptedIndexes = approval.approvedSourceIndexes.slice();
    const schema = nativeMetadataSchema();

    for (const sourceIndex of attemptedIndexes) {
      const item = batch.items.get(sourceIndex);
      if (!item) continue;
      if (batch.abortRequested) {
        if (item.status === "unprocessed" || item.status === "failed") {
          item.status = "unprocessed";
          item.reasonCodes = ["batch_aborted"];
          item.committed = false;
          item.retryable = false;
          item.failureCategory = "aborted";
        }
        break;
      }
      if (this.now() > approval.expiresAt) {
        item.status =
          item.status === "unprocessed" ? "unprocessed" : "failed";
        item.reasonCodes = ["approval_expired"];
        item.committed = false;
        item.retryable = false;
        item.failureCategory = "expiry";
        // Remaining approved rows stay unprocessed/expired zero-write.
        for (const otherIndex of attemptedIndexes.slice(attemptedIndexes.indexOf(sourceIndex) + 1)) {
          const other = batch.items.get(otherIndex);
          if (other && (other.status === "unprocessed" || other.status === "failed")) {
            other.status = "unprocessed";
            other.reasonCodes = ["approval_expired"];
            other.committed = false;
            other.retryable = false;
            other.failureCategory = "expiry";
          }
        }
        break;
      }
      // A retry approval applies to failed rows reset to pending now.
      if (item.status === "failed" || item.status === "unprocessed") {
        item.status = "unprocessed";
        item.reasonCodes = [];
        item.committed = false;
        item.failureCategory = null;
        item.attemptCount += 1;
        item.lastAttemptAt = this.now();
      }
      const outcome = await this.coordinator.withLock(() =>
        this.executeItemLocked(batch, approval, item, schema),
      );
      if (outcome.operationId) {
        newOperationIds.set(sourceIndex, outcome.operationId);
      }
    }

    approval.stage =
      approval.stage === "executing" ? "consumed" : approval.stage;
    if (approval.rejectionCode === null) {
      approval.rejectionCode = null;
    }
    batch.activeApprovalDigest = null;
    batch.status = this.determineFinalStatus(batch);
    batch.finishedAt = this.now();

    const summary = this.summarize(batch);
    const items = [...batch.items.values()]
      .sort((a, b) => a.sourceIndex - b.sourceIndex)
      .map((item) => this.itemView(item, newOperationIds.get(item.sourceIndex)));
    const retryable = this.retryableIndexes(batch);
    const success = batch.status === "completed" && summary.verifiedCount > 0;
    return {
      success,
      version: BIBLIOGRAPHY_BATCH_VERSION,
      mode: "protected_bibliography_import",
      action: "bibliography_import_execute",
      status: batch.status,
      executed: true,
      created: summary.verifiedCount > 0,
      readOnly: false,
      approvalConsumed: true,
      requestId: batch.requestId,
      executedAt: new Date(this.now()).toISOString(),
      target: {
        libraryID: batch.libraryID,
        libraryType: batch.libraryType,
      },
      collections: batch.collections.map((c) => ({ ...c })),
      summary,
      countsConserved: summary.countsConserved,
      items,
      notSelected: {
        count: batch.notSelectedCount,
        zeroWrite: true,
      },
      retry: {
        eligibleSourceIndexes: retryable,
        requiresReapproval: retryable.length > 0,
        uncertainSourceIndexes: items
          .filter((i) => i.status === "uncertain")
          .map((i) => i.sourceIndex),
      },
      warnings: [...batch.warnings],
    };
  }

  /**
   * A batch-created item may be excluded from duplicate candidates only while
   * its persisted identity, content, collections and state still exactly match
   * the independently verified creation snapshot. Edited, trashed, dirty or
   * unverifiable items are never exempted.
   */
  private async trustedOwnKeysForDedupe(
    batch: BatchRecord,
    schema: ReturnType<typeof nativeMetadataSchema>,
  ): Promise<{ keys: Set<string>; unverifiable: boolean }> {
    const keys = new Set<string>();
    let unverifiable = false;
    const ItemsApi = (Zotero as any)?.Items;
    for (const item of batch.items.values()) {
      if (item.status !== "verified") continue;
      if (!item.itemKey || !item.operationIdDigest) {
        unverifiable = true;
        continue;
      }
      const op = this.operations.get(item.operationIdDigest);
      if (!op) {
        unverifiable = true;
        continue;
      }
      if (
        !ItemsApi ||
        typeof ItemsApi.getByLibraryAndKeyAsync !== "function"
      ) {
        unverifiable = true;
        continue;
      }
      let current: any;
      try {
        current = await ItemsApi.getByLibraryAndKeyAsync(
          batch.libraryID,
          item.itemKey,
        );
      } catch {
        unverifiable = true;
        continue;
      }
      if (!current || typeof current !== "object") {
        unverifiable = true;
        continue;
      }
      const idRead = safeRead(current, "id");
      const keyRead = safeRead(current, "key");
      const libRead = safeRead(current, "libraryID");
      if (
        positiveInteger(idRead.ok ? idRead.value : null) !== op.itemID ||
        keyRead.value !== op.itemKey ||
        libRead.value !== batch.libraryID
      ) {
        unverifiable = true;
        continue;
      }
      const deletedRead = safeRead(current, "deleted");
      if (typeof deletedRead.value !== "boolean") {
        unverifiable = true;
        continue;
      }
      if (deletedRead.value !== false) {
        // Trashed own items are ordinary dedupe candidates, never exempted.
        continue;
      }
      if (readUnsavedState(current) !== "clean") {
        // Dirty or unknown shared cache state is not provably unchanged.
        continue;
      }
      let work: any = null;
      try {
        work = await acquireDetachedNativeItem(current, REQUIRED_READ_METHODS);
      } catch {
        work = null;
      }
      if (!work) {
        unverifiable = true;
        continue;
      }
      let inspected: Json;
      try {
        inspected = inspectPersistedItem(work, schema, { allowTrashed: true });
      } catch {
        unverifiable = true;
        continue;
      }
      if (
        inspected.state.id !== op.itemID ||
        inspected.state.key !== op.itemKey ||
        inspected.state.libraryID !== batch.libraryID
      ) {
        unverifiable = true;
        continue;
      }
      if (inspected.state.deleted !== false) continue;
      if (inspected.digest !== op.snapshotDigest) continue;
      keys.add(item.itemKey);
    }
    return { keys, unverifiable };
  }

  private sameKeySet(a: Set<string>, b: Set<string>): boolean {
    if (a.size !== b.size) return false;
    for (const key of a) if (!b.has(key)) return false;
    return true;
  }

  /**
   * Run duplicate revalidation with a stable trusted exclusion set. The
   * verified snapshot is re-read after the async scan; if an own item changed
   * concurrently the scan is repeated with the updated exclusion set (or the
   * operation safely refuses when it cannot be verified).
   */
  private async previewWithTrustedOwnKeys(
    batch: BatchRecord,
    envelope: Json,
    schema: ReturnType<typeof nativeMetadataSchema>,
  ): Promise<{
    unverifiable: boolean;
    detailed: { result: Json; dedupeEvidence: Json | null } | null;
  }> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let before: { keys: Set<string>; unverifiable: boolean };
      try {
        before = await this.trustedOwnKeysForDedupe(batch, schema);
      } catch {
        return { unverifiable: true, detailed: null };
      }
      if (before.unverifiable) return { unverifiable: true, detailed: null };
      const indexed = createIndexedDedupeProvider({ ignoreKeys: before.keys });
      let detailed: { result: Json; dedupeEvidence: Json | null };
      try {
        detailed = await previewImportDetailed(cloneJson(envelope), {
          dedupeProvider: indexed.provider,
        });
      } catch {
        return { unverifiable: false, detailed: null };
      }
      let after: { keys: Set<string>; unverifiable: boolean };
      try {
        after = await this.trustedOwnKeysForDedupe(batch, schema);
      } catch {
        return { unverifiable: true, detailed: null };
      }
      if (after.unverifiable) return { unverifiable: true, detailed: null };
      if (this.sameKeySet(before.keys, after.keys)) {
        return { unverifiable: false, detailed };
      }
    }
    return { unverifiable: true, detailed: null };
  }

  private async evaluateItemForExecute(
    batch: BatchRecord,
    approval: BatchApproval,
    item: BatchItem,
    schema: ReturnType<typeof nativeMetadataSchema>,
  ): Promise<void> {
    if (!safeWriteEnabled()) {
      throw conflictFail("write_disabled", "Manager write operations are disabled");
    }
    if (!item.envelope || !item.payloadDigest || !item.dedupeBindingDigest) {
      throw conflictFail(
        "approval_revalidation_failed",
        "The approved record is unavailable for revalidation",
      );
    }
    const previewOutcome = await this.previewWithTrustedOwnKeys(
      batch,
      item.envelope,
      schema,
    );
    if (previewOutcome.unverifiable) {
      throw conflictFail(
        "batch_item_unverifiable",
        "A previously created item could not be verified for duplicate exclusion",
      );
    }
    const detailed = previewOutcome.detailed;
    if (!detailed) {
      throw conflictFail(
        "approval_revalidation_failed",
        "The approved record could not be revalidated",
      );
    }
    if (this.now() > approval.expiresAt) {
      throw conflictFail("approval_expired", "The approval has expired");
    }
    if (batch.abortRequested) {
      throw conflictFail("batch_aborted", "The batch was aborted before this item");
    }
    const assessment = assessApproval(detailed.result, detailed.dedupeEvidence);
    if (!assessment.eligible) {
      const duplicateCodes = new Set([
        "exact_doi_active",
        "trashed_exact_doi",
        "weak_title_candidates_present",
        "trashed_weak_candidates_present",
        "malformed_candidate_doi_present",
        "dedupe_incomplete",
        "dedupe_skipped",
        "dedupe_evidence_unavailable",
        "dedupe_risk_not_clear",
      ]);
      if (assessment.blockerCodes.some((code) => duplicateCodes.has(code))) {
        throw conflictFail(
          "duplicate_candidate_detected",
          "A duplicate candidate was found when re-checking before saving",
        );
      }
      throw conflictFail(
        assessment.blockerCodes[0] || "approval_revalidation_failed",
        "The approved record is no longer valid for creation",
      );
    }
    let env: ReturnType<typeof inspectLibrarySync>;
    try {
      env = inspectLibrarySync(batch.libraryID);
    } catch (error) {
      if (isManualCreateError(error)) throw conflictFail(error.code, error.message);
      throw conflictFail("library_unverifiable", "Target library could not be verified");
    }
    if (env.libraryType !== batch.libraryType) {
      throw conflictFail("approval_conflict", "Target library identity changed");
    }
    let collections: CollectionIdentity[];
    try {
      collections = await resolveCollectionsFresh(
        batch.libraryID,
        detailed.result.record.collectionKeys || [],
      );
    } catch (error) {
      if (isManualCreateError(error)) throw conflictFail(error.code, error.message);
      throw conflictFail("collection_unverifiable", "Collections could not be verified");
    }
    let after: ReturnType<typeof inspectLibrarySync>;
    try {
      after = inspectLibrarySync(batch.libraryID);
    } catch (error) {
      if (isManualCreateError(error)) throw conflictFail(error.code, error.message);
      throw conflictFail("library_unverifiable", "Target library could not be verified");
    }
    if (after.libraryType !== env.libraryType) {
      throw conflictFail("approval_conflict", "Target library identity changed");
    }
    if (!safeWriteEnabled()) {
      throw conflictFail("write_disabled", "Manager write operations are disabled");
    }
    if (this.now() > approval.expiresAt) {
      throw conflictFail("approval_expired", "The approval has expired");
    }
    if (batch.abortRequested) {
      throw conflictFail("batch_aborted", "The batch was aborted before this item");
    }
    if (detailed.result.target.libraryID !== batch.libraryID) {
      throw conflictFail("approval_conflict", "Target library changed");
    }
    const freshPayload = computePayloadDigest(detailed.result.record);
    if (freshPayload !== item.payloadDigest) {
      throw conflictFail(
        "approval_conflict",
        "The normalized record no longer matches the approval",
      );
    }
    if (!sameCollectionList(collections, batch.collections)) {
      throw conflictFail(
        "approval_conflict",
        "Target collection identities changed after approval",
      );
    }
    const freshDedupeDigest = computeDedupeBindingDigest(detailed.dedupeEvidence);
    if (freshDedupeDigest !== item.dedupeBindingDigest) {
      throw conflictFail(
        "duplicate_candidate_detected",
        "The duplicate scan no longer matches the approval",
      );
    }
    const registryKey = this.coordinator.payloadKey(
      batch.libraryID,
      freshPayload,
    );
    if (this.coordinator.getCreatedPayload(registryKey)) {
      throw conflictFail(
        "duplicate_existing_creation",
        "This session already created an item with the same normalized content",
      );
    }
    if (this.unresolvedUncertain.has(registryKey)) {
      throw conflictFail(
        "unresolved_uncertain_creation",
        "An unresolved uncertain creation exists for the same content",
      );
    }
  }

  private enforceSyncEnvironment(
    batch: BatchRecord,
    approval: BatchApproval,
    item: BatchItem,
  ): void {
    if (approval.stage !== "executing") {
      throw conflictFail("approval_conflict", "The approval is no longer active");
    }
    if (this.now() > approval.expiresAt) {
      throw conflictFail("approval_expired", "The approval has expired");
    }
    if (batch.abortRequested) {
      throw conflictFail("batch_aborted", "The batch was aborted before this item");
    }
    if (!safeWriteEnabled()) {
      throw conflictFail("write_disabled", "Manager write operations are disabled");
    }
    let env: ReturnType<typeof inspectLibrarySync>;
    try {
      env = inspectLibrarySync(batch.libraryID);
    } catch (error) {
      if (isManualCreateError(error)) throw conflictFail(error.code, error.message);
      throw conflictFail("library_unverifiable", "Target library could not be verified");
    }
    if (env.libraryType !== batch.libraryType) {
      throw conflictFail("approval_conflict", "Target library identity changed");
    }
    try {
      assertCollectionsLiveSync(batch.collections);
    } catch (error) {
      if (isManualCreateError(error)) throw conflictFail(error.code, error.message);
      throw conflictFail("collection_unverifiable", "Collections could not be verified");
    }
    if (item.payloadDigest) {
      const registryKey = this.coordinator.payloadKey(
        batch.libraryID,
        item.payloadDigest,
      );
      if (this.coordinator.getCreatedPayload(registryKey)) {
        throw conflictFail(
          "duplicate_existing_creation",
          "This session already created an item with the same normalized content",
        );
      }
      if (this.unresolvedUncertain.has(registryKey)) {
        throw conflictFail(
          "unresolved_uncertain_creation",
          "An unresolved uncertain creation exists for the same content",
        );
      }
    }
  }

  private markItemConflict(
    item: BatchItem,
    code: string,
    committed: boolean | null = false,
  ): void {
    item.status = "conflict";
    item.reasonCodes = [code];
    item.committed = committed;
    item.retryable = false;
    item.rollbackVerified = false;
    item.failureCategory =
      code.indexOf("approval") === 0 || code.indexOf("duplicate") === 0
        ? "approval_duplicate"
        : code.indexOf("permission") === 0 ||
            code.indexOf("library") === 0 ||
            code.indexOf("write") === 0 ||
            code.indexOf("collection") === 0
          ? "environment"
          : "conflict";
    item.readBackVerified = false;
  }

  private markItemFailed(
    item: BatchItem,
    code: string,
    rollbackVerified: boolean,
  ): void {
    item.status = "failed";
    item.reasonCodes = [code];
    item.committed = false;
    item.retryable = true;
    item.rollbackVerified = rollbackVerified;
    item.failureCategory = "transaction";
    item.readBackVerified = false;
  }

  private markItemUncertain(
    batch: BatchRecord,
    item: BatchItem,
    code: string,
    itemKey: string | null,
    itemID: number | null,
  ): void {
    item.status = "uncertain";
    item.reasonCodes = [code];
    item.committed = null;
    item.retryable = false;
    item.rollbackVerified = false;
    item.failureCategory = "uncertain";
    item.itemKey = itemKey;
    item.itemID = itemID;
    item.readBackVerified = false;
    item.undoState = "unverified";
    if (item.payloadDigest) {
      const key = this.coordinator.payloadKey(batch.libraryID, item.payloadDigest);
      this.unresolvedUncertain.set(key, {
        requestId: batch.requestId,
        sourceIndex: item.sourceIndex,
      });
    }
  }

  private async executeItemLocked(
    batch: BatchRecord,
    approval: BatchApproval,
    item: BatchItem,
    schema: ReturnType<typeof nativeMetadataSchema>,
  ): Promise<{ operationId?: string }> {
    if (!item.normalized || !item.envelope) {
      this.markItemConflict(item, "approval_revalidation_failed");
      return {};
    }
    const normalized = item.normalized;
    let workItem: any = null;
    let saveAttempted = false;
    let savedCandidateKey: string | null = null;
    let savedCandidateId: number | null = null;
    let failure: any = null;
    try {
      await (Zotero as any).DB.executeTransaction(async () => {
        await this.evaluateItemForExecute(batch, approval, item, schema);
        this.enforceSyncEnvironment(batch, approval, item);
        if (item.status !== "unprocessed") {
          throw conflictFail("approval_conflict", "The item state is no longer pending");
        }
        const ItemCtor = (Zotero as any)?.Item;
        if (typeof ItemCtor !== "function") {
          throw itemFail("item_creation_unavailable", "Native item creation is unavailable");
        }
        let work: any;
        try {
          work = new ItemCtor(normalized.itemType);
        } catch {
          throw itemFail("item_creation_failed", "Native item could not be constructed");
        }
        if (!work || typeof work !== "object") {
          throw itemFail("item_creation_failed", "Native item could not be constructed");
        }
        try {
          work.libraryID = batch.libraryID;
        } catch {
          throw itemFail("item_creation_failed", "Native item library could not be set");
        }
        for (const [name, value] of normalized.fieldsList) {
          if (value === "") continue;
          try {
            work.setField(name, value);
          } catch {
            throw itemFail("field_write_failed", "A metadata field could not be applied");
          }
        }
        if (normalized.creators.length > 0) {
          const nativeCreators = normalized.creators.map((creator: Json) =>
            creator.kind === "organization"
              ? { creatorType: creator.creatorType, name: creator.name }
              : {
                  creatorType: creator.creatorType,
                  firstName: creator.firstName,
                  lastName: creator.lastName,
                },
          );
          try {
            work.setCreators(nativeCreators, { strict: true });
          } catch {
            throw itemFail("creator_write_failed", "Creators could not be applied");
          }
        }
        for (const tag of normalized.tags) {
          try {
            work.addTag(tag, 0);
          } catch {
            throw itemFail("tag_write_failed", "Tags could not be applied");
          }
        }
        if (normalized.collections.length > 0) {
          try {
            work.setCollections(
              normalized.collections.map((entry) => entry.id),
            );
          } catch {
            throw itemFail(
              "collection_write_failed",
              "Collection membership could not be applied",
            );
          }
        }
        // No awaits between the final synchronous environment check and save().
        this.enforceSyncEnvironment(batch, approval, item);
        saveAttempted = true;
        workItem = work;
        let saved: unknown;
        try {
          saved = await work.save();
        } catch {
          throw itemFail("save_failed", "The native save failed and was rolled back");
        }
        if (saved === false) {
          throw itemFail("save_not_applied", "The native save did not apply changes");
        }
        const idRead = safeRead(work, "id");
        const keyRead = safeRead(work, "key");
        const assignedId = positiveInteger(idRead.ok ? idRead.value : null);
        const assignedKey =
          keyRead.ok && typeof keyRead.value === "string" ? keyRead.value : null;
        if (assignedId === null || !assignedKey || assignedKey.length === 0) {
          throw itemFail(
            "save_identity_missing",
            "The saved item identity could not be confirmed",
          );
        }
        savedCandidateId = assignedId;
        savedCandidateKey = assignedKey;
      });
    } catch (error) {
      failure = error;
    }

    if (failure) {
      const annotatedKind =
        failure && typeof failure === "object" && (failure as any).failureKind
          ? String((failure as any).failureKind)
          : null;
      const code = isManualCreateError(failure)
        ? failure.code
        : failure && typeof failure === "object" && typeof (failure as any).code === "string"
          ? String((failure as any).code)
          : "internal_error";
      if (!saveAttempted) {
        if (annotatedKind === "failed") {
          this.markItemFailed(item, code, true);
        } else {
          this.markItemConflict(item, code, false);
        }
        return {};
      }
      // Save was attempted. Verify persistence without retrying any write.
      let persisted: any = null;
      let lookupFailed = false;
      try {
        if (savedCandidateKey) {
          const lookup = (Zotero as any)?.Items?.getByLibraryAndKeyAsync;
          if (typeof lookup === "function") {
            persisted = await lookup.call(
              Zotero.Items,
              batch.libraryID,
              savedCandidateKey,
            );
          } else if (
            savedCandidateId !== null &&
            typeof (Zotero as any)?.Items?.getAsync === "function"
          ) {
            persisted = await (Zotero as any).Items.getAsync(savedCandidateId);
          } else {
            lookupFailed = true;
          }
        }
      } catch {
        lookupFailed = true;
      }
      if (!persisted && !lookupFailed) {
        if (annotatedKind === "failed") {
          this.markItemFailed(item, code, true);
        } else {
          this.markItemConflict(item, code, false);
        }
        return {};
      }
      if (
        persisted &&
        typeof persisted === "object" &&
        savedCandidateKey &&
        savedCandidateId !== null
      ) {
        let inspected: Json | null = null;
        try {
          const work = await acquireDetachedNativeItem(
            persisted,
            REQUIRED_READ_METHODS,
          );
          if (!work) throw fail("read_back_unavailable", "read back unavailable");
          inspected = inspectPersistedItem(work, schema);
        } catch {
          inspected = null;
        }
        if (inspected) {
          const verdict = verifyCreatedState(
            { normalized: item.normalized, libraryID: batch.libraryID },
            inspected,
            schema,
          );
          if (verdict.ok) {
            return await this.completeItemVerified(
              batch,
              item,
              savedCandidateId,
              savedCandidateKey,
              inspected,
            );
          }
        }
        this.markItemUncertain(
          batch,
          item,
          "save_outcome_uncertain",
          savedCandidateKey,
          savedCandidateId,
        );
        return {};
      }
      this.markItemUncertain(
        batch,
        item,
        "save_outcome_uncertain",
        savedCandidateKey,
        savedCandidateId,
      );
      return {};
    }

    if (!workItem || savedCandidateId === null || !savedCandidateKey) {
      this.markItemUncertain(
        batch,
        item,
        "save_identity_missing",
        savedCandidateKey,
        savedCandidateId,
      );
      return {};
    }

    // Independent persisted read-back on a fresh native instance.
    let inspected: Json | null = null;
    let readBackFailure: string | null = null;
    try {
      const work = await acquireDetachedNativeItem(
        workItem,
        REQUIRED_READ_METHODS,
      );
      if (!work) {
        readBackFailure = "read_back_failed";
      } else if (
        work.id !== savedCandidateId ||
        work.key !== savedCandidateKey ||
        work.libraryID !== batch.libraryID
      ) {
        readBackFailure = "read_back_mismatch";
      } else {
        inspected = inspectPersistedItem(work, schema);
      }
    } catch {
      readBackFailure = "read_back_failed";
    }
    if (!inspected) {
      this.markItemUncertain(
        batch,
        item,
        readBackFailure || "read_back_failed",
        savedCandidateKey,
        savedCandidateId,
      );
      return {};
    }
    const verdict = verifyCreatedState(
      { normalized: item.normalized, libraryID: batch.libraryID },
      inspected,
      schema,
    );
    if (!verdict.ok) {
      this.markItemUncertain(
        batch,
        item,
        "read_back_mismatch",
        savedCandidateKey,
        savedCandidateId,
      );
      return {};
    }
    return await this.completeItemVerified(
      batch,
      item,
      savedCandidateId,
      savedCandidateKey,
      inspected,
    );
  }

  private async completeItemVerified(
    batch: BatchRecord,
    item: BatchItem,
    itemID: number,
    itemKey: string,
    inspected: Json,
  ): Promise<{ operationId?: string }> {
    const createdAt = this.now();
    const operationId = this.nextToken();
    const operationIdDigest = digestString(operationId);
    const collectionKeys = item.normalized
      ? [...item.normalized.collectionKeys]
      : [];
    const operation: UndoOperation = {
      operationIdDigest,
      requestId: batch.requestId,
      sourceIndex: item.sourceIndex,
      itemID,
      itemKey,
      libraryID: batch.libraryID,
      libraryType: batch.libraryType,
      itemTypeID: item.normalized!.itemTypeID,
      itemType: item.normalized!.itemType,
      payloadDigest: item.payloadDigest as string,
      collections: batch.collections.map((c) => ({ ...c })),
      collectionKeys,
      snapshot: cloneJson(inspected.state),
      snapshotDigest: inspected.digest,
      createdAt,
      expiresAt: createdAt + this.undoTtlMs,
      undoState: "available",
    };
    this.operations.set(operationIdDigest, operation);
    if (item.payloadDigest) {
      this.coordinator.registerCreatedPayload(
        this.coordinator.payloadKey(batch.libraryID, item.payloadDigest),
        operationId,
      );
    }
    batch.createdKeys.add(itemKey);
    item.status = "verified";
    item.reasonCodes = [];
    item.committed = true;
    item.retryable = false;
    item.rollbackVerified = false;
    item.itemKey = itemKey;
    item.itemID = itemID;
    item.readBackVerified = true;
    item.failureCategory = null;
    item.operationIdDigest = operationIdDigest;
    item.undoState = "available";
    item.undoExpiresAt = operation.expiresAt;
    return { operationId };
  }

  status(args: { requestId: string }): Json {
    const batch = this.batches.get(String(args.requestId));
    if (!batch) {
      return this.rejection(
        "bibliography_import_status",
        "unknown_request",
        "Unknown bibliography import request in this session",
      );
    }
    return {
      success: true,
      version: BIBLIOGRAPHY_BATCH_VERSION,
      mode: "protected_bibliography_import",
      action: "bibliography_import_status",
      status: "reported",
      executed: false,
      created: false,
      requestId: batch.requestId,
      batch: this.batchView(batch),
      sessionBound: true,
      persisted: false,
    };
  }

  abort(args: { requestId: string }): Json {
    const batch = this.batches.get(String(args.requestId));
    if (!batch) {
      return this.rejection(
        "bibliography_import_abort",
        "unknown_request",
        "Unknown bibliography import request in this session",
      );
    }
    if (batch.retryInProgress) {
      batch.retryCancelRequested = true;
      return {
        success: true,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_abort",
        status: "abort_requested",
        executed: false,
        created: false,
        requestId: batch.requestId,
        abortRequested: true,
        retryCancelled: true,
        batch: this.batchView(batch),
      };
    }
    if (batch.status === "running") {
      batch.abortRequested = true;
      return {
        success: true,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_abort",
        status: "abort_requested",
        executed: false,
        created: false,
        requestId: batch.requestId,
        abortRequested: true,
        batch: this.batchView(batch),
      };
    }
    if (batch.status === "prepared") {
      batch.abortRequested = true;
      batch.status = "aborted";
      batch.finishedAt = this.now();
      if (batch.activeApprovalDigest) {
        const approval = this.approvals.get(batch.activeApprovalDigest);
        if (approval && approval.stage === "issued") {
          approval.stage = "aborted";
          approval.rejectionCode = "approval_aborted";
        }
      }
      batch.activeApprovalDigest = null;
      for (const item of batch.items.values()) {
        if (item.status === "unprocessed") {
          item.reasonCodes = ["batch_aborted"];
          item.committed = false;
          item.retryable = false;
          item.failureCategory = "aborted";
        }
      }
      return {
        success: true,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_abort",
        status: "aborted",
        executed: false,
        created: false,
        requestId: batch.requestId,
        abortRequested: true,
        batch: this.batchView(batch),
      };
    }
    if (batch.status === "aborted") {
      return {
        success: true,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_abort",
        status: "aborted",
        executed: false,
        created: false,
        requestId: batch.requestId,
        abortRequested: true,
        alreadyAborted: true,
        batch: this.batchView(batch),
      };
    }
    return this.rejection(
      "bibliography_import_abort",
      "batch_not_abortable",
      "The bibliography import request is already finished",
      "rejected",
      { requestId: batch.requestId, batch: this.batchView(batch) },
    );
  }

  async retryPrepare(args: { requestId: string }): Promise<Json> {
    const batch = this.batches.get(String(args.requestId));
    if (!batch) {
      return this.rejection(
        "bibliography_import_retry_prepare",
        "unknown_request",
        "Unknown bibliography import request in this session",
      );
    }
    if (batch.retryInProgress) {
      return this.rejection(
        "bibliography_import_retry_prepare",
        "retry_in_progress",
        "A retry preparation is already running for this request",
        "rejected",
        { requestId: batch.requestId, approvalIssued: false },
      );
    }
    if (batch.status === "running") {
      return this.rejection(
        "bibliography_import_retry_prepare",
        "batch_busy",
        "The bibliography import request is currently running",
        "rejected",
        { requestId: batch.requestId, approvalIssued: false },
      );
    }
    if (batch.activeApprovalDigest) {
      const active = this.approvals.get(batch.activeApprovalDigest);
      if (active && active.stage === "issued" && this.now() <= active.expiresAt) {
        return this.rejection(
          "bibliography_import_retry_prepare",
          "approval_already_active",
          "An unused approval already exists for this request",
          "rejected",
          { requestId: batch.requestId, approvalIssued: false },
        );
      }
    }
    const initialCandidates = this.retryableIndexes(batch);
    if (initialCandidates.length === 0) {
      return this.rejection(
        "bibliography_import_retry_prepare",
        "no_retryable_items",
        "No confirmed-uncommitted failed rows are available for retry",
        "rejected",
        { requestId: batch.requestId, approvalIssued: false },
      );
    }
    if (!safeWriteEnabled()) {
      return this.rejection(
        "bibliography_import_retry_prepare",
        "write_disabled",
        "Manager write operations are disabled",
        "blocked",
        { requestId: batch.requestId, approvalIssued: false },
      );
    }
    // Atomically reserve the single retry-preparation slot before any await.
    // Concurrent callers are rejected immediately and cannot overwrite a
    // published approval; finally releases the slot on every exit path.
    batch.retryInProgress = true;
    batch.retryCancelRequested = false;
    if (batch.activeApprovalDigest) {
      const prior = this.approvals.get(batch.activeApprovalDigest);
      if (prior && prior.stage === "issued" && this.now() > prior.expiresAt) {
        prior.stage = "expired";
        prior.rejectionCode = "approval_expired";
      }
      batch.activeApprovalDigest = null;
    }
    try {
      let env: ReturnType<typeof inspectLibrarySync>;
      let collections: CollectionIdentity[];
      try {
        env = inspectLibrarySync(batch.libraryID);
        collections = await resolveCollectionsFresh(
          batch.libraryID,
          batch.collections.map((c) => c.key),
        );
        const after = inspectLibrarySync(batch.libraryID);
        if (after.libraryType !== env.libraryType) {
          throw fail("library_identity_mismatch", "Target library identity changed");
        }
        env = after;
        if (!sameCollectionList(collections, batch.collections)) {
          throw fail(
            "approval_conflict",
            "Target collection identities changed after approval",
          );
        }
        if (!safeWriteEnabled()) {
          throw fail("write_gate_disabled", "Manager write operations are disabled");
        }
      } catch (error) {
        const code = isManualCreateError(error) ? error.code : "environment_unverifiable";
        return this.rejection(
          "bibliography_import_retry_prepare",
          code,
          "Retry preparation is blocked by the target environment",
          "blocked",
          { requestId: batch.requestId, approvalIssued: false },
        );
      }
      if (batch.retryCancelRequested) {
        batch.retryCancelRequested = false;
        return this.rejection(
          "bibliography_import_retry_prepare",
          "retry_aborted",
          "Retry preparation was cancelled by abort",
          "cancelled",
          { requestId: batch.requestId, approvalIssued: false },
        );
      }
      if (String(batch.status) === "running") {
        return this.rejection(
          "bibliography_import_retry_prepare",
          "batch_busy",
          "The bibliography import request is currently running",
          "rejected",
          { requestId: batch.requestId, approvalIssued: false },
        );
      }
      const schema = nativeMetadataSchema();
      const retryRecords: Json[] = [];
      const approvedIndexes: number[] = [];
      const retryPlanSummary: Array<Json> = [];
      for (const sourceIndex of initialCandidates) {
        if (batch.retryCancelRequested) break;
        const item = batch.items.get(sourceIndex);
        if (!item || !item.envelope || !item.payloadDigest || !item.dedupeBindingDigest) {
          continue;
        }
        let previewOutcome: {
          unverifiable: boolean;
          detailed: { result: Json; dedupeEvidence: Json | null } | null;
        };
        try {
          previewOutcome = await this.previewWithTrustedOwnKeys(
            batch,
            item.envelope,
            schema,
          );
        } catch {
          previewOutcome = { unverifiable: true, detailed: null };
        }
        if (previewOutcome.unverifiable) {
          return this.rejection(
            "bibliography_import_retry_prepare",
            "batch_item_unverifiable",
            "A previously created item could not be verified for duplicate exclusion",
            "blocked",
            {
              requestId: batch.requestId,
              approvalIssued: false,
              records: retryRecords,
              summary: this.summarize(batch),
            },
          );
        }
        if (batch.retryCancelRequested) break;
        const detailed = previewOutcome.detailed;
        const reasons: string[] = [];
        if (!detailed) {
          reasons.push("approval_revalidation_failed");
        } else {
          const assessment = assessApproval(detailed.result, detailed.dedupeEvidence);
          if (!assessment.eligible) {
            const duplicateCodes = new Set([
              "exact_doi_active",
              "trashed_exact_doi",
              "weak_title_candidates_present",
              "trashed_weak_candidates_present",
              "malformed_candidate_doi_present",
              "dedupe_incomplete",
              "dedupe_skipped",
              "dedupe_evidence_unavailable",
              "dedupe_risk_not_clear",
            ]);
            if (assessment.blockerCodes.some((c) => duplicateCodes.has(c))) {
              reasons.push("duplicate_candidate_detected");
            } else {
              for (const c of assessment.blockerCodes) reasons.push(c);
              if (reasons.length === 0) reasons.push("approval_revalidation_failed");
            }
          }
          if (computePayloadDigest(detailed.result.record) !== item.payloadDigest) {
            reasons.push("approval_conflict");
          }
          if (
            computeDedupeBindingDigest(detailed.dedupeEvidence) !==
            item.dedupeBindingDigest
          ) {
            if (!reasons.includes("duplicate_candidate_detected")) {
              reasons.push("duplicate_candidate_detected");
            }
          }
        }
        const registryKey = this.coordinator.payloadKey(
          batch.libraryID,
          item.payloadDigest,
        );
        if (this.coordinator.getCreatedPayload(registryKey)) {
          reasons.push("duplicate_existing_creation");
        }
        if (this.unresolvedUncertain.has(registryKey)) {
          reasons.push("unresolved_uncertain_creation");
        }
        if (reasons.length > 0) {
          item.status = "conflict";
          item.reasonCodes = uniqueCodes(reasons);
          item.committed = false;
          item.retryable = false;
          item.failureCategory = "conflict";
          retryRecords.push({
            sourceIndex,
            outcome: "skipped",
            executable: false,
            reasonCodes: uniqueCodes(reasons),
          });
          continue;
        }
        approvedIndexes.push(sourceIndex);
        retryPlanSummary.push({
          sourceIndex,
          outcome: "eligible",
          executable: true,
          payloadDigest: item.payloadDigest,
          reasonCodes: [],
        });
        retryRecords.push({
          sourceIndex,
          outcome: "eligible",
          executable: true,
          reasonCodes: [],
        });
      }
      if (batch.retryCancelRequested) {
        batch.retryCancelRequested = false;
        return this.rejection(
          "bibliography_import_retry_prepare",
          "retry_aborted",
          "Retry preparation was cancelled by abort",
          "cancelled",
          {
            requestId: batch.requestId,
            approvalIssued: false,
            records: retryRecords,
            summary: this.summarize(batch),
          },
        );
      }
      if (String(batch.status) === "running") {
        return this.rejection(
          "bibliography_import_retry_prepare",
          "batch_busy",
          "The bibliography import request is currently running",
          "rejected",
          { requestId: batch.requestId, approvalIssued: false },
        );
      }
      if (batch.activeApprovalDigest) {
        const active = this.approvals.get(batch.activeApprovalDigest);
        if (active && active.stage === "issued" && this.now() <= active.expiresAt) {
          return this.rejection(
            "bibliography_import_retry_prepare",
            "approval_already_active",
            "An unused approval already exists for this request",
            "rejected",
            { requestId: batch.requestId, approvalIssued: false },
          );
        }
        if (active && active.stage === "issued") {
          active.stage = "expired";
          active.rejectionCode = "approval_expired";
        }
        batch.activeApprovalDigest = null;
      }
      // Recheck that every row being approved is still failed and confirmed
      // uncommitted immediately before publishing the single active approval.
      const stillEligible = approvedIndexes.filter((idx) => {
        const it = batch.items.get(idx);
        return (
          !!it &&
          it.status === "failed" &&
          it.committed === false &&
          it.retryable === true
        );
      });
      if (stillEligible.length === 0) {
        batch.status = this.determineFinalStatus(batch);
        return this.rejection(
          "bibliography_import_retry_prepare",
          "no_retryable_items",
          "No failed row remains eligible for retry",
          "rejected",
          {
            requestId: batch.requestId,
            approvalIssued: false,
            records: retryRecords,
            summary: this.summarize(batch),
          },
        );
      }
      const allowedSet = new Set(stillEligible);
      const finalSummary = retryPlanSummary.filter((r) =>
        allowedSet.has(Number(r.sourceIndex)),
      );
      const finalRecords = retryRecords.map((r) =>
        r.outcome === "eligible" && !allowedSet.has(Number(r.sourceIndex))
          ? {
              ...r,
              outcome: "skipped",
              executable: false,
              reasonCodes: ["approval_conflict"],
            }
          : r,
      );
      let approvalToken: string;
      try {
        approvalToken = this.nextToken();
      } catch (error) {
        const code = isBibliographyBatchError(error)
          ? error.code
          : "token_generation_unavailable";
        return this.rejection(
          "bibliography_import_retry_prepare",
          code,
          "A secure approval token could not be generated",
          "rejected",
          {
            requestId: batch.requestId,
            approvalIssued: false,
            records: finalRecords,
            summary: this.summarize(batch),
          },
        );
      }
      const approvalDigest = digestString(approvalToken);
      const createdAt = this.now();
      const expiresAt = createdAt + this.approvalTtlMs;
      const approval: BatchApproval = {
        tokenDigest: approvalDigest,
        stage: "issued",
        requestId: batch.requestId,
        kind: "retry",
        approvedSourceIndexes: stillEligible.slice().sort((a, b) => a - b),
        batchDigest: this.batchDigest({
          requestId: batch.requestId,
          inputDigest: batch.inputDigest,
          libraryID: batch.libraryID,
          selection: batch.selection,
          collections: batch.collections,
          items: finalSummary,
          warnings: batch.warnings,
          intraBatchComplete: batch.intraBatchComplete,
        }),
        inputDigest: batch.inputDigest,
        createdAt,
        expiresAt,
        consumedAt: null,
        rejectionCode: null,
      };
      this.approvals.set(approvalDigest, approval);
      batch.activeApprovalDigest = approvalDigest;
      batch.approvalExpiresAt = expiresAt;
      batch.status = "prepared";
      return {
        success: true,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_retry_prepare",
        status: "prepared",
        executed: false,
        created: false,
        readOnly: false,
        approvalIssued: true,
        approvalConsumed: false,
        approvalToken,
        requestId: batch.requestId,
        retryOf: batch.requestId,
        retrySourceIndexes: [...approval.approvedSourceIndexes],
        issuedAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        records: finalRecords,
        verifiedSkippedSourceIndexes: [...batch.items.values()]
          .filter((item) => item.status === "verified")
          .map((item) => item.sourceIndex)
          .sort((a, b) => a - b),
        summary: this.summarize(batch),
        target: { libraryID: batch.libraryID, libraryType: batch.libraryType },
        collections: collections.map((c) => ({ ...c })),
        warnings: [...batch.warnings],
      };
    } catch (error) {
      const code = isBibliographyBatchError(error)
        ? error.code
        : "internal_error";
      return this.rejection(
        "bibliography_import_retry_prepare",
        code,
        "Retry preparation failed safely",
        "failed",
        { requestId: batch.requestId, approvalIssued: false },
      );
    } finally {
      batch.retryInProgress = false;
      batch.retryCancelRequested = false;
    }
  }

  // ---- undo -------------------------------------------------------------

  private undoRejection(
    action: "bibliography_import_undo_preview" | "bibliography_import_undo_execute",
    code: string,
    message: string,
    extra: Json = {},
  ): Json {
    const expired = code === "undo_expired";
    const unavailable =
      code === "undo_unavailable" || code === "unknown_operation";
    return {
      success: false,
      version: BIBLIOGRAPHY_BATCH_VERSION,
      mode: "protected_bibliography_import",
      action,
      status: expired
        ? "expired"
        : unavailable
          ? "undo_unavailable"
          : "rejected",
      executed: false,
      created: false,
      undoAvailable: false,
      error: { code, message },
      ...extra,
    };
  }

  private findBatchItemForOperation(operation: UndoOperation): BatchItem | null {
    const batch = this.batches.get(operation.requestId);
    if (!batch) return null;
    return batch.items.get(operation.sourceIndex) || null;
  }

  private assertUndoActiveSync(
    undo: UndoRecord,
    operation: UndoOperation,
  ): void {
    if (this.undoApprovals.get(undo.tokenDigest) !== undo) {
      throw fail("undo_conflict", "The undo token is no longer active");
    }
    if (this.operations.get(operation.operationIdDigest) !== operation) {
      throw fail("undo_conflict", "The undo operation is no longer active");
    }
    if (
      undo.stage !== "executing" ||
      operation.undoState !== "executing"
    ) {
      throw fail("undo_conflict", "The undo operation is no longer active");
    }
    if (
      undo.operationDigest !== operation.operationIdDigest ||
      undo.snapshotDigest !== operation.snapshotDigest
    ) {
      throw fail("undo_conflict", "The undo binding no longer matches");
    }
    if (this.now() > undo.expiresAt || this.now() > operation.expiresAt) {
      throw fail("undo_expired", "The undo window has expired");
    }
    if (!safeWriteEnabled()) {
      throw fail("write_disabled", "Manager write operations are disabled");
    }
  }

  private async verifyUndoState(
    operation: UndoOperation,
    schema: ReturnType<typeof nativeMetadataSchema>,
    expectDeleted: boolean,
  ): Promise<{ item: any; inspected: Json }> {
    if (!safeWriteEnabled()) {
      throw fail("write_disabled", "Manager write operations are disabled");
    }
    const lib = inspectLibrarySync(operation.libraryID);
    if (lib.libraryType !== operation.libraryType) {
      throw fail("library_identity_mismatch", "Target library identity changed");
    }
    assertCollectionsLiveSync(operation.collections);
    const ItemsApi = (Zotero as any)?.Items;
    if (
      !ItemsApi ||
      typeof ItemsApi.getByLibraryAndKeyAsync !== "function" ||
      !operation.itemKey
    ) {
      throw fail("undo_unavailable", "Created item could not be resolved");
    }
    let item: any;
    try {
      item = await ItemsApi.getByLibraryAndKeyAsync(
        operation.libraryID,
        operation.itemKey,
      );
    } catch {
      throw fail("undo_conflict", "Created item could not be resolved");
    }
    if (!item) {
      throw fail("undo_conflict", "Created item no longer exists");
    }
    const idRead = safeRead(item, "id");
    const keyRead = safeRead(item, "key");
    const libRead = safeRead(item, "libraryID");
    if (
      positiveInteger(idRead.value) !== operation.itemID ||
      keyRead.value !== operation.itemKey ||
      libRead.value !== operation.libraryID
    ) {
      throw fail("undo_conflict", "Created item identity no longer matches");
    }
    if (!expectDeleted) {
      if (readUnsavedState(item) !== "clean") {
        throw fail("undo_conflict", "Created item has unsaved changes");
      }
      const delRead = safeRead(item, "deleted");
      if (delRead.value !== false) {
        throw fail(
          delRead.value === true ? "undo_already_used" : "undo_conflict",
          delRead.value === true
            ? "The created item is already in the trash"
            : "Created item state could not be verified",
        );
      }
    }
    const work = await acquireDetachedNativeItem(item, REQUIRED_READ_METHODS);
    if (!work) {
      throw fail("undo_conflict", "Persisted item state could not be read back");
    }
    let inspected: Json;
    try {
      inspected = inspectPersistedItem(work, schema, {
        allowTrashed: expectDeleted,
      });
    } catch {
      throw fail("undo_conflict", "Persisted item state could not be verified");
    }
    if (
      inspected.state.id !== operation.itemID ||
      inspected.state.key !== operation.itemKey ||
      inspected.state.libraryID !== operation.libraryID
    ) {
      throw fail("undo_conflict", "Persisted item identity no longer matches");
    }
    if (inspected.digest !== operation.snapshotDigest) {
      throw fail(
        "undo_conflict",
        expectDeleted
          ? "Persisted item state after trash did not match the creation snapshot"
          : "Created item was modified after creation",
      );
    }
    if (expectDeleted && inspected.state.deleted !== true) {
      throw fail("undo_conflict", "Created item was not moved to the trash");
    }
    if (!expectDeleted && inspected.state.deleted !== false) {
      throw fail("undo_already_used", "The created item is already in the trash");
    }
    if (readUnsavedState(item) !== "clean") {
      throw fail("undo_conflict", "Created item has unsaved changes");
    }
    inspectLibrarySync(operation.libraryID);
    assertCollectionsLiveSync(operation.collections);
    return { item, inspected };
  }

  async undoPreview(args: { operationId: string }): Promise<Json> {
    const operationId = String(args.operationId);
    const operationDigest = digestString(operationId);
    return await this.coordinator.withLock(async () => {
      const op = this.operations.get(operationDigest);
      if (!op) {
        return this.undoRejection(
          "bibliography_import_undo_preview",
          "undo_unavailable",
          "Unknown bibliography import operation",
        );
      }
      if (op.undoState === "undone") {
        return this.undoRejection(
          "bibliography_import_undo_preview",
          "undo_already_used",
          "This bibliography import operation has already been undone",
          { operationId },
        );
      }
      if (op.undoState !== "available") {
        return this.undoRejection(
          "bibliography_import_undo_preview",
          "undo_conflict",
          "The undo state for this operation is not available",
          { operationId },
        );
      }
      if (this.now() > op.expiresAt) {
        return this.undoRejection(
          "bibliography_import_undo_preview",
          "undo_expired",
          "The undo window for this bibliography import operation has expired",
          { operationId, undoAvailable: false },
        );
      }
      const schema = nativeMetadataSchema();
      let verified: { item: any; inspected: Json };
      try {
        verified = await this.verifyUndoState(op, schema, false);
      } catch (error) {
        const code = isManualCreateError(error) ? error.code : "undo_conflict";
        return this.undoRejection(
          "bibliography_import_undo_preview",
          code,
          isManualCreateError(error)
            ? error.message
            : "The creation could not be verified for undo",
          { operationId },
        );
      }
      if (this.now() > op.expiresAt) {
        return this.undoRejection(
          "bibliography_import_undo_preview",
          "undo_expired",
          "The undo window for this bibliography import operation has expired",
          { operationId, undoAvailable: false },
        );
      }
      let token: string;
      try {
        token = this.nextToken();
      } catch (error) {
        const code = isManualCreateError(error)
          ? error.code
          : "token_generation_unavailable";
        return this.undoRejection(
          "bibliography_import_undo_preview",
          code,
          "A secure undo token could not be generated",
          { operationId },
        );
      }
      const createdAt = this.now();
      const expiresAt = Math.min(createdAt + this.undoTokenTtlMs, op.expiresAt);
      const tokenDigest = digestString(token);
      const undoRecord: UndoRecord = {
        tokenDigest,
        operationDigest,
        stage: "issued",
        createdAt,
        expiresAt,
        snapshotDigest: op.snapshotDigest,
      };
      this.undoApprovals.set(tokenDigest, undoRecord);
      return {
        success: true,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_undo_preview",
        status: "undo_ready",
        executed: false,
        created: false,
        undoAvailable: true,
        requiresConfirmation: true,
        sessionBound: true,
        operationId,
        requestId: op.requestId,
        sourceIndex: op.sourceIndex,
        undoToken: token,
        issuedAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        undoExpiresAt: new Date(op.expiresAt).toISOString(),
        itemKey: op.itemKey,
        itemID: op.itemID,
        libraryID: op.libraryID,
        itemType: op.itemType,
        collectionKeys: [...op.collectionKeys],
        snapshotDigest: op.snapshotDigest,
        verifiedSnapshotDigest: verified.inspected.digest,
        plan: {
          action: "move_item_to_trash",
          method: "native_trash",
          recoverable: true,
          permanent: false,
          itemKey: op.itemKey,
          itemID: op.itemID,
          libraryID: op.libraryID,
          collectionKeys: [...op.collectionKeys],
          collectionRetained: true,
          nativeMembershipRetained: true,
          visibleCollectionMemberAfterUndo: false,
          notes:
            "Only the created item is moved to the recoverable Zotero trash. The target collection is never deleted and no item is erased.",
        },
      };
    });
  }

  async undoExecute(args: { undoToken: string }): Promise<Json> {
    const token = String(args.undoToken);
    const tokenDigest = digestString(token);
    const initial = this.undoApprovals.get(tokenDigest);
    if (!initial) {
      return this.undoRejection(
        "bibliography_import_undo_execute",
        "undo_unavailable",
        "Unknown bibliography import undo token",
      );
    }
    return await this.coordinator.withLock(async () => {
      const undo = this.undoApprovals.get(tokenDigest);
      if (!undo) {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_unavailable",
          "Unknown bibliography import undo token",
        );
      }
      if (undo.stage === "used") {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_already_used",
          "The bibliography import undo token has already been used",
        );
      }
      if (undo.stage !== "issued") {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_conflict",
          "The bibliography import undo token is no longer active",
        );
      }
      if (this.now() > undo.expiresAt) {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_expired",
          "The bibliography import undo token has expired",
        );
      }
      const op = this.operations.get(undo.operationDigest);
      if (!op) {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_unavailable",
          "The bibliography import operation is not available for undo",
        );
      }
      if (op.undoState === "undone") {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_already_used",
          "This bibliography import operation has already been undone",
        );
      }
      if (op.undoState !== "available") {
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_conflict",
          "The undo state for this operation is no longer available",
        );
      }
      if (this.now() > op.expiresAt) {
        undo.stage = "used";
        return this.undoRejection(
          "bibliography_import_undo_execute",
          "undo_expired",
          "The undo window for this bibliography import operation has expired",
        );
      }
      undo.stage = "executing";
      op.undoState = "executing";
      const schema = nativeMetadataSchema();
      let trashAttempted = false;
      let failure: any = null;
      let liveItem: any = null;
      try {
        const preflight = await this.verifyUndoState(op, schema, false);
        liveItem = preflight.item;
        await (Zotero as any).DB.executeTransaction(async () => {
          if (undo.stage !== "executing" || op.undoState !== "executing") {
            throw fail("undo_conflict", "The undo operation is no longer active");
          }
          if (this.now() > undo.expiresAt || this.now() > op.expiresAt) {
            throw fail("undo_expired", "The undo has expired");
          }
          if (!safeWriteEnabled()) {
            throw fail("write_disabled", "Manager write operations are disabled");
          }
          const current = await this.verifyUndoState(op, schema, false);
          const env = inspectLibrarySync(op.libraryID);
          if (env.libraryType !== op.libraryType) {
            throw fail("undo_conflict", "Target library identity changed");
          }
          assertCollectionsLiveSync(op.collections);
          const shared = current.item;
          if (readUnsavedState(shared) !== "clean") {
            throw fail("undo_conflict", "Created item has unsaved changes");
          }
          const sharedSnapshot = inspectPersistedItem(shared, schema);
          const delRead = safeRead(shared, "deleted");
          if (
            delRead.value !== false ||
            sharedSnapshot.digest !== op.snapshotDigest
          ) {
            throw fail(
              "undo_conflict",
              "Created item state changed before it could be moved to the trash",
            );
          }
          const ItemsApi = (Zotero as any)?.Items;
          if (!ItemsApi || typeof ItemsApi.trash !== "function") {
            throw fail(
              "undo_conflict",
              "Native recoverable trash operation is unavailable",
            );
          }
          this.assertUndoActiveSync(undo, op);
          trashAttempted = true;
          await ItemsApi.trash.call(ItemsApi, [shared.id]);
        });
      } catch (error) {
        failure = error;
      }

      if (!failure) {
        let inspected: Json | null = null;
        let readBackError: string | null = null;
        try {
          const ItemsApi = (Zotero as any)?.Items;
          let after: any = false;
          if (
            ItemsApi &&
            typeof ItemsApi.getByLibraryAndKeyAsync === "function" &&
            op.itemKey
          ) {
            after = await ItemsApi.getByLibraryAndKeyAsync(
              op.libraryID,
              op.itemKey,
            );
          }
          if (!after) {
            readBackError = "undo_readback_item_missing";
          } else {
            const work = await acquireDetachedNativeItem(
              after,
              REQUIRED_READ_METHODS,
            );
            if (!work) {
              readBackError = "undo_readback_unavailable";
            } else {
              inspected = inspectPersistedItem(work, schema, {
                allowTrashed: true,
              });
            }
          }
        } catch {
          readBackError = "undo_readback_unavailable";
        }
        if (!inspected) {
          undo.stage = "used";
          op.undoState = "unverified";
          const item = this.findBatchItemForOperation(op);
          if (item) item.undoState = "unverified";
          return {
            success: false,
            version: BIBLIOGRAPHY_BATCH_VERSION,
            mode: "protected_bibliography_import",
            action: "bibliography_import_undo_execute",
            status: "uncertain",
            executed: null,
            created: null,
            undoAvailable: false,
            requestId: op.requestId,
            sourceIndex: op.sourceIndex,
            itemKey: op.itemKey,
            itemID: op.itemID,
            libraryID: op.libraryID,
            error: {
              code: readBackError || "undo_readback_unavailable",
              message:
                "The undo outcome could not be verified; do not resubmit this undo token",
            },
          };
        }
        if (
          inspected.state.deleted !== true ||
          inspected.digest !== op.snapshotDigest
        ) {
          undo.stage = "used";
          op.undoState = "unverified";
          const item = this.findBatchItemForOperation(op);
          if (item) item.undoState = "unverified";
          return {
            success: false,
            version: BIBLIOGRAPHY_BATCH_VERSION,
            mode: "protected_bibliography_import",
            action: "bibliography_import_undo_execute",
            status: "uncertain",
            executed: null,
            created: null,
            undoAvailable: false,
            requestId: op.requestId,
            sourceIndex: op.sourceIndex,
            error: {
              code: "undo_readback_mismatch",
              message:
                "The trashed item state did not match the creation snapshot",
            },
          };
        }
        let collectionStillLive = true;
        try {
          assertCollectionsLiveSync(op.collections);
        } catch {
          collectionStillLive = false;
        }
        undo.stage = "used";
        op.undoState = "undone";
        const item = this.findBatchItemForOperation(op);
        if (item) item.undoState = "undone";
        return {
          success: true,
          version: BIBLIOGRAPHY_BATCH_VERSION,
          mode: "protected_bibliography_import",
          action: "bibliography_import_undo_execute",
          status: "undone",
          executed: true,
          created: false,
          trashed: true,
          permanent: false,
          recoverable: true,
          undoAvailable: false,
          requestId: op.requestId,
          sourceIndex: op.sourceIndex,
          itemKey: op.itemKey,
          itemID: op.itemID,
          libraryID: op.libraryID,
          itemType: op.itemType,
          collectionKeys: [...op.collectionKeys],
          collections: op.collections.map((c) => ({ ...c })),
          itemStillExists: true,
          itemDeleted: true,
          collectionStillExists: collectionStillLive,
          collectionDeleted: !collectionStillLive,
          nativeCollectionMembershipRetained: op.collections.every((c) =>
            inspected.state.collections.includes(c.id),
          ),
          visibleCollectionMember: false,
          persisted: {
            itemKey: inspected.state.key,
            itemID: inspected.state.id,
            libraryID: inspected.state.libraryID,
            deleted: inspected.state.deleted,
            version: inspected.state.version,
            dateModified: inspected.state.dateModified,
            snapshotDigest: inspected.digest,
            collections: [...inspected.state.collections],
          },
          undo: {
            available: false,
            undoneAt: new Date(this.now()).toISOString(),
            trashedInZotero: true,
            erased: false,
          },
          plan: {
            action: "move_item_to_trash",
            method: "native_trash",
            recoverable: true,
            permanent: false,
            collectionRetained: collectionStillLive,
            nativeMembershipRetained: true,
            visibleCollectionMemberAfterUndo: false,
          },
        };
      }

      const manual = isManualCreateError(failure)
        ? failure
        : fail("undo_failed", "Protected bibliography undo failed");
      if (!trashAttempted) {
        undo.stage = "used";
        op.undoState = "available";
        const item = this.findBatchItemForOperation(op);
        if (item) item.undoState = "available";
        return this.undoRejection(
          "bibliography_import_undo_execute",
          manual.code,
          manual.message,
          {
            requestId: op.requestId,
            sourceIndex: op.sourceIndex,
            itemKey: op.itemKey,
            itemID: op.itemID,
          },
        );
      }
      undo.stage = "used";
      op.undoState = "unverified";
      const item = this.findBatchItemForOperation(op);
      if (item) item.undoState = "unverified";
      let persistedExists: boolean | null = null;
      try {
        const ItemsApi = (Zotero as any)?.Items;
        const after = await ItemsApi.getByLibraryAndKeyAsync(
          op.libraryID,
          op.itemKey,
        );
        persistedExists = !!after;
      } catch {
        persistedExists = null;
      }
      return {
        success: false,
        version: BIBLIOGRAPHY_BATCH_VERSION,
        mode: "protected_bibliography_import",
        action: "bibliography_import_undo_execute",
        status: "uncertain",
        executed: null,
        created: null,
        undoAvailable: false,
        requestId: op.requestId,
        sourceIndex: op.sourceIndex,
        itemKey: op.itemKey,
        itemID: op.itemID,
        libraryID: op.libraryID,
        error: {
          code: manual.code,
          message: manual.message,
        },
        verification: {
          persistedItemExists: persistedExists,
          retryTrash: false,
        },
      };
    });
  }
}
