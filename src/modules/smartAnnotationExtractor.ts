/**
 * Smart Annotation Extractor for zotero-manager-mcp
 * 
 * Handles PDF annotations, highlights, notes with intelligent content management
 * Replaces the overlapping functionality of:
 * - get_annotation_by_id
 * - get_annotations_batch
 * - get_item_notes 
 * - complex search_annotations
 */

import { AnnotationService } from './annotationService';
import { MCPSettingsService } from './mcpSettingsService';
import { safeTruncate } from './textFormatter';
import { formatItemBrief } from './itemFormatter';
import { resolveAnnotationHit, resolveNoteHit } from './hitTargetResolver';

declare let Zotero: any;
declare let ztoolkit: ZToolkit;

export interface SmartAnnotationOptions {
  libraryID?: number;
  maxTokens?: number;
  outputMode?: string; // 'smart', 'preview', 'full', 'minimal'
  types?: string[];
  colors?: string[];    // Filter by annotation colors (e.g., ['#ffd400', '#ff6666'])
  tags?: string[];      // Filter by tags
  minRelevance?: number;
  limit?: number;
  offset?: number;
}

export interface AnnotationResult {
  id: string;
  type: 'note' | 'highlight' | 'annotation' | 'ink' | 'text' | 'image';
  content: string;
  text?: string;
  comment?: string;
  truncated?: boolean;
  lengthUnit?: 'utf16';
  color?: string;        // Annotation color (hex code like '#ffd400')
  colorName?: string;    // Human-readable color name
  tags?: string[];       // Tags attached to this annotation
  importance?: number;
  keywords?: string[];
  page?: number;
  pageLabel?: string;
  dateModified: string;
  itemKey: string;
  parentKey?: string;
  sourceItemKey?: string;
}

export interface SmartAnnotationResponse {
  mode: string;
  originalCount?: number;
  includedCount: number;
  estimatedTokens: number;
  compressionRatio?: string;
  metadata: {
    extractedAt: string;
    userSettings: any;
    processingTime: string;
    lengthUnit?: 'utf16';
    truncated?: boolean;
    pagination?: {
      total: number;          // 总结果数
      offset: number;         // 当前偏移量
      limit: number;          // 当前限制
      hasMore: boolean;       // 是否有更多结果
      nextOffset?: number;    // 下一页偏移量（如果有更多）
    };
    stats: {
      foundCount: number;     // 找到的原始数量
      filteredCount: number; // 过滤后数量
      returnedCount: number; // 实际返回数量
      skippedCount?: number;  // 跳过的数量（压缩时）
    };
  };
  data: any[];
  resultMode?: string;
  mapping?: Record<string, any>;
}

function parseAnnotationTargetPagination(options: any): {
  limit: number | undefined;
  offset: number | undefined;
} {
  let limit: number | undefined;
  const rawLimit = options?.limit;
  if (rawLimit !== undefined) {
    if (
      typeof rawLimit === "number" &&
      Number.isSafeInteger(rawLimit) &&
      rawLimit >= 0
    ) {
      limit = rawLimit;
    } else if (typeof rawLimit === "string" && /^\d+$/.test(rawLimit)) {
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error("limit must be a non-negative integer");
      }
      limit = parsed;
    } else {
      throw new Error("limit must be a non-negative integer");
    }
  }

  let offset: number | undefined;
  const rawOffset = options?.offset;
  if (rawOffset !== undefined) {
    if (
      typeof rawOffset === "number" &&
      Number.isSafeInteger(rawOffset) &&
      rawOffset >= 0
    ) {
      offset = rawOffset;
    } else if (typeof rawOffset === "string" && /^\d+$/.test(rawOffset)) {
      const parsed = Number(rawOffset);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error("offset must be a non-negative integer");
      }
      offset = parsed;
    } else {
      throw new Error("offset must be a non-negative integer");
    }
  }
  return { limit, offset };
}

export class SmartAnnotationExtractor {
  private annotationService: AnnotationService;

  // Common Zotero annotation colors with their names
  private static readonly COLOR_MAP: Record<string, string[]> = {
    '#ffd400': ['yellow', 'question', '黄色'],
    '#ff6666': ['red', 'error', 'important', '红色'],
    '#5fb236': ['green', 'agree', '绿色'],
    '#2ea8e5': ['blue', 'info', '蓝色'],
    '#a28ae5': ['purple', 'definition', '紫色'],
    '#e56eee': ['magenta', 'pink', '粉色'],
    '#f19837': ['orange', 'todo', '橙色'],
    '#aaaaaa': ['gray', 'grey', '灰色'],
  };

  constructor() {
    this.annotationService = new AnnotationService();
  }

