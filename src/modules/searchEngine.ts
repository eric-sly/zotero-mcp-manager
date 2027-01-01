import { createFulltextMatcher } from "./fulltextMatcher";
import { formatItem, formatItemBrief } from "./itemFormatter";
import {
  resolveAttachmentHit,
  resolveNoteHit,
  HIT_TARGET_ERRORS,
} from "./hitTargetResolver";
import {
  getItemCollections,
  loadValidatedAttachment,
  readItemTimestampStrict,
} from "./conditionSearch";

declare let ztoolkit: ZToolkit;

export class MCPError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "MCPError";
  }
}

// 定义支持的搜索参数接口
interface SearchParams {
  q?: string;
  key?: string; // 新增 key 用于精确匹配
  title?: string;
  creator?: string;
  year?: string;
  tag?: string; // 向后兼容
  tags?: string | string[]; // 支持字符串或数组
  tagMode?: "any" | "all" | "none";
  tagMatch?: "exact" | "contains" | "startsWith";
  itemType?: string;
  doi?: string;
  isbn?: string;
  collection?: string;
  hasAttachment?: string;
  hasNote?: string;
  limit?: string;
  offset?: string;
  sort?: string;
  direction?: string;
  libraryID?: number; // 添加库ID参数
  includeAttachments?: string; // 是否包含附件
  includeNotes?: string; // 是否包含笔记
  targetMode?: string; // "source" (default) or "target"

  // 全文搜索专用参数
  fulltext?: string; // 全文搜索内容
  fulltextMode?: "attachment" | "note" | "both"; // 全文搜索模式：仅附件、仅笔记、或两者
  fulltextOperator?: "contains" | "exact" | "regex"; // 全文搜索操作符

  // 高级搜索参数
  titleOperator?: "contains" | "exact" | "startsWith" | "endsWith" | "regex";
  creatorOperator?: "contains" | "exact" | "startsWith" | "endsWith";
  yearRange?: string; // 格式: "2020-2023" 或 "2020-" 或 "-2023"
  dateAdded?: string; // ISO日期字符串
  dateAddedRange?: string; // 格式: "2023-01-01,2023-12-31"
  dateModified?: string;
  dateModifiedRange?: string;
  publicationTitle?: string;
  publicationTitleOperator?: "contains" | "exact";
  abstractText?: string;
  abstractOperator?: "contains" | "regex";
  language?: string;
  rights?: string;
  url?: string;
  extra?: string;
  numPages?: string;
  numPagesRange?: string; // 格式: "100-500"

  // 布尔查询支持
  booleanQuery?: string; // 高级布尔查询字符串
  fieldQueries?: FieldQuery[]; // 结构化字段查询

  // 结果相关性和排序
  relevanceScoring?: "true" | "false";
  boostFields?: string; // 逗号分隔的字段列表，用于提升相关性权重

  // 保存的搜索
  savedSearchName?: string;
  saveSearch?: "true" | "false";
}

// 字段查询结构
interface FieldQuery {
  field: string;
  operator:
    | "contains"
    | "exact"
    | "startsWith"
    | "endsWith"
    | "regex"
    | "range"
    | "gt"
    | "lt"
    | "gte"
    | "lte";
  value: string;
  boost?: number; // 权重提升因子
}

// 相关性评分结果
interface ScoredItem {
  item: Zotero.Item;
  relevanceScore: number;
  matchedFields: string[];
}

// 定义支持的排序字段
const SUPPORTED_SORT_FIELDS = [
  "date",
  "year",
  "title",
  "creator",
  "dateAdded",
  "dateModified",
  "relevance",
];

/**
 * 使用预计算排序键排序 items（Schwartzian transform），每 200 条让出主线程
 */
