/**
 * Unified Content Extractor for zotero-manager-mcp
 *
 * Replaces overlapping functionality of legacy PDF, fulltext, and attachment tools.
 * Provides deterministic UTF-16 offset slicing, explicit truncation/source/status
 * metadata, and read-only PDF fulltext cache access without triggering indexing.
 */

import { MCPSettingsService } from "./mcpSettingsService";
import {
  AttachmentSourceMode,
  isOriginalCapableAttachment,
  readOriginalAttachment,
} from "./originalContentReader";
import { ContentControl } from "./intelligentContentProcessor";
import { TextFormatter, safeSliceByOffset } from "./textFormatter";
import {
  ContentCoverage,
  CoverageReadStatus,
  CoverageSelection,
  CoverageSource,
  CONTENT_COVERAGE_ERRORS,
  PdfIndexCoverage,
  SourceIdentityRegistry,
  TargetIdentity,
  createSourceIdentityRegistry,
  deriveSourceCoverage,
  enumerateChildIDs,
  enumerateNoteAttachmentIDs,
  finalizeContentCoverage,
  isCachedTextMimeType,
  loadValidatedChildAttachment,
  loadValidatedChildNote,
  readAttachmentIndexCoverage,
  resolveAttachmentParent,
  resolveNoteParent,
  validateContentTarget,
} from "./contentCoverage";

declare let Zotero: any;
declare let ztoolkit: ZToolkit;

export type ContentStatus =
  | "ok"
  | "empty"
  | "unindexed"
  | "missing_file"
  | "read_error"
  | "skipped";

export type ContentSource =
  | "abstract"
  | "file"
  | "fulltext_cache"
  | "html_file"
  | "note"
  | "webpage_snapshot"
  | "original_file"
  | "docx_body"
  | "none";

export interface OriginalSectionEvidence {
  format: string;
  formatSource: string | null;
  scope: "full_file" | "body_only" | "unsupported" | "none";
  uncoveredParts: string[];
  lineEndings?: string;
}

export interface ContentIncludeOptions {
  pdf?: boolean;
  attachments?: boolean;
  notes?: boolean;
  abstract?: boolean;
  webpage?: boolean;
}

export interface ContentPaginationOptions {
  offset?: number;
  maxLength?: number;
  maxTokens?: number;
}

export interface ContentResult {
  itemKey?: string;
  attachmentKey?: string;
  title?: string;
  content: any;
  coverage?: ContentCoverage;
  metadata: {
    extractedAt: string;
    sources: string[];
    status: ContentStatus;
    statusReason?: string;
    totalLength: number;
    returnedLength: number;
    offset: number;
    lengthUnit: "utf16";
    hasMore: boolean;
    nextOffset?: number;
    mode?: string;
    appliedLimits?: {
      maxContentLength?: number;
      maxAttachments?: number;
      maxNotes?: number;
      truncated?: boolean;
    };
    sourceStatus?: {
      abstract?: ContentStatus;
      attachments?: Array<{
        attachmentKey: string;
        filename?: string;
        contentType?: string;
        status: ContentStatus;
        statusReason?: string;
        source: ContentSource;
      }>;
      notes?: Array<{
        noteKey: string;
        title?: string;
        status: ContentStatus;
        statusReason?: string;
        source: ContentSource;
      }>;
      webpage?: {
        status: ContentStatus;
        statusReason?: string;
        source: ContentSource;
      };
    };
  };
}

interface RawSection {
  kind: "abstract" | "attachment" | "note" | "webpage";
  status: ContentStatus;
  statusReason?: string;
  source: ContentSource;
  text: string;
  error?: string;
  meta: Record<string, any>;
  sourceId?: string;
  original?: OriginalSectionEvidence;
}

// Documents up to this size are formatted in a single pass. Larger documents are
// formatted in bounded, deterministic chunks so no content is ever dropped: the
// former silent pre-trim discarded everything past this limit.
const MAX_HTML_PARSE_CHARS = 10_000_000;
const HTML_FORMAT_CHUNK_CHARS = 2_000_000;
const HTML_CHUNK_BOUNDARY_LOOKBACK = 8_192;

interface FormattedHtml {
  text: string;
  chunked: boolean;
  chunkCount: number;
}