  /**
   * Match color by hex code or name
   */
  private matchColor(annotationColor: string, filterColor: string): boolean {
    if (!annotationColor) return false;

    const normalizedAnnotationColor = annotationColor.toLowerCase();
    const normalizedFilter = filterColor.toLowerCase();

    // Direct hex match
    if (normalizedAnnotationColor === normalizedFilter) {
      return true;
    }

    // Name-based matching
    for (const [hexColor, names] of Object.entries(SmartAnnotationExtractor.COLOR_MAP)) {
      if (normalizedAnnotationColor === hexColor) {
        // Check if filter matches any name for this color
        if (names.some(name => name.includes(normalizedFilter) || normalizedFilter.includes(name))) {
          return true;
        }
      }
      // Also check if filter is a hex code that matches
      if (normalizedFilter === hexColor && normalizedAnnotationColor === hexColor) {
        return true;
      }
    }

    return false;
  }

  /**
   * Get human-readable color name from hex code
   */
  private getColorName(hexColor: string): string {
    if (!hexColor) return '';
    const normalizedHex = hexColor.toLowerCase();
    const names = SmartAnnotationExtractor.COLOR_MAP[normalizedHex];
    return names ? names[0] : hexColor;
  }

  /**
   * Unified annotation retrieval (replaces 4 old tools)
   */
  async getAnnotations(params: {
    libraryID?: number;
    itemKey?: string;
    annotationId?: string;
    annotationIds?: string[];
    types?: string[];
    colors?: string[];      // Filter by colors (e.g., ['#ffd400', 'yellow'])
    tags?: string[];        // Filter by tags
    maxTokens?: number;
    mode?: string;
    outputMode?: string;
    limit?: number;
    offset?: number;
  }): Promise<SmartAnnotationResponse> {
    const startTime = Date.now();
    
    try {
      ztoolkit.log(`[SmartAnnotationExtractor] getAnnotations called with params: ${JSON.stringify(params)}`);

      // Read user settings for defaults
      const effectiveSettings = MCPSettingsService.getEffectiveSettings();
      const effectiveMode = params.mode || params.outputMode || MCPSettingsService.get('content.mode');
      const modeInfo = MCPSettingsService.getModesInfo().available[effectiveMode === 'full' ? 'complete' : effectiveMode];
      const completeLimit = modeInfo?.maxAnnotationsPerRequest || effectiveSettings.maxAnnotationsPerRequest;
      
      const options: SmartAnnotationOptions = {
        libraryID: params.libraryID,
        maxTokens: params.maxTokens || effectiveSettings.maxTokens,
        outputMode: effectiveMode,
        types: params.types || ['note', 'highlight', 'annotation'],
        colors: params.colors,  // Color filter (hex codes or names)
        tags: params.tags,      // Tag filter
        limit: params.limit ?? (effectiveMode === 'complete' || effectiveMode === 'full' ? completeLimit : 20),
        offset: params.offset ?? 0
      };

      ztoolkit.log(`[SmartAnnotationExtractor] Using settings - maxTokens: ${options.maxTokens}, mode: ${options.outputMode}`);

      let annotations: any[] = [];

      // Route to different retrieval methods
      if (params.annotationId) {
        annotations = await this.getById(params.annotationId, options.libraryID);
      } else if (params.annotationIds) {
        annotations = await this.getByIds(params.annotationIds, options.libraryID);
      } else if (params.itemKey) {
        annotations = await this.getByItem(params.itemKey, options);
      } else {
        throw new Error('Must provide itemKey, annotationId, or annotationIds');
      }

      // Apply type filtering
      if (options.types && options.types.length > 0) {
        annotations = annotations.filter(ann => options.types!.includes(ann.type));
      }

      // Apply color filtering
      if (options.colors && options.colors.length > 0) {
        annotations = annotations.filter(ann => {
          if (!ann.color) return false;
          return options.colors!.some(filterColor =>
            this.matchColor(ann.color, filterColor)
          );
        });
      }

      // Apply tag filtering
      if (options.tags && options.tags.length > 0) {
        annotations = annotations.filter(ann => {
          if (!ann.tags || ann.tags.length === 0) return false;
          return options.tags!.some(filterTag =>
            ann.tags.some((tag: string) => tag.toLowerCase().includes(filterTag.toLowerCase()))
          );
        });
      }

      // Apply pagination before processing (for performance)
      // Skip pagination for comprehensive/full mode to get all annotations
      const totalCount = annotations.length;
      let paginatedAnnotations: any[];
      
      if (options.outputMode === 'full') {
        // Full mode: return all annotations without pagination
        paginatedAnnotations = annotations;
      } else {
        // Other modes: apply pagination for performance
        paginatedAnnotations = annotations.slice(options.offset!, options.offset! + options.limit!);
      }

      // Process content with smart compression
      const processed = await this.processAnnotations(paginatedAnnotations, options);

      const processingTime = `${Date.now() - startTime}ms`;
      ztoolkit.log(`[SmartAnnotationExtractor] Completed in ${processingTime}, processed ${processed.includedCount} of ${totalCount} annotations (paginated: ${paginatedAnnotations.length})`);

      // Calculate pagination info: advance cursor by actually returned items
      // when budget compression stops early so callers never lose skipped rows.
      const consumed = processed.mode === 'smart_compressed' ? processed.includedCount : paginatedAnnotations.length;
      const nextCursor = options.offset! + consumed;
      const hasMore = options.outputMode !== 'full' && nextCursor < totalCount;
      const nextOffset = hasMore ? nextCursor : undefined;

      return {
        ...processed,
        metadata: {
          extractedAt: new Date().toISOString(),
          userSettings: {
            maxTokens: options.maxTokens,
            outputMode: options.outputMode
          },
          processingTime,
          lengthUnit: 'utf16',
          truncated: processed.data.some(d => d.truncated) || consumed < paginatedAnnotations.length,
          pagination: {
            total: totalCount,
            offset: options.offset!,
            limit: options.limit!,
            hasMore,
            nextOffset
          },
          stats: {
            foundCount: totalCount,
            filteredCount: paginatedAnnotations.length,
            returnedCount: processed.includedCount,
            skippedCount: processed.originalCount ? processed.originalCount - processed.includedCount : undefined
          }
        }
      };

    } catch (error) {
      ztoolkit.log(`[SmartAnnotationExtractor] Error in getAnnotations: ${error}`, 'error');
      throw error;
    }
  }