async function sortItemsWithYield(
  items: Zotero.Item[],
  sort: string,
  direction: string,
): Promise<Zotero.Item[]> {
  // 预计算排序键
  const sortKeyMap = new Map<number, string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let key: string;
    if (sort === "creator") {
      key = item.getCreators().map((c) => c.lastName).join(", ").toLowerCase();
    } else if (sort === "year") {
      key = String(item.getField("date") || "").match(/\d{4}/)?.[0] || "";
    } else {
      key = String(item.getField(sort as any) || "").toLowerCase();
    }
    sortKeyMap.set(item.id, key);

    if (i > 0 && i % 200 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  items.sort((a, b) => {
    const valA = sortKeyMap.get(a.id) || "";
    const valB = sortKeyMap.get(b.id) || "";
    if (valA < valB) return direction === "asc" ? -1 : 1;
    if (valA > valB) return direction === "asc" ? 1 : -1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  return items;
}

function targetSortKey(item: any, sort: string): string | number {
  if (sort === "creator") {
    return item
      .getCreators()
      .map((c: any) => c.lastName)
      .join(", ")
      .toLowerCase();
  }
  if (sort === "year") {
    return String(item.getField("date") || "").match(/\d{4}/)?.[0] || "";
  }
  if (sort === "dateAdded" || sort === "dateModified") {
    return readItemTimestampStrict(
      item,
      sort,
      'Unable to read sort field "' + sort + '" for a candidate item',
    );
  }
  return String(item.getField(sort as any) || "").toLowerCase();
}

async function sortTargetItemsWithYield(
  items: any[],
  sort: string,
  direction: string,
): Promise<any[]> {
  const sortKeyMap = new Map<number, string | number>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    sortKeyMap.set(item.id, targetSortKey(item, sort));
    if (i > 0 && i % 200 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  items.sort((a, b) => {
    const valA = sortKeyMap.get(a.id)!;
    const valB = sortKeyMap.get(b.id)!;
    if (valA !== valB) {
      const cmp =
        typeof valA === "number" && typeof valB === "number"
          ? valA < valB
            ? -1
            : 1
          : String(valA) < String(valB)
            ? -1
            : 1;
      return direction === "asc" ? cmp : -cmp;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return items;
}

// 高级搜索辅助函数

/**
 * 解析日期范围字符串
 * @param rangeStr 格式: "2020-2023" 或 "2020-" 或 "-2023" 或 "2023-01-01,2023-12-31"
 * @returns {start: Date|null, end: Date|null}
 */
function parseDateRange(rangeStr: string): {
  start: Date | null;
  end: Date | null;
} {
  if (!rangeStr) return { start: null, end: null };

  // 处理逗号分隔的日期格式
  if (rangeStr.includes(",")) {
    const [startStr, endStr] = rangeStr.split(",").map((s) => s.trim());
    return {
      start: startStr ? new Date(startStr) : null,
      end: endStr ? new Date(endStr) : null,
    };
  }

  // 处理连字符分隔的年份格式
  if (rangeStr.includes("-")) {
    const parts = rangeStr.split("-");
    if (parts.length === 2) {
      const [startYear, endYear] = parts;
      return {
        start: startYear ? new Date(`${startYear}-01-01`) : null,
        end: endYear ? new Date(`${endYear}-12-31`) : null,
      };
    }
  }

  return { start: null, end: null };
}

/**
 * 解析数值范围字符串
 * @param rangeStr 格式: "100-500" 或 "100-" 或 "-500"
 * @returns {min: number|null, max: number|null}
 */
function parseNumberRange(rangeStr: string): {
  min: number | null;
  max: number | null;
} {
  if (!rangeStr) return { min: null, max: null };

  if (rangeStr.includes("-")) {
    const parts = rangeStr.split("-");
    if (parts.length === 2) {
      const [minStr, maxStr] = parts;
      return {
        min: minStr ? parseInt(minStr, 10) : null,
        max: maxStr ? parseInt(maxStr, 10) : null,
      };
    }
  }

  return { min: null, max: null };
}

/**
 * 检查字段值是否匹配操作符和查询值
 * @param fieldValue 字段值
 * @param operator 操作符
 * @param queryValue 查询值
 * @returns 是否匹配
 */
function matchesFieldQuery(
  fieldValue: any,
  operator: string,
  queryValue: string,
): boolean {
  if (!fieldValue && !queryValue) return true;
  if (!fieldValue || !queryValue) return false;

  const fieldStr = String(fieldValue).toLowerCase();
  const queryStr = queryValue.toLowerCase();

  switch (operator) {
    case "exact":
      return fieldStr === queryStr;
    case "contains":
      return fieldStr.includes(queryStr);
    case "startsWith":
      return fieldStr.startsWith(queryStr);
    case "endsWith":
      return fieldStr.endsWith(queryStr);
    case "regex":
      try {
        const regex = new RegExp(queryValue, "i");
        return regex.test(fieldStr);
      } catch {
        return false;
      }
    default:
      return fieldStr.includes(queryStr);
  }
}

/**
 * 计算项目的相关性评分
 * @param item Zotero项目
 * @param params 搜索参数
 * @returns 相关性评分和匹配字段
 */
function calculateRelevanceScore(
  item: Zotero.Item,
  params: SearchParams,
): { score: number; matchedFields: string[] } {
  let score = 0;
  const matchedFields: string[] = [];
  const boostFields = params.boostFields?.split(",").map((f) => f.trim()) || [];

  // 基础字段权重
  const fieldWeights: Record<string, number> = {
    title: 3.0,
    creator: 2.0,
    abstractNote: 1.5,
    publicationTitle: 1.2,
    tags: 1.0,
    extra: 0.5,
  };

  // 应用提升权重
  boostFields.forEach((field) => {
    if (fieldWeights[field]) {
      fieldWeights[field] *= 2;
    }
  });

  // 检查各字段匹配情况
  if (params.q) {
    const query = params.q.toLowerCase();
    Object.entries(fieldWeights).forEach(([field, weight]) => {
      let fieldValue: string = "";

      if (field === "creator") {
        fieldValue = item
          .getCreators()
          .map((c) => `${c.firstName} ${c.lastName}`)
          .join(" ");
      } else if (field === "tags") {
        fieldValue = item
          .getTags()
          .map((t) => t.tag)
          .join(" ");
      } else {
        try {
          fieldValue = item.getField(field as any) || "";
        } catch {
          fieldValue = "";
        }
      }

      if (fieldValue.toLowerCase().includes(query)) {
        score += weight;
        matchedFields.push(field);
      }
    });
  }

  // 特定字段匹配加分
  if (
    params.title &&
    item.getField("title")?.toLowerCase().includes(params.title.toLowerCase())
  ) {
    score += fieldWeights.title || 3.0;
    if (!matchedFields.includes("title")) matchedFields.push("title");
  }

  if (params.creator) {
    const creators = item
      .getCreators()
      .map((c) => `${c.firstName} ${c.lastName}`.toLowerCase());
    if (creators.some((c) => c.includes(params.creator!.toLowerCase()))) {
      score += fieldWeights.creator || 2.0;
      if (!matchedFields.includes("creator")) matchedFields.push("creator");
    }
  }

  return { score, matchedFields };
}

/**
 * 执行全文搜索
 * @param query 搜索词
 * @param libraryID 库ID
 * @param mode 搜索模式
 * @param operator 操作符
 * @returns 匹配的项目ID列表
 */
// 2.4.1 perf: note HTML -> plain text conversion is deterministic for unchanged note HTML.
// Cache by exact raw HTML string so repeated full-text searches do not re-run the Gecko
// parser over every note (and any edit invalidates naturally by string inequality).
const NOTE_PLAIN_TEXT_CACHE = new Map<string, string>();
const NOTE_PLAIN_TEXT_CACHE_MAX = 4000;
function notePlainTextCached(note: any, parser: nsIParserUtils): string {
  const raw = note.getNote();
  if (typeof raw !== "string") {
    return parser.convertToPlainText(raw, Components.interfaces.nsIDocumentEncoder.OutputRaw!, 0);
  }
  const cached = NOTE_PLAIN_TEXT_CACHE.get(raw);
  if (cached !== undefined) return cached;
  const text = parser.convertToPlainText(raw, Components.interfaces.nsIDocumentEncoder.OutputRaw!, 0);
  if (NOTE_PLAIN_TEXT_CACHE.size >= NOTE_PLAIN_TEXT_CACHE_MAX) NOTE_PLAIN_TEXT_CACHE.clear();
  NOTE_PLAIN_TEXT_CACHE.set(raw, text);
  return text;
}

async function performFulltextSearch(
  query: string,
  libraryID: number,
  mode: "attachment" | "note" | "both" = "both",
  operator: "contains" | "exact" | "regex" = "contains",
): Promise<{
  itemIDs: number[];
  matchDetails: Map<number, any>;
  mapping: Record<string, any>;
}> {
  if (!["attachment", "note", "both"].includes(mode)) {
    throw new MCPError(400, "Invalid fulltextMode");
  }

  let matcher: ReturnType<typeof createFulltextMatcher>;
  try {
    matcher = createFulltextMatcher(query, operator);
  } catch (error) {
    throw new MCPError(400, error instanceof Error ? error.message : "Invalid fulltext query");
  }

  const matchDetails = new Map<number, any>();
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
  async function record(item: Zotero.Item, text: string) {
    const snippet = matcher.snippet(text);
    if (!snippet) return;
    const isNote = item.isNote();
    const resolved = isNote
      ? await resolveNoteHit(item, libraryID)
      : await resolveAttachmentHit(item, libraryID);
    if (!resolved) return;
    mapping.sourceHits++;
    const sourceIdentity =
      resolved.kind + ":" + libraryID + ":" + resolved.sourceKey;
    const targetIdentity = resolved.targetID + ":" + resolved.targetKey;
    const previousTarget = seenSources.get(sourceIdentity);
    if (previousTarget !== undefined) {
      if (previousTarget !== targetIdentity) {
        throw new Error("Conflicting target mapping for source item");
      }
      mapping.duplicateSources++;
      return;
    }
    seenSources.set(sourceIdentity, targetIdentity);
    mapping.uniqueSources++;
    mapping.bySourceType[resolved.kind]++;
    const target = resolved.target;
    let details = matchDetails.get(target.id);
    if (!details) {
      details = {
        attachments: [],
        notes: [],
        sources: [],
        score: 0,
        targetID: resolved.targetID,
        targetKey: resolved.targetKey,
      };
      matchDetails.set(target.id, details);
      mapping.targetsMatched++;
    } else if (details.targetKey !== resolved.targetKey) {
      throw new Error("Target item identity conflict");
    }
    if (resolved.kind === "note") {
      details.notes.push({
        noteID: resolved.sourceID,
        noteKey: resolved.sourceKey,
        snippet,
        score: 1,
      });
      details.sources.push({
        type: "note",
        libraryID: resolved.sourceLibraryID,
        id: resolved.sourceID,
        key: resolved.sourceKey,
        targetKey: resolved.targetKey,
        parentKey: resolved.directParentKey,
        matchType: "fulltext",
        snippet,
        score: 1,
      });
    } else {
      let filename = "";
      let contentType = "";
      let linkMode: any = null;
      try {
        filename =
          typeof item.attachmentFilename === "string"
            ? item.attachmentFilename
            : "";
        contentType =
          typeof item.attachmentContentType === "string"
            ? item.attachmentContentType
            : "";
        linkMode =
          typeof item.attachmentLinkMode === "number"
            ? item.attachmentLinkMode
            : null;
      } catch {
        throw new Error("Unable to read attachment source metadata");
      }
      details.attachments.push({
        attachmentID: resolved.sourceID,
        attachmentKey: resolved.sourceKey,
        filename,
        snippet,
        score: 1,
      });
      details.sources.push({
        type: "attachment",
        libraryID: resolved.sourceLibraryID,
        id: resolved.sourceID,
        key: resolved.sourceKey,
        targetKey: resolved.targetKey,
        parentKey: resolved.directParentKey,
        matchType: "fulltext",
        filename,
        contentType,
        linkMode,
        snippet,
        score: 1,
      });
    }
    details.score++;
  }

  async function sourceIds(type: "note" | "attachment"): Promise<number[]> {
    const s = new Zotero.Search();
    (s as any).libraryID = libraryID;
    s.addCondition("itemType", "is", type);
    return await s.search();
  }

  async function sources(type: "note" | "attachment") {
    const ids = await sourceIds(type);
    return ids.length ? Zotero.Items.getAsync(ids) : [];
  }

  if (mode !== "attachment") {
    const parser: nsIParserUtils = (Components.classes as any)["@mozilla.org/parserutils;1"]
      .getService(Components.interfaces.nsIParserUtils);
    const notes = await sources("note");
    for (const note of notes) {
      let isNote = false;
      try {
        isNote = typeof note?.isNote === "function" && note.isNote() === true;
      } catch {
        throw new Error(HIT_TARGET_ERRORS.sourceType);
      }
      if (!isNote) throw new Error(HIT_TARGET_ERRORS.sourceType);
      let deleted: any;
      try {
        deleted = note.deleted;
      } catch {
        throw new Error(HIT_TARGET_ERRORS.sourceDeleted);
      }
      if (typeof deleted !== "boolean") {
        throw new Error(HIT_TARGET_ERRORS.sourceDeleted);
      }
      if (deleted) continue;
      await record(note, notePlainTextCached(note, parser));
    }
  }

  if (mode !== "note") {
    // 2.4.1 perf: resolve candidate attachment IDs BEFORE loading item objects/cache files.
    // Attachments excluded by the FTS index (not matching the indexed term and already indexed)
    // were previously loaded and read from disk only to be discarded.
    const attachmentIDs = await sourceIds("attachment");
    // Per-item stats are needed only for non-cached text types. Never use
    // attachmentText or indexItems: both can trigger PDF extraction.
    const indexed = new Set(await Zotero.DB.columnQueryAsync<number>(
      "SELECT itemID FROM fulltextItems JOIN items USING (itemID) " +
      "WHERE libraryID=? AND indexedChars>0", [libraryID],
    ));
    const ft = Zotero.FullText as typeof Zotero.FullText & {
      findItemsWithContent?: (term: string, libraryID: number) => Promise<number[] | null>;
    };
    let candidateIDs = attachmentIDs;
    if (matcher.word && ft.findItemsWithContent && attachmentIDs.length > 0) {
      const hits = await ft.findItemsWithContent(matcher.word, libraryID);
      if (hits !== null) {
        // Items whose FTS index has not been populated can still have a cache.
        const covered = new Set(await Zotero.DB.columnQueryAsync<number>(
          "SELECT itemID FROM ftindex.fulltextIndexState JOIN items USING (itemID) WHERE libraryID=?",
          [libraryID],
        ));
        const found = new Set(hits);
        candidateIDs = attachmentIDs.filter(id => !covered.has(id) || found.has(id));
      }
    }
    const candidates = candidateIDs.length ? await Zotero.Items.getAsync(candidateIDs) : [];

    async function readSource(item: Zotero.Item) {
      let isAttachment = false;
      try {
        isAttachment = typeof item?.isAttachment === "function" && item.isAttachment() === true;
      } catch {
        throw new Error(HIT_TARGET_ERRORS.sourceType);
      }
      if (!isAttachment) throw new Error(HIT_TARGET_ERRORS.sourceType);
      let deleted: any;
      try {
        deleted = item.deleted;
      } catch {
        throw new Error(HIT_TARGET_ERRORS.sourceDeleted);
      }
      if (typeof deleted !== "boolean") {
        throw new Error(HIT_TARGET_ERRORS.sourceDeleted);
      }
      if (deleted) return;
      const mime = item.attachmentContentType || "";
      try {
        if (ft.isCachedMIMEType(mime)) {
          return await IOUtils.readUTF8(ft.getItemCacheFile(item).path);
        }
        if (indexed.has(item.id) && Zotero.MIME.isTextType(mime)) {
          const path = await item.getFilePathAsync();
          if (!path) return;
          const text = await Zotero.File.getContentsAsync(path, item.attachmentCharset || "utf-8");
          if (typeof text === "string") return text;
        }
      } catch (error) {
        if ((error as Error).name !== "NotFoundError") {
          throw new MCPError(500, "Unable to read indexed attachment " + item.key);
        }
      }
    }
    for (let i = 0; i < candidates.length; i += 8) {
      const batch = candidates.slice(i, i + 8);
      const texts = await Promise.all(batch.map(readSource));
      for (let j = 0; j < batch.length; j++) {
        const text = texts[j];
        if (text) await record(batch[j], text);
      }
    }
  }

  return { itemIDs: [...matchDetails.keys()], matchDetails, mapping };
}

/**
 * 应用高级过滤条件到项目列表
 * @param items 项目列表
 * @param params 搜索参数
 * @returns 过滤后的项目列表
 */
function applyAdvancedFilters(
  items: Zotero.Item[],
  params: SearchParams,
): Zotero.Item[] {
  return items.filter((item) => {
    // 日期范围过滤
    if (params.yearRange) {
      const { start, end } = parseDateRange(params.yearRange);
      if (start || end) {
        const itemDate = item.getField("date");
        if (itemDate) {
          const year = parseInt(itemDate.toString().substring(0, 4), 10);
          if (start && year < start.getFullYear()) return false;
          if (end && year > end.getFullYear()) return false;
        }
      }
    }

    // 添加日期范围过滤
    if (params.dateAddedRange) {
      const { start, end } = parseDateRange(params.dateAddedRange);
      if (start || end) {
        const dateAdded = new Date(item.dateAdded);
        if (start && dateAdded < start) return false;
        if (end && dateAdded > end) return false;
      }
    }

    // 修改日期范围过滤
    if (params.dateModifiedRange) {
      const { start, end } = parseDateRange(params.dateModifiedRange);
      if (start || end) {
        const dateModified = new Date(item.dateModified);
        if (start && dateModified < start) return false;
        if (end && dateModified > end) return false;
      }
    }

    // 页数范围过滤
    if (params.numPagesRange) {
      const { min, max } = parseNumberRange(params.numPagesRange);
      if (min || max) {
        const numPages = parseInt(item.getField("numPages") || "0", 10);
        if (min && numPages < min) return false;
        if (max && numPages > max) return false;
      }
    }

    // 高级字段匹配
    if (params.titleOperator && params.title) {
      const title = item.getField("title") || "";
      if (!matchesFieldQuery(title, params.titleOperator, params.title)) {
        return false;
      }
    }

    if (params.creatorOperator && params.creator) {
      const creators = item
        .getCreators()
        .map((c) => `${c.firstName} ${c.lastName}`)
        .join(" ");
      if (
        !matchesFieldQuery(creators, params.creatorOperator, params.creator)
      ) {
        return false;
      }
    }

    if (params.abstractOperator && params.abstractText) {
      const abstract = item.getField("abstractNote") || "";
      if (
        !matchesFieldQuery(
          abstract,
          params.abstractOperator,
          params.abstractText,
        )
      ) {
        return false;
      }
    }

    if (params.publicationTitleOperator && params.publicationTitle) {
      const pubTitle = item.getField("publicationTitle") || "";
      if (
        !matchesFieldQuery(
          pubTitle,
          params.publicationTitleOperator,
          params.publicationTitle,
        )
      ) {
        return false;
      }
    }

    // 其他字段精确匹配
    const exactMatchFields = ["language", "rights", "url", "extra"];
    for (const field of exactMatchFields) {
      const paramValue = params[field as keyof SearchParams];
      if (paramValue && typeof paramValue === "string") {
        const fieldValue = item.getField(field as any) || "";
        if (!fieldValue.toLowerCase().includes(paramValue.toLowerCase())) {
          return false;
        }
      }
    }

    return true;
  });
}

function safeTargetRead<T>(fn: () => T, message: string): T {
  try {
    return fn();
  } catch {
    throw new Error(message);
  }
}

function targetIsAttachment(item: any): boolean {
  try {
    if (typeof item?.isAttachment !== "function") {
      throw new Error();
    }
    const value = item.isAttachment();
    if (typeof value !== "boolean") throw new Error();
    return value;
  } catch {
    throw new Error("Unable to determine target item type");
  }
}

function targetIsNote(item: any): boolean {
  try {
    if (typeof item?.isNote !== "function") throw new Error();
    const value = item.isNote();
    if (typeof value !== "boolean") throw new Error();
    return value;
  } catch {
    throw new Error("Unable to determine target item type");
  }
}

function matchTargetTags(
  item: any,
  params: SearchParams,
): { matched: boolean; matchedTags?: string[] } {
  const rawTags =
    params.tags !== undefined ? params.tags : params.tag;
  const queryTags = Array.isArray(rawTags)
    ? rawTags
    : rawTags
      ? [rawTags]
      : [];
  if (!queryTags.length) return { matched: true };
  const tagMatch = params.tagMatch || "exact";
  const tagMode = params.tagMode || "any";
  let itemTags: string[];
  try {
    if (typeof item.getTags !== "function") throw new Error();
    const tags = item.getTags();
    if (!Array.isArray(tags)) throw new Error();
    itemTags = tags.map((t: any) => String(t?.tag ?? t));
  } catch {
    throw new Error("Unable to read target item tags");
  }
  const matchedTags: string[] = [];
  for (const queryTag of queryTags) {
    const isMatch = itemTags.some((itemTag) => {
      switch (tagMatch) {
        case "contains":
          return itemTag.toLowerCase().includes(queryTag.toLowerCase());
        case "startsWith":
          return itemTag.toLowerCase().startsWith(queryTag.toLowerCase());
        case "exact":
        default:
          return itemTag.toLowerCase() === queryTag.toLowerCase();
      }
    });
    if (isMatch) matchedTags.push(queryTag);
  }
  const uniqueMatched = [...new Set(matchedTags)];
  let shouldInclude = false;
  switch (tagMode) {
    case "all":
      shouldInclude = uniqueMatched.length === queryTags.length;
      break;
    case "none":
      shouldInclude = uniqueMatched.length === 0;
      break;
    case "any":
    default:
      shouldInclude = uniqueMatched.length > 0;
      break;
  }
  return { matched: shouldInclude, matchedTags: uniqueMatched };
}

async function targetMatchesLegacyFilters(
  item: any,
  params: SearchParams,
  libraryID: number,
  resolvedCollection: any,
): Promise<{ matched: boolean; matchedTags?: string[] }> {
  if (params.key) {
    const key = safeTargetRead(
      () => item?.key,
      "Unable to read target item identity",
    );
    if (key !== params.key) return { matched: false };
  }
  if (params.title) {
    const title = safeTargetRead(
      () => item.getField("title") || "",
      "Unable to read target item metadata",
    );
    const operator = params.titleOperator || "contains";
    if (!matchesFieldQuery(title, operator, params.title)) {
      return { matched: false };
    }
  }
  if (params.creator) {
    const creators = safeTargetRead(() => {
      if (typeof item.getCreators !== "function") throw new Error();
      const list = item.getCreators();
      if (!Array.isArray(list)) throw new Error();
      return list
        .map((c: any) => ((c?.firstName || "") + " " + (c?.lastName || "")).trim())
        .join(" ");
    }, "Unable to read target item creators");
    const operator = params.creatorOperator || "contains";
    if (!matchesFieldQuery(creators, operator, params.creator)) {
      return { matched: false };
    }
  }
  if (params.year !== undefined && params.year !== "") {
    const date = String(
      safeTargetRead(
        () => item.getField("date") || "",
        "Unable to read target item metadata",
      ),
    );
    const year = date.match(/\d{4}/)?.[0] || "";
    if (year !== String(params.year).trim()) return { matched: false };
  }
  if (params.doi !== undefined && params.doi !== "") {
    const doi = String(
      safeTargetRead(
        () => item.getField("DOI") || "",
        "Unable to read target item metadata",
      ),
    );
    if (!doi.toLowerCase().includes(String(params.doi).toLowerCase())) {
      return { matched: false };
    }
  }
  if (params.isbn !== undefined && params.isbn !== "") {
    const isbn = String(
      safeTargetRead(
        () => item.getField("ISBN") || "",
        "Unable to read target item metadata",
      ),
    );
    if (!isbn.toLowerCase().includes(String(params.isbn).toLowerCase())) {
      return { matched: false };
    }
  }
  if (params.collection !== undefined && params.collection !== "") {
    if (!resolvedCollection) return { matched: false };
    const memberships = getItemCollections(item, libraryID);
    if (!memberships.includes(resolvedCollection.id)) {
      return { matched: false };
    }
  }
  for (const flag of ["hasAttachment", "hasNote"] as const) {
    const raw = params[flag];
    if (raw === undefined || raw === "") continue;
    const text = String(raw);
    if (text !== "true" && text !== "false") {
      throw new Error("Invalid target filter parameter");
    }
    const want = text === "true";
    const count = safeTargetRead(() => {
      if (flag === "hasAttachment") {
        if (targetIsAttachment(item)) return 0;
        if (typeof item.getAttachments !== "function") throw new Error();
        const ids = item.getAttachments();
        if (!Array.isArray(ids)) throw new Error();
        return ids.length;
      }
      if (targetIsNote(item)) return 0;
      if (typeof item.getNotes !== "function") throw new Error();
      const ids = item.getNotes();
      if (!Array.isArray(ids)) throw new Error();
      return ids.length;
    }, "Unable to read target item metadata");
    if ((count > 0) !== want) return { matched: false };
  }
  const tagResult = matchTargetTags(item, params);
  if (!tagResult.matched) return { matched: false };
  if (params.includeAttachments === "false" && targetIsAttachment(item)) {
    return { matched: false };
  }
  try {
    if (applyAdvancedFilters([item], params).length === 0) {
      return { matched: false };
    }
  } catch {
    throw new Error("Unable to read target item metadata");
  }
  return { matched: true, matchedTags: tagResult.matchedTags };
}

function normalizeHitSources(sources: any[]): any[] {
  return [...sources].sort((a, b) => {
    if (a.type !== b.type) return a.type < b.type ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return (a.id || 0) - (b.id || 0);
  });
}

function countHitSources(sources: any[]): {
  attachment: number;
  note: number;
  annotation: number;
} {
  const counts = { attachment: 0, note: 0, annotation: 0 };
  for (const source of sources) {
    if (source.type === "attachment") counts.attachment++;
    else if (source.type === "note") counts.note++;
    else if (source.type === "annotation") counts.annotation++;
  }
  return counts;
}

async function loadValidatedTargetSummary(
  item: any,
  libraryID: number,
): Promise<any[]> {
  if (targetIsAttachment(item)) return [];
  const isNoteTarget = targetIsNote(item);
  let attachmentIDs: any;
  try {
    if (typeof item.getAttachments !== "function") {
      if (isNoteTarget) return [];
      throw new Error();
    }
    attachmentIDs = item.getAttachments();
  } catch {
    throw new Error("Unable to read attachments for a target item");
  }
  if (!Array.isArray(attachmentIDs)) {
    throw new Error("Unable to read attachments for a target item");
  }
  const targetKey = safeTargetRead(
    () => item.key,
    "Unable to determine target item identity",
  );
  if (typeof targetKey !== "string" || targetKey.length === 0) {
    throw new Error("Unable to determine target item identity");
  }
  const validated: any[] = [];
  for (const attachmentID of attachmentIDs) {
    const info = await loadValidatedAttachment(
      attachmentID,
      item,
      targetKey,
      libraryID,
      "Target item returned an invalid attachment relation",
    );
    validated.push({
      key: info.key,
      filename: info.filename,
      contentType: info.contentType,
      linkMode: info.linkMode,
    });
  }
  return validated;
}

async function formatTargetResultItem(
  item: any,
  sources: any[],
  params: SearchParams,
  libraryID: number,
  matchedTags: string[] | undefined,
  useRelevanceScoring: boolean,
): Promise<Record<string, any>> {
  const formatted = formatItemBrief(item);
  if (targetIsAttachment(item)) {
    let filePath = "";
    try {
      filePath =
        typeof item.getFilePath === "function" ? item.getFilePath() || "" : "";
    } catch {
      filePath = "";
    }
    formatted.attachments = [
      {
        key: item.key,
        filename: item.attachmentFilename || "",
        filePath,
        contentType: item.attachmentContentType || "",
        linkMode: item.attachmentLinkMode,
      },
    ];
  } else {
    const validated = await loadValidatedTargetSummary(item, libraryID);
    formatted.attachments = validated.slice(0, 3);
    if (validated.length > 3) {
      formatted.attachmentsTruncated = true;
      formatted.totalAttachments = validated.length;
    }
  }
  if (matchedTags && matchedTags.length > 0) {
    formatted.matchedTags = matchedTags;
  }
  if (useRelevanceScoring) {
    try {
      const { score, matchedFields } = calculateRelevanceScore(item, params);
      formatted.relevanceScore = score;
      formatted.matchedFields = matchedFields;
    } catch {
      // Relevance scoring is auxiliary and must not hide the mapped result.
    }
  }
  const sortedSources = normalizeHitSources(sources);
  const counts = countHitSources(sortedSources);
  formatted.targetKey = item.key;
  formatted.targetLibraryID = libraryID;
  formatted.hitSources = sortedSources;
  formatted.sourceCount = sortedSources.length;
  formatted.sourceCounts = counts;
  return formatted;
}

async function searchAttachmentTargets(
  params: SearchParams,
  libraryID: number,
  limit: number,
  offset: number,
  sort: string,
  direction: string,
  startTime: number,
): Promise<Record<string, any>> {
  if (params.key) {
    throw new Error('targetMode "target" cannot be combined with key or itemID');
  }
  const search = new Zotero.Search();
  (search as any).libraryID = libraryID;
  search.addCondition("itemType", "is", "attachment");
  let rawIDs: any;
  try {
    rawIDs = await search.search();
  } catch {
    throw new Error("Unable to load attachment sources");
  }
  if (!Array.isArray(rawIDs)) {
    throw new Error("Attachment source search returned an invalid result");
  }
  const uniqueIDs: number[] = [];
  const seenIDs = new Set<number>();
  for (const value of rawIDs) {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error("Attachment source search returned an invalid result");
    }
    if (!seenIDs.has(value)) {
      seenIDs.add(value);
      uniqueIDs.push(value);
    }
  }
  const loadedByID = new Map<number, any>();
  for (let index = 0; index < uniqueIDs.length; index += 500) {
    const chunk = uniqueIDs.slice(index, index + 500);
    let loaded: any;
    try {
      loaded = await Zotero.Items.getAsync(chunk);
    } catch {
      throw new Error("Unable to load attachment sources");
    }
    if (!Array.isArray(loaded)) {
      throw new Error("Attachment source search returned an invalid result");
    }
    const chunkSet = new Set(chunk);
    for (const item of loaded) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Attachment source search returned an invalid result");
      }
      let id: any;
      try {
        id = item.id;
      } catch {
        throw new Error("Unable to determine source item identity");
      }
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        !chunkSet.has(id)
      ) {
        throw new Error("Attachment source search returned an invalid result");
      }
      loadedByID.set(id, item);
    }
    for (const id of chunk) {
      if (!loadedByID.has(id)) {
        throw new Error("Unable to load attachment sources");
      }
    }
  }

  const mapping: Record<string, any> = {
    mode: "target",
    sourceHits: 0,
    uniqueSources: 0,
    duplicateSources: 0,
    targetsMatched: 0,
    targetsReturned: 0,
    bySourceType: { attachment: 0, note: 0, annotation: 0 },
  };
  const sourceTargets = new Map<string, string>();
  const targetGroups = new Map<
    string,
    {
      target: any;
      targetID: number;
      targetKey: string;
      sources: Map<string, any>;
      matchedTags?: string[];
    }
  >();
  const q = typeof params.q === "string" ? params.q.trim().toLowerCase() : "";
  for (const rawID of rawIDs) {
    const item = loadedByID.get(rawID);
    if (!item) throw new Error("Unable to load attachment sources");
    if (q) {
      const matches = safeTargetRead(() => {
        const title = item.getField("title");
        const filename = item.attachmentFilename;
        if (title !== undefined && title !== null && typeof title !== "string") {
          throw new Error();
        }
        if (
          filename !== undefined &&
          filename !== null &&
          typeof filename !== "string"
        ) {
          throw new Error();
        }
        const titleMatch =
          typeof title === "string" && title.toLowerCase().includes(q);
        const filenameMatch =
          typeof filename === "string" && filename.toLowerCase().includes(q);
        return titleMatch || filenameMatch;
      }, "Unable to read attachment source metadata");
      if (!matches) continue;
    }
    const resolved = await resolveAttachmentHit(item, libraryID);
    if (!resolved) continue;
    mapping.sourceHits++;
    const sourceIdentity = "attachment:" + libraryID + ":" + resolved.sourceKey;
    const targetIdentity = resolved.targetID + ":" + resolved.targetKey;
    const previous = sourceTargets.get(sourceIdentity);
    if (previous !== undefined) {
      if (previous !== targetIdentity) {
        throw new Error("Conflicting target mapping for source item");
      }
      mapping.duplicateSources++;
      continue;
    }
    sourceTargets.set(sourceIdentity, targetIdentity);
    mapping.uniqueSources++;
    mapping.bySourceType.attachment++;
    const groupKey = libraryID + ":" + resolved.targetKey;
    let group = targetGroups.get(groupKey);
    if (!group) {
      group = {
        target: resolved.target,
        targetID: resolved.targetID,
        targetKey: resolved.targetKey,
        sources: new Map(),
      };
      targetGroups.set(groupKey, group);
    } else if (group.targetID !== resolved.targetID) {
      throw new Error("Target item identity conflict");
    }
    let filename = "";
    let contentType = "";
    let linkMode: any = null;
    try {
      filename =
        typeof item.attachmentFilename === "string"
          ? item.attachmentFilename
          : "";
      contentType =
        typeof item.attachmentContentType === "string"
          ? item.attachmentContentType
          : "";
      linkMode =
        typeof item.attachmentLinkMode === "number"
          ? item.attachmentLinkMode
          : null;
    } catch {
      throw new Error("Unable to read attachment source metadata");
    }
    group.sources.set(sourceIdentity, {
      type: "attachment",
      libraryID: resolved.sourceLibraryID,
      id: resolved.sourceID,
      key: resolved.sourceKey,
      targetKey: resolved.targetKey,
      parentKey: resolved.directParentKey,
      matchType: "attachment_metadata",
      filename,
      contentType,
      linkMode,
    });
  }
  mapping.targetsMatched = targetGroups.size;

  let resolvedCollection: any = null;
  if (params.collection) {
    try {
      resolvedCollection = await Zotero.Collections.getByLibraryAndKeyAsync(
        libraryID,
        params.collection,
      );
    } catch {
      throw new Error("Unable to resolve target collection");
    }
    if (resolvedCollection) {
      let colLibrary: any;
      let colID: any;
      let colDeleted: any;
      try {
        colLibrary = resolvedCollection.libraryID;
        colID = resolvedCollection.id;
        colDeleted = resolvedCollection.deleted;
      } catch {
        throw new Error("Unable to resolve target collection");
      }
      if (
        colLibrary !== libraryID ||
        typeof colID !== "number" ||
        !Number.isSafeInteger(colID) ||
        colID <= 0 ||
        typeof colDeleted !== "boolean"
      ) {
        throw new Error("Unable to resolve target collection");
      }
      if (colDeleted) resolvedCollection = null;
    }
  }
  const filteredGroups: Array<typeof targetGroups extends Map<string, infer V> ? V : never> = [];
  for (const group of targetGroups.values()) {
    const filterResult = await targetMatchesLegacyFilters(
      group.target,
      params,
      libraryID,
      resolvedCollection,
    );
    if (!filterResult.matched) continue;
    group.matchedTags = filterResult.matchedTags;
    filteredGroups.push(group);
  }
  const total = filteredGroups.length;
  const directionLower = String(direction).toLowerCase();
  let orderedGroups = filteredGroups;
  if (sort === "relevance") {
    const scored = filteredGroups.map((group) => ({
      group,
      ...calculateRelevanceScore(group.target, params),
    }));
    scored.sort((a, b) => {
      if (a.score !== b.score) {
        return directionLower === "asc"
          ? a.score - b.score
          : b.score - a.score;
      }
      return a.group.targetKey < b.group.targetKey
        ? -1
        : a.group.targetKey > b.group.targetKey
          ? 1
          : 0;
    });
    orderedGroups = scored.map((entry) => entry.group);
  } else {
    const groupByID = new Map<number, (typeof filteredGroups)[number]>();
    for (const group of filteredGroups) groupByID.set(group.targetID, group);
    const sortedItems = await sortTargetItemsWithYield(
      filteredGroups.map((group) => group.target),
      sort,
      directionLower,
    );
    orderedGroups = sortedItems
      .map((item) => groupByID.get(item.id))
      .filter(Boolean) as typeof filteredGroups;
  }
  const pageGroups = orderedGroups.slice(offset, offset + limit);
  const useRelevanceScoring =
    params.relevanceScoring === "true" || sort === "relevance";
  const results: Record<string, any>[] = [];
  for (const group of pageGroups) {
    results.push(
      await formatTargetResultItem(
        group.target,
        [...group.sources.values()],
        params,
        libraryID,
        group.matchedTags,
        useRelevanceScoring,
      ),
    );
  }
  mapping.targetsReturned = total;
  return {
    query: params,
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
    },
    searchTime: `${Date.now() - startTime}ms`,
    results,
    searchFeatures: ["targetMapping", "attachment_metadata"],
    mapping,
    version: "2.0",
  };
}

function parseTargetPaginationParams(
  params: any,
  defaultLimit: number,
): { limit: number; offset: number } {
  const rawLimit = params?.limit;
  let limit: number;
  if (
    rawLimit === undefined ||
    rawLimit === "" ||
    rawLimit === 0 ||
    rawLimit === "0"
  ) {
    limit = defaultLimit;
  } else if (
    typeof rawLimit === "number" &&
    Number.isSafeInteger(rawLimit) &&
    rawLimit > 0
  ) {
    limit = rawLimit;
  } else if (typeof rawLimit === "string" && /^[1-9]\d*$/.test(rawLimit)) {
    limit = parseInt(rawLimit, 10);
  } else {
    throw new MCPError(400, "limit must be a positive integer");
  }
  limit = Math.min(limit, 500);

  const rawOffset = params?.offset;
  let offset = 0;
  if (rawOffset !== undefined && rawOffset !== "") {
    if (
      typeof rawOffset === "number" &&
      Number.isSafeInteger(rawOffset) &&
      rawOffset >= 0
    ) {
      offset = rawOffset;
    } else if (typeof rawOffset === "string" && /^\d+$/.test(rawOffset)) {
      offset = parseInt(rawOffset, 10);
    } else {
      throw new MCPError(400, "offset must be a non-negative integer");
    }
  }
  return { limit, offset };
}

/**
 * 处理搜索引擎请求
 * @param params 搜索参数
 */
export async function handleSearchRequest(
  params: SearchParams,
): Promise<Record<string, any>> {
  Zotero.debug(
    `[MCP Search] Received search params: ${JSON.stringify(params)}`,
  );
  const startTime = Date.now();

  // --- 1. 参数处理和验证 ---
  const libraryID = params.libraryID ?? Zotero.Libraries.userLibraryID;
  let limit = Math.min(parseInt(params.limit || "100", 10), 500);
  let offset = parseInt(params.offset || "0", 10);
  const sort = params.sort || "dateAdded";
  const direction = params.direction || "desc";

  if (!SUPPORTED_SORT_FIELDS.includes(sort)) {
    throw new MCPError(
      400,
      `Unsupported sort field: ${sort}. Supported fields are: ${SUPPORTED_SORT_FIELDS.join(", ")}`,
    );
  }
  if (!["asc", "desc"].includes(direction.toLowerCase())) {
    throw new MCPError(
      400,
      `Unsupported sort direction: ${direction}. Use 'asc' or 'desc'.`,
    );
  }

  const targetMode = params.targetMode === undefined ? "source" : params.targetMode;
  if (targetMode !== "source" && targetMode !== "target") {
    throw new MCPError(400, 'Invalid targetMode: expected "source" or "target"');
  }
  if (targetMode === "target" && !params.fulltext && params.itemType !== "attachment") {
    throw new MCPError(
      400,
      'targetMode "target" requires fulltext or itemType="attachment"',
    );
  }
  if (targetMode === "target") {
    const parsedPagination = parseTargetPaginationParams(params, 100);
    limit = parsedPagination.limit;
    offset = parsedPagination.offset;
  }
  if (targetMode === "target" && !params.fulltext && params.itemType === "attachment") {
    return await searchAttachmentTargets(
      params,
      libraryID,
      limit,
      offset,
      sort,
      direction,
      startTime,
    );
  }

  // --- 2. 精确 Key 查找 (优先) ---
  if (params.key && !params.fulltext) {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(
      libraryID,
      params.key,
    );
    return {
      query: params,
      pagination: { limit: 1, offset: 0, total: item ? 1 : 0, hasMore: false },
      searchTime: `${Date.now() - startTime}ms`,
      results: item ? [await formatItem(item)] : [],
    };
  }

  // --- 3. 处理全文搜索 (优先级高) ---
  let fulltextItemIDs: number[] = [];
  let fulltextMatchDetails = new Map<number, any>();
  let fulltextMapping: Record<string, any> | null = null;

  if (params.fulltext) {
    const mode = params.fulltextMode || "both";
    const operator = params.fulltextOperator || "contains";
    const fulltextResult = await performFulltextSearch(params.fulltext, libraryID, mode, operator);
    fulltextItemIDs = fulltextResult.itemIDs;
    fulltextMatchDetails = fulltextResult.matchDetails;
    fulltextMapping = fulltextResult.mapping;

    if (fulltextItemIDs.length === 0) {
      const emptyResponse: Record<string, any> = {
        query: params,
        pagination: { limit, offset, total: 0, hasMore: false },
        searchTime: `${Date.now() - startTime}ms`,
        results: [],
        searchFeatures: ["fulltext"]
      };
      if (targetMode === "target" && fulltextMapping) {
        emptyResponse.mapping = { ...fulltextMapping, targetsReturned: 0 };
        emptyResponse.searchFeatures.push("targetMapping");
      }
      return emptyResponse;
    }
  }

  // --- 3.5. 独立附件特殊处理（Zotero.Search 不能可靠搜索 attachment 类型条目）---
  if (params.itemType === "attachment" && !params.fulltext) {
    // 用干净的搜索对象找所有附件（包括子附件），再内存过滤出独立项
    const attachSearch = new Zotero.Search();
    (attachSearch as any).libraryID = libraryID;
    attachSearch.addCondition("itemType", "is", "attachment");
    const attachIDs = await attachSearch.search();
    let standaloneItems = (await Zotero.Items.getAsync(attachIDs)).filter(
      (item: Zotero.Item) => !item.parentItemID
    );

    // 如果还有 q 参数，对文件名/标题做简单过滤
    if (params.q) {
      const q = params.q.toLowerCase();
      standaloneItems = standaloneItems.filter((item: Zotero.Item) => {
        const title = (
          (item.getField("title") as string) ||
          item.attachmentFilename ||
          ""
        ).toLowerCase();
        return title.includes(q);
      });
    }

    const total = standaloneItems.length;
    const paginated = standaloneItems.slice(offset, offset + limit);
    const results = paginated.map((item: Zotero.Item) => {
      const formatted = formatItemBrief(item);
      formatted.attachments = [
        {
          key: item.key,
          filename: item.attachmentFilename || "",
          filePath: item.getFilePath() || "",
          contentType: item.attachmentContentType || "",
          linkMode: item.attachmentLinkMode,
        },
      ];
      return formatted;
    });

    return {
      query: params,
      pagination: {
        limit,
        offset,
        total,
        hasMore: offset + paginated.length < total,
      },
      searchTime: `${Date.now() - startTime}ms`,
      results,
      searchFeatures: ["standalone_attachments"],
    };
  }

  // --- 4. 构建 Zotero 搜索条件 (除标签外) ---
  const s = new Zotero.Search();
  (s as any).libraryID = libraryID;

  // 普通搜索条件
  if (params.q) {
    s.addCondition("quicksearch-everything", "contains", params.q);
  }

  const fieldMappings: { [key in keyof SearchParams]?: string } = {
    title: "title",
    creator: "creator",
    year: "date",
    itemType: "itemType",
    doi: "DOI",
    isbn: "ISBN",
  };

  // 向后兼容：如果提供了旧的 `tag` 参数且没有新的 `tags` 参数，则使用 Zotero 的原生标签搜索
  if (params.tag && !params.tags) {
    fieldMappings.tag = "tag";
  }

  for (const [paramKey, conditionKey] of Object.entries(fieldMappings)) {
    const value = params[paramKey as keyof SearchParams];
    if (value) {
      const operator = ["year", "itemType"].includes(paramKey)
        ? "is"
        : "contains";
      s.addCondition(conditionKey, operator, value as string);
    }
  }

  if (params.collection) {
    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      params.collection,
    );
    if (collection) {
      s.addCondition("collection", "is", collection.key);
    } else {
      return {
        // 无效 collection，返回空结果
        query: params,
        pagination: { limit, offset, total: 0, hasMore: false },
        searchTime: `${Date.now() - startTime}ms`,
        results: [],
      };
    }
  }

  if (params.hasAttachment)
    s.addCondition("attachment", "is", params.hasAttachment);
  if (params.hasNote) s.addCondition("note", "is", params.hasNote);
  // An orphan match keeps its own identity unless explicitly excluded.
  if (params.fulltext ? params.includeAttachments === "false" : params.includeAttachments !== "true")
    s.addCondition("itemType", "isNot", "attachment");
  if (params.fulltext ? params.includeNotes === "false" : params.includeNotes !== "true")
    s.addCondition("itemType", "isNot", "note");

  // --- 4. 执行初步搜索 ---
  let initialItemIDs: number[];
  
  if (params.fulltext) {
    // Apply metadata conditions to the resolved parent, not to the source
    // note or attachment. Preserve the order of full-text matches.
    initialItemIDs = fulltextItemIDs;
    if (params.key) {
      const target = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, params.key);
      initialItemIDs = target ? initialItemIDs.filter(id => id === target.id) : [];
    }
    if (params.q || params.collection || params.hasAttachment || params.hasNote ||
        params.includeAttachments === "false" || params.includeNotes === "false" ||
        Object.keys(fieldMappings).some(k => params[k as keyof SearchParams])) {
      const allowed = new Set(await s.search());
      initialItemIDs = initialItemIDs.filter(id => allowed.has(id));
    }
  } else {
    // 否则执行常规搜索
    initialItemIDs = await s.search();
  }
  
  if (initialItemIDs.length === 0) {
    const emptyResponse: Record<string, any> = {
      query: params,
      pagination: { limit, offset, total: 0, hasMore: false },
      searchTime: `${Date.now() - startTime}ms`,
      results: [],
    };
    if (targetMode === "target" && fulltextMapping) {
      emptyResponse.mapping = { ...fulltextMapping, targetsReturned: 0 };
      emptyResponse.searchFeatures = ["fulltext", "targetMapping"];
    }
    return emptyResponse;
  }

  // --- 5. 判断是否需要内存过滤/排序 ---
  const queryTags = Array.isArray(params.tags)
    ? params.tags
    : params.tags
      ? [params.tags]
      : [];
  const matchedTagsStats: Record<string, number> = {};

  const advancedFilterKeys = [
    "yearRange", "dateAddedRange", "dateModifiedRange", "numPagesRange",
    "titleOperator", "creatorOperator", "abstractOperator",
    "publicationTitleOperator", "language", "rights", "url", "extra",
  ];
  const needsInMemoryFiltering =
    targetMode === "target" ||
    queryTags.length > 0 ||
    params.relevanceScoring === "true" ||
    sort === "relevance" ||
    Object.keys(params).some((key) => advancedFilterKeys.includes(key));

  const useRelevanceScoring =
    params.relevanceScoring === "true" || sort === "relevance";
  let scoredItems: ScoredItem[] = [];
  let items: Zotero.Item[];

  if (!needsInMemoryFiltering) {
    // --- 快速路径：无需内存过滤，尽量在 ID 层面处理 ---
    const canSortByID = sort === "dateAdded" || sort === "dateModified";

    if (canSortByID) {
      // dateAdded/dateModified 可利用 ID 的大致插入顺序
      if (direction === "desc") {
        initialItemIDs.reverse();
      }
      const paginatedIDs = initialItemIDs.slice(offset, offset + limit);
      items = await Zotero.Items.getAsync(paginatedIDs);
    } else {
      // A page boundary is meaningful only after sorting the complete set.
      items = [];
      for (let i = 0; i < initialItemIDs.length; i += 500) {
        items.push(...await Zotero.Items.getAsync(initialItemIDs.slice(i, i + 500)));
      }
      // 使用预计算排序键（Schwartzian transform）
      items = await sortItemsWithYield(items, sort, direction);
    }
  } else {
    // --- 慢路径：需要内存过滤，加载全部 ---
    items = await Zotero.Items.getAsync(initialItemIDs);

    // 标签过滤（改为 for 循环 + yield）
    if (queryTags.length > 0) {
      const tagMatch = params.tagMatch || "exact";
      const tagMode = params.tagMode || "any";

      const filteredItems: Zotero.Item[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const itemTags = item.getTags().map((t) => t.tag);
        const matchedTags: string[] = [];

        for (const queryTag of queryTags) {
          const isMatch = itemTags.some((itemTag) => {
            switch (tagMatch) {
              case "contains":
                return itemTag.toLowerCase().includes(queryTag.toLowerCase());
              case "startsWith":
                return itemTag.toLowerCase().startsWith(queryTag.toLowerCase());
              case "exact":
              default:
                return itemTag.toLowerCase() === queryTag.toLowerCase();
            }
          });
          if (isMatch) {
            matchedTags.push(queryTag);
          }
        }

        const uniqueMatched = [...new Set(matchedTags)];
        let shouldInclude = false;
        switch (tagMode) {
          case "all":
            shouldInclude = uniqueMatched.length === queryTags.length;
            break;
          case "none":
            shouldInclude = uniqueMatched.length === 0;
            break;
          case "any":
          default:
            shouldInclude = uniqueMatched.length > 0;
            break;
        }

        if (shouldInclude) {
          (item as any).matchedTags = uniqueMatched;
          filteredItems.push(item);
          uniqueMatched.forEach((tag) => {
            matchedTagsStats[tag] = (matchedTagsStats[tag] || 0) + 1;
          });
        }

        // 每 100 条让出主线程
        if (i > 0 && i % 100 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      }
      items = filteredItems;
    }

    // 应用高级过滤条件
    if (Object.keys(params).some((key) => advancedFilterKeys.includes(key))) {
      items = applyAdvancedFilters(items, params);
    }

    // --- 6. 相关性评分和排序 ---
    if (useRelevanceScoring) {
      if (sort === "relevance") {
        // 按相关性排序：对全部评分后排序
        scoredItems = items.map((item) => {
          const { score, matchedFields } = calculateRelevanceScore(item, params);
          return { item, relevanceScore: score, matchedFields };
        });
        scoredItems.sort((a, b) => {
          if (a.relevanceScore === b.relevanceScore) {
            return a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0;
          }
          return direction === "asc"
            ? a.relevanceScore - b.relevanceScore
            : b.relevanceScore - a.relevanceScore;
        });
        items = scoredItems.map((si) => si.item);
      } else {
        // 非相关性排序：先排序，评分延后到分页后再算
        items =
          targetMode === "target"
            ? await sortTargetItemsWithYield(items, sort, direction.toLowerCase())
            : await sortItemsWithYield(items, sort, direction);
      }
    } else {
      items =
        targetMode === "target"
          ? await sortTargetItemsWithYield(items, sort, direction.toLowerCase())
          : await sortItemsWithYield(items, sort, direction);
    }
  }

  // --- 7. 分页和格式化 ---
  // 快速路径中 items 可能已是分页后的结果，使用 initialItemIDs.length 作为总数
  const isFastPathPaginated = !needsInMemoryFiltering && (sort === "dateAdded" || sort === "dateModified");
  const total = isFastPathPaginated ? initialItemIDs.length : items.length;
  const paginatedItems = isFastPathPaginated ? items : items.slice(offset, offset + limit);

  // 预构建评分 Map，避免 O(n) find
  const scoreMap = useRelevanceScoring
    ? new Map(scoredItems.map((si) => [si.item.id, si]))
    : null;

  const results: Record<string, any>[] = [];
  for (let i = 0; i < paginatedItems.length; i++) {
    const item = paginatedItems[i];
    const formatted = formatItemBrief(item);

    // 添加附件信息（不含 filePath，避免同步文件 I/O）
    if (targetMode === "target") {
      const validatedAttachments = await loadValidatedTargetSummary(item, libraryID);
      formatted.attachments = validatedAttachments.slice(0, 3);
      if (validatedAttachments.length > 3) {
        formatted.attachmentsTruncated = true;
        formatted.totalAttachments = validatedAttachments.length;
      }
    } else {
      try {
        const attachmentIDs = item.getAttachments();
        if (attachmentIDs && attachmentIDs.length > 0) {
          // 限制每个 item 最多 3 个附件
          const cappedIDs = attachmentIDs.slice(0, 3);
          const attachments: any[] = [];
          for (const id of cappedIDs) {
            const attachment = Zotero.Items.get(id);
            if (attachment && attachment.isAttachment()) {
              attachments.push({
                key: attachment.key,
                filename: attachment.attachmentFilename || '',
                contentType: attachment.attachmentContentType || '',
                linkMode: attachment.attachmentLinkMode
              });
            }
          }
          formatted.attachments = attachments;
          if (attachmentIDs.length > 3) {
            formatted.attachmentsTruncated = true;
            formatted.totalAttachments = attachmentIDs.length;
          }
        } else {
          formatted.attachments = [];
        }
      } catch (error) {
        ztoolkit.log(`[SearchEngine] Error getting attachments for item ${item.key}: ${error}`, "warn");
        formatted.attachments = [];
      }
    }

    // 添加标签匹配信息
    if ((item as any).matchedTags) {
      formatted.matchedTags = (item as any).matchedTags;
    }

    // 添加相关性评分信息
    if (useRelevanceScoring) {
      if (scoreMap) {
        // sort=relevance 时评分已预计算
        const scoredItem = scoreMap.get(item.id);
        if (scoredItem) {
          formatted.relevanceScore = scoredItem.relevanceScore;
          formatted.matchedFields = scoredItem.matchedFields;
        }
      } else {
        // 非 relevance 排序：延后到分页后，只评当前页的 items
        const { score, matchedFields } = calculateRelevanceScore(item, params);
        formatted.relevanceScore = score;
        formatted.matchedFields = matchedFields;
      }
    }

    // 添加全文搜索匹配详情
    if (params.fulltext && fulltextMatchDetails.has(item.id)) {
      const matchDetails = fulltextMatchDetails.get(item.id);
      formatted.fulltextMatch = {
        query: params.fulltext,
        mode: params.fulltextMode || "both",
        attachments: matchDetails.attachments || [],
        notes: matchDetails.notes || [],
        totalScore: matchDetails.score || 0
      };
      if (targetMode === "target") {
        const hitSources = normalizeHitSources(matchDetails.sources || []);
        const counts = countHitSources(hitSources);
        formatted.targetKey = item.key;
        formatted.targetLibraryID = libraryID;
        formatted.hitSources = hitSources;
        formatted.sourceCount = hitSources.length;
        formatted.sourceCounts = counts;
      }
    }

    results.push(formatted);

    // 每 5 个 item 让出主线程，避免 UI 冻结
    if (i > 0 && i % 5 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  // --- 8. 返回最终结果 ---
  const response: Record<string, any> = {
    query: params,
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
    },
    searchTime: `${Date.now() - startTime}ms`,
    results,
  };

  // 添加标签统计信息
  if (Object.keys(matchedTagsStats).length > 0) {
    response.matchedTags = matchedTagsStats;
  }
  if (targetMode === "target") {
    response.mapping = {
      ...(fulltextMapping || {
        mode: "target",
        sourceHits: 0,
        uniqueSources: 0,
        duplicateSources: 0,
        targetsMatched: 0,
        targetsReturned: 0,
        bySourceType: { attachment: 0, note: 0, annotation: 0 },
      }),
      targetsReturned: total,
    };
  }

  // 添加高级搜索统计信息
  if (useRelevanceScoring) {
    response.relevanceStats = {
      averageScore:
        scoredItems.length > 0
          ? scoredItems.reduce((sum, item) => sum + item.relevanceScore, 0) /
            scoredItems.length
          : 0,
      maxScore:
        scoredItems.length > 0
          ? Math.max(...scoredItems.map((item) => item.relevanceScore))
          : 0,
      minScore:
        scoredItems.length > 0
          ? Math.min(...scoredItems.map((item) => item.relevanceScore))
          : 0,
    };
  }

  // 添加搜索类型信息
  const searchFeatures: string[] = [];
  if (params.q) searchFeatures.push("fulltext");
  if (queryTags.length > 0) searchFeatures.push("tags");
  if (params.yearRange) searchFeatures.push("dateRange");
  if (
    params.titleOperator ||
    params.creatorOperator ||
    params.abstractOperator
  ) {
    searchFeatures.push("advancedOperators");
  }
  if (useRelevanceScoring) searchFeatures.push("relevanceScoring");
  if (targetMode === "target") searchFeatures.push("targetMapping");

  response.searchFeatures = searchFeatures;
  response.version = "2.0"; // 标记为增强版搜索引擎

  return response;
}