export class UnifiedContentExtractor {
  /**
   * Extract content from an item with deterministic mode/offset control
   */
  async getItemContent(
    itemKey: string,
    include: ContentIncludeOptions = {},
    mode?: string,
    contentControl?: ContentControl,
    libraryID: number = Zotero.Libraries.userLibraryID,
    pagination?: ContentPaginationOptions,
    coverageOptions?: {
      includeCoverage?: boolean;
      attachmentSource?: AttachmentSourceMode;
    },
  ): Promise<ContentResult> {
    try {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, itemKey);
      if (!item) {
        throw new Error(`Item with key ${itemKey} not found`);
      }
      const attachmentSource = coverageOptions?.attachmentSource ?? "cache";
      if (attachmentSource === "original") {
        // Identity, library, deletion state, target key and type are verified
        // before any file is touched, even without a coverage report; no index
        // metadata is queried on this path.
        this.prepareOriginalRequest(item, itemKey, libraryID);
        if (item?.isAttachment?.() === true || item?.isNote?.() === true) {
          if (item.isAttachment() === true) {
            await resolveAttachmentParent(item, libraryID);
          } else {
            await resolveNoteParent(item, libraryID);
          }
        }
      }

      if (coverageOptions?.includeCoverage === true) {
        return await this.getItemContentWithCoverage(
          item,
          itemKey,
          include,
          mode,
          contentControl,
          libraryID,
          pagination,
          attachmentSource,
        );
      }

      ztoolkit.log(`[UnifiedContentExtractor] Getting content for item ${itemKey}`);

      const effectiveMode = mode || MCPSettingsService.get("content.mode");
      const modeConfig = this.getModeConfiguration(effectiveMode);
      const budget = this.resolveBudget(modeConfig, contentControl, pagination);
      const startOffset = Math.max(0, Math.floor(pagination?.offset ?? 0));

      const options: Required<ContentIncludeOptions> = {
        pdf: true,
        attachments: true,
        notes: true,
        abstract: true,
        webpage: modeConfig.includeWebpage,
        ...include,
      };

      const sections: RawSection[] = [];
      const skippedAttachmentStatuses: RawSection[] = [];
      const skippedNoteStatuses: RawSection[] = [];

      // Support standalone attachment/note items passed as itemKey
      if (typeof item.isAttachment === "function" && item.isAttachment()) {
        const rawAtt = await this.readRawAttachment(
          item,
          options.pdf,
          attachmentSource,
        );
        sections.push(rawAtt);
      } else if (typeof item.isNote === "function" && item.isNote()) {
        const rawNote = this.readRawNote(item);
        if (rawNote) sections.push(rawNote);
      } else {
        if (options.abstract) {
          const abstract = this.extractAbstract(item);
          if (abstract) {
            sections.push({
              kind: "abstract",
              status: "ok",
              source: "abstract",
              text: abstract,
              meta: { type: "abstract" },
            });
          }
        }

        // Original mode validates every child source of this parent (all
        // attachments and notes, including excluded and over-limit ones) before
        // any body is read, so identity conflicts fail without partial results.
        const childPlan =
          attachmentSource === "original"
            ? await this.originalChildPlan(item, libraryID)
            : null;

        if (options.attachments || options.pdf) {
          const { collected, overflowSkipped } = await this.collectAttachments(
            item,
            options,
            modeConfig,
            attachmentSource,
            childPlan?.attachments,
          );
          sections.push(...collected);
          skippedAttachmentStatuses.push(...overflowSkipped);
        }

        if (options.notes) {
          const { collected, overflowSkipped } = this.collectNotes(
            item,
            modeConfig,
            childPlan?.notes,
          );
          sections.push(...collected);
          skippedNoteStatuses.push(...overflowSkipped);
        }

        if (options.webpage) {
          const processedKeys = new Set<string>(
            sections
              .filter((s) => s.kind === "attachment")
              .map((s) => s.meta.attachmentKey),
          );
          const webpageSection = await this.collectWebpage(
            item,
            processedKeys,
            attachmentSource,
            childPlan?.attachments,
          );
          if (webpageSection) {
            sections.push(webpageSection);
          }
        }
      }

      return this.buildItemResult(
        itemKey,
        typeof item.getDisplayTitle === "function" ? item.getDisplayTitle() : "",
        effectiveMode,
        modeConfig,
        budget,
        startOffset,
        sections,
        skippedAttachmentStatuses,
        skippedNoteStatuses,
      );
    } catch (error) {
      ztoolkit.log(`[UnifiedContentExtractor] Error in getItemContent: ${error}`, "error");
      throw error;
    }
  }

  /**
   * Extract content from a specific attachment with deterministic mode/offset control
   */
  async getAttachmentContent(
    attachmentKey: string,
    mode?: string,
    contentControl?: ContentControl,
    libraryID: number = Zotero.Libraries.userLibraryID,
    pagination?: ContentPaginationOptions,
    coverageOptions?: {
      includeCoverage?: boolean;
      attachmentSource?: AttachmentSourceMode;
    },
  ): Promise<any> {
    try {
      const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, attachmentKey);
      const attachmentSource = coverageOptions?.attachmentSource ?? "cache";
      if (attachmentSource === "original") {
        // A missing attachment keeps the legacy error channel, not an identity
        // mismatch message.
        if (!attachment) {
          throw new Error(`Attachment with key ${attachmentKey} not found`);
        }
        this.prepareOriginalRequest(attachment, attachmentKey, libraryID);
        if (this.originalTarget?.kind !== "attachment") {
          throw new Error("Invalid content target type");
        }
        await resolveAttachmentParent(attachment, libraryID);
      }
      if (coverageOptions?.includeCoverage === true) {
        return await this.getAttachmentContentWithCoverage(
          attachment,
          attachmentKey,
          mode,
          contentControl,
          libraryID,
          pagination,
          attachmentSource,
        );
      }
      if (!attachment?.isAttachment()) {
        throw new Error(`Attachment with key ${attachmentKey} not found`);
      }

      ztoolkit.log(`[UnifiedContentExtractor] Processing attachment: ${attachmentKey}`);

      const effectiveMode = mode || MCPSettingsService.get("content.mode");
      const modeConfig = this.getModeConfiguration(effectiveMode);
      const budget = this.resolveBudget(modeConfig, contentControl, pagination);
      const startOffset = Math.max(0, Math.floor(pagination?.offset ?? 0));

      const raw = await this.readRawAttachment(attachment, true, attachmentSource);
      if (raw.status !== "ok") {
        return this.formatNonOkAttachment(raw);
      }

      const sliced = safeSliceByOffset(raw.text, startOffset, budget);
      return {
        ...raw.meta,
        content: sliced.content,
        length: sliced.length,
        originalLength: sliced.totalLength,
        totalLength: sliced.totalLength,
        offset: sliced.offset,
        lengthUnit: sliced.lengthUnit,
        truncated: sliced.truncated,
        hasMore: sliced.hasMore,
        ...(sliced.nextOffset !== undefined ? { nextOffset: sliced.nextOffset } : {}),
        status: "ok" as ContentStatus,
        source: raw.source,
        extractedAt: new Date().toISOString(),
      };
    } catch (error) {
      ztoolkit.log(`[UnifiedContentExtractor] Error in getAttachmentContent: ${error}`, "error");
      throw error;
    }
  }

  private buildItemResult(
    itemKey: string,
    title: string,
    effectiveMode: string,
    modeConfig: any,
    budget: number,
    startOffset: number,
    sections: RawSection[],
    skippedAttachmentStatuses: RawSection[],
    skippedNoteStatuses: RawSection[],
    coverage?: ContentCoverage,
  ): ContentResult {
    const okSections = sections.filter((s) => s.status === "ok");
    const returnedBySource = new Map<string, number>();
    const streamTotalLength = okSections.reduce((sum, s) => sum + s.text.length, 0);

    const content: any = {};
    const activeSources = new Set<string>();
    let remainingBudget = budget;
    let cursor = 0;
    let returnedLength = 0;
    let globalEnd = Math.min(startOffset, streamTotalLength);

    for (const sec of okSections) {
      const secStart = cursor;
      const secEnd = secStart + sec.text.length;
      cursor = secEnd;

      if (secEnd <= startOffset) {
        continue;
      }
      if (budget > 0 && remainingBudget <= 0) {
        // Budget was exhausted exactly at a source boundary; stop so the next
        // page resumes at that boundary instead of probing later sources.
        break;
      }

      const localStart = Math.max(0, startOffset - secStart);
      const localMax = budget > 0 ? remainingBudget : -1;
      const sliced = safeSliceByOffset(sec.text, localStart, localMax);

      if (budget > 0) {
        remainingBudget -= sliced.length;
      }
      returnedLength += sliced.length;
      globalEnd = Math.max(globalEnd, secStart + sliced.end);

      if (sec.sourceId && sliced.length > 0) {
        returnedBySource.set(
          sec.sourceId,
          (returnedBySource.get(sec.sourceId) || 0) + sliced.length,
        );
      }

      this.attachOkSection(content, activeSources, sec, sliced);

      if (sliced.hasMore) {
        // This source still has unread text. Stop instead of consuming the next
        // source, otherwise nextOffset would skip the unread tail of this one.
        break;
      }
    }

    // On initial call (offset=0), include non-ok attachment/note diagnostics so callers
    // can distinguish missing_file, unindexed, empty, read_error, and skipped.
    if (startOffset === 0) {
      for (const sec of [...sections, ...skippedAttachmentStatuses, ...skippedNoteStatuses]) {
        if (sec.status === "ok") continue;
        if (sec.kind === "attachment") {
          if (!content.attachments) content.attachments = [];
          content.attachments.push(this.formatNonOkAttachment(sec));
        } else if (sec.kind === "note") {
          if (!content.notes) content.notes = [];
          content.notes.push(this.formatNonOkNote(sec));
        }
      }
    }

    const hasMore = globalEnd < streamTotalLength;
    const nextOffset = hasMore ? globalEnd : undefined;
    const itemStatus = this.resolveAggregateStatus(
      streamTotalLength > 0,
      [...sections, ...skippedAttachmentStatuses, ...skippedNoteStatuses],
    );

    const sourceStatus: NonNullable<ContentResult["metadata"]["sourceStatus"]> = {};
    const absSec = sections.find((s) => s.kind === "abstract");
    if (absSec) sourceStatus.abstract = absSec.status;
    const attSecs = [...sections, ...skippedAttachmentStatuses].filter((s) => s.kind === "attachment");
    if (attSecs.length > 0) {
      sourceStatus.attachments = attSecs.map((s) => ({
        attachmentKey: s.meta.attachmentKey,
        filename: s.meta.filename,
        contentType: s.meta.contentType,
        status: s.status,
        ...(s.statusReason ? { statusReason: s.statusReason } : {}),
        source: s.source,
      }));
    }
    const noteSecs = [...sections, ...skippedNoteStatuses].filter((s) => s.kind === "note");
    if (noteSecs.length > 0) {
      sourceStatus.notes = noteSecs.map((s) => ({
        noteKey: s.meta.noteKey,
        title: s.meta.title,
        status: s.status,
        ...(s.statusReason ? { statusReason: s.statusReason } : {}),
        source: s.source,
      }));
    }
    const webSec = sections.find((s) => s.kind === "webpage");
    if (webSec) {
      sourceStatus.webpage = {
        status: webSec.status,
        ...(webSec.statusReason ? { statusReason: webSec.statusReason } : {}),
        source: webSec.source,
      };
    }

    const finalizedCoverage = coverage
      ? finalizeContentCoverage(coverage, returnedBySource, {
          offset: startOffset,
          totalLength: streamTotalLength,
          returnedLength,
          hasMore,
          ...(nextOffset !== undefined ? { nextOffset } : {}),
        })
      : undefined;

    const result: ContentResult = {
      itemKey,
      title,
      content,
      ...(finalizedCoverage ? { coverage: finalizedCoverage } : {}),
      metadata: {
        extractedAt: new Date().toISOString(),
        sources: Array.from(activeSources),
        status: itemStatus,
        ...(itemStatus !== "ok" && streamTotalLength === 0
          ? { statusReason: this.firstNonOkReason([...sections, ...skippedAttachmentStatuses, ...skippedNoteStatuses]) }
          : {}),
        totalLength: streamTotalLength,
        returnedLength,
        offset: startOffset,
        lengthUnit: "utf16",
        hasMore,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
        mode: effectiveMode,
        appliedLimits: {
          maxContentLength: budget,
          maxAttachments: modeConfig.maxAttachments,
          maxNotes: modeConfig.maxNotes,
          truncated: returnedLength < streamTotalLength || startOffset > 0,
        },
        sourceStatus,
      },
    };

    ztoolkit.log(
      `[UnifiedContentExtractor] Extracted ${returnedLength}/${streamTotalLength} UTF-16 units from ${result.metadata.sources.length} sources (status=${itemStatus})`,
    );
    return result;
  }

  private attachOkSection(
    content: any,
    activeSources: Set<string>,
    sec: RawSection,
    sliced: ReturnType<typeof safeSliceByOffset>,
  ): void {
    const common = {
      content: sliced.content,
      length: sliced.length,
      originalLength: sliced.totalLength,
      totalLength: sliced.totalLength,
      offset: sliced.offset,
      lengthUnit: sliced.lengthUnit,
      truncated: sliced.truncated,
      hasMore: sliced.hasMore,
      ...(sliced.nextOffset !== undefined ? { nextOffset: sliced.nextOffset } : {}),
      status: "ok" as ContentStatus,
      source: sec.source,
    };

    if (sec.kind === "abstract") {
      content.abstract = { ...sec.meta, ...common };
      activeSources.add("abstract");
    } else if (sec.kind === "attachment") {
      if (!content.attachments) content.attachments = [];
      content.attachments.push({
        ...sec.meta,
        ...common,
        extractedAt: new Date().toISOString(),
      });
      activeSources.add("attachments");
    } else if (sec.kind === "note") {
      if (!content.notes) content.notes = [];
      const { rawHtml, ...noteMeta } = sec.meta;
      const includeRawHtml = !sliced.truncated && sliced.offset === 0;
      content.notes.push({
        ...noteMeta,
        ...common,
        ...(includeRawHtml ? { htmlContent: rawHtml } : { htmlContentLength: rawHtml?.length ?? 0 }),
      });
      activeSources.add("notes");
    } else if (sec.kind === "webpage") {
      content.webpage = {
        ...sec.meta,
        ...common,
        extractedAt: new Date().toISOString(),
      };
      activeSources.add("webpage");
    }
  }

  private formatNonOkAttachment(sec: RawSection): any {
    return {
      ...sec.meta,
      content: "",
      length: 0,
      originalLength: 0,
      totalLength: 0,
      offset: 0,
      lengthUnit: "utf16",
      truncated: false,
      hasMore: false,
      status: sec.status,
      ...(sec.statusReason ? { statusReason: sec.statusReason } : {}),
      source: sec.source,
      extractionMethod: sec.status,
      extractedAt: new Date().toISOString(),
      ...(
        sec.error && !this.omitAttachmentPaths ? { error: sec.error } : {}
      ),
    };
  }

  private formatNonOkNote(sec: RawSection): any {
    const { rawHtml, ...noteMeta } = sec.meta;
    return {
      ...noteMeta,
      content: "",
      htmlContent: rawHtml ?? "",
      length: 0,
      originalLength: 0,
      totalLength: 0,
      offset: 0,
      lengthUnit: "utf16",
      truncated: false,
      hasMore: false,
      status: sec.status,
      ...(sec.statusReason ? { statusReason: sec.statusReason } : {}),
      source: sec.source,
    };
  }

  private resolveAggregateStatus(hasAnyOk: boolean, allSections: RawSection[]): ContentStatus {
    if (hasAnyOk) return "ok";
    const priority: ContentStatus[] = ["read_error", "missing_file", "unindexed", "empty", "skipped"];
    for (const status of priority) {
      if (allSections.some((s) => s.status === status)) return status;
    }
    return "empty";
  }

  private firstNonOkReason(allSections: RawSection[]): string {
    const priority: ContentStatus[] = ["read_error", "missing_file", "unindexed", "empty", "skipped"];
    for (const status of priority) {
      const match = allSections.find((s) => s.status === status && s.statusReason);
      if (match?.statusReason) return match.statusReason;
    }
    return "no_content_sources";
  }

  private resolveBudget(
    modeConfig: any,
    contentControl?: ContentControl,
    pagination?: ContentPaginationOptions,
  ): number {
    const explicitMax = pagination?.maxLength ?? contentControl?.maxContentLength;
    let budget = explicitMax && explicitMax > 0 ? explicitMax : modeConfig.maxContentLength;
    if (pagination?.maxTokens && pagination.maxTokens > 0) {
      const tokenChars = Math.max(1, Math.floor(pagination.maxTokens * 3.5));
      budget = budget > 0 ? Math.min(budget, tokenChars) : tokenChars;
    }
    return budget;
  }

  private extractAbstract(item: any): string | null {
    try {
      const abstract = item.getField("abstractNote");
      return abstract && abstract.trim().length > 0 ? abstract.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * Original mode validates every child source of a parent item (all
   * attachments and notes, including excluded and over-limit ones) before any
   * body is read. Validation errors are thrown from here, outside the
   * per-source read error handling, so they can never be swallowed.
   */
  private async originalChildPlan(
    item: any,
    libraryID: number,
  ): Promise<{ attachments: Map<number, any>; notes: Map<number, any> }> {
    const target = this.originalTarget;
    if (!target) throw new Error(CONTENT_COVERAGE_ERRORS.targetIdentity);
    const attachments = new Map<number, any>();
    const notes = new Map<number, any>();
    const attachmentIDs = await enumerateChildIDs(item, "attachments", libraryID);
    for (const id of attachmentIDs) {
      const attachment = await loadValidatedChildAttachment(
        id,
        item,
        target.identity,
        libraryID,
        "regular_item",
      );
      this.originalRegistry?.register(attachment.id, String(attachment.key), libraryID);
      attachments.set(id, attachment);
    }
    const noteIDs = await enumerateChildIDs(item, "notes", libraryID);
    for (const id of noteIDs) {
      const note = await loadValidatedChildNote(id, item, target.identity, libraryID);
      this.originalRegistry?.register(note.id, this.noteMetaSafe(note).noteKey, libraryID);
      notes.set(id, note);
    }
    return { attachments, notes };
  }

  /**
   * Single webpage-snapshot reader for both paths. In original mode the body
   * comes from the original reader (storage gate, strict decoding, no local
   * paths); the cache mode pipeline stays exactly as before.
   */
  private async readWebpageSnapshot(
    attachment: any,
    basics: ReturnType<UnifiedContentExtractor["readAttachmentBasics"]>,
    attachmentSource: AttachmentSourceMode,
  ): Promise<{
    status: "ok" | "empty" | "missing_file" | "read_error" | "skipped" | "unindexed";
    statusReason?: string;
    text: string;
    source: "webpage_snapshot" | "none";
    error?: string;
    meta?: Record<string, any>;
  }> {
    if (attachmentSource === "original") {
      const section = await this.readOriginalAttachmentSection(attachment, basics);
      if (section.status !== "ok") {
        return {
          status: section.status,
          ...(section.statusReason ? { statusReason: section.statusReason } : {}),
          text: "",
          source: section.status === "empty" ? "webpage_snapshot" : "none",
          ...(section.error && !this.omitAttachmentPaths ? { error: section.error } : {}),
        };
      }
      return { status: "ok", text: section.text, source: "webpage_snapshot" };
    }
    const read = await this.readTextFile(basics.filePath, basics.charset || "utf-8");
    if (!read.ok) {
      return {
        status: read.status,
        statusReason: read.reason,
        text: "",
        source: "none",
        ...(read.error ? { error: read.error } : {}),
      };
    }
    const formatted = this.formatHTMLString(read.text);
    if (!formatted.text || formatted.text.trim().length === 0) {
      return { status: "empty", statusReason: "empty_html_content", text: "", source: "webpage_snapshot" };
    }
    return {
      status: "ok",
      text: formatted.text,
      source: "webpage_snapshot",
      meta: this.htmlFormatMeta(formatted),
    };
  }

  private async collectAttachments(
    item: any,
    options: Required<ContentIncludeOptions>,
    modeConfig: any,
    attachmentSource: AttachmentSourceMode = "cache",
    validated?: Map<number, any>,
  ): Promise<{ collected: RawSection[]; overflowSkipped: RawSection[] }> {
    const collected: RawSection[] = [];
    const overflowSkipped: RawSection[] = [];
    const attachmentIDs: number[] = item.getAttachments() || [];

    const maxAtt = modeConfig.maxAttachments;
    const limitedIDs = maxAtt > 0 ? attachmentIDs.slice(0, maxAtt) : attachmentIDs;
    const overflowIDs = maxAtt > 0 ? attachmentIDs.slice(maxAtt) : [];

    for (const attachmentID of limitedIDs) {
      try {
        // Original mode only trusts the pre-validated child plan.
        const attachment = validated
          ? validated.get(attachmentID)
          : Zotero.Items.get(attachmentID);
        if (!attachment) continue;
        const contentType = attachment.attachmentContentType || "";
        const pdf = this.isPDF(attachment, contentType);
        const basics = this.readAttachmentBasics(attachment);
        const cacheBacked =
          attachmentSource === "cache"
            ? this.isPDF(attachment, contentType) || this.isCachedMime(contentType)
            : this.isCacheBackedBasics(basics);
        if (attachmentSource === "original" && !cacheBacked) {
          // Non-cache-backed originals follow include.attachments exactly like
          // the cache path does; an excluded source is never read.
          if (!options.attachments) continue;
          collected.push(
            await this.readRawAttachmentCoverage(attachment, options.pdf, attachmentSource),
          );
          continue;
        }

        if (pdf && !options.pdf) {
          collected.push({
            kind: "attachment",
            status: "skipped",
            statusReason: "excluded_by_include_pdf",
            source: "none",
            text: "",
            meta: this.baseAttachmentMeta(attachment, "skipped"),
          });
          continue;
        }
        if (!pdf && !options.attachments) {
          continue;
        }

        collected.push(await this.readRawAttachment(attachment, options.pdf));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        ztoolkit.log(`[UnifiedContentExtractor] Error inspecting attachment ${attachmentID}: ${msg}`, "warn");
      }
    }

    for (const attachmentID of overflowIDs) {
      try {
        const attachment = validated
          ? validated.get(attachmentID)
          : Zotero.Items.get(attachmentID);
        if (!attachment) continue;
        overflowSkipped.push({
          kind: "attachment",
          status: "skipped",
          statusReason: "max_attachments_limit",
          source: "none",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "skipped"),
        });
      } catch {
        // Ignore unavailable attachment metadata in overflow reporting
      }
    }

    return { collected, overflowSkipped };
  }

  private collectNotes(
    item: any,
    modeConfig: any,
    validated?: Map<number, any>,
  ): { collected: RawSection[]; overflowSkipped: RawSection[] } {
    const collected: RawSection[] = [];
    const overflowSkipped: RawSection[] = [];
    const noteIDs: number[] = item.getNotes() || [];

    const maxNotes = modeConfig.maxNotes;
    const limitedIDs = maxNotes > 0 ? noteIDs.slice(0, maxNotes) : noteIDs;
    const overflowIDs = maxNotes > 0 ? noteIDs.slice(maxNotes) : [];

    for (const noteID of limitedIDs) {
      try {
        const note = validated ? validated.get(noteID) : Zotero.Items.get(noteID);
        if (!note) continue;
        const sec = this.readRawNote(note);
        if (sec) collected.push(sec);
      } catch (error) {
        ztoolkit.log(`[UnifiedContentExtractor] Error collecting note ${noteID}: ${error}`, "warn");
      }
    }

    for (const noteID of overflowIDs) {
      try {
        const note = validated ? validated.get(noteID) : Zotero.Items.get(noteID);
        if (!note || !note.isNote()) continue;
        overflowSkipped.push({
          kind: "note",
          status: "skipped",
          statusReason: "max_notes_limit",
          source: "none",
          text: "",
          meta: {
            noteKey: note.key,
            title: note.getNoteTitle() || "Untitled Note",
            dateModified: note.dateModified,
            type: "note",
          },
        });
      } catch {
        // Ignore unavailable note metadata in overflow reporting
      }
    }

    return { collected, overflowSkipped };
  }

  private readRawNote(note: any): RawSection | null {
    if (!note || !note.isNote()) return null;
    const noteHtml = note.getNote() || "";
    const baseMeta = {
      noteKey: note.key,
      title: note.getNoteTitle() || "Untitled Note",
      dateModified: note.dateModified,
      type: "note",
      rawHtml: noteHtml,
    };

    if (noteHtml.trim().length === 0) {
      return {
        kind: "note",
        status: "empty",
        statusReason: "empty_note",
        source: "note",
        text: "",
        meta: baseMeta,
      };
    }

    const settings = MCPSettingsService.getEffectiveSettings();
    const plainText = TextFormatter.htmlToText(noteHtml, {
      preserveParagraphs: settings.preserveFormatting,
      preserveHeadings: settings.preserveHeadings,
      preserveLists: settings.preserveLists,
      preserveEmphasis: settings.preserveEmphasis,
    });

    if (!plainText || plainText.trim().length === 0) {
      return {
        kind: "note",
        status: "empty",
        statusReason: "empty_formatted_note",
        source: "note",
        text: "",
        meta: baseMeta,
      };
    }

    return {
      kind: "note",
      status: "ok",
      source: "note",
      text: plainText,
      meta: baseMeta,
    };
  }

  private async collectWebpage(
    item: any,
    skipKeys: Set<string>,
    attachmentSource: AttachmentSourceMode = "cache",
    validated?: Map<number, any>,
  ): Promise<RawSection | null> {
    try {
      const url = item.getField("url");
      if (!url) return null;

      const attachmentIDs: number[] = item.getAttachments() || [];
      for (const attachmentID of attachmentIDs) {
        const attachment = validated
          ? validated.get(attachmentID)
          : Zotero.Items.get(attachmentID);
        if (!attachment || skipKeys.has(attachment.key)) continue;
        const contentType = attachment.attachmentContentType || "";
        if (!contentType.includes("html")) continue;
        const basics = this.readAttachmentBasics(attachment);
        const read = await this.readWebpageSnapshot(
          attachment,
          basics,
          attachmentSource,
        );
        const meta = {
          url,
          filename: basics.filename,
          ...(this.omitAttachmentPaths ? {} : { filePath: basics.filePath }),
          type: "webpage_snapshot",
          ...(read.status === "ok" ? read.meta || {} : {}),
        };
        if (read.status !== "ok") {
          return {
            kind: "webpage",
            status: read.status as RawSection["status"],
            ...(read.statusReason ? { statusReason: read.statusReason } : {}),
            source: read.source,
            text: "",
            ...(read.error ? { error: read.error } : {}),
            meta,
          };
        }
        return {
          kind: "webpage",
          status: "ok",
          source: read.source,
          text: read.text,
          meta,
        };
      }
      return null;
    } catch (error) {
      // Validation errors and unexpected failures in original mode must reach
      // the caller instead of being swallowed into a partial response.
      if (attachmentSource === "original") throw error;
      ztoolkit.log("[UnifiedContentExtractor] Error extracting webpage content", "error");
      return null;
    }
  }

  // Set for the whole request when original-file reads are requested: such
  // responses carry no local paths in any branch, including failures.
  private omitAttachmentPaths = false;
  // Strictly validated target and child identities for original-file reads,
  // independent of whether coverage is reported.
  private originalTarget: { identity: TargetIdentity; kind: "regular_item" | "note" | "attachment" } | null = null;
  private originalRegistry: SourceIdentityRegistry | null = null;

  private prepareOriginalRequest(
    item: any,
    requestedKey: string,
    libraryID: number,
  ): void {
    this.omitAttachmentPaths = true;
    this.originalTarget = validateContentTarget(item, libraryID, requestedKey);
    this.originalRegistry = createSourceIdentityRegistry();
    this.originalRegistry.register(
      this.originalTarget.identity.id,
      this.originalTarget.identity.key,
      libraryID,
    );
  }

  private baseAttachmentMeta(attachment: any, extractionMethod: string): Record<string, any> {
    const filePath = attachment.getFilePath() || "";
    const contentType = attachment.attachmentContentType || "";
    return {
      attachmentKey: attachment.key,
      filename: attachment.attachmentFilename || "",
      ...(this.omitAttachmentPaths ? {} : { filePath }),
      contentType,
      type: this.categorizeAttachmentType(contentType),
      extractionMethod,
    };
  }

  /**
   * Read an attachment into a status-tagged RawSection without auto-parsing PDFs.
   */
  private async readRawAttachment(
    attachment: any,
    includePdf: boolean,
    attachmentSource: AttachmentSourceMode = "cache",
  ): Promise<RawSection> {
    const basics = this.readAttachmentBasics(attachment);
    // Original mode reads the attachment's own stored file for everything that
    // is not cache-backed; PDF and EPUB keep the existing fulltext-cache path.
    if (attachmentSource === "original" && !this.isCacheBackedBasics(basics)) {
      return await this.readOriginalAttachmentSection(attachment, basics);
    }
    const filePath = attachment.getFilePath() || "";
    const contentType = attachment.attachmentContentType || "";
    const charset = attachment.attachmentCharset || "utf-8";

    if (this.isPDF(attachment, contentType) || this.isCachedMime(contentType)) {
      if (!includePdf) {
        return {
          kind: "attachment",
          status: "skipped",
          statusReason: "excluded_by_include_pdf",
          source: "none",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "skipped"),
        };
      }
      return await this.readCachedAttachment(attachment, filePath);
    }

    if (this.isHTML(contentType)) {
      const read = await this.readTextFile(filePath, charset);
      if (!read.ok) {
        return {
          kind: "attachment",
          status: read.status,
          statusReason: read.reason,
          source: "none",
          text: "",
          error: read.error,
          meta: this.baseAttachmentMeta(attachment, read.status),
        };
      }
      const formatted = this.formatHTMLString(read.text);
      if (!formatted.text || formatted.text.trim().length === 0) {
        return {
          kind: "attachment",
          status: "empty",
          statusReason: "empty_html_content",
          source: "html_file",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "html_parsing"),
        };
      }
      return {
        kind: "attachment",
        status: "ok",
        source: "html_file",
        text: formatted.text,
        meta: {
          ...this.baseAttachmentMeta(attachment, "html_parsing"),
          ...this.htmlFormatMeta(formatted),
        },
      };
    }

    if (this.isText(contentType)) {
      const read = await this.readTextFile(filePath, charset);
      if (!read.ok) {
        return {
          kind: "attachment",
          status: read.status,
          statusReason: read.reason,
          source: "none",
          text: "",
          error: read.error,
          meta: this.baseAttachmentMeta(attachment, read.status),
        };
      }
      if (!read.text || read.text.trim().length === 0) {
        return {
          kind: "attachment",
          status: "empty",
          statusReason: "empty_text_file",
          source: "file",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "text_reading"),
        };
      }
      return {
        kind: "attachment",
        status: "ok",
        source: "file",
        text: read.text,
        meta: this.baseAttachmentMeta(attachment, "text_reading"),
      };
    }

    return {
      kind: "attachment",
      status: "skipped",
      statusReason: "unsupported_content_type",
      source: "none",
      text: "",
      meta: this.baseAttachmentMeta(attachment, "skipped"),
    };
  }

  /**
   * Read existing Zotero fulltext cache for PDF/cached attachments without triggering indexing.
   */
  private async readCachedAttachment(attachment: any, filePath: string): Promise<RawSection> {
    const cacheFile = Zotero.FullText?.getItemCacheFile?.(attachment);
    const cachePath: string | undefined = cacheFile?.path;

    if (filePath) {
      const exists = await this.checkPathExists(filePath);
      if (!exists) {
        return {
          kind: "attachment",
          status: "missing_file",
          statusReason: "file_not_found",
          source: "none",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "missing_file"),
        };
      }
    } else if (!cachePath || !(await this.checkCacheExists(cacheFile))) {
      return {
        kind: "attachment",
        status: "missing_file",
        statusReason: "no_file_path",
        source: "none",
        text: "",
        meta: this.baseAttachmentMeta(attachment, "missing_file"),
      };
    }

    if (!cachePath) {
      return {
        kind: "attachment",
        status: "unindexed",
        statusReason: "no_fulltext_cache",
        source: "none",
        text: "",
        meta: this.baseAttachmentMeta(attachment, "unindexed"),
      };
    }

    const cacheExists = await this.checkCacheExists(cacheFile);
    if (!cacheExists) {
      return {
        kind: "attachment",
        status: "unindexed",
        statusReason: "cache_file_missing",
        source: "none",
        text: "",
        meta: this.baseAttachmentMeta(attachment, "unindexed"),
      };
    }

    try {
      const cached =
        typeof IOUtils !== "undefined" && IOUtils.readUTF8
          ? await IOUtils.readUTF8(cachePath)
          : await Zotero.File.getContentsAsync(cachePath, "utf-8");
      const text = typeof cached === "string" ? cached : String(cached ?? "");
      if (text.trim().length === 0) {
        return {
          kind: "attachment",
          status: "empty",
          statusReason: "empty_fulltext_cache",
          source: "fulltext_cache",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "fulltext_cache"),
        };
      }
      return {
        kind: "attachment",
        status: "ok",
        source: "fulltext_cache",
        text,
        meta: this.baseAttachmentMeta(attachment, "fulltext_cache"),
      };
    } catch (error) {
      if (this.isNotFoundError(error)) {
        return {
          kind: "attachment",
          status: "unindexed",
          statusReason: "cache_file_missing",
          source: "none",
          text: "",
          meta: this.baseAttachmentMeta(attachment, "unindexed"),
        };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return {
        kind: "attachment",
        status: "read_error",
        statusReason: "cache_read_failed",
        source: "none",
        text: "",
        error: msg,
        meta: this.baseAttachmentMeta(attachment, "read_error"),
      };
    }
  }

  private async checkPathExists(filePath: string): Promise<boolean> {
    if (!filePath) return false;
    if (typeof IOUtils !== "undefined" && IOUtils.exists) {
      try {
        return await IOUtils.exists(filePath);
      } catch {
        return true;
      }
    }
    if (typeof Zotero?.File?.pathToFile === "function") {
      try {
        return Boolean(Zotero.File.pathToFile(filePath)?.exists());
      } catch {
        return true;
      }
    }
    return true;
  }

  private async checkCacheExists(cacheFile: any): Promise<boolean> {
    if (!cacheFile?.path) return false;
    if (typeof IOUtils !== "undefined" && IOUtils.exists) {
      try {
        return await IOUtils.exists(cacheFile.path);
      } catch {
        return true;
      }
    }
    if (typeof cacheFile.exists === "function") {
      try {
        return Boolean(cacheFile.exists());
      } catch {
        return true;
      }
    }
    return true;
  }

  private isNotFoundError(error: any): boolean {
    const name = error?.name || "";
    const code = error?.code || "";
    const msg = error instanceof Error ? error.message : String(error ?? "");
    return (
      name === "NotFoundError" ||
      code === "ENOENT" ||
      /not\s*found|NS_ERROR_FILE_NOT_FOUND|no such file/i.test(msg)
    );
  }

  private async readTextFile(
    filePath: string,
    charset: string = "utf-8",
  ): Promise<
    | { ok: true; text: string }
    | { ok: false; status: "missing_file" | "read_error"; reason: string; error?: string }
  > {
    if (!filePath) {
      return { ok: false, status: "missing_file", reason: "no_file_path" };
    }
    const exists = await this.checkPathExists(filePath);
    if (!exists) {
      return { ok: false, status: "missing_file", reason: "file_not_found" };
    }
    try {
      const content =
        typeof Zotero?.File?.getContentsAsync === "function"
          ? await Zotero.File.getContentsAsync(filePath, charset)
          : await IOUtils.readUTF8(filePath);
      return { ok: true, text: typeof content === "string" ? content : String(content ?? "") };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (this.isNotFoundError(error)) {
        return { ok: false, status: "missing_file", reason: "file_not_found", error: msg };
      }
      if (!this.omitAttachmentPaths) {
        ztoolkit.log(`[UnifiedContentExtractor] Error reading file ${filePath}: ${msg}`, "error");
      }
      return { ok: false, status: "read_error", reason: "file_read_failed", error: msg };
    }
  }

  private formatHTMLString(htmlContent: string): FormattedHtml {
    if (!htmlContent) return { text: "", chunked: false, chunkCount: 0 };
    const settings = MCPSettingsService.getEffectiveSettings();
    const options = {
      preserveParagraphs: settings.preserveFormatting,
      preserveHeadings: settings.preserveHeadings,
      preserveLists: settings.preserveLists,
      preserveEmphasis: settings.preserveEmphasis,
    };

    if (htmlContent.length <= MAX_HTML_PARSE_CHARS) {
      return {
        text: TextFormatter.htmlToText(htmlContent, options),
        chunked: false,
        chunkCount: 1,
      };
    }
    return this.formatLargeHtml(htmlContent, options);
  }

  /**
   * Format oversized HTML without dropping its tail.
   *
   * The document is split into deterministic, bounded chunks at tag/whitespace
   * boundaries (never inside a surrogate pair), each chunk is formatted, and the
   * pieces are concatenated back in order. Chunk boundaries depend only on the
   * raw input, so UTF-16 offsets stay stable across paginated calls while the
   * parser working set stays bounded.
   */
  private formatLargeHtml(
    htmlContent: string,
    options: {
      preserveParagraphs: boolean;
      preserveHeadings: boolean;
      preserveLists: boolean;
      preserveEmphasis: boolean;
    },
  ): FormattedHtml {
    // Strip non-content blocks once, so a chunk boundary can never fall inside
    // <script>/<style>/comment content and leak it into the text stream.
    const content = TextFormatter.stripNonContentBlocks(htmlContent);
    let output = "";
    let pendingSeparator = "";
    let firstPiece = true;
    let chunkCount = 0;
    let start = 0;

    while (start < content.length) {
      const isLast = start + HTML_FORMAT_CHUNK_CHARS >= content.length;
      let end = isLast ? content.length : start + HTML_FORMAT_CHUNK_CHARS;
      let separatorAfter = "";
      if (!isLast) {
        const boundary = this.findHtmlChunkBoundary(content, start, end);
        end = this.ensureOutsideTag(content, boundary.end);
        separatorAfter = boundary.separator;
      }
      if (end <= start) {
        end = Math.min(content.length, start + 1);
      }

      const piece = TextFormatter.htmlToText(content.slice(start, end), options);
      chunkCount++;
      if (piece.length > 0) {
        output += firstPiece ? piece : pendingSeparator + piece;
        firstPiece = false;
        pendingSeparator = separatorAfter;
      }
      start = end;
    }

    ztoolkit.log(
      `[UnifiedContentExtractor] Formatted ${htmlContent.length} chars of HTML in ${chunkCount} bounded chunks`,
    );
    return { text: output, chunked: true, chunkCount };
  }

  /**
   * Pick a chunk boundary at or before `limit`, preferring block-level tag ends,
   * then newlines, then whitespace, then any tag end. Falls back to a
   * surrogate-safe cut. The returned separator is inserted between the formatted
   * pieces so adjacent blocks are not glued together.
   */
  private findHtmlChunkBoundary(
    content: string,
    start: number,
    limit: number,
  ): { end: number; separator: string } {
    const from = Math.max(start + 1, limit - HTML_CHUNK_BOUNDARY_LOOKBACK);
    const window = content.slice(from, limit);

    const blockEnd = this.lastMatchEnd(
      window,
      /<\/(?:p|div|section|article|li|ul|ol|h[1-6]|tr|td|blockquote|table)\s*>|<br\s*\/?>/gi,
    );
    if (blockEnd > 0) return { end: from + blockEnd, separator: "\n" };

    const newlineEnd = window.lastIndexOf("\n") + 1;
    if (newlineEnd > 0) return { end: from + newlineEnd, separator: "\n" };

    const spaceEnd = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\t")) + 1;
    if (spaceEnd > 0) return { end: from + spaceEnd, separator: "" };

    const tagEnd = window.lastIndexOf(">") + 1;
    if (tagEnd > 0) return { end: from + tagEnd, separator: "" };

    return { end: safeSliceByOffset(content, start, limit - start).end, separator: "" };
  }

  /**
   * Never end a chunk inside a tag. A boundary that falls inside a huge
   * attribute (for example a multi-megabyte data: URI) would otherwise expose
   * the attribute value as text once the chunk is parsed on its own.
   */
  private ensureOutsideTag(content: string, end: number): number {
    if (end >= content.length) return end;
    const lastOpen = content.lastIndexOf("<", end - 1);
    const lastClose = content.lastIndexOf(">", end - 1);
    if (lastOpen <= lastClose) return end;
    const nextClose = content.indexOf(">", end);
    return nextClose === -1 ? end : nextClose + 1;
  }

  private lastMatchEnd(text: string, pattern: RegExp): number {
    let end = -1;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      end = match.index + match[0].length;
      if (match[0].length === 0) pattern.lastIndex++;
    }
    return end;
  }

  private htmlFormatMeta(formatted: FormattedHtml): Record<string, any> {
    return formatted.chunked
      ? { htmlFormatMode: "chunked", htmlChunkCount: formatted.chunkCount }
      : {};
  }

  private isPDF(attachment: any, contentType: string): boolean {
    if (contentType && contentType.includes("pdf")) {
      return true;
    }
    const filename = attachment.attachmentFilename || "";
    if (filename.toLowerCase().endsWith(".pdf")) {
      return true;
    }
    const path = attachment.getFilePath() || "";
    if (path.toLowerCase().endsWith(".pdf")) {
      return true;
    }
    return false;
  }

  private isCachedMime(contentType: string): boolean {
    try {
      return Boolean(contentType && Zotero.FullText?.isCachedMIMEType?.(contentType));
    } catch {
      return false;
    }
  }

  private isHTML(contentType: string): boolean {
    return !!(contentType && (contentType.includes("html") || contentType.includes("xml")));
  }

  /**
   * Office Open XML containers (DOCX/XLSX/PPTX) and legacy Word documents are
   * not text formats. Their MIME type contains "xml", so the legacy HTML
   * matcher would otherwise read binary archives as HTML. Coverage mode marks
   * them unsupported instead of claiming readable text.
   */
  private isUnsupportedDocumentAttachment(
    basics: { contentType: string; filename: string; filePath: string },
  ): boolean {
    const ct = (basics.contentType || "").toLowerCase();
    if (
      ct.includes("wordprocessingml") ||
      ct.includes("spreadsheetml") ||
      ct.includes("presentationml") ||
      ct.includes("msword")
    ) {
      return true;
    }
    const name = (basics.filename || "").toLowerCase();
    const path = (basics.filePath || "").toLowerCase();
    for (const suffix of [".docx", ".doc", ".xlsx", ".pptx"]) {
      if (name.endsWith(suffix) || path.endsWith(suffix)) return true;
    }
    return false;
  }

  private isText(contentType: string): boolean {
    return !!(contentType && contentType.includes("text") && !contentType.includes("html"));
  }

  private categorizeAttachmentType(contentType: string): string {
    if (!contentType) return "unknown";
    if (contentType.includes("pdf")) return "pdf";
    if (contentType.includes("html")) return "html";
    if (contentType.includes("text")) return "text";
    if (contentType.includes("word") || contentType.includes("document")) return "document";
    return "other";
  }

  private readAttachmentBasics(attachment: any): {
    key: string;
    contentType: string;
    filename: string;
    charset: string;
    filePath: string;
    isPdf: boolean;
    type: string;
  } {
    let key = "";
    let contentType = "";
    let filename = "";
    let charset = "utf-8";
    let filePath = "";
    try {
      if (typeof attachment?.key === "string") key = attachment.key;
    } catch {
      key = "";
    }
    try {
      const value = attachment?.attachmentContentType;
      if (typeof value === "string") contentType = value;
    } catch {
      contentType = "";
    }
    try {
      const value = attachment?.attachmentFilename;
      if (typeof value === "string") filename = value;
    } catch {
      filename = "";
    }
    try {
      const value = attachment?.attachmentCharset;
      if (typeof value === "string" && value) charset = value;
    } catch {
      charset = "utf-8";
    }
    try {
      const value =
        typeof attachment?.getFilePath === "function"
          ? attachment.getFilePath()
          : "";
      if (typeof value === "string") filePath = value;
    } catch {
      filePath = "";
    }
    const isPdf =
      contentType.includes("pdf") ||
      filename.toLowerCase().endsWith(".pdf") ||
      filePath.toLowerCase().endsWith(".pdf");
    return {
      key,
      contentType,
      filename,
      charset,
      filePath,
      isPdf,
      type: this.categorizeAttachmentType(contentType),
    };
  }

  private attachmentMetaSafe(
    attachment: any,
    extractionMethod: string,
    basics = this.readAttachmentBasics(attachment),
  ): Record<string, any> {
    try {
      return this.baseAttachmentMeta(attachment, extractionMethod);
    } catch {
      return {
        attachmentKey: basics.key,
        filename: basics.filename,
        ...(this.omitAttachmentPaths ? {} : { filePath: basics.filePath }),
        contentType: basics.contentType,
        type: basics.type,
        extractionMethod,
      };
    }
  }

  private noteMetaSafe(note: any): Record<string, any> {
    let noteKey = "";
    try {
      if (typeof note?.key === "string") noteKey = note.key;
    } catch {
      noteKey = "";
    }
    let title = "";
    try {
      if (typeof note?.getNoteTitle === "function") {
        title = note.getNoteTitle() || "";
      }
    } catch {
      title = "";
    }
    let dateModified = "";
    try {
      if (typeof note?.dateModified === "string") {
        dateModified = note.dateModified;
      }
    } catch {
      dateModified = "";
    }
    return {
      noteKey,
      title: title || "Untitled Note",
      dateModified,
      type: "note",
    };
  }

  private async readRawAttachmentCoverage(
    attachment: any,
    includePdf: boolean,
    attachmentSource: AttachmentSourceMode = "cache",
  ): Promise<RawSection> {
    try {
      return await this.readRawAttachment(attachment, includePdf, attachmentSource);
    } catch (error) {
      const basics = this.readAttachmentBasics(attachment);
      const msg = error instanceof Error ? error.message : String(error);
      return {
        kind: "attachment",
        status: "read_error",
        statusReason: "attachment_read_failed",
        source: "none",
        text: "",
        error: msg,
        meta: this.attachmentMetaSafe(attachment, "read_error", basics),
      };
    }
  }

  private nativeFlag(attachment: any, method: string): boolean | null {
    try {
      const fn = attachment?.[method];
      if (typeof fn !== "function") return null;
      const value = fn.call(attachment);
      return typeof value === "boolean" ? value : null;
    } catch {
      return null;
    }
  }

  private isCacheBackedBasics(basics: {
    isPdf: boolean;
    contentType: string;
  }): boolean {
    return basics.isPdf || /epub/i.test(basics.contentType || "");
  }

  /**
   * Bridge to the read-only original-file readers. Never accepts a caller path:
   * only the attachment's own stored file path is used.
   */
  private async readOriginalAttachmentSection(
    attachment: any,
    basics = this.readAttachmentBasics(attachment),
  ): Promise<RawSection> {
    // Storage identity comes from Zotero itself: the native link mode, the
    // native stored/linked predicates and the attachment's own storage
    // directory. No caller path and no hardcoded location is involved.
    const storageDirectory = (() => {
      try {
        return Zotero?.Attachments?.getStorageDirectory?.(attachment) ?? null;
      } catch {
        return null;
      }
    })();
    const storageRootDirectory = (() => {
      try {
        return storageDirectory?.parent ?? null;
      } catch {
        return null;
      }
    })();
    const pathOf = (entry: any): string | null => {
      try {
        return typeof entry?.path === "string" ? entry.path : null;
      } catch {
        return null;
      }
    };
    const boolFlagOf = (entry: any, method: string): boolean | null => {
      try {
        if (!entry || typeof entry[method] !== "function") return null;
        const value = entry[method]();
        return typeof value === "boolean" ? value : null;
      } catch {
        return null;
      }
    };
    const storageBasics = {
      ...basics,
      linkMode: (() => {
        try {
          const value = attachment?.attachmentLinkMode;
          return typeof value === "number" ? value : null;
        } catch {
          return null;
        }
      })(),
      isStored: this.nativeFlag(attachment, "isStoredFileAttachment"),
      isLinked: this.nativeFlag(attachment, "isLinkedFileAttachment"),
      storageDir: pathOf(storageDirectory),
      storageDirIsSymlink: boolFlagOf(storageDirectory, "isSymlink"),
      storageDirIsDirectory: boolFlagOf(storageDirectory, "isDirectory"),
      storageRoot: pathOf(storageRootDirectory),
      storageRootIsSymlink: boolFlagOf(storageRootDirectory, "isSymlink"),
      storageRootIsDirectory: boolFlagOf(storageRootDirectory, "isDirectory"),
    };
    const read = await readOriginalAttachment(storageBasics);
    return {
      kind: "attachment",
      status: read.status,
      ...(read.statusReason ? { statusReason: read.statusReason } : {}),
      source: read.source,
      text: read.text,
      ...(read.error ? { error: read.error } : {}),
      meta: {
        ...this.attachmentMetaSafe(attachment, read.extractionMethod, basics),
        format: read.format,
        formatSource: read.formatSource,
        scope: read.scope,
        uncoveredParts: read.uncoveredParts,
        ...(read.lineEndings ? { lineEndings: read.lineEndings } : {}),
      },
      // Format evidence is only claimed when a format was actually resolved;
      // conflicts and unresolved containers keep no format claim.
      ...(read.format
        ? {
            original: {
              format: read.format,
              formatSource: read.formatSource,
              scope: read.scope,
              uncoveredParts: read.uncoveredParts,
              ...(read.lineEndings ? { lineEndings: read.lineEndings } : {}),
            },
          }
        : {}),
    };
  }

  private readRawNoteCoverage(note: any): RawSection {
    try {
      const section = this.readRawNote(note);
      if (section) return section;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        kind: "note",
        status: "read_error",
        statusReason: "note_read_failed",
        source: "none",
        text: "",
        error: msg,
        meta: { ...this.noteMetaSafe(note), rawHtml: "" },
      };
    }
    return {
      kind: "note",
      status: "read_error",
      statusReason: "note_read_failed",
      source: "none",
      text: "",
      meta: { ...this.noteMetaSafe(note), rawHtml: "" },
    };
  }

  private makeSkippedAttachmentSection(
    attachment: any,
    statusReason: string,
    basics = this.readAttachmentBasics(attachment),
  ): RawSection {
    return {
      kind: "attachment",
      status: "skipped",
      statusReason,
      source: "none",
      text: "",
      meta: this.attachmentMetaSafe(attachment, "skipped", basics),
    };
  }

  private makeSkippedNoteSection(note: any, statusReason: string): RawSection {
    return {
      kind: "note",
      status: "skipped",
      statusReason,
      source: "none",
      text: "",
      meta: this.noteMetaSafe(note),
    };
  }

  private buildCoverageEntry(params: {
    sourceId: string;
    kind: "abstract" | "attachment" | "note";
    libraryID: number;
    key: string;
    contentType?: string;
    targetKey: string;
    targetKind: "regular_item" | "note" | "attachment";
    parent: { kind: any; key: string; libraryID: number } | null;
    relation: CoverageSource["relation"];
    access: "itemKey" | "attachmentKey";
    requested: boolean;
    selected: boolean;
    selection: CoverageSelection;
    selectionReason: string;
    readStatus: CoverageReadStatus;
    statusReason?: string;
    readSource: CoverageSource["read"]["source"];
    textLength: number;
    attempted?: boolean;
    index?: PdfIndexCoverage;
    original?: OriginalSectionEvidence;
  }): CoverageSource {
    const derived = deriveSourceCoverage({
      kind: params.kind,
      selection: params.selection,
      selectionReason: params.selectionReason,
      readStatus: params.readStatus,
      statusReason: params.statusReason,
      source: params.readSource,
      index: params.index,
      original: params.original
        ? {
            format: params.original.format,
            uncoveredParts: params.original.uncoveredParts,
          }
        : undefined,
    });
    const attempted =
      params.attempted !== undefined
        ? params.attempted
        : params.selected &&
          params.readStatus !== "skipped" &&
          params.readStatus !== "absent";
    return {
      sourceId: params.sourceId,
      kind: params.kind,
      libraryID: params.libraryID,
      key: params.key,
      ...(params.contentType !== undefined
        ? { contentType: params.contentType }
        : {}),
      targetKey: params.targetKey,
      targetKind: params.targetKind,
      parentKind: params.parent?.kind ?? null,
      parentKey: params.parent?.key ?? null,
      parentLibraryID: params.parent?.libraryID ?? null,
      relation: params.relation,
      access: params.access,
      requested: params.requested,
      selected: params.selected,
      selection: params.selection,
      selectionReason: params.selectionReason,
      read: {
        attempted,
        status: params.readStatus,
        ...(params.statusReason
          ? { statusReason: params.statusReason }
          : {}),
        source: params.readSource,
        textLength: params.textLength,
      },
      ...(params.index ? { index: params.index } : {}),
      ...(params.original
        ? {
            format: params.original.format,
            formatSource: params.original.formatSource,
            scope: params.original.scope,
            uncoveredParts: params.original.uncoveredParts,
            ...(params.original.lineEndings
              ? { lineEndings: params.original.lineEndings }
              : {}),
          }
        : {}),
      coverage: derived.coverage,
      reason: derived.reason,
      response: { inThisResponse: false, returnedLength: 0 },
    };
  }

  private makeCoveragePlaceholder(
    targetInfo: ContentCoverage["target"],
    effectiveMode: string,
    access: "itemKey" | "attachmentKey",
    options: Required<ContentIncludeOptions>,
    startOffset: number,
    enumeration: ContentCoverage["enumeration"],
    sources: CoverageSource[],
  ): ContentCoverage {
    return {
      version: 1,
      target: targetInfo,
      request: {
        mode: effectiveMode,
        access,
        include: {
          pdf: Boolean(options.pdf),
          attachments: Boolean(options.attachments),
          notes: Boolean(options.notes),
          abstract: Boolean(options.abstract),
          webpage: Boolean(options.webpage),
        },
        offset: startOffset,
      },
      enumeration,
      sources,
      counts: {
        total: 0,
        present: 0,
        requested: 0,
        selected: 0,
        readOk: 0,
        covered: 0,
        partial: 0,
        unknown: 0,
        unindexed: 0,
        missingFile: 0,
        empty: 0,
        readError: 0,
        excluded: 0,
        skippedLimit: 0,
        unsupported: 0,
        absent: 0,
      },
      index: {
        applicable: 0,
        complete: 0,
        partial: 0,
        unknown: 0,
        unindexed: 0,
        fullyIndexed: false,
      },
      status: "empty",
      reason: "no_content_sources",
      reasons: [],
      fullyCovered: false,
      response: {
        offset: startOffset,
        totalLength: 0,
        returnedLength: 0,
        hasMore: false,
        truncated: false,
        atEnd: true,
      },
    };
  }

  private async getItemContentWithCoverage(
    item: any,
    itemKey: string,
    include: ContentIncludeOptions = {},
    mode?: string,
    contentControl?: ContentControl,
    libraryID: number = Zotero.Libraries.userLibraryID,
    pagination?: ContentPaginationOptions,
    attachmentSource: AttachmentSourceMode = "cache",
  ): Promise<ContentResult> {
    const target = validateContentTarget(item, libraryID, itemKey);
    const identityRegistry = createSourceIdentityRegistry();
    identityRegistry.register(target.identity.id, target.identity.key, libraryID);
    const effectiveMode = mode || MCPSettingsService.get("content.mode");
    const modeConfig = this.getModeConfiguration(effectiveMode);
    const budget = this.resolveBudget(modeConfig, contentControl, pagination);
    const startOffset = Math.max(0, Math.floor(pagination?.offset ?? 0));
    const options: Required<ContentIncludeOptions> = {
      pdf: true,
      attachments: true,
      notes: true,
      abstract: true,
      webpage: modeConfig.includeWebpage,
      ...include,
    };

    const sources: CoverageSource[] = [];
    const sections: RawSection[] = [];
    const skippedAttachmentStatuses: RawSection[] = [];
    const skippedNoteStatuses: RawSection[] = [];
    const enumeration: ContentCoverage["enumeration"] = {
      abstract: { status: "not_applicable" },
      attachments: { status: "not_applicable", count: 0 },
      notes: { status: "not_applicable", count: 0 },
      webpage: { status: target.kind === "regular_item" ? "not_requested" : "not_applicable" },
    };
    let targetParent: ContentCoverage["target"]["parent"] = null;

    if (target.kind === "attachment") {
      const parent = await resolveAttachmentParent(item, libraryID);
      targetParent = parent
        ? { kind: parent.kind, key: parent.key, libraryID: parent.libraryID }
        : null;
      const basics = this.readAttachmentBasics(item);
      const sourceId = `attachment:${libraryID}:${target.identity.key}`;
      let selection: CoverageSelection = "selected";
      // The directly addressed object is read regardless of include flags; those
      // flags only govern sibling sources of an addressed parent.
      let selectionReason = "included_attachment_target";
      let requested = true;
      const raw =
        attachmentSource === "cache" && this.isUnsupportedDocumentAttachment(basics)
          ? this.makeSkippedAttachmentSection(
              item,
              "unsupported_content_type",
              basics,
            )
          : await this.readRawAttachmentCoverage(
              item,
              Boolean(options.pdf),
              attachmentSource,
            );
      if (
        raw.status === "skipped" &&
        raw.statusReason === "excluded_by_include_pdf"
      ) {
        selection = "excluded";
        selectionReason = "excluded_by_include_pdf";
        requested = false;
      }
      sections.push(raw);
      raw.sourceId = sourceId;
      const index = await readAttachmentIndexCoverage({
        attachment: item,
        isPdfAttachment: basics.isPdf,
        contentType: basics.contentType,
        readStatus: raw.status as CoverageReadStatus,
        readTextLength:
          raw.status === "ok" && raw.source === "fulltext_cache"
            ? raw.text.length
            : null,
      });
      const entry = this.buildCoverageEntry({
        sourceId,
        kind: "attachment",
        libraryID,
        key: target.identity.key,
        contentType: basics.contentType,
        targetKey: target.identity.key,
        targetKind: target.kind,
        parent,
        relation: parent ? "child_attachment" : "standalone_attachment",
        access: "itemKey",
        requested,
        selected: selection === "selected",
        selection,
        selectionReason,
        readStatus: raw.status as CoverageReadStatus,
        statusReason: raw.statusReason,
        readSource: raw.source,
        textLength: raw.status === "ok" ? raw.text.length : 0,
        index,
        original: raw.original,
      });
      sources.push(entry);
    } else if (target.kind === "note") {
      const parent = await resolveNoteParent(item, libraryID);
      targetParent = parent
        ? { kind: parent.kind, key: parent.key, libraryID: parent.libraryID }
        : null;
      const raw = this.readRawNoteCoverage(item);
      const sourceId = `note:${libraryID}:${target.identity.key}`;
      raw.sourceId = sourceId;
      sections.push(raw);
      const entry = this.buildCoverageEntry({
        sourceId,
        kind: "note",
        libraryID,
        key: target.identity.key,
        targetKey: target.identity.key,
        targetKind: target.kind,
        parent,
        relation: parent ? "child_note" : "standalone_note",
        access: "itemKey",
        requested: true,
        selected: true,
        selection: "selected",
        selectionReason: "included_note_target",
        readStatus: raw.status as CoverageReadStatus,
        statusReason: raw.statusReason,
        readSource: raw.source,
        textLength: raw.status === "ok" ? raw.text.length : 0,
      });
      sources.push(entry);
      const attEnum = await enumerateNoteAttachmentIDs(item, libraryID);
      const attEntries: CoverageSource[] = [];
      for (const attachmentID of attEnum.ids) {
        const attachment = await loadValidatedChildAttachment(
          attachmentID,
          item,
          target.identity,
          libraryID,
          "note",
        );
        const basics = this.readAttachmentBasics(attachment);
        const childKey = String(attachment.key);
        identityRegistry.register(attachment.id, childKey, libraryID);
        const index = await readAttachmentIndexCoverage({
          attachment,
          isPdfAttachment: basics.isPdf,
          contentType: basics.contentType,
          readStatus: "skipped",
        });
        attEntries.push(
          this.buildCoverageEntry({
            sourceId: `attachment:${libraryID}:${childKey}`,
            kind: "attachment",
            libraryID,
            key: childKey,
            contentType: basics.contentType,
            targetKey: target.identity.key,
            targetKind: target.kind,
            parent: { kind: "note", key: target.identity.key, libraryID },
            relation: "attachment_of_note",
            access: "itemKey",
            requested: false,
            selected: false,
            selection: "excluded",
            selectionReason: "excluded_note_target_attachments",
            readStatus: "skipped",
            statusReason: "excluded_note_target_attachments",
            readSource: "none",
            textLength: 0,
            index,
          }),
        );
      }
      sources.push(...attEntries);
      enumeration.attachments = {
        status: attEnum.status,
        count: attEnum.ids.length,
      };
    } else {
      // Regular item target: abstract, child attachments, child notes, optional webpage.
      const abstractId = `abstract:${libraryID}:${target.identity.key}`;
      let abstractPresent = false;
      let abstractText = "";
      let abstractReadError = false;
      try {
        const value = item.getField("abstractNote");
        if (typeof value === "string") {
          const trimmed = value.trim();
          if (trimmed.length > 0) {
            abstractPresent = true;
            abstractText = trimmed;
          }
        } else if (value !== undefined && value !== null && value !== false) {
          abstractReadError = true;
        }
      } catch {
        abstractReadError = true;
      }
      if (abstractReadError) {
        enumeration.abstract = { status: "error" };
        const entry = this.buildCoverageEntry({
          sourceId: abstractId,
          kind: "abstract",
          libraryID,
          key: target.identity.key,
          targetKey: target.identity.key,
          targetKind: target.kind,
          parent: null,
          relation: "field_of_target",
          access: "itemKey",
          requested: Boolean(options.abstract),
          selected: Boolean(options.abstract),
          selection: options.abstract ? "selected" : "excluded",
          selectionReason: options.abstract
            ? "included_abstract"
            : "excluded_by_include_abstract",
          readStatus: options.abstract ? "read_error" : "skipped",
          statusReason: options.abstract
            ? "abstract_read_failed"
            : "excluded_by_include_abstract",
          readSource: "none",
          textLength: 0,
          attempted: Boolean(options.abstract),
        });
        sources.push(entry);
      } else if (!abstractPresent) {
        enumeration.abstract = { status: "absent" };
        sources.push(
          this.buildCoverageEntry({
            sourceId: abstractId,
            kind: "abstract",
            libraryID,
            key: target.identity.key,
            targetKey: target.identity.key,
            targetKind: target.kind,
            parent: null,
            relation: "field_of_target",
            access: "itemKey",
            requested: Boolean(options.abstract),
            selected: false,
            selection: "absent",
            selectionReason: "no_abstract",
            readStatus: "absent",
            statusReason: "no_abstract",
            readSource: "none",
            textLength: 0,
            attempted: false,
          }),
        );
      } else if (!options.abstract) {
        enumeration.abstract = { status: "present" };
        sources.push(
          this.buildCoverageEntry({
            sourceId: abstractId,
            kind: "abstract",
            libraryID,
            key: target.identity.key,
            targetKey: target.identity.key,
            targetKind: target.kind,
            parent: null,
            relation: "field_of_target",
            access: "itemKey",
            requested: false,
            selected: false,
            selection: "excluded",
            selectionReason: "excluded_by_include_abstract",
            readStatus: "skipped",
            statusReason: "excluded_by_include_abstract",
            readSource: "none",
            textLength: 0,
            attempted: false,
          }),
        );
      } else {
        enumeration.abstract = { status: "present" };
        const section: RawSection = {
          kind: "abstract",
          status: "ok",
          source: "abstract",
          text: abstractText,
          meta: { type: "abstract" },
          sourceId: abstractId,
        };
        sections.push(section);
        sources.push(
          this.buildCoverageEntry({
            sourceId: abstractId,
            kind: "abstract",
            libraryID,
            key: target.identity.key,
            targetKey: target.identity.key,
            targetKind: target.kind,
            parent: null,
            relation: "field_of_target",
            access: "itemKey",
            requested: true,
            selected: true,
            selection: "selected",
            selectionReason: "included_abstract",
            readStatus: "ok",
            readSource: "abstract",
            textLength: abstractText.length,
          }),
        );
      }

      const attachmentIDs = await enumerateChildIDs(
        item,
        "attachments",
        libraryID,
      );
      enumeration.attachments = {
        status: "enumerated",
        count: attachmentIDs.length,
      };
      const attachmentDescriptors: Array<{
        attachment: any;
        key: string;
        basics: ReturnType<UnifiedContentExtractor["readAttachmentBasics"]>;
      }> = [];
      for (const attachmentID of attachmentIDs) {
        const attachment = await loadValidatedChildAttachment(
          attachmentID,
          item,
          target.identity,
          libraryID,
          "regular_item",
        );
        identityRegistry.register(attachment.id, String(attachment.key), libraryID);
        attachmentDescriptors.push({
          attachment,
          key: String(attachment.key),
          basics: this.readAttachmentBasics(attachment),
        });
      }

      const noteIDs = await enumerateChildIDs(item, "notes", libraryID);
      enumeration.notes = { status: "enumerated", count: noteIDs.length };
      const notes: any[] = [];
      for (const noteID of noteIDs) {
        const note = await loadValidatedChildNote(
          noteID,
          item,
          target.identity,
          libraryID,
        );
        identityRegistry.register(note.id, this.noteMetaSafe(note).noteKey, libraryID);
        notes.push(note);
      }

      const maxAttachments = modeConfig.maxAttachments;
      for (
        let indexPosition = 0;
        indexPosition < attachmentDescriptors.length;
        indexPosition++
      ) {
        const descriptor = attachmentDescriptors[indexPosition];
        const { attachment, key, basics } = descriptor;
        const sourceId = `attachment:${libraryID}:${key}`;
        const parentIdentity = {
          kind: "regular_item" as const,
          key: target.identity.key,
          libraryID,
        };
        // Active exclusion mirrors the legacy read gate: PDFs are governed by
        // include.pdf, non-PDF attachments by include.attachments, and any source
        // whose text must come from the fulltext cache (HTML snapshots, EPUB) is
        // additionally gated by include.pdf, exactly like the legacy read path.
        // Sources whose text must come from the fulltext cache (PDF, EPUB) stay
        // governed by include.pdf; in original mode every other format is read
        // from its own file and follows include.attachments only.
        const cachedText = isCachedTextMimeType(basics.contentType);
        const pdfGatedByCache =
          attachmentSource === "cache" || /epub/i.test(basics.contentType);
        const activelyExcludedReason = basics.isPdf
          ? !options.pdf
            ? "excluded_by_include_pdf"
            : null
          : !options.attachments
            ? "excluded_by_include_attachments"
            : cachedText && pdfGatedByCache && !options.pdf
              ? "excluded_by_include_pdf"
              : null;

        // Active exclusion outranks the mode cap: a source the caller did not
        // request is reported as excluded, never as skipped by the budget, so
        // callers can tell whether raising the budget would help.
        if (activelyExcludedReason !== null) {
          const reason = activelyExcludedReason;
          const indexInfo = await readAttachmentIndexCoverage({
            attachment,
            isPdfAttachment: basics.isPdf,
            contentType: basics.contentType,
            readStatus: "skipped",
          });
          sources.push(
            this.buildCoverageEntry({
              sourceId,
              kind: "attachment",
              libraryID,
              key,
              contentType: basics.contentType,
              targetKey: target.identity.key,
              targetKind: target.kind,
              parent: parentIdentity,
              relation: "child_of_target",
              access: "itemKey",
              requested: false,
              selected: false,
              selection: "excluded",
              selectionReason: reason,
              readStatus: "skipped",
              statusReason: reason,
              readSource: "none",
              textLength: 0,
              attempted: false,
              index: indexInfo,
            }),
          );
          continue;
        }

        if (maxAttachments > 0 && indexPosition >= maxAttachments) {
          const raw = this.makeSkippedAttachmentSection(
            attachment,
            "max_attachments_limit",
            basics,
          );
          raw.sourceId = sourceId;
          skippedAttachmentStatuses.push(raw);
          const indexInfo = await readAttachmentIndexCoverage({
            attachment,
            isPdfAttachment: basics.isPdf,
            contentType: basics.contentType,
            readStatus: "skipped",
          });
          sources.push(
            this.buildCoverageEntry({
              sourceId,
              kind: "attachment",
              libraryID,
              key,
              contentType: basics.contentType,
              targetKey: target.identity.key,
              targetKind: target.kind,
              parent: parentIdentity,
              relation: "child_of_target",
              access: "itemKey",
              requested: true,
              selected: false,
              selection: "skipped_limit",
              selectionReason: "max_attachments_limit",
              readStatus: "skipped",
              statusReason: "max_attachments_limit",
              readSource: "none",
              textLength: 0,
              attempted: false,
              index: indexInfo,
            }),
          );
          continue;
        }

        const raw =
          attachmentSource === "cache" && this.isUnsupportedDocumentAttachment(basics)
            ? this.makeSkippedAttachmentSection(
                attachment,
                "unsupported_content_type",
                basics,
              )
            : await this.readRawAttachmentCoverage(
                attachment,
                Boolean(options.pdf),
                attachmentSource,
              );
        raw.sourceId = sourceId;
        sections.push(raw);
        const indexInfo = await readAttachmentIndexCoverage({
          attachment,
          isPdfAttachment: basics.isPdf,
          contentType: basics.contentType,
          readStatus: raw.status as CoverageReadStatus,
          readTextLength:
          raw.status === "ok" && raw.source === "fulltext_cache"
            ? raw.text.length
            : null,
        });
        sources.push(
          this.buildCoverageEntry({
            sourceId,
            kind: "attachment",
            libraryID,
            key,
            contentType: basics.contentType,
            targetKey: target.identity.key,
            targetKind: target.kind,
            parent: parentIdentity,
            relation: "child_of_target",
            access: "itemKey",
            requested: true,
            selected: true,
            selection: "selected",
            selectionReason: "included_attachment",
            readStatus: raw.status as CoverageReadStatus,
            statusReason: raw.statusReason,
            readSource: raw.source,
            textLength: raw.status === "ok" ? raw.text.length : 0,
            index: indexInfo,
            original: raw.original,
          }),
        );
      }

      const maxNotes = modeConfig.maxNotes;
      for (
        let notePosition = 0;
        notePosition < notes.length;
        notePosition++
      ) {
        const note = notes[notePosition];
        const noteMeta = this.noteMetaSafe(note);
        const noteKey = noteMeta.noteKey;
        const sourceId = `note:${libraryID}:${noteKey}`;
        const parentIdentity = {
          kind: "regular_item" as const,
          key: target.identity.key,
          libraryID,
        };
        if (!options.notes) {
          sources.push(
            this.buildCoverageEntry({
              sourceId,
              kind: "note",
              libraryID,
              key: noteKey,
              targetKey: target.identity.key,
              targetKind: target.kind,
              parent: parentIdentity,
              relation: "child_of_target",
              access: "itemKey",
              requested: false,
              selected: false,
              selection: "excluded",
              selectionReason: "excluded_by_include_notes",
              readStatus: "skipped",
              statusReason: "excluded_by_include_notes",
              readSource: "none",
              textLength: 0,
              attempted: false,
            }),
          );
          continue;
        }
        if (maxNotes > 0 && notePosition >= maxNotes) {
          const raw = this.makeSkippedNoteSection(note, "max_notes_limit");
          raw.sourceId = sourceId;
          skippedNoteStatuses.push(raw);
          sources.push(
            this.buildCoverageEntry({
              sourceId,
              kind: "note",
              libraryID,
              key: noteKey,
              targetKey: target.identity.key,
              targetKind: target.kind,
              parent: parentIdentity,
              relation: "child_of_target",
              access: "itemKey",
              requested: true,
              selected: false,
              selection: "skipped_limit",
              selectionReason: "max_notes_limit",
              readStatus: "skipped",
              statusReason: "max_notes_limit",
              readSource: "none",
              textLength: 0,
              attempted: false,
            }),
          );
          continue;
        }
        const raw = this.readRawNoteCoverage(note);
        raw.sourceId = sourceId;
        sections.push(raw);
        sources.push(
          this.buildCoverageEntry({
            sourceId,
            kind: "note",
            libraryID,
            key: noteKey,
            targetKey: target.identity.key,
            targetKind: target.kind,
            parent: parentIdentity,
            relation: "child_of_target",
            access: "itemKey",
            requested: true,
            selected: true,
            selection: "selected",
            selectionReason: "included_note",
            readStatus: raw.status as CoverageReadStatus,
            statusReason: raw.statusReason,
            readSource: raw.source,
            textLength: raw.status === "ok" ? raw.text.length : 0,
          }),
        );
      }

      if (options.webpage) {
        let url = "";
        try {
          const value = item.getField("url");
          url = typeof value === "string" ? value : "";
        } catch {
          url = "";
        }
        if (!url) {
          enumeration.webpage = { status: "no_url" };
        } else {
          const processedKeys = new Set(
            sections
              .filter((section) => section.kind === "attachment")
              .map((section) => section.meta.attachmentKey),
          );
          const chosen = attachmentDescriptors.find(
            (descriptor) =>
              !processedKeys.has(descriptor.key) &&
              descriptor.basics.contentType.includes("html"),
          );
          if (!chosen) {
            enumeration.webpage = { status: "no_snapshot" };
          } else {
            enumeration.webpage = { status: "read" };
            const read = await this.readWebpageSnapshot(
              chosen.attachment,
              chosen.basics,
              attachmentSource,
            );
            let raw: RawSection;
            const readStatus = read.status;
            const statusReason = read.statusReason;
            const readSource = read.source;
            const textLength = read.status === "ok" ? read.text.length : 0;
            const entry = sources.find(
              (source) =>
                source.sourceId ===
                `attachment:${libraryID}:${chosen.key}`,
            );
            const snapshotMeta = {
              url,
              filename: chosen.basics.filename,
              ...(this.omitAttachmentPaths
                ? {}
                : { filePath: chosen.basics.filePath }),
              type: "webpage_snapshot",
              ...(read.status === "ok" ? read.meta || {} : {}),
            };
            if (read.status !== "ok") {
              raw = {
                kind: "webpage",
                status: read.status,
                ...(statusReason ? { statusReason } : {}),
                source: readSource,
                text: "",
                ...(read.error ? { error: read.error } : {}),
                meta: snapshotMeta,
              };
            } else {
              raw = {
                kind: "webpage",
                status: "ok",
                source: "webpage_snapshot",
                text: read.text,
                meta: snapshotMeta,
              };
            }
            raw.sourceId = entry?.sourceId;
            sections.push(raw);
            if (entry) {
              const derived = deriveSourceCoverage({
                kind: "attachment",
                selection: "selected",
                selectionReason: "included_webpage_snapshot",
                readStatus,
                statusReason,
                source: readSource,
                index: entry.index,
              });
              entry.requested = true;
              entry.selected = true;
              entry.selection = "selected";
              entry.selectionReason = "included_webpage_snapshot";
              entry.read = {
                attempted: true,
                status: readStatus,
                ...(statusReason ? { statusReason } : {}),
                source: readSource,
                textLength,
              };
              entry.coverage = derived.coverage;
              entry.reason = derived.reason;
            }
          }
        }
      }
    }

    const targetInfo: ContentCoverage["target"] = {
      kind: target.kind,
      key: target.identity.key,
      libraryID: target.identity.libraryID,
      parent: targetParent,
      standalone: target.kind !== "regular_item" && targetParent === null,
    };
    const coverage = this.makeCoveragePlaceholder(
      targetInfo,
      effectiveMode,
      "itemKey",
      options,
      startOffset,
      enumeration,
      sources,
    );
    return this.buildItemResult(
      itemKey,
      typeof item.getDisplayTitle === "function" ? item.getDisplayTitle() : "",
      effectiveMode,
      modeConfig,
      budget,
      startOffset,
      sections,
      skippedAttachmentStatuses,
      skippedNoteStatuses,
      coverage,
    );
  }

  private async getAttachmentContentWithCoverage(
    attachment: any,
    attachmentKey: string,
    mode?: string,
    contentControl?: ContentControl,
    libraryID: number = Zotero.Libraries.userLibraryID,
    pagination?: ContentPaginationOptions,
    attachmentSource: AttachmentSourceMode = "cache",
  ): Promise<any> {
    if (!attachment) {
      throw new Error(`Attachment with key ${attachmentKey} not found`);
    }
    const target = validateContentTarget(attachment, libraryID, attachmentKey);
    if (target.kind !== "attachment") {
      throw new Error(CONTENT_COVERAGE_ERRORS.targetType);
    }
    const parent = await resolveAttachmentParent(attachment, libraryID);
    const effectiveMode = mode || MCPSettingsService.get("content.mode");
    const modeConfig = this.getModeConfiguration(effectiveMode);
    const budget = this.resolveBudget(modeConfig, contentControl, pagination);
    const startOffset = Math.max(0, Math.floor(pagination?.offset ?? 0));
    const basics = this.readAttachmentBasics(attachment);
    const raw =
      attachmentSource === "cache" && this.isUnsupportedDocumentAttachment(basics)
        ? this.makeSkippedAttachmentSection(
            attachment,
            "unsupported_content_type",
            basics,
          )
        : await this.readRawAttachmentCoverage(attachment, true, attachmentSource);
    const sourceId = `attachment:${libraryID}:${target.identity.key}`;
    raw.sourceId = sourceId;
    const indexInfo = await readAttachmentIndexCoverage({
      attachment,
      isPdfAttachment: basics.isPdf,
      contentType: basics.contentType,
      readStatus: raw.status as CoverageReadStatus,
      readTextLength:
          raw.status === "ok" && raw.source === "fulltext_cache"
            ? raw.text.length
            : null,
    });
    const entry = this.buildCoverageEntry({
      sourceId,
      kind: "attachment",
      libraryID,
      key: target.identity.key,
      contentType: basics.contentType,
      targetKey: target.identity.key,
      targetKind: "attachment",
      parent,
      relation: parent ? "child_attachment" : "standalone_attachment",
      access: "attachmentKey",
      requested: true,
      selected: true,
      selection: "selected",
      // The addressed attachment is its own source; include flags only govern
      // sibling sources of an addressed parent.
      selectionReason: "included_attachment_target",
      readStatus: raw.status as CoverageReadStatus,
      statusReason: raw.statusReason,
      readSource: raw.source,
      textLength: raw.status === "ok" ? raw.text.length : 0,
      index: indexInfo,
      original: raw.original,
    });
    const enumeration: ContentCoverage["enumeration"] = {
      abstract: { status: "not_applicable" },
      attachments: { status: "not_applicable", count: 0 },
      notes: { status: "not_applicable", count: 0 },
      webpage: { status: "not_applicable" },
    };
    const options: Required<ContentIncludeOptions> = {
      pdf: true,
      attachments: true,
      notes: false,
      abstract: false,
      webpage: false,
    };
    const targetInfo: ContentCoverage["target"] = {
      kind: "attachment",
      key: target.identity.key,
      libraryID: target.identity.libraryID,
      parent: parent
        ? { kind: parent.kind, key: parent.key, libraryID: parent.libraryID }
        : null,
      standalone: parent === null,
    };
    const baseCoverage = this.makeCoveragePlaceholder(
      targetInfo,
      effectiveMode,
      "attachmentKey",
      options,
      startOffset,
      enumeration,
      [entry],
    );
    if (raw.status !== "ok") {
      const legacy = this.formatNonOkAttachment(raw);
      const finalized = finalizeContentCoverage(
        baseCoverage,
        new Map<string, number>(),
        {
          offset: 0,
          totalLength: 0,
          returnedLength: 0,
          hasMore: false,
        },
      );
      return { ...legacy, coverage: finalized };
    }
    const sliced = safeSliceByOffset(raw.text, startOffset, budget);
    const legacy = {
      ...raw.meta,
      content: sliced.content,
      length: sliced.length,
      originalLength: sliced.totalLength,
      totalLength: sliced.totalLength,
      offset: sliced.offset,
      lengthUnit: sliced.lengthUnit,
      truncated: sliced.truncated,
      hasMore: sliced.hasMore,
      ...(sliced.nextOffset !== undefined
        ? { nextOffset: sliced.nextOffset }
        : {}),
      status: "ok" as ContentStatus,
      source: raw.source,
      extractedAt: new Date().toISOString(),
    };
    const returnedBySource = new Map<string, number>();
    if (sliced.length > 0) returnedBySource.set(sourceId, sliced.length);
    const finalized = finalizeContentCoverage(
      baseCoverage,
      returnedBySource,
      {
        offset: sliced.offset,
        totalLength: sliced.totalLength,
        returnedLength: sliced.length,
        hasMore: sliced.hasMore,
        ...(sliced.nextOffset !== undefined
          ? { nextOffset: sliced.nextOffset }
          : {}),
      },
    );
    return { ...legacy, coverage: finalized };
  }

  /**
   * Convert structured result to plain text format
   */
  convertToText(result: ContentResult): string {
    const textParts = [];

    if (result.content.abstract && result.content.abstract.content) {
      textParts.push(`ABSTRACT:\n${result.content.abstract.content}\n`);
    }

    if (result.content.attachments) {
      for (const att of result.content.attachments) {
        if (att.status === "ok" && att.content) {
          textParts.push(`ATTACHMENT (${att.filename || att.type}):\n${att.content}\n`);
        }
      }
    }

    if (result.content.notes) {
      for (const note of result.content.notes) {
        if (note.status === "ok" && note.content) {
          textParts.push(`NOTE (${note.title}):\n${note.content}\n`);
        }
      }
    }

    if (result.content.webpage && result.content.webpage.content) {
      textParts.push(`WEBPAGE:\n${result.content.webpage.content}\n`);
    }

    return textParts.join("\n---\n\n");
  }

  private getModeConfiguration(mode: string): any {
    const modesInfo = MCPSettingsService.getModesInfo();
    const targetMode = mode && modesInfo.available[mode] ? mode : modesInfo.current;
    const cfg = modesInfo.available[targetMode] || modesInfo.available.standard;
    return {
      maxContentLength: cfg.maxContentLength,
      maxAttachments: cfg.maxAttachments,
      maxNotes: cfg.maxNotes,
      includeWebpage: cfg.includeWebpage,
      enableCompression: cfg.enableCompression,
    };
  }
}