  /**
   * Intelligent search with relevance scoring
   */
  async searchAnnotations(query: string, options: {
    libraryID?: number;
    itemKeys?: string[];
    itemScope?: 'legacy' | 'strict';
    types?: string[];
    colors?: string[];      // Filter by colors
    tags?: string[];        // Filter by tags
    maxTokens?: number;
    mode?: string;
    outputMode?: string;
    minRelevance?: number;
    limit?: number;
    offset?: number;
    resultMode?: string;
  } = {}): Promise<SmartAnnotationResponse> {
    const startTime = Date.now();

    try {
      const resultMode = options.resultMode === undefined ? "annotations" : options.resultMode;
      if (resultMode !== "annotations" && resultMode !== "targets") {
        throw new Error('Invalid resultMode: expected "annotations" or "targets"');
      }
      const targetPagination =
        resultMode === "targets"
          ? parseAnnotationTargetPagination(options)
          : null;
      ztoolkit.log(`[SmartAnnotationExtractor] searchAnnotations called: "${query || '(filter only)'}"`);

      const effectiveSettings = MCPSettingsService.getEffectiveSettings();
      const effectiveMode = options.mode || options.outputMode || MCPSettingsService.get('content.mode');
      const modeInfo = MCPSettingsService.getModesInfo().available[effectiveMode === 'full' ? 'complete' : effectiveMode];
      const completeLimit = modeInfo?.maxAnnotationsPerRequest || effectiveSettings.maxAnnotationsPerRequest;
      const hasQuery = query && query.trim().length > 0;

      const searchOptions: SmartAnnotationOptions = {
        libraryID: options.libraryID,
        maxTokens: options.maxTokens || effectiveSettings.maxTokens,
        outputMode: effectiveMode,
        types: options.types || ['note', 'highlight', 'annotation'],
        colors: options.colors,  // Color filter
        tags: options.tags,      // Tag filter
        minRelevance: hasQuery ? (options.minRelevance || 0.1) : 0, // No relevance filter when no query
        limit:
          targetPagination?.limit !== undefined
            ? targetPagination.limit
            : options.limit ?? (effectiveMode === 'complete' || effectiveMode === 'full' ? completeLimit : 15),
        offset:
          targetPagination?.offset !== undefined
            ? targetPagination.offset
            : options.offset ?? 0
      };

      let annotations: any[] = [];

      if (options.itemScope !== undefined && options.itemScope !== 'legacy' && options.itemScope !== 'strict') {
        throw new Error("Invalid itemScope");
      }
      const strict = options.itemScope === 'strict';
      if (strict) {
        for (const filters of [options.types, options.colors, options.tags]) {
          if (filters !== undefined && (!Array.isArray(filters) || filters.some(s => typeof s !== 'string' || !s.trim()))) {
            throw new Error("Strict scope requires arrays of non-empty filter strings");
          }
        }
        if (!hasQuery && !options.colors?.length && !options.tags?.length) {
          throw new Error("Strict scope requires q, colors or tags");
        }
        annotations = await this.annotationService.searchWithinItems(options.itemKeys, {
          libraryID: searchOptions.libraryID,
          type: searchOptions.types,
          q: hasQuery ? query : undefined,
        });
      } else if (hasQuery) {
        // Fetch matching annotations in a single pass (up to the 10,000 cap) to avoid O(M^2/B) rescans
        const searchParams = {
          libraryID: searchOptions.libraryID,
          q: query,
          itemKey: options.itemKeys?.[0],
          type: searchOptions.types,
          detailed: true,
          limit: "10100",
          internalMaxLimit: 10100,
          offset: "0"
        };
        const searchResult = await this.annotationService.searchAnnotations(searchParams);
        annotations = searchResult.results || [];
      } else {
        // No query - fetch all annotations in one pass for color/tag filtering (up to the 10,000 cap)
        ztoolkit.log(`[SmartAnnotationExtractor] Fetching all annotations for color/tag filtering...`);
        const allParams = {
          libraryID: searchOptions.libraryID,
          type: searchOptions.types,
          detailed: true,
          limit: "10100",
          internalMaxLimit: 10100,
          offset: "0"
        };
        const batchResult = await this.annotationService.searchAnnotations(allParams);
        annotations = batchResult.results || [];
        ztoolkit.log(`[SmartAnnotationExtractor] Fetched total ${annotations.length} annotations for filtering`);
      }

      // Debug: log annotation colors
      ztoolkit.log(`[SmartAnnotationExtractor] Got ${annotations.length} annotations, checking colors...`);
      const colorCounts: Record<string, number> = {};
      annotations.forEach(ann => {
        const c = ann.color || '(no color)';
        colorCounts[c] = (colorCounts[c] || 0) + 1;
      });
      ztoolkit.log(`[SmartAnnotationExtractor] Color distribution: ${JSON.stringify(colorCounts)}`);

      // Apply relevance scoring and filtering (only when query exists)
      let scoredAnnotations = annotations.map(ann => ({
        ...ann,
        relevance: hasQuery ? this.calculateRelevance(ann, query) : 1.0, // All relevant when no query
        importance: this.calculateImportance(ann)
      })).filter(ann => ann.relevance >= searchOptions.minRelevance!);

      // Apply color filtering
      if (searchOptions.colors && searchOptions.colors.length > 0) {
        ztoolkit.log(`[SmartAnnotationExtractor] Filtering by colors: ${JSON.stringify(searchOptions.colors)}`);
        const beforeCount = scoredAnnotations.length;
        scoredAnnotations = scoredAnnotations.filter(ann => {
          const color = ann.color;
          if (!color) return false;
          const matches = searchOptions.colors!.some(filterColor =>
            this.matchColor(color, filterColor)
          );
          return matches;
        });
        ztoolkit.log(`[SmartAnnotationExtractor] Color filter: ${beforeCount} -> ${scoredAnnotations.length} annotations`);
      }

      // Apply tag filtering
      if (searchOptions.tags && searchOptions.tags.length > 0) {
        scoredAnnotations = scoredAnnotations.filter(ann => {
          if (!ann.tags || ann.tags.length === 0) return false;
          return searchOptions.tags!.some(filterTag =>
            ann.tags.some((tag: string) => tag.toLowerCase().includes(filterTag.toLowerCase()))
          );
        });
      }

      if (resultMode === "targets") {
        return await this.searchAnnotationTargets(
          scoredAnnotations,
          searchOptions,
          startTime,
        );
      }

      // Sort by combined relevance and importance
      scoredAnnotations.sort((a, b) => {
        const scoreA = (a.relevance * 0.7) + (a.importance * 0.3);
        const scoreB = (b.relevance * 0.7) + (b.importance * 0.3);
        const byScore = scoreB - scoreA;
        if (!strict || byScore) return byScore;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      // Apply pagination (skip for full mode)
      const totalCount = scoredAnnotations.length;
      let paginatedAnnotations: any[];
      
      if (searchOptions.outputMode === 'full') {
        // Full mode: return all relevant annotations
        paginatedAnnotations = scoredAnnotations;
      } else {
        // Other modes: apply pagination
        paginatedAnnotations = scoredAnnotations.slice(searchOptions.offset!, searchOptions.offset! + searchOptions.limit!);
      }

      // Process with smart compression
      const processed = await this.processAnnotations(paginatedAnnotations, searchOptions);

      const processingTime = `${Date.now() - startTime}ms`;
      ztoolkit.log(`[SmartAnnotationExtractor] Search completed in ${processingTime}, found ${processed.includedCount} relevant results of ${totalCount} total (paginated: ${paginatedAnnotations.length})`);

      // Calculate pagination info (advance cursor by returned items if budget stopped early)
      const consumed = processed.mode === 'smart_compressed' ? processed.includedCount : paginatedAnnotations.length;
      const nextCursor = searchOptions.offset! + consumed;
      const hasMore = searchOptions.outputMode !== 'full' && nextCursor < totalCount;
      const nextOffset = hasMore ? nextCursor : undefined;

      return {
        ...processed,
        metadata: {
          extractedAt: new Date().toISOString(),
          userSettings: {
            maxTokens: searchOptions.maxTokens,
            outputMode: searchOptions.outputMode,
            minRelevance: searchOptions.minRelevance
          },
          processingTime,
          lengthUnit: 'utf16',
          truncated: processed.data.some(d => d.truncated) || consumed < paginatedAnnotations.length,
          pagination: {
            total: totalCount,
            offset: searchOptions.offset!,
            limit: searchOptions.limit!,
            hasMore,
            nextOffset
          },
          stats: {
            foundCount: annotations.length,
            filteredCount: totalCount, // 已过滤过相关性的数量
            returnedCount: processed.includedCount,
            skippedCount: processed.originalCount ? processed.originalCount - processed.includedCount : undefined
          }
        }
      };

    } catch (error) {
      ztoolkit.log(`[SmartAnnotationExtractor] Error in searchAnnotations: ${error}`, 'error');
      throw error;
    }
  }

  /**
   * Get annotation by single ID
   */
  private async getById(annotationId: string, libraryID?: number): Promise<any[]> {
    const annotation = await this.annotationService.getAnnotationById(annotationId, libraryID);
    return annotation ? [annotation] : [];
  }

  /**
   * Get annotations by multiple IDs
   */
  private async getByIds(annotationIds: string[], libraryID?: number): Promise<any[]> {
    return await this.annotationService.getAnnotationsByIds(annotationIds, libraryID);
  }

  /**
   * Get annotations by item (PDF annotations + notes)
   */
  private async getByItem(itemKey: string, options: SmartAnnotationOptions): Promise<any[]> {
    const annotations: any[] = [];

    // Get notes if requested
    if (options.types!.includes('note')) {
      try {
        const notes = await this.annotationService.getAllNotes(itemKey, options.libraryID);
        annotations.push(...notes);
      } catch (error) {
        ztoolkit.log(`[SmartAnnotationExtractor] Error getting notes for ${itemKey}: ${error}`, 'warn');
      }
    }

    // Get PDF annotations if requested
    const pdfTypes = ['highlight', 'annotation', 'ink', 'text', 'image'];
    if (options.types!.some(type => pdfTypes.includes(type))) {
      try {
        const pdfAnnotations = await this.annotationService.getPDFAnnotations(itemKey, options.libraryID);
        // Filter by requested PDF annotation types
        const filteredPdfAnnotations = pdfAnnotations.filter(ann => options.types!.includes(ann.type));
        annotations.push(...filteredPdfAnnotations);
      } catch (error) {
        ztoolkit.log(`[SmartAnnotationExtractor] Error getting PDF annotations for ${itemKey}: ${error}`, 'warn');
      }
    }

    return annotations;
  }

  /**
   * Explicit target-level aggregation view for search_annotations.
   * Sources are fully mapped and validated before aggregation, sorting and pagination.
   */
  private async searchAnnotationTargets(
    annotations: any[],
    options: SmartAnnotationOptions,
    startTime: number,
  ): Promise<SmartAnnotationResponse> {
    const libraryID = options.libraryID ?? Zotero.Libraries.userLibraryID;
    const mapping: Record<string, any> = {
      mode: "target",
      sourceHits: 0,
      uniqueSources: 0,
      duplicateSources: 0,
      targetsMatched: 0,
      targetsReturned: 0,
      bySourceType: { attachment: 0, note: 0, annotation: 0 },
    };
    const seenSources = new Map<string, string>();
    const targetGroups = new Map<
      string,
      {
        target: any;
        targetID: number;
        targetKey: string;
        sources: Array<{ row: any; resolved: any }>;
        score: number;
      }
    >();
    for (const row of annotations) {
      const isNote = row.type === "note";
      const sourceKey = row.id || row.itemKey;
      if (typeof sourceKey !== "string" || sourceKey.length === 0) {
        throw new Error("Unable to determine annotation source identity");
      }
      if (row.itemKey !== undefined && row.itemKey !== sourceKey) {
        throw new Error("Conflicting annotation source identity");
      }
      const itemsApi = (Zotero as any).Items;
      if (typeof itemsApi?.getByLibraryAndKeyAsync !== "function") {
        throw new Error("Unable to load annotation source");
      }
      let item: any;
      try {
        item = await itemsApi.getByLibraryAndKeyAsync(libraryID, sourceKey);
      } catch {
        throw new Error("Unable to load annotation source");
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Annotation source not found");
      }
      let loadedKey: any;
      try {
        loadedKey = item.key;
      } catch {
        throw new Error("Unable to determine annotation source identity");
      }
      if (loadedKey !== sourceKey) {
        throw new Error("Conflicting annotation source identity");
      }
      const resolved = isNote
        ? await resolveNoteHit(item, libraryID)
        : await resolveAnnotationHit(item, libraryID);
      if (!resolved) continue;
      const rowParent =
        row.parentKey === undefined || row.parentKey === null || row.parentKey === ""
          ? undefined
          : row.parentKey;
      const resolvedParent = resolved.directParentKey ?? undefined;
      if (rowParent !== resolvedParent) {
        throw new Error("Annotation source identity mismatch");
      }
      if (
        row.sourceItemKey !== undefined &&
        row.sourceItemKey !== null &&
        row.sourceItemKey !== ""
      ) {
        if (
          typeof row.sourceItemKey !== "string" ||
          row.sourceItemKey !== resolved.targetKey
        ) {
          throw new Error("Annotation source identity mismatch");
        }
      }
      mapping.sourceHits++;
      const kind = isNote ? "note" : "annotation";
      const sourceIdentity = kind + ":" + libraryID + ":" + resolved.sourceKey;
      const targetIdentity = resolved.targetID + ":" + resolved.targetKey;
      const previous = seenSources.get(sourceIdentity);
      if (previous !== undefined) {
        if (previous !== targetIdentity) {
          throw new Error("Conflicting target mapping for source item");
        }
        mapping.duplicateSources++;
        continue;
      }
      seenSources.set(sourceIdentity, targetIdentity);
      mapping.uniqueSources++;
      mapping.bySourceType[kind]++;
      const groupKey = libraryID + ":" + resolved.targetKey;
      let group = targetGroups.get(groupKey);
      if (!group) {
        group = {
          target: resolved.target,
          targetID: resolved.targetID,
          targetKey: resolved.targetKey,
          sources: [],
          score: -Infinity,
        };
        targetGroups.set(groupKey, group);
      } else if (group.targetID !== resolved.targetID) {
        throw new Error("Target item identity conflict");
      }
      const rowScore =
        (Number(row.relevance) || 0) * 0.7 +
        (Number(row.importance) || 0) * 0.3;
      if (rowScore > group.score) group.score = rowScore;
      group.sources.push({ row, resolved });
    }
    mapping.targetsMatched = targetGroups.size;
    const groups = [...targetGroups.values()];
    groups.sort((left, right) =>
      left.targetKey < right.targetKey
        ? -1
        : left.targetKey > right.targetKey
          ? 1
          : 0,
    );
    for (const group of groups) {
      group.sources.sort((left, right) => {
        const lk = String(left.row.id || "");
        const rk = String(right.row.id || "");
        return lk < rk ? -1 : lk > rk ? 1 : 0;
      });
    }
    const total = groups.length;
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 15;
    const page =
      options.outputMode === "full"
        ? groups
        : groups.slice(offset, offset + limit);
    const formatMode =
      options.outputMode === "preview" || options.outputMode === "minimal"
        ? options.outputMode
        : "full";
    const data = page.map((group) => {
      let brief: Record<string, any>;
      try {
        brief = formatItemBrief(group.target);
      } catch {
        throw new Error("Unable to format target item");
      }
      const sources = group.sources.map(({ row, resolved }) => {
        const direct = resolved.directParentKey ?? undefined;
        const formatted = this.formatAnnotation(
          { ...row, parentKey: direct, sourceItemKey: resolved.targetKey },
          formatMode,
        );
        return {
          ...formatted,
          id: row.id,
          itemKey: row.itemKey ?? row.id,
          sourceItemKey: resolved.targetKey,
          targetKey: resolved.targetKey,
          ...(direct !== undefined ? { parentKey: direct } : {}),
        };
      });
      const sourceCounts = { attachment: 0, note: 0, annotation: 0 };
      for (const entry of group.sources) {
        if (entry.resolved.kind === "annotation") sourceCounts.annotation++;
        else if (entry.resolved.kind === "note") sourceCounts.note++;
        else sourceCounts.attachment++;
      }
      return {
        key: brief.key,
        ...(brief.itemTypeReason
          ? { itemTypeReason: brief.itemTypeReason }
          : {}),
        itemType: brief.itemType,
        title: brief.title,
        creators: brief.creators,
        date: brief.date,
        targetKey: group.targetKey,
        targetLibraryID: libraryID,
        sourceCount: sources.length,
        sourceCounts,
        sources,
      };
    });
    const returned = data.length;
    const nextOffset = offset + returned;
    const hasMore = options.outputMode !== "full" && nextOffset < total;
    mapping.targetsReturned = total;
    const estimatedTokens = this.estimateTokens(
      data.flatMap((entry: any) => entry.sources),
    );
    return {
      mode: formatMode,
      includedCount: returned,
      estimatedTokens,
      resultMode: "targets",
      mapping,
      data,
      metadata: {
        extractedAt: new Date().toISOString(),
        userSettings: {
          maxTokens: options.maxTokens,
          outputMode: options.outputMode,
          minRelevance: options.minRelevance,
        },
        processingTime: `${Date.now() - startTime}ms`,
        lengthUnit: "utf16",
        truncated: false,
        pagination: {
          total,
          offset,
          limit,
          hasMore,
          ...(hasMore ? { nextOffset } : {}),
        },
        stats: {
          foundCount: annotations.length,
          filteredCount: total,
          returnedCount: returned,
        },
      },
    };
  }

  /**
   * Smart content processing and compression
   */
  private async processAnnotations(annotations: any[], options: SmartAnnotationOptions): Promise<SmartAnnotationResponse> {
    if (annotations.length === 0) {
      return {
        mode: 'empty',
        includedCount: 0,
        estimatedTokens: 0,
        data: [],
        metadata: {
          extractedAt: new Date().toISOString(),
          userSettings: {
            maxTokens: options.maxTokens,
            outputMode: options.outputMode
          },
          processingTime: "0ms",
          stats: {
            foundCount: 0,
            filteredCount: 0,
            returnedCount: 0
          }
        }
      };
    }

    // Calculate importance scores
    const scoredAnnotations = annotations.map(ann => ({
      ...ann,
      importance: this.calculateImportance(ann)
    }));

    // The public complete mode preserves the requested page. Only legacy
    // outputMode=full bypasses pagination in getAnnotations/searchAnnotations.
    const mode = options.outputMode === 'preview' || options.outputMode === 'minimal'
      ? options.outputMode : 'full';
    const processedAnnotations = scoredAnnotations.map(ann => this.formatAnnotation(ann, mode));
    const tokens = this.estimateTokens(processedAnnotations);
    if (tokens <= options.maxTokens! || options.outputMode === 'full' || options.outputMode === 'complete') {
      return {
        mode: mode !== 'full' ? mode : tokens <= options.maxTokens! ? 'full_within_budget' : 'full_forced',
        includedCount: processedAnnotations.length,
        estimatedTokens: tokens,
        data: processedAnnotations,
        metadata: {
          extractedAt: new Date().toISOString(),
          userSettings: {
            maxTokens: options.maxTokens,
            outputMode: options.outputMode
          },
          processingTime: "0ms",
          stats: {
            foundCount: annotations.length,
            filteredCount: annotations.length,
            returnedCount: processedAnnotations.length
          }
        }
      };
    }

    // Smart compression needed
    return this.smartCompress(scoredAnnotations, options.maxTokens!, options.outputMode!);
  }

  /**
   * Smart compression algorithm (preserves page order for lossless pagination)
   */
  private smartCompress(annotations: any[], maxTokens: number, outputMode: string): SmartAnnotationResponse {
    const result: AnnotationResult[] = [];
    let tokenBudget = maxTokens;

    for (const annotation of annotations) {
      let processMode = this.selectProcessingMode(tokenBudget, annotation.importance, outputMode);

      if (processMode === 'skip') {
        if (result.length === 0) {
          processMode = 'minimal';
        } else {
          break;
        }
      }

      const processed = this.formatAnnotation(annotation, processMode);
      const estimatedTokens = this.estimateTokens([processed]);

      if (estimatedTokens <= tokenBudget) {
        result.push(processed);
        tokenBudget -= estimatedTokens;
      } else {
        const minimal = this.formatAnnotation(annotation, 'minimal');
        const minimalTokens = this.estimateTokens([minimal]);
        if (minimalTokens <= tokenBudget || result.length === 0) {
          result.push(minimal);
          tokenBudget = Math.max(0, tokenBudget - minimalTokens);
          if (tokenBudget === 0) break;
        } else {
          break;
        }
      }
    }

    const compressionRatio = `${Math.round(result.length / annotations.length * 100)}%`;
    
    return {
      mode: 'smart_compressed',
      originalCount: annotations.length,
      includedCount: result.length,
      estimatedTokens: maxTokens - tokenBudget,
      compressionRatio,
      data: result,
      metadata: {
        extractedAt: new Date().toISOString(),
        userSettings: {
          maxTokens: maxTokens,
          outputMode: outputMode
        },
        processingTime: "0ms",
        stats: {
          foundCount: annotations.length,
          filteredCount: annotations.length,
          returnedCount: result.length,
          skippedCount: annotations.length - result.length
        }
      }
    };
  }

  /**
   * Calculate importance score for an annotation
   */
  private calculateImportance(annotation: any): number {
    let score = 0;

    // Content length score (longer content is often more important)
    const contentLength = (annotation.content || '').length;
    score += Math.min(contentLength, 500) / 500 * 0.3;

    // Type-based scoring
    const typeScores = { 
      note: 0.4,      // Notes are usually more important
      highlight: 0.3, // Highlights are selective
      annotation: 0.2,
      ink: 0.15,
      text: 0.25,
      image: 0.1
    };
    score += typeScores[annotation.type as keyof typeof typeScores] || 0.2;

    // Has comment (user added thoughts)
    if (annotation.comment && annotation.comment.trim()) {
      score += 0.2;
    }

    // Recency score (more recent = more important)
    const daysSinceModified = (Date.now() - new Date(annotation.dateModified).getTime()) / (1000 * 60 * 60 * 24);
    score += Math.max(0, (30 - daysSinceModified) / 30) * 0.1;

    return Math.min(score, 1.0);
  }

  /**
   * Calculate relevance score for search
   */
  private calculateRelevance(annotation: any, query: string): number {
    const lowerQuery = query.toLowerCase();
    let score = 0;

    // Exact match in content
    if (annotation.content?.toLowerCase().includes(lowerQuery) ||
        annotation.text?.toLowerCase().includes(lowerQuery)) {
      score += 0.6;
    }

    // Exact match in comment
    if (annotation.comment?.toLowerCase().includes(lowerQuery)) {
      score += 0.4;
    }

    // Word-based matching
    const queryWords = lowerQuery.split(/\s+/).filter(w => w.length > 1);
    const contentWords = [annotation.content, annotation.text, annotation.comment]
      .join(' ').toLowerCase().split(/\s+/).filter(Boolean);
    
    const matches = queryWords.filter(qw => 
      contentWords.some(cw => cw.includes(qw) || qw.includes(cw))
    ).length;
    
    if (queryWords.length > 0) {
      score += (matches / queryWords.length) * 0.3;
    }

    return Math.min(score, 1.0);
  }

  /**
   * Select processing mode based on budget and importance
   */
  private selectProcessingMode(availableTokens: number, importance: number, userMode: string): string {
    if (userMode === 'minimal') return 'minimal';
    if (userMode === 'full') return 'full';
    
    // For smart and preview modes, adapt based on budget and importance
    if (userMode !== 'preview' && availableTokens > 500 && importance > 0.6) return 'full';
    if (availableTokens > 200 && importance > 0.3) return 'preview';
    if (availableTokens > 80) return 'minimal';
    
    return 'skip';
  }

  /**
   * Format annotation according to processing mode
   */
  private formatAnnotation(annotation: any, mode: string): AnnotationResult {
    const base: AnnotationResult = {
      id: annotation.id,
      type: annotation.type,
      content: '',
      color: annotation.color,
      colorName: this.getColorName(annotation.color),
      tags: annotation.tags || [],
      itemKey: annotation.itemKey,
      parentKey: annotation.parentKey,
      ...(annotation.sourceItemKey ? { sourceItemKey: annotation.sourceItemKey } : {}),
      page: annotation.page,
      pageLabel: annotation.pageLabel,
      dateModified: annotation.dateModified,
      lengthUnit: 'utf16',
      truncated: false,
    };

    // Preserve the legacy comment-first content field. Clients can access
    // either source verbatim without parsing a combined display string.
    const limit = mode === 'minimal' ? 50 : mode === 'preview' ? 150 : undefined;
    for (const field of ['text', 'comment'] as const) {
      const value = annotation[field];
      if (typeof value === 'string') {
        base[field] = limit ? this.smartTruncate(value, limit) : value;
      }
    }
    if (limit) {
      base.truncated = base.text !== annotation.text || base.comment !== annotation.comment ||
        (annotation.content || '').length > limit;
    }

    switch (mode) {
      case 'minimal':
        base.content = this.smartTruncate(annotation.content || annotation.text || '', 50);
        base.keywords = this.extractKeywords(annotation.content || annotation.text || '', 2);
        break;

      case 'preview':
        base.content = this.smartTruncate(annotation.content || annotation.text || '', 150);
        base.keywords = this.extractKeywords(
          (annotation.content || '') + ' ' + (annotation.comment || '') + ' ' + (annotation.text || ''), 
          5
        );
        base.importance = annotation.importance;
        break;

      case 'full':
        base.content = annotation.content || annotation.text || '';
        if (annotation.comment && annotation.comment !== base.content) {
          base.content += annotation.comment ? `\n\nComment: ${annotation.comment}` : '';
        }
        base.keywords = this.extractKeywords(base.content, 8);
        base.importance = annotation.importance;
        break;

      default:
        base.content = annotation.content || annotation.text || '';
        break;
    }

    return base;
  }

  /**
   * Smart truncation that preserves sentence boundaries and surrogate pairs
   */
  private smartTruncate(text: string, maxLength: number): string {
    return safeTruncate(text, maxLength);
  }

  /**
   * Extract keywords from text
   */
  private extractKeywords(text: string, maxCount: number): string[] {
    if (!text) return [];
    
    const stopWords = new Set([
      'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by',
      '的', '了', '在', '是', '和', '与', '或', '但', '然而', '因此', '所以', '这', '那', '有', '没有'
    ]);
    
    const words = text
      .toLowerCase()
      .replace(/[^\w\s\u4e00-\u9fa5]/g, ' ')
      .split(/\s+/)
      .filter(word => word.length > 1 && !stopWords.has(word));
    
    const wordCount = new Map<string, number>();
    words.forEach(word => {
      wordCount.set(word, (wordCount.get(word) || 0) + 1);
    });
    
    return Array.from(wordCount.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxCount)
      .map(([word]) => word);
  }

  /**
   * Estimate token count for content
   */
  private estimateTokens(content: any): number {
    const text = JSON.stringify(content);
    // Rough estimation: 1 token ≈ 3.5 characters for mixed Chinese/English
    return Math.ceil(text.length / 3.5);
  }

}
