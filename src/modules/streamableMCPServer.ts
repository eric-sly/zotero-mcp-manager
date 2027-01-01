import {
  handleGetLibraries,
  handleSearchLibraries,
  handleSearch,
  handleGetItem,
  handleGetCollections,
  handleSearchCollections,
  handleGetCollectionDetails,
  handleGetCollectionItems,
  handleGetSubcollections,
  handleGetItemAbstract,
  handleCreateCollection,
  handleUpdateCollection,
  handleDeleteCollection,
  handleAddItemsToCollection,
  handleRemoveItemsFromCollection,
} from './apiHandlers';
import { UnifiedContentExtractor } from './unifiedContentExtractor';
import { resolveAttachmentSourceMode } from './originalContentReader';
import { SmartAnnotationExtractor } from './smartAnnotationExtractor';
import { MCPSettingsService } from './mcpSettingsService';
import { describeLocators, describeLibraries, resolveLocators } from './objectLocator';
import { getTags, getItemTypes, getSavedSearches, executeSavedSearch, isSavedSearchKeyProvided, assertValidSavedSearchKey } from './discoveryService';
import { buildMetadataPreviewContext, createStableDetailItem, parseMetadataPreviewRequest } from './metadataPreview';
import { buildTypeChangePreviewContext, nativeTypeChangeSchema, parseTypeChangePreviewRequest, resolveTypeChangeTarget as resolveTypeChangePreviewTarget } from './typeChangePreview';
import { isPreviewSafeError, previewError } from './previewSafety';
import { isPreviewImportError, previewImport as runPreviewImport } from './previewImport';
import { isBibliographyPreviewError, previewBibliographyImport as runPreviewBibliographyImport } from './bibliographyPreview';
import { isIdentifierPreviewError, previewIdentifiers as runPreviewIdentifiers } from './identifierPreview';
import {
  BibliographyBatchError,
  BibliographyBatchService,
  bibliographyBatchEnvelopeFailureResult,
  isBibliographyBatchError,
  parseBibliographyBatchEnvelope,
} from './bibliographyBatch';
import type {
  BibliographyBatchServiceOptions,
  ParsedBibliographyBatchRequest,
} from './bibliographyBatch';
import { CreationCoordinator } from './creationCoordinator';
import {
  MetadataWriteError,
  MetadataWriteService,
  envelopeFailureResult,
  isMetadataWriteError,
  parseProtectedWriteEnvelope,
} from './metadataWrite';
import type { MetadataWriteServiceOptions } from './metadataWrite';
import {
  TypeChangeWriteError,
  TypeChangeWriteService,
  isTypeChangeWriteError,
  parseTypeChangeWriteEnvelope,
  typeChangeEnvelopeFailureResult,
} from './typeChangeWrite';
import type { TypeChangeWriteServiceOptions } from './typeChangeWrite';
import {
  RelatedWriteError,
  RelatedWriteService,
  buildRelatedPreviewContext,
  isRelatedWriteError,
  parseRelatedPreviewRequest,
  parseRelatedWriteEnvelope,
  relatedEnvelopeFailureResult,
} from './relatedWrite';
import type { RelatedWriteServiceOptions } from './relatedWrite';
import {
  ManualCreateError,
  ManualCreateService,
  isManualCreateError,
  manualCreateEnvelopeFailureResult,
  parseManualCreateEnvelope,
} from './manualCreate';
import type {
  ManualCreateServiceOptions,
  ParsedManualCreateRequest,
} from './manualCreate';
import { handleConditionalSearch, isConditionParameterProvided, isTrashScopeParameterProvided } from './conditionSearch';
import {
  executeSavedSearchWrite,
  isSavedSearchWriteError,
  parseSavedSearchWriteRequest,
} from './savedSearchWrite';
import {
  executeTagWrite,
  isTagWriteError,
  parseTagWriteRequest,
} from './tagWrite';
import {
  executeLibraryTagWrite,
  isLibraryTagWriteError,
  parseLibraryTagWriteRequest,
} from './libraryTagWrite';
import {
  AttachmentOpsError,
  executeAttachmentOps,
  isAttachmentOpsError,
  parseAttachmentOpsEnvelope,
} from './attachmentOps';
import {
  NoteWriteService,
  NOTE_WRITE_TOOL_DESCRIPTION,
  NOTE_WRITE_BATCH_TOOL_DESCRIPTION,
  buildNoteWriteInputSchema,
  buildNoteWriteBatchInputSchema,
  isNoteWriteError,
} from './noteWrite';
import {
  ANNOTATE_PDF_TOOL_DESCRIPTION,
  READER_OPEN_TOOL_DESCRIPTION,
  buildAnnotatePdfInputSchema,
  buildReaderOpenInputSchema,
  handleAnnotatePdf,
  handleReaderOpen,
  isPdfAnnotationError,
} from './pdfAnnotationWrite';
import { handleContentSearch, isContentSearchProvided } from './contentSearch';
import {
  handleDuplicateDetection,
  isDuplicateDetectionError,
} from './duplicateDetection';
import {
  LIBRARY_DELETE_TOOL_DESCRIPTION,
  buildLibraryDeleteInputSchema,
  handleLibraryDelete,
  isLibraryDeleteError,
} from './libraryDelete';
import {
  handleLibraryCite,
  isLibraryCiteError,
} from './libraryCite';
import {
  handleLibraryStatistics,
  isLibraryStatisticsError,
} from './libraryStatistics';
import {
  handleLibrarySettings,
  handleWriteLibrarySettings,
  isLibrarySettingsError,
} from './librarySettings';
import {
  handleOperationLog,
  isOperationLogError,
  isWriteToolForOperationLog,
  runWithOperationLog,
} from './operationLog';
import {
  handleUndo,
  isUndoError,
} from './undo';
import {
  EXCLUDED_REASON_CODES,
  BLOCKED_REASON_CODES,
  MAX_DECISION_ITEMS,
  MAX_DECISION_RECORDS,
  MAX_REVIEW_TARGETS,
  handleRecordPaperDecisions,
  handleReviewCoverage,
  isReviewCoverageError,
} from './reviewCoverage';
import { auditSchema, handleLibraryAudit } from './libraryAudit';
import {
  batchTaskReadSchema,
  batchTaskControlSchema,
  handleBatchTask,
  handleBatchTaskControl,
  safeBatchTaskErrorData,
} from './batchTask';
import { isBatchTaskError } from './batchTaskModel';
import { handleParseResources } from './parseResources';
import { handlePaperVault, handlePaperVaultExport } from './paperVault';
import { handleCitationKeys } from './citationKeys';
import { handleHandoffCandidates } from './handoffCandidates';
import { handleResearchStatus } from './researchStatus';
import { isResearchToolError } from './researchSupport';
import {
  WRITE_DISABLED_MESSAGE,
  assertToolCallAllowed,
  filterVisibleTools,
  getToolAccess,
  getVisibleToolNames,
} from './toolAccess';

function buildAttachmentOpsInputSchema(): any {
  const actions = [
    'importFile',
    'linkFile',
    'linkUrl',
    'importSnapshot',
    'findPdf',
    'rename',
    'relocate',
    'reparent',
    'detach',
    'trash',
  ];
  const fieldsByAction: Record<string, string[]> = {
    importFile: ['parentKey', 'filePath', 'title'],
    linkFile: ['parentKey', 'filePath', 'title'],
    linkUrl: ['parentKey', 'url', 'title'],
    importSnapshot: ['parentKey', 'filePath', 'url', 'title'],
    findPdf: ['parentKey', 'candidatePaths'],
    rename: ['attachmentKey', 'newName', 'updateTitle'],
    relocate: ['attachmentKey', 'newPath'],
    reparent: ['attachmentKeys', 'parentKey'],
    detach: ['attachmentKeys'],
    trash: ['attachmentKeys'],
  };
  const requiredByAction: Record<string, string[]> = {
    importFile: ['parentKey', 'filePath'],
    linkFile: ['parentKey', 'filePath'],
    linkUrl: ['parentKey', 'url'],
    importSnapshot: ['parentKey', 'filePath', 'url'],
    findPdf: ['parentKey', 'candidatePaths'],
    rename: ['attachmentKey', 'newName'],
    relocate: ['attachmentKey', 'newPath'],
    reparent: ['attachmentKeys', 'parentKey'],
    detach: ['attachmentKeys'],
    trash: ['attachmentKeys'],
  };
  const allActionFields = [
    'parentKey',
    'attachmentKey',
    'attachmentKeys',
    'candidatePaths',
    'filePath',
    'newPath',
    'newName',
    'url',
    'title',
    'updateTitle',
  ];
  const commonKeys = ['action', 'libraryID', 'libraryRef'];
  const execKeys = ['execute', 'expectedDigest'];
  const oneOf = actions.map((action) => {
    const allowed = new Set<string>([
      ...commonKeys,
      ...(action === 'findPdf' ? [] : execKeys),
      ...fieldsByAction[action],
    ]);
    const forbidden = allActionFields.filter((field) => !allowed.has(field));
    if (action === 'findPdf') forbidden.push('execute', 'expectedDigest');
    const branch: any = {
      properties: { action: { enum: [action] } },
      required: ['action', ...requiredByAction[action]],
    };
    if (forbidden.length) {
      branch.not = { anyOf: forbidden.map((field) => ({ required: [field] })) };
    }
    return branch;
  });
  const keyString = { type: 'string', minLength: 1, maxLength: 128 };
  const pathString = { type: 'string', minLength: 1, maxLength: 4096 };
  return {
    type: 'object',
    description:
      'Protected parent-item and attachment operations. Strict single object: unknown properties, wrong types, missing required fields and cross-action fields are rejected before any lookup or file access. Every action except findPdf is a read-only preview unless execute is true with the fresh expectedDigest (execute without expectedDigest returns preview_required; changed state or files return preview_stale). Offline scope only: linkUrl records URL metadata without fetching; importSnapshot imports a local .html/.htm file as a snapshot without fetching the remote page; findPdf only inspects caller-supplied local candidate paths and never downloads or invokes network PDF resolvers. File actions require filesEditable; all actions require an editable library. No direct database access, explicit transactions, dynamic evaluation or network access. Errors are stable -32603 codes without echoing raw paths, URLs, titles, file names, keys or native error text.',
    properties: {
      action: {
        type: 'string',
        enum: actions,
        description:
          'importFile: import a local file as a stored child attachment. linkFile: link a local file as a linked child attachment without copying. linkUrl: link a URL attachment without fetching. importSnapshot: import a local HTML file as a stored snapshot attachment. findPdf: read-only offline lookup of caller-supplied local PDF candidates. rename: rename an attachment file on disk. relocate: relink a linked-file attachment to an existing local file. reparent: move attachments under a live regular parent. detach: clear attachment parent references. trash: move attachments to the recoverable library trash.',
      },
      libraryID: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
      libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$' },
      execute: { type: 'boolean' },
      expectedDigest: { type: 'string', pattern: '^[0-9a-f]{32}$' },
      parentKey: { ...keyString, description: 'Live regular parent item key in the selected library.' },
      attachmentKey: { ...keyString, description: 'Live attachment key in the selected library.' },
      attachmentKeys: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
        items: keyString,
        description: 'One to one hundred unique live attachment keys in the selected library.',
      },
      candidatePaths: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: pathString,
        description: 'findPdf only. One to twenty absolute local candidate paths to inspect offline.',
      },
      filePath: { ...pathString, description: 'Absolute local file path (regular file, not a shortcut).' },
      newPath: { ...pathString, description: 'relocate only. New absolute local path to an existing regular file.' },
      newName: {
        type: 'string',
        minLength: 1,
        maxLength: 255,
        description: 'rename only. Plain leaf file name with the same extension as the current file.',
      },
      url: {
        type: 'string',
        minLength: 1,
        maxLength: 2000,
        description: 'http or https URL without whitespace or user credentials (metadata only, never fetched).',
      },
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 300,
        description: 'Optional non-empty bounded display title.',
      },
      updateTitle: {
        type: 'boolean',
        description: 'rename only. Update the attachment title when it still matches the old file name.',
      },
    },
    required: ['action'],
    additionalProperties: false,
    oneOf,
    allOf: [
      {
        if: { required: ['expectedDigest'] },
        then: {
          required: ['execute'],
          properties: { execute: { const: true } },
        },
      },
    ],
  };
}

export interface MCPRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: any;
}



export interface MCPResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
  sessionId?: string;
}

export interface MCPNotification {
  jsonrpc: '2.0';
  method: string;
  params?: any;
}

function parseTargetSearchPagination(
  args: any,
  defaultLimit: number,
): { limit: number; offset: number } {
  const rawLimit = args?.limit;
  let limit: number;
  if (
    rawLimit === undefined ||
    rawLimit === 0 ||
    rawLimit === '0'
  ) {
    limit = defaultLimit;
  } else if (
    typeof rawLimit === 'number' &&
    Number.isSafeInteger(rawLimit) &&
    rawLimit > 0
  ) {
    limit = rawLimit;
  } else if (typeof rawLimit === 'string' && /^[1-9]\d*$/.test(rawLimit)) {
    limit = parseInt(rawLimit, 10);
  } else {
    throw new Error('limit must be a positive integer');
  }
  limit = Math.min(limit, 500);

  const rawOffset = args?.offset;
  let offset = 0;
  if (rawOffset !== undefined) {
    if (
      typeof rawOffset === 'number' &&
      Number.isSafeInteger(rawOffset) &&
      rawOffset >= 0
    ) {
      offset = rawOffset;
    } else if (typeof rawOffset === 'string' && /^\d+$/.test(rawOffset)) {
      offset = parseInt(rawOffset, 10);
    } else {
      throw new Error('offset must be a non-negative integer');
    }
  }
  return { limit, offset };
}

/**
 * Streamable HTTP-based MCP Server integrated into Zotero Plugin
 *
 * This provides a complete MCP (Model Context Protocol) server implementation
 * that runs directly within the Zotero plugin. AI clients can connect using
 * streamable HTTP requests for real-time bidirectional communication.
 *
 * Architecture: AI Client (streamable HTTP) ↔ Zotero Plugin (integrated MCP server)
 */
export class StreamableMCPServer {
  private isInitialized: boolean = false;
  private serverInfo = {
    name: 'zotero-mcp-manager',
    version: '3.0.0',
  };
  private clientSessions: Map<string, { initTime: Date; lastActivity: Date; clientInfo?: any }> = new Map();
  private metadataWrites: MetadataWriteService;
  private typeChanges: TypeChangeWriteService;
  private relatedWrites: RelatedWriteService;
  private manualCreates: ManualCreateService;
  private bibliographyBatches: BibliographyBatchService;
  private noteWriteSession: NoteWriteService;

  constructor(options?: {
    metadataWrite?: MetadataWriteServiceOptions;
    typeChangeWrite?: TypeChangeWriteServiceOptions;
    relatedWrite?: RelatedWriteServiceOptions;
    manualCreate?: ManualCreateServiceOptions;
    bibliographyImport?: BibliographyBatchServiceOptions;
  }) {
    // Session-scoped in-memory approval/undo registry; lost on restart.
    this.metadataWrites = new MetadataWriteService(options?.metadataWrite);
    this.typeChanges = new TypeChangeWriteService({
      ...(options?.typeChangeWrite || {}),
      cacheGuard: options?.typeChangeWrite?.cacheGuard || {
        isUntrusted: (item: any) => this.metadataWrites.isCacheUntrusted(item),
        markUntrusted: (item: any) => this.metadataWrites.markCacheUntrusted(item),
      },
    });
    this.relatedWrites = new RelatedWriteService({
      ...(options?.relatedWrite || {}),
      cacheGuard: options?.relatedWrite?.cacheGuard || {
        isUntrusted: (item: any) => this.metadataWrites.isCacheUntrusted(item),
        markUntrusted: (item: any) => this.metadataWrites.markCacheUntrusted(item),
      },
    });
    const creationCoordinator =
      options?.manualCreate?.coordinator ||
      options?.bibliographyImport?.coordinator ||
      new CreationCoordinator();
    this.manualCreates = new ManualCreateService({
      ...(options?.manualCreate || {}),
      coordinator: creationCoordinator,
    });
    this.bibliographyBatches = new BibliographyBatchService({
      ...(options?.bibliographyImport || {}),
      coordinator: creationCoordinator,
    });
    // Session-scoped in-memory requestId idempotency for note_write tools.
    this.noteWriteSession = new NoteWriteService();
  }

  /**
   * Handle incoming MCP requests and return HTTP response
   */
  async handleMCPRequest(requestBody: string): Promise<{ status: number; statusText: string; headers: any; body: string }> {
    let parsedRequest: unknown;

    try {
      parsedRequest = JSON.parse(requestBody);
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Parse error: ${error}`);

      const errorResponse: MCPResponse = {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: 'Parse error'
        }
      };

      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(errorResponse)
      };
    }

    try {
      if (Array.isArray(parsedRequest)) {
        const batchError = this.createError(null, -32600, 'Invalid Request: batch requests are not supported');
        return {
          status: 400,
          statusText: "Bad Request",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(batchError)
        };
      }

      if (!parsedRequest || typeof parsedRequest !== 'object') {
        const invalidRequest = this.createError(null, -32600, 'Invalid Request');
        return {
          status: 400,
          statusText: "Bad Request",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(invalidRequest)
        };
      }

      const request = parsedRequest as MCPRequest;
      if (typeof request.method !== 'string' || !request.method.trim()) {
        const invalidRequest = this.createError(null, -32600, 'Invalid Request: method is required');
        return {
          status: 400,
          statusText: "Bad Request",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(invalidRequest)
        };
      }

      ztoolkit.log(`[StreamableMCP] Received: ${request.method}`);

      const response = await this.processRequest(request);

      if (response === null) {
        return {
          status: 202,
          statusText: "Accepted",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: ''
        };
      }

      const status = this.getHttpStatusForResponse(response);
      return {
        status,
        statusText: status === 400 ? "Bad Request" : "OK",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(response)
      };
      
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Error handling request: ${error}`);
      
      const errorResponse: MCPResponse = {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32603,
          message: 'Internal error'
        }
      };
      
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(errorResponse)
      };
    }
  }

  /**
   * Process individual MCP requests
   */
  private async processRequest(request: MCPRequest): Promise<MCPResponse | null> {
    const isNotification = this.isNotificationRequest(request);

    if (isNotification) {
      switch (request.method) {
        case 'initialized':
        case 'notifications/initialized':
          this.isInitialized = true;
          ztoolkit.log('[StreamableMCP] Client initialized (notification)');
          return null;
        default:
          if (request.method.startsWith('notifications/')) {
            ztoolkit.log(`[StreamableMCP] Ignoring unsupported notification: ${request.method}`);
            return null;
          }
          return this.createError(null, -32600, `Invalid Request: id is required for method ${request.method}`);
      }
    }

    try {
      switch (request.method) {
        case 'initialize':
          return this.handleInitialize(request);

        case 'initialized':
        case 'notifications/initialized':
          this.isInitialized = true;
          ztoolkit.log('[StreamableMCP] Client initialized');
          return this.createResponse(request.id ?? null, { success: true });

        case 'tools/list':
          return this.handleToolsList(request);

        case 'tools/call':
          if (!isWriteToolForOperationLog(request.params?.name)) {
            return await this.handleToolCall(request);
          }
          return await runWithOperationLog(
            request,
            (operationId) => this.handleToolCall(request, operationId),
          );

        case 'resources/list':
          return this.handleResourcesList(request);

        case 'prompts/list':
          return this.handlePromptsList(request);

        case 'ping':
          return this.handlePing(request);

        default:
          return this.createError(request.id ?? null, -32601, `Method not found: ${request.method}`);
      }
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Error processing ${request.method}: ${error}`);
      return this.createError(request.id ?? null, -32603, 'Internal error');
    }
  }

  private handleInitialize(request: MCPRequest): MCPResponse {
    // Extract client info from initialize request
    const clientInfo = request.params?.clientInfo || {};
    const sessionId = this.generateSessionId();
    
    // Store session info
    this.clientSessions.set(sessionId, {
      initTime: new Date(),
      lastActivity: new Date(),
      clientInfo
    });
    
    ztoolkit.log(`[StreamableMCP] Client initialized with session: ${sessionId}, client: ${clientInfo.name || 'unknown'}`);
    
    // Create standard MCP initialize response (no custom fields)
    return this.createResponse(request.id ?? null, {
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: {
          listChanged: true,
        },
        logging: {},
        prompts: {},
        resources: {},
      },
      serverInfo: this.serverInfo,
    });
  }

  private generateSessionId(): string {
    return 'mcp-session-' + Date.now().toString(36) + '-' + Math.random().toString(36).substr(2, 9);
  }

  private handleResourcesList(request: MCPRequest): MCPResponse {
    // Return empty resources list - we don't currently support resources
    return this.createResponse(request.id ?? null, { resources: [] });
  }

  private handlePromptsList(request: MCPRequest): MCPResponse {
    // Return empty prompts list - we don't currently support prompts
    return this.createResponse(request.id ?? null, { prompts: [] });
  }

  private handlePing(request: MCPRequest): MCPResponse {
    // Standard MCP ping response - just return empty result
    return this.createResponse(request.id ?? null, {});
  }

  private getHttpStatusForResponse(response: MCPResponse): number {
    if (!response.error) {
      return 200;
    }

    // Align transport status for structural request errors.
    if (response.error.code === -32600 || response.error.code === -32700) {
      return 400;
    }

    return 200;
  }


  private handleToolsList(request: MCPRequest): MCPResponse {
    return this.createResponse(request.id ?? null, { tools: this.getVisibleTools() });
  }

  public getVisibleTools(): any[] {
    return filterVisibleTools(this.getToolDefinitions());
  }

  public getToolDefinitions(): any[] {
    const tools = [
      {
        name: 'get_libraries',
        description: 'List all Zotero libraries available in the current client. Returns minimal library metadata for each library as a paginated array.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Maximum results to return' },
            offset: { type: 'number', description: 'Pagination offset' },
          },
        },
      },
      {
        name: 'search_library',
        description: 'Search the Zotero library with advanced parameters, boolean operators, relevance scoring, and pagination. Results are from user\'s personal library. Use itemKey with get_content for full text. mode only chooses the default result limit (minimal 30, preview 100, standard 200, complete 500; the maximum limit is 500); limit=0 falls back to the mode default. To find standalone PDFs without metadata, use itemType="attachment" (includeAttachments="true" is not required for that branch). Parameters not declared here are not validated; several are read by the execution layer through pass-through (for example creator, year, doi/isbn, tags/tag, collection, direction, key, hasAttachment/hasNote/includeNotes and tagMode/tagMatch), so do not rely on undeclared parameters: their behaviour may change. `author` is not mapped: the backend field is `creator`. Execute an existing saved search read-only by passing savedSearchKey (local numeric savedSearchID is accepted) and no other search filters; matching items are paginated and returned in the same shape as search results, with savedSearch metadata. savedSearchKey, when present, must be a non-empty non-whitespace string: explicit empty, whitespace-only or non-string values are rejected and never fall back to ordinary search. Results are strictly limited to items in the selected library; malformed native search results and condition read failures return tool errors. Optional structured conditions evaluate an AND/OR/NOT condition tree over regular items in the selected library only; see the conditions property for supported fields, operators, limits and mixing rules. The related top-level trashScope (active, trashed or all; default active) selects the deletion scope and is only valid together with conditions. conditions cannot be combined with legacy search filters, precise item locators or saved search execution. Legacy attachment metadata (itemType="attachment") and fulltext searches accept the optional targetMode (source default, or target) to explicitly enable mapped and aggregated target results with validated parent relations and hit sources. The optional contentSearch object adds a scoped, multi-group content search over abstracts, child notes and attachment text: it returns exact UTF-16 offsets, bounded snippets, source coverage states and a reliable page only when the cached text has verified page delimiters, distinguishes complete misses from partial or undetermined coverage, and paginates with a continuation cursor. It cannot be combined with other search parameters.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            q: { type: 'string', description: 'General search query' },
            title: { type: 'string', description: 'Title search' },
            titleOperator: {
              type: 'string',
              enum: ['contains', 'exact', 'startsWith', 'endsWith', 'regex'],
              description: 'Title search operator'
            },
            yearRange: { type: 'string', description: 'Year range (e.g., "2020-2023")' },
            fulltext: { type: 'string', description: 'Full-text search in attachments and notes' },
            fulltextMode: {
              type: 'string',
              enum: ['attachment', 'note', 'both'],
              description: 'Full-text source: attachment (cached or indexed text), note (visible text), both (default). Unindexed files may be skipped.'
            },
            fulltextOperator: {
              type: 'string',
              enum: ['contains', 'exact', 'regex'],
              description: 'Case-insensitive substring (contains), whole normalized source (exact), or restricted regex (max 256, no groups or alternation).'
            },
            itemType: {
              type: 'string',
              description: 'Filter by item type (e.g., "attachment" to list standalone files like PDFs imported without metadata, "journalArticle", "book", etc.). itemType="attachment" does not require includeAttachments="true".'
            },
            includeAttachments: {
              type: 'string',
              enum: ['true', 'false'],
              description: 'Include standalone attachment items (e.g., PDFs without parent item) in results. Default: false; when fulltext is provided, attachments are included unless includeAttachments="false". Setting itemType="attachment" does not require includeAttachments="true".'
            },
            mode: {
              type: 'string',
              enum: ['minimal', 'preview', 'standard', 'complete'],
              description: 'Sets only the default result limit: minimal (30), preview (100), standard (200), complete (500); the effective limit is capped at 500. Uses user default if not specified.'
            },
            relevanceScoring: { type: 'boolean', description: 'Enable relevance scoring' },
            sort: {
              type: 'string',
              enum: ['relevance', 'date', 'title', 'year'],
              description: 'Sort order'
            },
            limit: { type: 'number', description: 'Maximum results to return (overrides the mode default; limit=0 falls back to the mode default; capped at 500)' },
            offset: { type: 'number', description: 'Pagination offset' },
            savedSearchKey: {
              type: 'string',
              description: 'Key of an existing saved search in the selected library to execute with native Zotero conditions. When this property is present it must be a non-empty non-whitespace string; empty, whitespace-only, null, boolean, numeric, array or object values are rejected and never fall back to ordinary search. Use get_saved_searches to inspect definitions. Cannot be combined with other search filters. Results are strictly library-scoped and ordered by local item ID ascending for stable pagination; limit=0 falls back to the mode default. savedSearchID is accepted as a local numeric alternative.'
            },
            targetMode: {
              type: 'string',
              enum: ['source', 'target'],
              default: 'source',
              description: 'Optional hit-target mapping mode for legacy search only (not for conditions or saved searches). source (default) preserves legacy results and pagination. target enables attachment-hit target mapping for itemType="attachment" metadata searches and fulltext attachment/note hits: matched child attachments/notes map to their validated parent regular item, confirmed parentless attachments/notes remain their own targets with original item type and key, sources are aggregated and deduplicated by target with strict per-level relation validation, target metadata filters apply after source matching, and results include targetKey, targetLibraryID, hitSources (all unique sources, not limited by the 3-attachment summary), sourceCount, sourceCounts and a top-level mapping summary. target requires fulltext or itemType="attachment"; it cannot be combined with conditions, saved searches, trashScope, or key/itemID without fulltext. Invalid values fail before search.'
            },
            trashScope: {
              type: 'string',
              enum: ['active', 'trashed', 'all'],
              default: 'active',
              description: 'Deletion scope for conditions searches only (active, trashed or all; default active). Requires conditions and cannot be used with legacy search parameters or saved search execution. The whole condition tree and NOT are evaluated inside the selected scope. Each returned result includes a boolean deleted field, and query echoes trashScope.'
            },
            conditions: {
              type: 'object',
              description: 'Optional structured condition tree. Each node is exactly one of {all:[...]}, {any:[...]}, {not: node}, or a leaf {field, operator, value} (collection leaves also accept collectionID). all and any require non-empty arrays; not takes a single node. Maximum depth is 8 and maximum node count is 100. Fields and allowed operators: title, author (alias creator) and tag use is, isNot, contains, doesNotContain, startsWith, endsWith with non-empty string values; itemType uses is, isNot with an existing Zotero item type canonical program name (numeric IDs, numeric strings and non-canonical forms are rejected); year uses is, isNot, lt, lte, gt, gte with an integer year 1-9999; collection uses is, isNot with a collection key string or positive local numeric ID, plus optional collectionID that must match value when both are supplied (conflicting identifiers return Conflicting collection value and collectionID in condition, and collections outside the selected library are rejected); unfiled, hasTags and hasPDF use is with a boolean true or false value only. unfiled is true when a regular item has no live direct collection membership (membership only in trashed collections counts as unfiled; a live subcollection counts as filed). Every collection ID returned by getCollections() is validated for existence, matching object id, selected library membership and a strictly live boolean deleted state; read errors, unknown state, unverifiable or mismatched ownership return tool errors instead of treating the item as filed or unfiled. hasTags is true when the item itself has at least one manual or automatic tag; tags on attachments, notes or annotations are not inherited. hasPDF is true when any valid direct child attachment reports native isPDFAttachment metadata (imported or linked files; deleted, URL-only and non-PDF attachments are excluded; all attachments are checked regardless of the 3-item summary limit). dateAdded and dateModified use gte, gt, lte, lt with ISO 8601 date-time strings that include an explicit timezone offset (Z or ±HH:MM), normalized to UTC and compared at millisecond precision against native Zotero UTC timestamps; missing timezone offsets, invalid calendar dates and invalid types are rejected. Sorting by dateAdded or dateModified uses the same strict parser and UTC millisecond basis; equal instants tie by item key ascending in both directions, and invalid timestamps on sort-only requests return tool errors. Matching is case-insensitive for text fields; tag and author conditions match when any value satisfies positive operators and when no value satisfies isNot/doesNotContain; collection is direct membership. Candidate scope is regular items (excluding attachment, note and annotation) in the selected library and in the selected trashScope (active, trashed or all; default active); NOT is evaluated only inside that scope and results are strictly library-scoped. conditions may be combined only with libraryID/libraryRef, mode, limit, offset, sort (date, year, title, creator, dateAdded, dateModified; not relevance), direction (asc or desc) and trashScope; any other search parameter (q, title, creator, year, itemType, tag, tags, collection, key/itemID, fulltext, includeAttachments/includeNotes, relevanceScoring, savedSearchKey/savedSearchID, etc.) is rejected explicitly with Cannot combine conditions with search parameter. trashScope without conditions is rejected. Filtering is complete before deduplication, stable sorting (equal sort values tie by item key ascending) and pagination, so total is the filtered count. Failures reading condition fields, dateAdded/dateModified timestamps, collections (existence, identity, library ownership and live state), tags, attachments, PDF attachment state, sort fields, candidate items, deletion state, library membership or identity return tool errors instead of being treated as empty data or partial results; attachment relations validate attachment type, library, parent item and non-deleted state, returning Condition search returned an invalid attachment relation for invalid relations and counting only validated attachments.'
            },
            contentSearch: {
              type: 'object',
              description: 'Optional scoped content search. Searches the abstract, child notes and attachment text of regular items inside an explicit scope and returns every hit with source identity, UTF-16 offsets, an exact snippet and a reliable page number only when the source carries verified page delimiters. Requires groups. Scope is the intersection of library, collections, tags and an explicit item set; an explicitly empty dimension yields zero candidates and never widens to the library. Incompatible with every other search parameter (q, title, creator, year, itemType, tag/tags, collection/collectionID, key/itemID, fulltext*, includeAttachments/includeNotes, relevanceScoring, sort, direction, offset, targetMode, trashScope, conditions, savedSearchKey/savedSearchID); these combinations are rejected, never silently ignored. Omitted entirely, search_library keeps its previous output, order and error channel and reads no original file.',
              properties: {
                groups: {
                  type: 'array',
                  description: 'Required. One or more keyword groups; each group is a non-empty array of literal strings. Max 8 groups, 16 terms per group, 64 terms total, 256 UTF-16 units per term. Literal, case-insensitive matching (no regex); duplicate terms inside one group are collapsed.',
                  items: { type: 'array', items: { type: 'string' } },
                },
                withinGroup: {
                  type: 'string',
                  enum: ['any', 'all'],
                  default: 'any',
                  description: 'How terms inside one group combine: any (default) or all. Satisfaction is aggregated at the target level, so all terms of a group may match different sources of the same target.',
                },
                acrossGroups: {
                  type: 'string',
                  enum: ['any', 'all'],
                  default: 'all',
                  description: 'How groups combine for a target: all (default) or any. Different groups may match different sources of the same target, but one snippet never spans two sources.',
                },
                sources: {
                  type: 'array',
                  items: { type: 'string', enum: ['abstract', 'notes', 'attachments'] },
                  description: 'Source families to search; defaults to all three. Excluded families are not enumerated or read at all.',
                },
                originalFiles: {
                  type: 'boolean',
                  default: false,
                  description: 'When true, also read existing Markdown, HTML, TXT and DOCX originals through the M02b storage gate; PDF and EPUB text still comes only from Zotero\'s existing fulltext cache and is never parsed. When false, text files without a native cache are reported as excluded (original_files_disabled) instead of being read.',
                },
                scope: {
                  type: 'object',
                  description: 'Candidate scope. All supplied dimensions intersect; collections union their members and tags follow tagMode. Unknown, deleted or cross-library collections and non-regular, deleted or cross-library explicit items are rejected before any text is read.',
                  properties: {
                    collections: { type: 'array', items: { type: 'string' }, description: 'Collection keys in the selected library. Explicit empty array yields zero candidates.' },
                    collectionIDs: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Local numeric alternative to collections; when both are given they must match in order.' },
                    includeSubcollections: { type: 'boolean', default: false, description: 'Include descendant collections of every requested collection.' },
                    tags: { type: 'array', items: { type: 'string' }, description: 'Item-level tags (never inherited from attachments, notes or annotations). Explicit empty array yields zero candidates.' },
                    tagMode: { type: 'string', enum: ['any', 'all'], default: 'any', description: 'Any requested tag (default) or all of them.' },
                    tagMatch: { type: 'string', enum: ['exact', 'contains', 'startsWith'], default: 'exact', description: 'Case-insensitive tag comparison.' },
                    itemKeys: { type: 'array', items: { type: 'string' }, description: 'Explicit regular-item keys. Attachments, notes, standalone files and deleted items are rejected. Explicit empty array yields zero candidates.' },
                    itemIDs: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Local numeric alternative to itemKeys; when both are given they must match in order.' },
                  },
                },
                snippetsPerSource: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 20,
                  default: 3,
                  description: 'Maximum snippets returned per source. A hit is still reported when snippets are cut; source.truncated marks it. The snippet limit never changes whether a term matched.',
                },
                snippetsPerTarget: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 200,
                  default: 60,
                  description: 'Maximum snippets returned per matched target across all of its sources. When several sources would return more, the response is cut at this bound and contentMatch.truncated is true; hits remain reported.',
                },
                contextChars: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 200,
                  default: 60,
                  description: 'UTF-16 units kept before and after each match. snippet is the exact text.slice(snippetStart, snippetEnd), with no inserted ellipsis.',
                },
                scanLimit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 1000,
                  default: 100,
                  description: 'Maximum candidate targets examined in this call. A small budget can return an empty page with a continuation cursor when candidates remain unscanned.',
                },
                cursor: {
                  type: 'string',
                  description: 'Continuation token from contentSearch.continuation.cursor. It is bound to library, query and the exact candidate sequence; a token whose candidates changed (tags, collections, added or removed items) is rejected before any scan. An invalid or mismatched token fails before reading any body. Omit it for the first call.',
                },
              },
              required: ['groups'],
            },
            duplicateDetection: {
              type: 'object',
              description: 'Optional read-only duplicate detection over active regular items in the selected library. Cannot be combined with any other search parameter (q, title, creator, year, itemType, tag/tags, collection, key/itemID, fulltext*, includeAttachments/includeNotes, relevanceScoring, sort, direction, mode, trashScope, conditions, contentSearch, targetMode, savedSearchKey/savedSearchID, limit/offset); limit and offset belong inside duplicateDetection. Scans active regular items by local itemID ascending up to scanLimit, groups strong normalized DOI/ISBN/PMID matches and weak normalized-title matches with year/first-author corroboration, never treats ISSN as an item-level strong signal, classifies conference/journal and mixed item types as not auto-merge eligible, and reports recommendedPrimaryKey as advice only. Failures use -32603 stable codes. Omitted entirely, search_library keeps its previous output, order and error channel.',
              properties: {
                includeWeak: {
                  type: 'boolean',
                  default: true,
                  description: 'Include weak normalized-title groups (default true). False returns only strong normalized DOI/ISBN/PMID groups.',
                },
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 100,
                  default: 20,
                  description: 'Maximum groups returned per page after stable sorting (strong first, then groupId).',
                },
                offset: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 100000,
                  default: 0,
                  description: 'Pagination offset over sorted duplicate groups.',
                },
                scanLimit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 10000,
                  default: 5000,
                  description: 'Maximum active regular items scanned in local itemID ascending order. A smaller budget marks truncated:true, complete:false and warnings scan_truncated.',
                },
              },
              additionalProperties: false,
            },
            statistics: {
              type: 'object',
              description: 'Optional read-only library statistics over active items in the selected library. Must be the only search parameter (cannot be combined with q, title, creator, year, itemType, tag/tags, collection, key/itemID, fulltext*, includeAttachments/includeNotes, relevanceScoring, sort, direction, mode, trashScope, conditions, contentSearch, targetMode, savedSearchKey/savedSearchID, limit/offset, duplicateDetection or any other search parameter). limit bounds author/journal/collection/tag ranking lists; scanLimit bounds how many active items (local itemID ascending) are scanned. Truncated scans report complete:false, truncated:true and truncatedItems. All responses are read-only and failures use -32603 stable codes without echoing input, titles, field values, annotation text or native error text.',
              additionalProperties: false,
              properties: {
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 100,
                  default: 20,
                  description: 'Maximum entries returned for author, journal, collection and tag ranking lists (1-100, default 20).',
                },
                scanLimit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 20000,
                  default: 20000,
                  description: 'Maximum active items scanned in local itemID ascending order (1-20000, default 20000).',
                },
              },
            },
          },
        },
      },
      {
        name: 'search_libraries',
        description: 'Search libraries by name',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Library name search query' },
            limit: { type: 'number', description: 'Maximum results to return' },
            offset: { type: 'number', description: 'Pagination offset' },
          },
          required: ['q'],
        },
      },
      {
        name: 'search_annotations',
        description: 'Search and filter annotations (highlights, notes, comments) by query, colors, or tags. Requires at least one of: q (query), colors, or tags; passing itemKeys alone is rejected. By default (itemScope="legacy"), only the first key is used with q and itemKeys is ignored for colors or tags alone. Set itemScope="strict" with itemKeys or itemIDs for a multi-key search across the selected items only. Results include sourceItemKey and are deduplicated before pagination. Use resultMode="targets" to explicitly select a target-level aggregation view that validates annotation -> attachment -> regular item (or standalone PDF) chains and paginates unique targets with source counts. Returns user\'s personal research notes with relevance scoring. Preserve exact wording when quoting. minRelevance (default 0.1) applies only when q is provided; an explicit 0 is treated as the default 0.1. limit defaults to 15 (500 in complete mode). Undeclared parameters are not validated; outputMode is read by the execution layer (it selects the same output mode as mode), so do not rely on other undeclared parameters: their behaviour may change.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            q: { type: 'string', description: 'Search query (optional if colors or tags provided)' },
            itemScope: {
              type: 'string',
              enum: ['legacy', 'strict'],
              default: 'legacy',
              description: 'Strict requires a non-empty selection of regular items, notes or attachments in this library. Missing or trashed targets fail the request. Searches child notes and PDF annotations. Results preserve parentKey and add sourceItemKey (top-level item or standalone object). Ties sort by annotation key.'
            },
            itemKeys: {
              type: 'array',
              items: { type: 'string' },
              description: 'With legacy scope only the first key is used with q, and itemKeys is ignored for colors or tags alone. Strict scope enables multi-key filtering with any of those filters.'
            },
            resultMode: {
              type: 'string',
              enum: ['annotations', 'targets'],
              default: 'annotations',
              description: 'Explicit result view. annotations (default) preserves legacy per-annotation/note results, fields and pagination. targets aggregates all matching annotation/note sources by validated final target (regular parent item, or standalone PDF/attachment/note itself), before stable target sorting and pagination; each target row has key/itemType/title/creators/date, targetKey, targetLibraryID, sourceCount, sourceCounts and sources. Each source preserves annotation/note id and itemKey, parentKey (direct parent attachment/item) and sourceItemKey (final target key, same as targetKey). mapping reports sourceHits, uniqueSources, duplicateSources, targetsMatched, targetsReturned and bySourceType. Invalid values fail before any search.'
            },
            types: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['note', 'highlight', 'annotation', 'ink', 'text', 'image']
              },
              description: 'Types of annotations to search'
            },
            colors: {
              type: 'array',
              items: { type: 'string' },
              description: 'Filter by colors. Use hex codes (#ffd400) or names (yellow, red, green, blue, purple, orange). Common mappings: yellow=question, red=error/important, green=agree, blue=info, purple=definition'
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: 'Filter by tags attached to annotations'
            },
            mode: {
              type: 'string',
              enum: ['standard', 'preview', 'complete', 'minimal'],
              description: 'Content processing mode: minimal (50 UTF-16 unit preview, maxTokens budget applies), preview (150 UTF-16 unit preview, maxTokens budget applies), standard (full text within maxTokens budget), complete (untruncated text/comment for the requested page regardless of maxTokens). Uses user setting default if not specified.'
            },
            maxTokens: {
              type: 'number',
              description: 'Token budget (uses user setting default if not specified)'
            },
            minRelevance: {
              type: 'number',
              minimum: 0,
              maximum: 1,
              default: 0.1,
              description: 'Minimum relevance threshold (default 0.1; only applies when q is provided). An explicit 0 currently falls back to the default 0.1.'
            },
            limit: { type: 'number', default: 15, description: 'Maximum results (defaults to 15, or 500 in complete mode)' },
            offset: { type: 'number', default: 0, description: 'Pagination offset' }
          }
        },
      },
      {
        name: 'get_item_details',
        description: 'Get detailed bibliographic metadata for a specific item (title, authors, dates, identifiers, attachments, notes, tags). Use get_content for full text. Suitable for generating citations and references. Optional read-only relatedPreview (with top-level issueRelatedApproval) previews a bidirectional Related change with another live regular item in the same library and can issue a single-use approval for write_metadata.relatedWrite.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            itemKey: { type: 'string', description: 'Unique item key' },
            mode: {
              type: 'string',
              enum: ['minimal', 'preview', 'standard', 'complete'],
              description: 'Processing mode: minimal (key, itemType, zoteroUrl, title, creators, date), preview (minimal plus abstractNote, tags, collections), standard (fixed 17-field set: key, itemType, zoteroUrl, title, creators, date, publicationTitle, volume, issue, pages, DOI, url, abstractNote, tags, notes, attachments, metadata), complete (the same fixed 17-field set as standard). Uses user default if not specified.'
            },
            issueTypeChangeApproval: {
              type: 'boolean',
              default: false,
              description: 'Optional M03c2 opt-in used only together with typeChangePreview. When true, the request must still be a valid read-only typeChangePreview and the response adds a sibling typeChangeWriteApproval with an opaque, single-use, expiring approval token bound to the server-recomputed lossless conversion plan, source state and target identity. Only the explicitly supported provably lossless and reversible type pair is approved; lossy, conflicting, merged, role-reassigned, unknown or non-reversible conversions are refused. A protected write must then use write_metadata.typeChangeWrite without metadataWrite, fields or creators. Omitted or false keeps the read-only preview byte-for-byte compatible; a non-boolean value, presence without typeChangePreview, or mixing with metadataPreview is rejected before any lookup.'
            },
            metadataPreview: {
              type: 'object',
              properties: {
                fields: {
                  type: 'object',
                  description: 'Field name to new value. Values are stored exactly as given (no trimming); null or "" clears the field, and "0" is a literal value rather than empty. An unknown field, a field not valid for the item type, a blocked system or out-of-scope field, or two aliases of one base field are rejected and make the whole preview non-executable.',
                  additionalProperties: { type: ['string', 'null'] }
                },
                creators: {
                  type: 'array',
                  description: 'Ordered, complete creator list that replaces every existing creator. Omit to leave creators untouched; an explicit [] clears them. Each entry takes creatorType plus either name (organization) or firstName/lastName (person), never both. Duplicate names are preserved and never deduplicated by display name. Unknown or disallowed roles are rejected.',
                  items: {
                    type: 'object',
                    properties: {
                      creatorType: { type: 'string', description: 'Creator role name; must be allowed for the item type.' },
                      firstName: { type: 'string', description: 'Person first name; may be empty for single-name people.' },
                      lastName: { type: 'string', description: 'Person last name; required for the person form.' },
                      name: { type: 'string', description: 'Organization name; the organization form.' }
                    },
                    required: ['creatorType'],
                    additionalProperties: false
                  }
                },
                onlyFillEmpty: {
                  type: 'boolean',
                  default: false,
                  description: 'Only apply values whose current field is blank (trim-empty), and only replace creators when the current list is empty. Non-empty targets are reported as non_empty_skipped and never changed.'
                },
                protectedFields: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Field names that must not change. Protection is resolved by base field so an alias cannot bypass it. Unknown protected field names are rejected.'
                },
                protectedCreators: {
                  type: 'boolean',
                  default: false,
                  description: 'Keep the creator list unchanged; the creator plan reports action "protected".'
                },
                issueWriteApproval: {
                  type: 'boolean',
                  default: false,
                  description: 'Optional M03c opt-in. When true, the request itself must still be a valid metadataPreview and the response adds a sibling metadataWriteApproval with an opaque, single-use, expiring approval token bound to this target state and server-recomputed plan. A protected write must then use write_metadata.metadataWrite without legacy fields/creators. Default false keeps the preview byte-for-byte compatible.'
                }
              },
              description: 'Optional read-only modification preview for this single regular item. Omitted, the response is byte-for-byte the legacy one. Present, the response keeps every existing field and adds metadataPreview: a deterministic plan that was never executed, with target libraryID/key/itemType/itemTypeID/version/dateModified (null when unavailable), per-field current/requested/result plus one mutually exclusive action (change, unchanged, protected, non_empty_skipped), the ordered creator list distinguishing people from organizations, added/removed/reorder/role-change detection and duplicate names, mutually exclusive action counts, potential data loss and overwrite notices, library permissions and the Manager write gate reported separately from plan validity, and executed:false. Hard errors make the whole preview non-executable: system fields, item type changes, tags, collections, attachments, relations, annotations, unknown fields, fields not valid for the item type, two aliases of one base field, unknown or disallowed creator roles, and ambiguous creator names. Never calls setField, setCreators, setType, save, saveTx, erase or any database write, creates no temporary item, changes no tag or relation, downloads nothing and triggers no parsing.'
            },
            issueRelatedApproval: {
              type: 'boolean',
              default: false,
              description: 'Optional M03d opt-in used only together with relatedPreview. When true, the request must still be a valid read-only relatedPreview and the response adds a sibling relatedWriteApproval with an opaque, single-use, expiring token bound to both ordered item identities, the original pair snapshot and the server-recomputed direction plan. Approved only when both items are clean, the library is writable for metadata and the write gate is enabled. Must then use write_metadata.relatedWrite without any legacy or other protected write parameters. Non-boolean, presence without relatedPreview, or mixing with metadataPreview/typeChangePreview is rejected before any lookup.'
            },
            relatedPreview: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['establish', 'remove'],
                  description: 'establish makes both native directions (A->B and B->A) exist, changing only the missing direction(s); remove clears both directions, changing only the existing direction(s). An already complete state is reported as no_changes without saving.'
                },
                relatedItemKey: {
                  type: 'string',
                  description: 'Key of the second live regular item in the same selected library.'
                },
                relatedItemID: {
                  type: 'integer',
                  minimum: 1,
                  description: 'Strict positive integer local item ID alternative to relatedItemKey. If both are supplied they must identify the same related item; the two endpoints may never resolve to the same item.'
                }
              },
              required: ['action'],
              additionalProperties: false,
              description: 'Optional read-only bidirectional Related preview for this item and one other live regular item in the same library. Cannot be combined with metadataPreview or typeChangePreview. Reads A->B and B->A independently from native relation predicates/URIs, reports classification (none, a_to_b, b_to_a, bidirectional), unidirectional disclosure, per-direction planned add/remove/no_op changes, counts, target identities, library permissions and write gate separately, and executed:false. Never adds or removes a relation, saves, reloads or changes dateModified. Invalid action, invalid/mismatched Key and ID, self relation, missing/deleted/non-regular target, wrong library or permission-unknown approval are rejected.'
            },
            typeChangePreview: {
              type: 'object',
              properties: {
                targetItemType: {
                  type: 'string',
                  description: 'Canonical programmatic target item type name (for example journalArticle or book). Localized names and numeric strings are rejected.'
                },
                targetItemTypeID: {
                  type: 'integer',
                  minimum: 1,
                  description: 'Strict positive integer native item type ID. If both targetItemType and targetItemTypeID are supplied they must identify the same type.'
                }
              },
              additionalProperties: false,
              anyOf: [
                { required: ['targetItemType'] },
                { required: ['targetItemTypeID'] }
              ],
              description: 'Optional read-only pre-conversion preview for this single regular item. Cannot be combined with metadataPreview. Omitted, the legacy response is byte-for-byte unchanged. Present, the response keeps the selected legacy mode fields and appends typeChangePreview with readOnly:true, executed:false, executionAvailable:false, computed:true, sameItemType, status, target source/target type plus version and dateModified, source-to-target field outcomes (preserved, mapped, lost, conflict, unknown) with canonical source/target/base fields and stable reasons, base-field and book/bookSection native special rules, ordered creator entries with source/target roles and person/organization kind, duplicate name counts, mutually exclusive field/creator counts, loss/conflict/merge lists, requiresConfirmation, and library permissions and Manager write gate reported separately. Raw field values are never echoed. Unknown or unverifiable native rules block the preview with an error instead of reporting a lossless conversion. With top-level issueTypeChangeApproval:true alongside this valid typeChangePreview, a supported provably lossless and reversible conversion additionally returns typeChangeWriteApproval (an opaque, single-use, expiring approval token bound to the server-side plan, full target state and identity); unsafe conversions are refused. Never calls setType, setField, setCreators, save, saveTx, erase or any database write.'
            },
          },
          required: ['itemKey'],
        },
      },
      {
        name: 'get_annotations',
        description: 'Get annotations and notes for specific items with color/tag filtering. REQUIRED: provide one of itemKey, annotationId, or annotationIds (use search_library first to find the itemKey; use search_annotations to search by colors/tags across the library). Returns user\'s personal highlights and comments from PDFs. Preserve exact wording when quoting. Undeclared parameters are not validated; outputMode is read by the execution layer (it selects the same output mode as mode), so do not rely on other undeclared parameters: their behaviour may change.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            itemKey: { type: 'string', description: 'Get all annotations for this item' },
            annotationId: { type: 'string', description: 'Get specific annotation by ID' },
            annotationIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Get multiple annotations by IDs'
            },
            types: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['note', 'highlight', 'annotation', 'ink', 'text', 'image']
              },
              default: ['note', 'highlight', 'annotation'],
              description: 'Types of annotations to include'
            },
            colors: {
              type: 'array',
              items: { type: 'string' },
              description: 'Filter by colors. Use hex codes (#ffd400) or names (yellow, red, green, blue, purple, orange). Example: ["yellow", "red"] to get question and error annotations'
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: 'Filter by tags attached to annotations'
            },
            mode: {
              type: 'string',
              enum: ['standard', 'preview', 'complete', 'minimal'],
              description: 'Content processing mode: minimal (50 UTF-16 unit preview, maxTokens budget applies), preview (150 UTF-16 unit preview, maxTokens budget applies), standard (full text within maxTokens budget), complete (untruncated text/comment for the requested page regardless of maxTokens). Uses user setting default if not specified.'
            },
            maxTokens: {
              type: 'number',
              description: 'Token budget (uses user setting default if not specified)'
            },
            limit: { type: 'number', default: 20, description: 'Maximum results (defaults to 20, or 500 in complete mode)' },
            offset: { type: 'number', default: 0, description: 'Pagination offset' }
          }
        },
      },
      {
        name: 'get_content',
        description: 'Get full-text content from cached PDFs, other attachments, notes, and abstracts without triggering automatic PDF parsing. For itemKey, results live under content.attachments: PDF entries have type: "pdf" and there is no separate content.pdf key. For ordinary parent items, include.pdf controls PDF entries (when include.pdf=false and include.attachments is not false they still appear with status: "skipped" and zero length instead of disappearing; when include.attachments is also false no attachments are collected and no skipped entries appear); include.attachments controls non-PDF attachments; when both are false attachments are omitted, but content still holds other requested sections such as notes and abstract (both default true), so content is an empty object only when all five include flags are false or the item has none of the requested content. If itemKey itself identifies an attachment (including a standalone PDF), a disabled PDF still produces a skipped entry even with both flags false. Other direct attachments are processed by type. include defaults: pdf/attachments/notes/abstract true, webpage false (auto-enabled in standard/complete). Passing attachmentKey returns the attachment-level structure (attachmentKey, filename, filePath, contentType, type, extractionMethod, content, length, originalLength, totalLength, offset, lengthUnit, truncated, hasMore, status, source, extractedAt); PDFs only read Zotero\'s existing fulltext cache (extractionMethod: "fulltext_cache", never parses), Markdown uses extractionMethod: "text_reading". Use top-level offset/maxLength/maxTokens for chunked continuation via nextOffset (lengthUnit utf16). Top-level maxLength overrides contentControl.maxContentLength; contentControl.maxLength and other legacy contentControl fields are not declared and are ignored. format:"text" is returned as a JSON-encoded string in MCP content[0].text (parse it once more): with itemKey it concatenates the plain text under section headings ABSTRACT:, ATTACHMENT (<name/type>):, NOTE (<title>): and WEBPAGE:, separated by ---, while with attachmentKey it returns the raw attachment content with no section headings; either path omits metadata and sourceStatus. Requires either itemKey or attachmentKey. Supports statuses ok, empty, unindexed, missing_file, read_error, and skipped. Optional includeCoverage (strict boolean, default false) adds a top-level coverage object when true without changing legacy fields: per-source request/selection, read result, index coverage (metric \'pages\' from native indexedPages/totalPages for PDFs, metric \'chars\' from native indexedChars/totalChars for sources whose readable text is the fulltext cache, such as HTML snapshots; statuses complete, partial, unknown, unindexed; equal counts alone never prove completeness when the native index state is negative, queued, unavailable, unreadable or the state interface is missing; page numbers are never guessed and page-level text is not verified), aggregate counts/status/reasons, and an independent response pagination/truncation block. Active exclusion outranks the mode cap: a source the caller did not request is excluded, not counted as skipped by the budget. Coverage mode strictly validates the requested key against the resolved object, identity, library, deletion state and parent/child relations, rejects duplicate source identities, and never triggers parsing, indexing or downloads. When includeCoverage is false or omitted, no coverage field or extra index reads are added. Undeclared parameters are not validated; this tool ignores any not listed above.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            itemKey: { type: 'string', description: 'Item key to get all content from this item' },
            attachmentKey: { type: 'string', description: 'Attachment key to get content from a specific attachment. Returns the attachment-level structure (extractionMethod "fulltext_cache" for PDF cache reads, "text_reading" for Markdown/text).' },
            mode: {
              type: 'string',
              enum: ['minimal', 'preview', 'standard', 'complete'],
              description: 'Content processing mode: minimal (1000 UTF-16 code units, 5 attachments, 8 notes), preview (4000 UTF-16 units, 15 attachments, 25 notes), standard (8000 UTF-16 units, 30 attachments, 50 notes, includes webpage), complete (unlimited unless maxLength or maxTokens is specified). Uses user default if not specified.'
            },
            offset: {
              type: 'number',
              default: 0,
              minimum: 0,
              description: 'Starting UTF-16 code unit offset (lengthUnit: utf16) for incremental reading. Pass nextOffset from the previous response to stitch segments verbatim without splitting surrogate pairs.'
            },
            maxLength: {
              type: 'number',
              minimum: 1,
              description: 'Maximum UTF-16 code units to return in this chunk. Overrides the mode length limit and contentControl.maxContentLength for chunked reading.'
            },
            maxTokens: {
              type: 'number',
              minimum: 1,
              description: 'Optional token budget (approx. 3.5 UTF-16 units/token) bounding the returned content slice with truncated=true and nextOffset.'
            },
            include: {
              type: 'object',
              properties: {
                pdf: { type: 'boolean', default: true, description: 'Include PDF attachments by reading Zotero\'s existing fulltext cache (never triggers auto-parsing). For ordinary parents, when false and include.attachments is not false, PDF entries still appear with status "skipped" and zero length; when include.attachments is also false, no attachments are collected and no skipped entries appear. Exception: when itemKey itself is a standalone PDF, it is still listed as skipped.' },
                attachments: { type: 'boolean', default: true, description: 'Include non-PDF attachment content. When false, non-PDF children of ordinary parents are omitted. Direct attachment items are processed by type. For ordinary parents, other requested sections such as notes and abstract still appear unless disabled too. content is an empty object only when all five include flags are false or the item has no matching content.' },
                notes: { type: 'boolean', default: true, description: 'Include notes content' },
                abstract: { type: 'boolean', default: true, description: 'Include abstract' },
                webpage: { type: 'boolean', default: false, description: 'Include webpage snapshots (auto-enabled in standard/complete modes)' }
              },
              description: 'Content types to include (only applies to itemKey). Defaults: pdf/attachments/notes/abstract true; webpage false (auto-enabled in standard/complete modes). For ordinary parents, when include.pdf and include.attachments are both false, attachments are omitted (no skipped PDF entries appear either) but content still contains other requested sections such as notes and abstract (default true); content is an empty object only when all five include flags are false or the item has no such content. When itemKey itself identifies an attachment, even a standalone PDF is listed as skipped with both flags false.'
            },
            contentControl: {
              type: 'object',
              properties: {
                maxContentLength: { type: 'number', description: 'Override maximum content length (UTF-16 code units) for this request. Top-level maxLength takes precedence over this value.' }
              },
              description: 'Content length override (only maxContentLength is read; other legacy fields are not declared and are ignored)'
            },
            format: { 
              type: 'string', 
              enum: ['json', 'text'],
              default: 'json',
              description: 'Output format: json (structured with metadata and sourceStatus) or text. For itemKey, text is concatenated plain text with section headings ABSTRACT:, ATTACHMENT (...):, NOTE (...):, WEBPAGE: separated by ---; for attachmentKey, text returns the raw attachment content with no section headings. Neither includes metadata or sourceStatus. In MCP content[0].text the text output is a JSON-encoded string and must be parsed once more'
            },
            attachmentSource: {
              type: 'string',
              enum: ['cache', 'original'],
              default: 'cache',
              description: 'Optional attachment text source (default "cache"). "cache" reads the existing fulltext cache exactly as before. "original" reads the attachment\'s own stored local file for Markdown, TXT, HTML snapshots and DOCX packages: Markdown/TXT are decoded from the stored bytes with BOM/declared-charset handling, HTML body text is extracted with scripts, styles and comments excluded and entities decoded, and DOCX takes its body paragraphs, split runs, tabs, breaks and tables in document order from word/document.xml through Zotero\'s local read-only ZIP reader, reporting headers/footers/footnotes/endnotes/comments/textboxes as uncovered parts. PDF and EPUB always keep the cache path, and include.pdf never excludes non-PDF originals. Only the attachment\'s own verified local file is read: caller paths, URLs, downloads, external converters, macros and disk extraction are never used. Values other than "cache" or "original" are rejected.'
            },
            includeCoverage: {
              type: 'boolean',
              default: false,
              description: 'Optional strict boolean (default false). When true, adds a top-level coverage report separating source request/selection, actual text read, index coverage (PDF page counts, or native character counts for sources read from the fulltext cache), and this response slice/truncation; it also validates the requested key against the resolved object plus library, deletion state, parent/child relations and duplicate source identities. Active exclusion outranks the mode cap. Read-only: never triggers parsing, indexing or downloads; coverage omits local file paths. When false or omitted, legacy fields, default output, pagination and errors are unchanged. Format text keeps its legacy plain-text contract.'
            }
          }
        },
      },
      {
        name: 'get_collections',
        description: 'Get collections in the library. By default returns a flat, paginated list of top-level collections. Use recursive=true to retrieve the complete nested collection tree (all levels) in one call. Use parentCollection to scope to a specific parent\'s direct children.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            mode: {
              type: 'string',
              enum: ['minimal', 'preview', 'standard', 'complete'],
              description: 'Processing mode: minimal (20 collections), preview (50), standard (100), complete (500). Uses user default if not specified. Ignored when recursive=true.'
            },
            limit: { type: 'number', description: 'Maximum results to return (overrides mode default). Ignored when recursive=true.' },
            offset: { type: 'number', description: 'Pagination offset. Ignored when recursive=true.' },
            allLevels: {
              type: 'boolean',
              description: 'Return a flat page across all levels. Incompatible with recursive=true or parentCollection.'
            },
            recursive: {
              type: 'boolean',
              description: 'When true, recursively return the full nested collection tree. Each collection includes a subcollections array of its children. Pagination is ignored.'
            },
            parentCollection: {
              type: 'string',
              description: 'Key of a parent collection. When provided, returns direct children of that collection instead of top-level collections.'
            },
          },
        },
      },
      {
        name: 'search_collections',
        description: 'Search collections by name. Requires q.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            q: { type: 'string', description: 'Collection name search query (required)' },
            offset: { type: 'number', description: 'Skip this many matching collections' },
            limit: { type: 'number', description: 'Maximum results to return' },
          },
          required: ['q'],
        },
      },
      {
        name: 'get_collection_details',
        description: 'Get detailed information about a specific collection',
        inputSchema: {
          type: 'object',
          properties: {
            collectionKey: { type: 'string', description: 'Collection key' },
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
          },
          required: ['collectionKey'],
        },
      },
      {
        name: 'get_collection_items',
        description: 'Get items in a specific collection',
        inputSchema: {
          type: 'object',
          properties: {
            collectionKey: { type: 'string', description: 'Collection key' },
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            limit: { type: 'number', description: 'Maximum results to return' },
            offset: { type: 'number', description: 'Pagination offset' },
          },
          required: ['collectionKey'],
        },
      },
      {
        name: 'get_subcollections',
        description: 'Get subcollections (child collections) of a specific collection. Use recursive=true to retrieve the full nested hierarchy of all descendant collections.',
        inputSchema: {
          type: 'object',
          properties: {
            collectionKey: { type: 'string', description: 'Parent collection key' },
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            limit: { type: 'number', description: 'Maximum results to return (default: 100). Ignored when recursive=true.' },
            offset: { type: 'number', description: 'Pagination offset (default: 0). Ignored when recursive=true.' },
            recursive: { 
              type: 'boolean', 
              description: 'When true, recursively return all descendant subcollections as a nested tree (default: false).' 
            },
          },
          required: ['collectionKey'],
        },
      },
      {
        name: 'create_collection',
        description: 'Create a new collection in the library. Optionally nest it under a parent collection.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            name: { type: 'string', description: 'Name of the new collection' },
            parentCollection: {
              type: 'string',
              description: 'Key of the parent collection. If omitted, creates a top-level collection.'
            },
          },
          required: ['name'],
        },
      },
      {
        name: 'update_collection',
        description: 'Rename or move an existing collection, or restore it from the trash. Provide name to rename, parentCollection to move (empty string moves to top level). Provide deleted: false to restore only this collection from the trash without changing its name or parent: restoration is per collection, so descendant collections remain in the trash and must each be restored individually with their own update_collection { collectionKey, deleted: false } call. deleted: true is rejected: use delete_collection instead.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            collectionKey: { type: 'string', description: 'Key of the collection to update' },
            name: { type: 'string', description: 'New name for the collection' },
            parentCollection: {
              type: 'string',
              description: 'Key of the new parent collection. Use empty string "" to move to top level.'
            },
            deleted: {
              type: 'boolean',
              description: 'Set to false to restore only this collection from the trash; its name and parent are preserved, while descendant collections remain in the trash and must be restored individually. Sending true is rejected: use delete_collection to move a collection to the trash.'
            },
          },
          required: ['collectionKey'],
        },
      },
      {
        name: 'delete_collection',
        description: 'Move a collection and all of its descendant collections to the Zotero trash; the default is recoverable and erases nothing. Restoration is per collection: update_collection { collectionKey, deleted: false } restores only this collection, and its descendant collections remain in the trash and must each be restored individually. The response lists the subtree keys in affected.collectionKeys / affected.descendantCollectionKeys and restore.descendantCollectionKeys. Items stay in the library unless deleteItems=true, which also moves the subtree items to the trash (still recoverable); items that also belong to other collections leave those collections when deleteItems actually trashes them, and multiCollectionItems reports them (when deleteItems=false no items move and multiCollectionItems is empty). Pass permanent=true to erase the collection and its descendants irreversibly instead - that cannot be undone. With permanent=true, Zotero erases every descendant including collections already in the trash, so affected.collectionKeys/affected.descendantCollectionKeys, before.descendantCollections and deleted.numSubcollections include trashed descendants. deleteItems moves items to the trash and keeps them recoverable when the library has a trash; in a library without a trash, permanent=true with deleteItems=true erases the items as well (permanent.itemsErased is true). If the collection is already in the trash, permanent=true erases only the collection records; deleteItems has no effect (permanent.deleteItemsRequested still records the request), the items remain in the library, itemsMovedToTrash is false and deleted.itemsDeleted is false. On the trash path, when the library has no trash or this Zotero version cannot trash collections, the call is refused instead of deleting anything silently. Items moved to the trash must be restored separately in Zotero.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            collectionKey: { type: 'string', description: 'Key of the collection to move to the trash (or to erase when permanent=true)' },
            deleteItems: {
              type: 'boolean',
              description: 'If true, also move the items of the collection and its subcollections to the trash (recoverable). Items that also belong to other collections are moved to the trash as well and are reported in multiCollectionItems. Default: false (items remain in the library and multiCollectionItems is empty). When the collection is already in the trash and permanent=true, deleteItems has no effect and the items remain in the library. With permanent=true in a library without a trash, deleteItems=true erases the items instead (permanent.itemsErased).'
            },
            permanent: {
              type: 'boolean',
              description: 'If true, permanently erase the collection and its descendants instead of moving them to the trash. Irreversible. Descendants already in the trash are erased as well and included in the subtree statistics and keys. deleteItems moves items to the trash and keeps them recoverable when the library has a trash; in a library without a trash it erases the items too (permanent.itemsErased). If the collection is already in the trash, deleteItems has no effect and the items remain in the library. Default: false (recoverable).'
            },
          },
          required: ['collectionKey'],
        },
      },
      {
        name: 'add_items_to_collection',
        description: 'Add one or more items to a collection by their item keys.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            collectionKey: { type: 'string', description: 'Key of the target collection' },
            itemKeys: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of item keys to add to the collection'
            },
          },
          required: ['collectionKey', 'itemKeys'],
        },
      },
      {
        name: 'remove_items_from_collection',
        description: 'Remove one or more items from a collection. Items are NOT deleted from the library, only removed from this collection.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            collectionKey: { type: 'string', description: 'Key of the collection' },
            itemKeys: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of item keys to remove from the collection'
            },
          },
          required: ['collectionKey', 'itemKeys'],
        },
      },
      {
        name: 'get_item_abstract',
        description: 'Get the abstract/summary of a specific item. Typically the author\'s own summary from the original publication. With format "json" (default), a found abstract returns {itemKey, title, abstract, length, extractedAt}; with format "text" it returns the plain abstract string. The MCP response JSON-encodes the result, so format "text" arrives as a JSON-encoded string in content[0].text (parse it once more). When the item has no abstract, both formats return an inner error object { error: "No abstract found for this item" } (format "text" is not a string in that case).',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            itemKey: { type: 'string', description: 'Item key' },
            format: {
              type: 'string',
              enum: ['json', 'text'],
              description: 'Response format (default: json). When the item has no abstract, both formats return an error object { error: "No abstract found for this item" }.'
            },
          },
          required: ['itemKey'],
        },
      },
      // Write Tools
      {
        name: 'write_note',
        description: 'Create or modify Zotero notes. Supports child notes (attached to items), standalone notes, updating, or appending. Markdown is auto-converted to HTML. Confirm with user before writing.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            action: {
              type: 'string',
              enum: ['create', 'update', 'append'],
              description: 'create: new note, update: replace content, append: add to end'
            },
            parentKey: {
              type: 'string',
              description: 'Item key to attach note to (create action only, omit for standalone note)'
            },
            noteKey: {
              type: 'string',
              description: 'Existing note key (required for update/append actions)'
            },
            content: {
              type: 'string',
              description: 'Note content in HTML or Markdown format. Markdown is auto-converted to HTML for Zotero storage.'
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tags to add to the note'
            }
          },
          required: ['action', 'content']
        }
      },
      {
        name: 'write_tag',
        description: 'Hardened per-item Zotero tag write for one item (requires the write preference; hidden while writes are disabled and rejected by the permission gate before validation or object access). Strict single object (additionalProperties false, no batch arrays): action add, remove or set; locate one item by itemKey and/or positive itemID (both must agree; libraryRef/libraryID optional, default personal library). Tags are strings or strict {tag,type:0|1} objects, 1-100 for add/remove and 0-100 for set; names are trimmed + NFC normalized, 1-255 characters, no ASCII control characters or lone surrogates, and normalized names must be unique (duplicate_tag). add keeps existing tags, uses manual type 0 for strings, is idempotent for the same type and rejects a same-name different-type tag with tag_type_conflict. remove with a string removes that name regardless of type; an object {tag,type} removes only that exact type, and missing/type-mismatched entries are idempotent no-ops. set replaces tags: scope manual (default) replaces only manual tags and preserves automatic tags, rejects type 1 entries and rejects tag_type_conflict when a requested manual name already exists as automatic; scope all replaces all tags explicitly (string = manual, object = requested type, explicit type changes allowed); scope is invalid for add/remove. Protected tags #MinerU-Parse and #MinerU-Parsed are rejected in any request and set cannot remove/change existing protected tags in its scope. The selected library must be editable. Only native Zotero.Item tag APIs are used; save is at most one native saveTx, followed by independent read-back verification, with native setTags+saveTx recovery attempted on save/read-back failure. Success returns success:true, readOnly:false, executed:true, action, scope (set only), libraryID, item {key,id}, beforeTags and afterTags arrays of {tag,type}, changed, verified:true and readback:true. Errors are JSON-RPC -32603 with stable error.data.code and never echo raw tag names, item keys, library ids, native error text or request bodies.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Optional target Zotero library ID. Defaults to the personal library when omitted.'
            },
            libraryRef: {
              type: 'string',
              pattern: '^(user|group/[1-9][0-9]*)$',
              description: 'Portable library reference (user or group/<groupID>) consistent with libraryID; defaults to the personal library.'
            },
            action: {
              type: 'string',
              enum: ['add', 'remove', 'set'],
              description: 'add: add tags (keep existing), remove: remove specified tags (string = any type, object = exact type), set: replace manual tags (scope manual, default) or all tags (scope all).'
            },
            scope: {
              type: 'string',
              enum: ['manual', 'all'],
              description: 'set only: manual (default) replaces only manual tags and preserves automatic tags; all replaces every tag on the item. Invalid for add/remove.'
            },
            itemKey: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              pattern: '^[^\\u0000-\\u001f\\u007f]+$',
              description: 'Item key to modify tags on. Provide itemKey and/or itemID.'
            },
            itemID: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Local numeric alternative to itemKey. If both are given they must identify the same item in the selected library.'
            },
            tags: {
              type: 'array',
              minItems: 0,
              maxItems: 100,
              description: 'Bounded tags: 1-100 items for add/remove (minItems enforced per action), 0-100 for set. Each item is a string (manual type 0; remove string matches any type) or a strict {tag,type} object with type 0 (manual) or 1 (automatic). Names are trim+NFC normalized, 1-255 characters, no ASCII control characters or lone surrogates; normalized names must be unique. Protected #MinerU-Parse/#MinerU-Parsed names are rejected.',
              items: {
                oneOf: [
                  {
                    type: 'string',
                    minLength: 1,
                    maxLength: 255,
                    pattern: '^[^\\u0000-\\u001f\\u007f]+$'
                  },
                  {
                    type: 'object',
                    properties: {
                      tag: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 255,
                        pattern: '^[^\\u0000-\\u001f\\u007f]+$'
                      },
                      type: {
                        type: 'integer',
                        enum: [0, 1]
                      }
                    },
                    required: ['tag', 'type'],
                    additionalProperties: false
                  }
                ]
              }
            }
          },
          required: ['action', 'tags'],
          additionalProperties: false,
          allOf: [
            {
              anyOf: [{ required: ['itemKey'] }, { required: ['itemID'] }]
            },
            {
              if: {
                properties: { action: { enum: ['add', 'remove'] } },
                required: ['action']
              },
              then: {
                properties: { tags: { minItems: 1, maxItems: 100 } },
                not: { required: ['scope'] }
              }
            },
            {
              if: {
                properties: { action: { const: 'set' } },
                required: ['action']
              },
              then: {
                properties: { tags: { minItems: 0, maxItems: 100 } }
              }
            }
          ]
        }
      },
      {
        name: 'write_metadata',
        description: 'Update metadata fields on Zotero items (title, abstract, date, URL, DOI, creators, etc.), or run an approved protected metadata write / lossless type conversion / bidirectional Related change via metadataWrite / typeChangeWrite / relatedWrite. Legacy direct writes require at least one of fields or creators. Only works on regular items, not notes or attachments. Confirm with user before executing.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            itemKey: {
              type: 'string',
              description: 'Item key to update metadata on'
            },
            fields: {
              type: 'object',
              description: 'Fields to update. Common fields: title, abstractNote, date, url, DOI, language, shortTitle, volume, issue, pages, publisher, place, ISBN, ISSN, extra, rights, series, seriesNumber, edition, numPages, journalAbbreviation, publicationTitle, bookTitle',
              additionalProperties: { type: 'string' }
            },
            creators: {
              type: 'array',
              description: 'Set the creators list (replaces all existing creators). Each creator has creatorType (author/editor/translator/etc.), and either firstName+lastName or name (for organizations).',
              items: {
                type: 'object',
                properties: {
                  creatorType: {
                    type: 'string',
                    description: 'Creator type: author, editor, translator, contributor, bookAuthor, seriesEditor, reviewedAuthor, etc.'
                  },
                  firstName: { type: 'string', description: 'First name (for individuals)' },
                  lastName: { type: 'string', description: 'Last name (for individuals)' },
                  name: { type: 'string', description: 'Full name (for organizations, use instead of firstName/lastName)' }
                },
                required: ['creatorType']
              }
            },
            typeChangeWrite: {
              type: 'object',
              description: 'M03c2 protected single-item lossless type conversion and same-session undo. When present, metadataWrite, fields and creators must be omitted (mixing is rejected and never falls back to a legacy direct write). First call get_item_details with a valid typeChangePreview and top-level issueTypeChangeApproval:true, then call write_metadata with only itemKey/libraryID plus typeChangeWrite:{action:"execute",approvalToken}. Undo uses action:"undoPreview" with operationId from the verified conversion, then action:"undoExecute" with the returned undoToken. Only explicitly supported provably lossless and reversible conversions are approved and executed; same-type requests never save or change dateModified. Tokens are opaque, single-use, expiring, session-bound and lost on restart. Responses contain schema field names, counts, booleans, hashes and stable codes only, never raw field values or creator names.',
              properties: {
                action: {
                  type: 'string',
                  enum: ['execute', 'undoPreview', 'undoExecute'],
                  description: 'execute: apply the approved lossless type conversion. undoPreview: read-only undo plan for a verified conversion operation. undoExecute: restore the recorded source type, fields and ordered creators after re-checking the post-conversion state.'
                },
                approvalToken: { type: 'string', description: 'Opaque single-use token from typeChangeWriteApproval (execute only).' },
                operationId: { type: 'string', description: 'Opaque operation id from a verified type conversion (undoPreview only).' },
                undoToken: { type: 'string', description: 'Opaque single-use token from the type change undoPreview (undoExecute only).' }
              },
              required: ['action'],
              additionalProperties: false
            },
            relatedWrite: {
              type: 'object',
              description: 'M03d protected bidirectional Related relation write and same-session undo. When present, fields, creators, metadataWrite and typeChangeWrite must be omitted (mixing is rejected and never falls back to any direct or other protected write). First call get_item_details with relatedPreview and top-level issueRelatedApproval:true, then call write_metadata with itemKey/libraryID plus relatedWrite:{action:"execute",approvalToken}. Undo uses action:"undoPreview" with operationId from the verified execution, then action:"undoExecute" with the returned undoToken. Both ends are modified in one native transaction on isolated working objects; a second-end failure rolls back the first end. Completed states are no-ops without saving or changing dateModified. Tokens are opaque, single-use, expiring, session-bound and lost on restart.',
              properties: {
                action: {
                  type: 'string',
                  enum: ['execute', 'undoPreview', 'undoExecute'],
                  description: 'execute: apply the approved bidirectional relation change. undoPreview: read-only inverse plan for a verified operation. undoExecute: restore the exact original direction(s) after re-checking both endpoints.'
                },
                approvalToken: { type: 'string', description: 'Opaque single-use token from relatedWriteApproval (execute only).' },
                operationId: { type: 'string', description: 'Opaque operation id from a verified related execution (undoPreview only).' },
                undoToken: { type: 'string', description: 'Opaque single-use token from related undoPreview (undoExecute only).' }
              },
              required: ['action'],
              additionalProperties: false
            },
            metadataWrite: {
              type: 'object',
              description: 'M03c protected single-item metadata write. When present, legacy fields and creators must be omitted (mixing is rejected and never falls back to direct write). First call get_item_details with metadataPreview.issueWriteApproval:true, then call write_metadata with only itemKey/libraryID plus metadataWrite:{action:"execute",approvalToken}. Undo uses action:"undoPreview" with operationId from the verified write, then action:"undoExecute" with the returned undoToken. Tokens are opaque, single-use, expiring and bound to the server-side plan and full target state; they are lost on restart. Responses contain counts, field names, booleans, hashes and stable codes only, never raw values or creator names.',
              properties: {
                action: {
                  type: 'string',
                  enum: ['execute', 'undoPreview', 'undoExecute'],
                  description: 'execute: apply the approved protected write. undoPreview: read-only undo plan for a verified operation. undoExecute: restore the recorded pre-write fields/creators after re-checking the post-write state.'
                },
                approvalToken: { type: 'string', description: 'Opaque single-use token from metadataWriteApproval (execute only).' },
                operationId: { type: 'string', description: 'Opaque operation id from a verified write (undoPreview only).' },
                undoToken: { type: 'string', description: 'Opaque single-use token from undoPreview (undoExecute only).' }
              },
              required: ['action'],
              additionalProperties: false
            }
          },
          required: ['itemKey']
        }
      },
      {
        name: 'write_item',
        description: 'Create a new Zotero item, re-parent existing attachments or notes, or import a local file as an attachment. Four strictly exclusive top-level branches: legacy action (create/reparent/import), manualCreate only, bibliographyImport only, or attachmentOps only; mixing branches or passing legacy parameters with a protected branch is rejected. Common workflows: (1) read PDF → extract metadata → create item → attach PDF via attachmentKeys; (2) convert PDF to Markdown → import the .md file as attachment via import action. Required inputs by legacy action: create requires itemType; reparent requires attachmentKeys and parentKey (reparent accepts both attachments and notes); import requires filePath and parentItemKey (parentKey is accepted as a fallback for parentItemKey). For create, data.title in the response is taken from fields.title; the top-level title parameter is only used by import. Confirm with user before executing. attachmentOps provides protected parent-item and attachment operations in a single strict object: actions importFile, linkFile, linkUrl, importSnapshot, findPdf, rename, relocate, reparent, detach and trash. Except for the read-only findPdf lookup, every action is a read-only preview first (success, readOnly:true, executed:false, mode:preview, previewDigest, wouldChange, editable, warnings, before, planned/after); execute requires execute:true with the fresh expectedDigest from that preview (missing preview_required, changed state or file preview_stale, non-executed flag/digest misuse invalid_request). Actions are all-or-nothing validated before any change; execution independently reads back fresh native objects and disk files, compensates with native APIs on failure and reports recovery honestly. Offline scope only: linkUrl stores URL metadata without fetching it, importSnapshot imports only a local .html/.htm file without fetching a remote page, and findPdf only inspects caller-supplied local candidate paths offline (no download, no network PDF resolver). File actions also require filesEditable. Errors are -32603 stable codes without echoing raw paths, URLs, titles, file names, keys or native error text. M04b protected manual creation: pass ONLY manualCreate (never legacy action/itemType/fields/creators/tags/attachmentKeys/filePath/libraryID together with it; mixing is rejected). manualCreate.action is prepare, execute, undoPreview or undoExecute: prepare re-validates one structured record with the preview_import engine, reports target, collections, normalized content, differences, full duplicate candidates and risk, and issues an opaque single-use expiring approval only when the record is valid, the library is editable with a trash, collections are live in the same library, dedupe is complete and there are no exact DOI hits (active or trashed), weak candidates or malformed candidate DOIs. execute accepts only approvalToken and re-checks permissions, expiry, approval state, target collections and duplicates immediately before one native transaction creates the item and its collection memberships, then verifies persisted state through an independent read-back. undoPreview/undoExecute only move the created item to the recoverable trash when its complete snapshot is still unchanged (never erase). Tokens are session-bound and lost on restart. M04d protected bibliography import: pass ONLY bibliographyImport (never legacy action/itemType/fields/creators/tags/attachmentKeys/filePath/libraryID or manualCreate together with it; mixing is rejected). bibliographyImport.action is prepare, execute, status, abort, retryPrepare, undoPreview or undoExecute. prepare re-parses the complete raw text/bytes, validates an explicit 1-based sourceIndex selection (max 10 selected per batch, independent of preview pagination), returns the complete plan for every record and issues a single-use session-bound expiring approval bound to the complete selection, normalized content, collections, risk and requestId only when at least one selected record is verified safe. execute processes only approved eligible rows, each in its own native transaction with fresh pre-save rechecks and independent persisted read-back; unselected/skipped rows are never written and uncertain outcomes are never auto-retried. status/abort/retryPrepare query progress, stop remaining rows without undoing verified rows, and re-approve only confirmed-uncommitted failed rows. undoPreview/undoExecute trash one explicitly selected verified item only when its complete snapshot is unchanged (recoverable, never erase, never delete collections).',
        inputSchema: {
          type: 'object',
          properties: {
            manualCreate: {
              type: 'object',
              description: 'M04b protected single-item manual creation, collection assignment, duplicate protection and recoverable undo. Must be the ONLY top-level property of write_item (no legacy action/itemType/fields/creators/tags/attachmentKeys/parentKey/filePath/libraryID/libraryRef). action prepare takes record {libraryID?, itemType, fields?, creators?, tags?, collectionKeys?} and returns approvalToken only when all safety checks pass; execute takes approvalToken only; undoPreview takes operationId from a verified execute; undoExecute takes undoToken and only moves the created item to the trash (recoverable, never erase).',
              properties: {
                action: { type: 'string', enum: ['prepare', 'execute', 'undoPreview', 'undoExecute'], description: 'prepare: server-side validation/dedupe and approval issue. execute: consume approval and create in one native transaction after full revalidation and independent read-back. undoPreview: verify the complete created snapshot and issue a single-use undo token. undoExecute: re-verify inside a transaction and move only that item to the trash.' },
                record: {
                  type: 'object',
                  description: 'prepare only. One structured manual bibliographic record with itemType, fields, creators, tags and collectionKeys.',
                  properties: {
                    libraryID: { type: 'integer', minimum: 1 },
                    itemType: { type: 'string' },
                    fields: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
                    creators: { type: 'array', items: { type: 'object' } },
                    tags: { type: 'array', items: { type: 'string' } },
                    collectionKeys: { type: 'array', items: { type: 'string' } }
                  },
                  required: ['itemType'],
                  additionalProperties: false
                },
                approvalToken: { type: 'string', description: 'execute only. Opaque single-use expiring token from manual_create_prepare.' },
                operationId: { type: 'string', description: 'undoPreview only. Opaque operation id from a verified manual_create_execute.' },
                undoToken: { type: 'string', description: 'undoExecute only. Opaque single-use expiring token from manual_create_undo_preview.' }
              },
              required: ['action'],
              additionalProperties: false,
              oneOf: [
                {
                  properties: { action: { enum: ['prepare'] } },
                  required: ['record'],
                  not: {
                    anyOf: [
                      { required: ['approvalToken'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['execute'] } },
                  required: ['approvalToken'],
                  not: {
                    anyOf: [
                      { required: ['record'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['undoPreview'] } },
                  required: ['operationId'],
                  not: {
                    anyOf: [
                      { required: ['record'] },
                      { required: ['approvalToken'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['undoExecute'] } },
                  required: ['undoToken'],
                  not: {
                    anyOf: [
                      { required: ['record'] },
                      { required: ['approvalToken'] },
                      { required: ['operationId'] }
                    ]
                  }
                }
              ]
            },
            bibliographyImport: {
              type: 'object',
              description: 'M04d protected small-batch bibliography import. Must be the ONLY top-level property of write_item (strictly exclusive with legacy action/itemType/fields/creators/tags/attachmentKeys/parentKey/filePath/libraryID and with manualCreate). prepare re-parses the complete raw text or bytes with the M04c offline parser, validates an explicit 1-based sourceIndex selection (max 10 selected records per batch, independent from preview pagination), returns the complete unpaginated plan for every record with not_selected/skipped reasons, target library/collections, source differences, reversible scope and manual confirmations, and issues a single-use session-bound expiring approval bound to the complete selection, normalized content, collections, risk and stable requestId. execute consumes only approvalToken and creates each executable selected item in its own native transaction with fresh pre-save revalidation (excluding items created by this same batch from duplicate candidates), independent persisted read-back and isomorphic per-item outcomes; skipped/unselected rows are never written, uncertain outcomes are never auto-retried. status/abort/retryPrepare query progress, abort remaining rows without undoing verified rows, and re-approve only confirmed-uncommitted failed rows. undoPreview/undoExecute move one explicitly selected verified created item to recoverable trash only when its complete snapshot is unchanged (never erase, never delete collections).',
              properties: {
                action: {
                  type: 'string',
                  enum: ['prepare', 'execute', 'status', 'abort', 'retryPrepare', 'undoPreview', 'undoExecute'],
                  description: 'prepare: full-batch plan and approval issue. execute: consume approval and process each selected executable item in an independent transaction and read-back. status: progress query by requestId. abort: controlled abort by requestId. retryPrepare: fresh approval for confirmed-uncommitted failed rows of a request. undoPreview/undoExecute: per-item protected recoverable trash.'
                },
                libraryID: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
                format: { type: 'string', enum: ['auto', 'ris', 'bibtex', 'csl-json', 'reference-list'] },
                text: { type: 'string', maxLength: 524288 },
                bytes: { type: 'array', maxItems: 524288, items: { type: 'integer', minimum: 0, maximum: 255 } },
                encoding: { type: 'string', enum: ['auto', 'utf-8', 'utf-16le', 'utf-16be'] },
                collectionKeys: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1 } },
                selection: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 10,
                  uniqueItems: true,
                  items: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
                  description: 'Explicit selection of stable 1-based sourceIndex values from the complete parsed batch. Duplicate, zero, negative, out-of-range or ambiguous selections are rejected; page position is never used.'
                },
                approvalToken: { type: 'string', description: 'execute only. Opaque single-use expiring approval token from prepare or retryPrepare.' },
                requestId: { type: 'string', description: 'status/abort/retryPrepare only. Stable session request identifier returned by prepare.' },
                operationId: { type: 'string', description: 'undoPreview only. Per-item operation identifier of a verified created item.' },
                undoToken: { type: 'string', description: 'undoExecute only. Opaque single-use expiring token from undoPreview.' }
              },
              required: ['action'],
              additionalProperties: false,
              oneOf: [
                {
                  properties: { action: { enum: ['prepare'] } },
                  required: ['selection'],
                  oneOf: [
                    { required: ['text'], not: { required: ['bytes'] } },
                    { required: ['bytes'], not: { required: ['text'] } }
                  ],
                  not: {
                    anyOf: [
                      { required: ['approvalToken'] },
                      { required: ['requestId'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['execute'] } },
                  required: ['approvalToken'],
                  not: {
                    anyOf: [
                      { required: ['selection'] },
                      { required: ['libraryID'] },
                      { required: ['format'] },
                      { required: ['text'] },
                      { required: ['bytes'] },
                      { required: ['encoding'] },
                      { required: ['collectionKeys'] },
                      { required: ['requestId'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['status'] } },
                  required: ['requestId'],
                  not: {
                    anyOf: [
                      { required: ['selection'] },
                      { required: ['libraryID'] },
                      { required: ['format'] },
                      { required: ['text'] },
                      { required: ['bytes'] },
                      { required: ['encoding'] },
                      { required: ['collectionKeys'] },
                      { required: ['approvalToken'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['abort'] } },
                  required: ['requestId'],
                  not: {
                    anyOf: [
                      { required: ['selection'] },
                      { required: ['libraryID'] },
                      { required: ['format'] },
                      { required: ['text'] },
                      { required: ['bytes'] },
                      { required: ['encoding'] },
                      { required: ['collectionKeys'] },
                      { required: ['approvalToken'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['retryPrepare'] } },
                  required: ['requestId'],
                  not: {
                    anyOf: [
                      { required: ['selection'] },
                      { required: ['libraryID'] },
                      { required: ['format'] },
                      { required: ['text'] },
                      { required: ['bytes'] },
                      { required: ['encoding'] },
                      { required: ['collectionKeys'] },
                      { required: ['approvalToken'] },
                      { required: ['operationId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['undoPreview'] } },
                  required: ['operationId'],
                  not: {
                    anyOf: [
                      { required: ['selection'] },
                      { required: ['libraryID'] },
                      { required: ['format'] },
                      { required: ['text'] },
                      { required: ['bytes'] },
                      { required: ['encoding'] },
                      { required: ['collectionKeys'] },
                      { required: ['approvalToken'] },
                      { required: ['requestId'] },
                      { required: ['undoToken'] }
                    ]
                  }
                },
                {
                  properties: { action: { enum: ['undoExecute'] } },
                  required: ['undoToken'],
                  not: {
                    anyOf: [
                      { required: ['selection'] },
                      { required: ['libraryID'] },
                      { required: ['format'] },
                      { required: ['text'] },
                      { required: ['bytes'] },
                      { required: ['encoding'] },
                      { required: ['collectionKeys'] },
                      { required: ['approvalToken'] },
                      { required: ['requestId'] },
                      { required: ['operationId'] }
                    ]
                  }
                }
              ]
            },
            attachmentOps: buildAttachmentOpsInputSchema(),
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            action: {
              type: 'string',
              enum: ['create', 'reparent', 'import'],
              description: 'create: create a new item with metadata (itemType is required). reparent: move attachments or notes under a different parent item (requires attachmentKeys and parentKey). import: import a local file (e.g., Markdown, PDF) as an attachment to an existing item (requires filePath and parentItemKey; parentKey is accepted as a fallback).'
            },
            itemType: {
              type: 'string',
              description: 'Required for create action. Item type (e.g., journalArticle, book, conferencePaper, thesis, report, webpage, preprint, bookSection, etc.)'
            },
            fields: {
              type: 'object',
              description: 'Metadata fields for create action. Common: title, abstractNote, date, url, DOI, language, volume, issue, pages, publisher, place, publicationTitle, bookTitle, etc.',
              additionalProperties: { type: 'string' }
            },
            creators: {
              type: 'array',
              description: 'Creators for create action. Each: {creatorType, firstName, lastName} or {creatorType, name} for organizations.',
              items: {
                type: 'object',
                properties: {
                  creatorType: { type: 'string', description: 'author, editor, translator, contributor, etc.' },
                  firstName: { type: 'string' },
                  lastName: { type: 'string' },
                  name: { type: 'string', description: 'For organizations' }
                },
                required: ['creatorType']
              }
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tags to add to the new item'
            },
            attachmentKeys: {
              type: 'array',
              items: { type: 'string' },
              description: 'For create: existing standalone attachment keys to re-parent under the new item. For reparent: attachment or note keys to move.'
            },
            parentKey: {
              type: 'string',
              description: 'For reparent action: the target parent item key to move attachments or notes to. For import action: accepted as a fallback for parentItemKey when parentItemKey is omitted.'
            },
            filePath: {
              type: 'string',
              description: 'Required for import action: absolute path to the file to import as an attachment'
            },
            parentItemKey: {
              type: 'string',
              description: 'Required for import action: Zotero item key of the parent to attach the file to (if omitted, parentKey is used as a fallback).'
            },
            title: {
              type: 'string',
              description: 'For import action only: display title for the attachment (defaults to the file name). For create action the returned data.title comes from fields.title.'
            }
          },
          oneOf: [
            {
              required: ['action'],
              not: {
                anyOf: [
                  { required: ['manualCreate'] },
                  { required: ['bibliographyImport'] },
                  { required: ['attachmentOps'] }
                ]
              }
            },
            {
              additionalProperties: false,
              properties: {
                manualCreate: {}
              },
              required: ['manualCreate']
            },
            {
              additionalProperties: false,
              properties: {
                bibliographyImport: {}
              },
              required: ['bibliographyImport']
            },
            {
              additionalProperties: false,
              properties: {
                attachmentOps: {}
              },
              required: ['attachmentOps'],
              not: {
                anyOf: [
                  { required: ['manualCreate'] },
                  { required: ['bibliographyImport'] },
                  { required: ['action'] }
                ]
              }
            }
          ]
        }
      },
      {
        name: 'get_tags',
        description: 'List tags in one Zotero library with stable pagination and an optional case-insensitive substring filter (q). Each returned entry is one native (tag, type) pair: type 0 is a manual tag and type 1 is an automatic tag, so the same tag text used both ways appears twice with separate counts. itemCount uses Zotero native per-type counts: distinct item-tag associations in the selected library for that tag and type across all taggable item types, including items in the trash. Each entry also includes protected (exactly #MinerU-Parse or #MinerU-Parsed after NFC normalization), color (#RRGGBB or null) and position (zero-based colored-tag position or null). The response adds coloredTags: all colored tags in the library sorted by position (up to 9, including color-only tags not present in item associations, each {tag,color,position,protected}); coloredTags is not filtered or paginated by q/limit/offset, while tags keeps its existing order and pagination. Entries sort deterministically by tag text (UTF-16 code unit) then type. limit defaults to 100 and is capped at 500; offset defaults to 0. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            q: {
              type: 'string',
              description: 'Optional case-insensitive substring filter against tag text. Rejects non-string values.'
            },
            limit: {
              type: 'number',
              minimum: 1,
              maximum: 500,
              description: 'Maximum tag entries per page (default 100; values above 500 are capped at 500). Must be a positive integer.'
            },
            offset: {
              type: 'number',
              minimum: 0,
              description: 'Pagination offset (default 0). Must be a non-negative integer.'
            },
          },
        },
      },
      {
        name: 'get_item_types',
        description: 'Enumerate the item types currently available in Zotero. Each entry returns id, programmatic name, localizedName, custom, kind (regular, attachment, note, annotation), hidden (hidden from the New Item menu, including webpage), hasCreators, fieldCount and creatorTypeCount. kind uses Zotero regular-item semantics: only attachment, note and annotation are special; webpage is a regular type. Supply itemType or itemTypeID to inspect one type; then fields and creatorTypes are included by default and can be disabled with includeFields or includeCreatorTypes false. In list mode fields and creatorTypes are omitted unless requested. Valid fields and creator roles come from Zotero native schema APIs; this tool is read-only and does not write metadata.',
        inputSchema: {
          type: 'object',
          properties: {
            itemType: {
              type: 'string',
              description: 'Optional Zotero item type name (for example journalArticle, book, thesis). Unknown names are rejected. Must match itemTypeID when both are supplied.'
            },
            itemTypeID: {
              type: 'integer',
              minimum: 1,
              description: 'Optional local numeric item type ID. Unknown IDs are rejected. Must match itemType when both are supplied.'
            },
            includeFields: {
              type: 'boolean',
              description: 'Include the valid fields for each returned type. Defaults to true when a single itemType or itemTypeID is requested, otherwise false.'
            },
            includeCreatorTypes: {
              type: 'boolean',
              description: 'Include the valid creator roles for each returned type. Defaults to true when a single itemType or itemTypeID is requested, otherwise false.'
            },
          },
        },
      },
      {
        name: 'get_saved_searches',
        description: 'Read-only discovery of saved searches in one Zotero library. With no savedSearchKey or savedSearchID, lists active saved searches sorted deterministically by name then key, with pagination (limit defaults to 100, capped at 500; offset defaults to 0) and excludes trashed saved searches. With savedSearchKey or the local numeric savedSearchID, reads one saved search (including deleted flag). Each entry returns id, key, libraryID, name, deleted, derived joinMode (all or any), conditions parsed from Zotero\'s native loader, unsupportedConditions found in stored condition rows that Zotero would skip or cannot evaluate, counts and supported. savedSearchKey, when present, must be a non-empty non-whitespace string; invalid values are rejected before listing. Stored childNote conditions are validated as Zotero\'s migrated note condition, and failures reading native or stored conditions return tool errors. Never creates, updates, deletes, trashes or restores saved searches. To execute an existing saved search and paginate hits, call search_library with savedSearchKey or savedSearchID.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              description: 'Optional target Zotero library ID. Defaults to the user library when omitted.'
            },
            savedSearchKey: {
              type: 'string',
              description: 'Optional saved search key in the selected library to read one saved search. When present it must be a non-empty non-whitespace string; invalid values are rejected before any saved search is read. savedSearchID is accepted as a local numeric alternative; if both are supplied they must identify the same saved search.'
            },
            limit: {
              type: 'number',
              minimum: 1,
              maximum: 500,
              description: 'Maximum saved searches per list page (default 100; values above 500 are capped at 500). Must be a positive integer.'
            },
            offset: {
              type: 'number',
              minimum: 0,
              description: 'Pagination offset for list mode (default 0). Must be a non-negative integer.'
            },
          },
        },
      },
      {
        name: 'preview_import',
        description: 'Offline read-only preview for importing ONE structured manual bibliographic record into a Zotero library. Validates a canonical programmatic item type, fields and base-field aliases, dates, abstracts, languages, identifiers (DOI, ISBN, ISSN, PMID), URLs without accessing them, ordered creators distinguishing people from organizations, creator roles, tags and target collection Keys. Resolves the target library and collections read-only, reports missing items, differences from normalization, warnings, blockers, permissions and the separate Manager write gate. Normalizes DOI and scans the selected library for exact normalized DOI matches and weak title/year/first-author candidates, separating active and trashed hits, conference/journal versions, same-title conflicts and incomplete scans. Always readOnly and executed:false; never creates or saves items, never imports files, never fetches URLs or resolves identifiers over the network and never accepts approval or execution parameters.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              minimum: 1,
              description: 'Optional target Zotero library ID as a positive integer (numeric strings are rejected). Defaults to the current personal library when omitted; an explicitly supplied invalid or unknown ID is rejected without falling back to the personal library.'
            },
            itemType: {
              type: 'string',
              description: 'Required canonical programmatic Zotero item type name (for example journalArticle, book, bookSection, conferencePaper, thesis, report). Localized names, numeric IDs or numeric strings and non-regular types (attachment, note, annotation) are rejected. Minimum record requirements are a valid regular itemType and a non-empty title field.'
            },
            fields: {
              type: 'object',
              additionalProperties: { type: ['string', 'null'] },
              description: 'Item field name to string value (omitted defaults to an empty object; null or empty string is treated as absent/empty). Unknown fields, system fields, fields not valid for the item type and two aliases of one base field are reported as blockers and make the preview non-ready. Whitespace-only values are rejected; the literal string "0" is a real value. Date, DOI, ISBN, ISSN, PMID and URL fields are validated; url is only syntax-checked and never accessed. Script markup and control characters are rejected.'
            },
            creators: {
              type: 'array',
              maxItems: 200,
              description: 'Ordered creator list for the new record (omitted defaults to an empty array; duplicates are preserved). Each entry has creatorType plus either name (organization) or firstName/lastName (person), never both. Unknown or disallowed roles, ambiguous forms and whitespace-only names are blockers. Outer whitespace is trimmed and reported as a difference; the literal string "0" is a valid name.',
              items: {
                type: 'object',
                properties: {
                  creatorType: { type: 'string', description: 'Canonical programmatic creator role valid for the item type.' },
                  firstName: { type: 'string', description: 'Person given name; may be empty.' },
                  lastName: { type: 'string', description: 'Person family name; required and non-empty for the person form.' },
                  name: { type: 'string', description: 'Organization name for the organization form.' }
                },
                required: ['creatorType'],
                additionalProperties: false
              }
            },
            tags: {
              type: 'array',
              maxItems: 200,
              items: { type: 'string' },
              description: 'Optional tag strings (omitted defaults to an empty array). Whitespace-only, oversized or script/control-character tags are blockers; duplicate tags are removed deterministically with a warning and reported as a difference.'
            },
            collectionKeys: {
              type: 'array',
              maxItems: 100,
              items: { type: 'string' },
              description: 'Optional target collection Keys in the selected library (omitted defaults to an empty array; never numeric collection IDs or paths). Keys must be alphanumeric, unique after whitespace trimming, exist in the same target library, not be trashed and have a verifiable identity. No collection is created or modified.'
            }
          },
          required: ['itemType'],
          additionalProperties: false
        }
      },
      {
        name: 'preview_bibliography_import',
        description: 'Offline read-only preview for parsing MULTIPLE bibliographic records or an explicit reference list supplied by the caller. Accepts exactly one of text (string) or bytes (array of 0-255 integers; optional encoding auto/utf-8/utf-16le/utf-16be, BOM honored and strict decoding rejects invalid sequences), plus format auto/ris/bibtex/csl-json/reference-list, optional libraryID, collectionKeys, offset and limit. Supports RIS records (TY/ER, continuation lines, repeated authors), BibTeX entries (nested braces, quoted and comma values, escapes, organization authors, duplicate citation keys, unsupported macros/crossrefs reported explicitly), CSL JSON objects or arrays (date-parts, person and literal names, bad elements isolated), and explicit reference lists (structured JSON or key-value lines, line citations, identifier-only and indeterminate lines marked needs_review without inventing fields). Maps Zotero item types, fields, ordered people and organizations, dates, tags and identifiers, then reuses preview_import validation/collection checks and a single bounded library candidate index for duplicate candidates. Preserves stable source index, format, line/index location, field sources, conflicts, normalization differences and unmapped data; isolates per-record parse errors; reports intra-batch duplicate candidates and risk without auto-merging. Input size, record count, nesting depth, field length and output are bounded; pagination is disclosed and summary counts are conserved. Never reads files or arbitrary paths, never creates or saves items, never fetches URLs or resolves identifiers over the network, never executes LaTeX or scripts, and never accepts approval, execution or remote-fetch parameters. Always readOnly and executed:false.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Optional target Zotero library ID as a positive integer. Defaults to the current personal library when omitted; explicitly invalid or unknown IDs are rejected without falling back.'
            },
            format: {
              type: 'string',
              enum: ['auto', 'ris', 'bibtex', 'csl-json', 'reference-list'],
              description: 'Input format. auto (default) detects RIS, BibTeX or CSL JSON; mixed or undetermined content is rejected with a clear reason. An explicit format takes priority and a mismatch is reported. reference-list must be explicit and supports structured entries or line citations.'
            },
            text: {
              type: 'string',
              maxLength: 524288,
              description: 'Bibliographic text supplied by the caller. Exactly one of text or bytes is required. A leading Unicode BOM is recognized. Never interpreted as a filesystem path; it may not be combined with encoding other than auto.'
            },
            bytes: {
              type: 'array',
              maxItems: 524288,
              items: { type: 'integer', minimum: 0, maximum: 255 },
              description: 'Bibliographic input as raw byte values supplied by the caller. Exactly one of text or bytes is required. Strictly decoded as UTF-8 or UTF-16LE/BE using BOM or the explicit encoding; malformed byte sequences fail the whole input instead of becoming valid records.'
            },
            encoding: {
              type: 'string',
              enum: ['auto', 'utf-8', 'utf-16le', 'utf-16be'],
              description: 'Byte decoding for bytes input: auto (default) honors a UTF-8 or UTF-16 BOM and otherwise uses strict UTF-8. Explicit encoding must agree with any BOM. Only auto is allowed with text.'
            },
            offset: {
              type: 'integer',
              minimum: 0,
              maximum: 9007199254740991,
              description: 'Zero-based processed-record offset for pagination (default 0). Omitted records are disclosed in pagination and summary counts.'
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Maximum processed records returned on this page (default 25; values above 100 are capped at 100). Output is additionally bounded; omissions are disclosed and counts stay conserved.'
            },
            collectionKeys: {
              type: 'array',
              maxItems: 100,
              items: { type: 'string', minLength: 1 },
              description: 'Optional target collection Keys applied to every previewed record. Validated read-only against the selected library using the same rules as preview_import; trashed, missing or cross-library keys block the affected records.'
            }
          },
          oneOf: [
            {
              required: ['text'],
              not: { required: ['bytes'] },
              properties: { encoding: { enum: ['auto'] } }
            },
            {
              required: ['bytes'],
              not: { required: ['text'] }
            }
          ],
          additionalProperties: false
        }
      },
      {
        name: 'preview_identifiers',
        description: 'Offline read-only identifier preview for DOI, ISBN, PMID and arXiv values supplied by the caller. Accepts a bounded explicit identifiers list (1-50 entries; each a string or {value, typeHint}) with optional default typeHint (doi/isbn/pmid/arxiv) and optional target libraryID, plus offset/limit pagination. Recognizes bare identifiers, canonical prefixes and supported resolver URLs locally without fetching, following or resolving DNS; normalizes values, validates syntax and ISBN-10/ISBN-13/ISSN checksums, distinguishes ambiguous bare numbers, recognized-but-unsupported types (ISSN, PMCID, other URLs) and invalid input, and reports stable sourceIndex, reasons and changes. Groups equivalent identifiers (including ISBN-10/ISBN-13 equivalence and arXiv base/version differences) across the batch while conserving input order and summary counts; duplicate entries point to their equivalence group. Scans regular items of the selected library once per request (including trashed items) using native identifier fields (DOI, ISBN, PMID, archiveID), explicitly labeled Extra lines and trusted URL fields; reports exact/possible/version-conflict matches with active/trashed separation, multiple matches, conflicting signals, Key-sorted bounded lists, scanned/unreadable/malformed counts and incomplete-scan disclosure. Never creates or saves items, never writes to the database or files, never performs network requests or external lookups, never accepts approval, execution, write, path, script, URL or fixture-injection parameters. Always readOnly and executed:false.',
        inputSchema: {
          type: 'object',
          properties: {
            libraryID: {
              type: 'number',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Optional target Zotero library ID as a positive integer. Defaults to the current personal library when omitted; explicitly invalid or unknown IDs are rejected without falling back.'
            },
            identifiers: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              description: 'Explicit bounded identifier list. Each entry is a string (maximum 2048 characters) or an object {value, typeHint?}. Entries are processed in order and sourceIndex is 1-based stable across pagination. Invalid or ambiguous entries are isolated per entry with stable status and reason codes; raw values are not echoed in errors or logs.',
              items: {
                oneOf: [
                  {
                    type: 'string',
                    maxLength: 2048
                  },
                  {
                    type: 'object',
                    properties: {
                      value: {
                        type: 'string',
                        maxLength: 2048
                      },
                      typeHint: {
                        type: 'string',
                        enum: ['doi', 'isbn', 'pmid', 'arxiv']
                      }
                    },
                    required: ['value'],
                    additionalProperties: false
                  }
                ]
              }
            },
            typeHint: {
              type: 'string',
              enum: ['doi', 'isbn', 'pmid', 'arxiv'],
              description: 'Optional default type hint for string entries and entries without their own typeHint. Used only to resolve otherwise ambiguous or malformed bare input; conflicting hints are reported as invalid rather than coerced.'
            },
            offset: {
              type: 'integer',
              minimum: 0,
              maximum: 9007199254740991,
              description: 'Zero-based processed-item offset for result pagination (default 0). Omitted entries are disclosed and counts stay conserved.'
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Maximum returned items on this page (default 25; values above 50 are capped at 50). Output is additionally bounded; omissions are disclosed and counts stay conserved.'
            }
          },
          required: ['identifiers'],
          additionalProperties: false
        }
      },
      {
        name: 'write_saved_search',
        description: 'Protected native Zotero saved search write management. Requires the write preference (extensions.zotero.zotero-mcp-manager.write.enabled === true); while disabled it is hidden from tools/list, /mcp/status and /capabilities and direct calls are rejected by the permission gate before validation or object access. Accepts exactly one strictly validated request object (additionalProperties false, no batch arrays): action create, update, delete or restore. create requires name and conditions (1-32 items, each exactly {condition, operator, value} with string fields; only Zotero SearchConditions loadable native definitions and their legal operators are accepted; unknown, not-loadable and structural conditions, invalid operators, missing/oversized/control-character values are rejected), optional joinMode all (default) or any and optional libraryID/libraryRef (default personal library). update locates one saved search by savedSearchKey and/or local numeric savedSearchID (both must agree), requires at least one of name, joinMode or conditions, replaces conditions completely when supplied, rejects trashed or structurally unsupported searches, records before state, saves once and independently reads back name/joinMode/conditions; on mismatch it attempts to restore the before state and reports recovery honestly without claiming success. delete locates by the same identifiers: default moves the saved search to native trash/deleted state (recoverable; repeated trash calls are refused with restore/permanent guidance); restore restores deleted:false; permanent:true is required for irreversible native erase and the call fails closed without modification when native erase or recoverable semantics are unavailable. All writes use only Zotero native Search/Searches/SearchConditions APIs, never SQLite or network; validation and native capability checks complete before mutation; success responses include readOnly:false, executed:true, action result, safe saved search summary, before/after and verification flags; errors use stable codes without echoing caller text or native errors. Executing a saved search remains search_library with savedSearchKey/savedSearchID; new matching items enter results dynamically.',
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['create', 'update', 'delete', 'restore'],
              description: 'Single saved search operation: create, update, delete (default recoverable trash unless permanent:true) or restore (deleted:false).'
            },
            name: {
              type: 'string',
              minLength: 1,
              maxLength: 256,
              pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$',
              description: 'Saved search name (non-empty, at most 256 characters, no control characters). Required for create; optional for update.'
            },
            joinMode: {
              type: 'string',
              enum: ['all', 'any'],
              description: 'Combine conditions with AND (all, default for create) or OR (any). Stored natively as a joinMode marker for any.'
            },
            conditions: {
              type: 'array',
              minItems: 1,
              maxItems: 32,
              description: 'Bounded list of native loadable Zotero search conditions. Full replacement when supplied to update. Structural markers (joinMode, groupStart, groupEnd, resultLevel) are not accepted here; use the joinMode property.',
              items: {
                type: 'object',
                properties: {
                  condition: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 64,
                    pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$',
                    description: 'Native Zotero SearchConditions name that is loadable from saved searches and supported by the installed Zotero version.'
                  },
                  operator: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 64,
                    pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$',
                    description: 'Operator supported for the named condition by Zotero SearchConditions.hasOperator.'
                  },
                  value: {
                    type: 'string',
                    minLength: 0,
                    maxLength: 1024,
                    pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]*$',
                    description: 'Condition value (at most 1024 characters, no control characters). Empty only for value-less operators such as isEmpty/isNotEmpty/true/false.'
                  }
                },
                required: ['condition', 'operator', 'value'],
                additionalProperties: false
              }
            },
            savedSearchKey: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$',
              description: 'Key of the saved search in the selected library for update, delete or restore. Must be non-empty without control characters.'
            },
            savedSearchID: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Local numeric alternative to savedSearchKey. If both are supplied they must identify the same saved search.'
            },
            permanent: {
              type: 'boolean',
              description: 'Delete only: false/omitted uses native recoverable trash semantics; true irreversibly erases the saved search and is refused when native erase is unavailable.'
            },
            libraryID: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Optional target Zotero library ID. Defaults to the current personal library when omitted.'
            },
            libraryRef: {
              type: 'string',
              pattern: '^(user|group/[1-9][0-9]*)$',
              description: 'Portable library reference (user or group/<groupID>) consistent with libraryID; defaults to the personal library.'
            }
          },
          required: ['action'],
          additionalProperties: false,
          oneOf: [
            {
              properties: { action: { const: 'create' } },
              required: ['action', 'name', 'conditions'],
              not: {
                anyOf: [
                  { required: ['savedSearchKey'] },
                  { required: ['savedSearchID'] },
                  { required: ['permanent'] }
                ]
              }
            },
            {
              properties: { action: { const: 'update' } },
              required: ['action'],
              allOf: [
                { anyOf: [{ required: ['savedSearchKey'] }, { required: ['savedSearchID'] }] },
                {
                  anyOf: [
                    { required: ['name'] },
                    { required: ['joinMode'] },
                    { required: ['conditions'] }
                  ]
                }
              ],
              not: { required: ['permanent'] }
            },
            {
              properties: { action: { const: 'delete' } },
              required: ['action'],
              allOf: [
                { anyOf: [{ required: ['savedSearchKey'] }, { required: ['savedSearchID'] }] }
              ],
              not: {
                anyOf: [
                  { required: ['name'] },
                  { required: ['joinMode'] },
                  { required: ['conditions'] }
                ]
              }
            },
            {
              properties: { action: { const: 'restore' } },
              required: ['action'],
              allOf: [
                { anyOf: [{ required: ['savedSearchKey'] }, { required: ['savedSearchID'] }] }
              ],
              not: {
                anyOf: [
                  { required: ['name'] },
                  { required: ['joinMode'] },
                  { required: ['conditions'] },
                  { required: ['permanent'] }
                ]
              }
            }
          ]
        }
      },
      {
        name: 'write_library_tag',
        description: 'Protected library-wide Zotero tag management (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or object access). Accepts exactly one strict object (additionalProperties false, no batch arrays) with one action: rename, merge, delete, color or sort. Without execute:true every action is a read-only preview (readOnly:true, executed:false, mode:preview, sideEffects:0) returning previewDigest, wouldChange, editable, warnings, affected counts/item keys (keyLimit 100, sorted) and before/after summaries; it never calls native mutation APIs. Execute requires execute:true plus the expectedDigest of the freshly recomputed state, otherwise preview_required, preview_stale or library_not_editable fails closed before mutation. delete execute additionally requires confirmPermanent:true because native tag deletion is permanent and has no trash/restore; confirmPermanent is invalid for other actions. rename requires tag and newName (fails when newName exists in the library in any type or color; native rename converts all source associations including automatic to manual and transfers source color); merge requires tag and targetTag (both must exist; both colored is rejected with color_conflict; overlap items and source associations become manual while target-only items keep their type); delete requires tag and optional unique non-empty types subset of 0/1 (default [0,1]); when no association remains in the selected library its color is cleared. color requires tag and #RRGGBB or null (null clears; up to 9 colored tags; optional position); sort requires order with exactly a permutation of all currently colored tag names, including color-only tags. Protected tags #MinerU-Parse and #MinerU-Parsed are rejected in every tag/newName/targetTag/order parameter and sort also rejects a library where a protected tag is colored. All queries/mutations are scoped to the selected library using only native Zotero.Tags/Tags color/SyncedSettings/Items APIs, never SQLite/direct transactions/network/eval. Writes keep the full before state in memory only, independently read back item tags, associations and colors (getColors plus SyncedSettings tagColors), and attempt native compensation on failure, returning success:false, verified:false and recovery {attempted,recovered} with stable codes (write_failed, readback_mismatch, recovery_failed). Errors/logs contain only stable codes/categories and safe counts, never raw tag names, item keys, library names or native error text. Successful execution returns readOnly:false, executed:true, mode:executed, action, libraryID, before, after, affected, verified:true, readback:true, changed, recoverable:false and recovery.',
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['rename', 'merge', 'delete', 'color', 'sort'],
              description: 'Single library tag operation. All actions support preview and digest-gated execution.'
            },
            tag: {
              type: 'string',
              minLength: 1,
              maxLength: 255,
              pattern: '^[^\\u0000-\\u001f\\u007f]+$',
              description: 'Target tag name (rename source, merge source, delete tag, color tag); trim+NFC normalized, 1-255 characters, no ASCII control characters or lone surrogates. Protected MinerU names are rejected.'
            },
            newName: {
              type: 'string',
              minLength: 1,
              maxLength: 255,
              pattern: '^[^\\u0000-\\u001f\\u007f]+$',
              description: 'rename only: new tag name; must differ from tag and must not already exist in the library in any type or color.'
            },
            targetTag: {
              type: 'string',
              minLength: 1,
              maxLength: 255,
              pattern: '^[^\\u0000-\\u001f\\u007f]+$',
              description: 'merge only: existing target tag name; must differ from tag and have associations in the library.'
            },
            types: {
              type: 'array',
              minItems: 1,
              maxItems: 2,
              uniqueItems: true,
              items: { type: 'integer', enum: [0, 1] },
              description: 'delete only: unique non-empty subset of tag types (0 manual, 1 automatic); defaults to [0, 1].'
            },
            color: {
              oneOf: [
                { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
                { type: 'null' }
              ],
              description: 'color only: #RRGGBB hex color to set/update or null to clear the color (invalid_color when malformed).'
            },
            position: {
              type: 'integer',
              minimum: 0,
              maximum: 8,
              description: 'color only: zero-based position among colored tags; new colors allow 0..currentColoredCount, existing colors allow 0..currentColoredCount-1, and a library may have at most 9 colored tags.'
            },
            order: {
              type: 'array',
              minItems: 1,
              maxItems: 9,
              uniqueItems: true,
              items: {
                type: 'string',
                minLength: 1,
                maxLength: 255,
                pattern: '^[^\\u0000-\\u001f\\u007f]+$'
              },
              description: 'sort only: 1-9 tag names that must be exactly a permutation of all currently colored tags in the selected library, including color-only tags; colors are preserved and positions reassigned in this order.'
            },
            execute: {
              type: 'boolean',
              default: false,
              description: 'false or omitted previews only (no native mutation); true executes after the digest and (for delete) confirmPermanent gates pass.'
            },
            expectedDigest: {
              type: 'string',
              minLength: 1,
              maxLength: 256,
              description: 'Execution only: previewDigest from a fresh preview; mismatch returns preview_stale with the current digest and counts.'
            },
            confirmPermanent: {
              type: 'boolean',
              description: 'delete execute only: must be true to confirm irreversible native tag deletion (no trash/restore). Invalid for other actions.'
            },
            libraryID: {
              type: 'integer',
              minimum: 1,
              maximum: 9007199254740991,
              description: 'Optional target Zotero library ID. Defaults to the current personal library when omitted.'
            },
            libraryRef: {
              type: 'string',
              pattern: '^(user|group/[1-9][0-9]*)$',
              description: 'Portable library reference (user or group/<groupID>) consistent with libraryID; defaults to the personal library.'
            }
          },
          required: ['action'],
          additionalProperties: false,
          oneOf: [
            {
              properties: { action: { const: 'rename' } },
              required: ['action', 'tag', 'newName'],
              not: {
                anyOf: [
                  { required: ['targetTag'] },
                  { required: ['types'] },
                  { required: ['color'] },
                  { required: ['position'] },
                  { required: ['order'] },
                  { required: ['confirmPermanent'] }
                ]
              }
            },
            {
              properties: { action: { const: 'merge' } },
              required: ['action', 'tag', 'targetTag'],
              not: {
                anyOf: [
                  { required: ['newName'] },
                  { required: ['types'] },
                  { required: ['color'] },
                  { required: ['position'] },
                  { required: ['order'] },
                  { required: ['confirmPermanent'] }
                ]
              }
            },
            {
              properties: { action: { const: 'delete' } },
              required: ['action', 'tag'],
              not: {
                anyOf: [
                  { required: ['newName'] },
                  { required: ['targetTag'] },
                  { required: ['color'] },
                  { required: ['position'] },
                  { required: ['order'] }
                ]
              }
            },
            {
              properties: { action: { const: 'color' } },
              required: ['action', 'tag', 'color'],
              not: {
                anyOf: [
                  { required: ['newName'] },
                  { required: ['targetTag'] },
                  { required: ['types'] },
                  { required: ['order'] },
                  { required: ['confirmPermanent'] }
                ]
              }
            },
            {
              properties: { action: { const: 'sort' } },
              required: ['action', 'order'],
              not: {
                anyOf: [
                  { required: ['tag'] },
                  { required: ['newName'] },
                  { required: ['targetTag'] },
                  { required: ['types'] },
                  { required: ['color'] },
                  { required: ['position'] },
                  { required: ['confirmPermanent'] }
                ]
              }
            }
          ]
        }
      },
      {
        name: 'note_write',
        description: NOTE_WRITE_TOOL_DESCRIPTION,
        inputSchema: buildNoteWriteInputSchema(),
      },
      {
        name: 'note_write_batch',
        description: NOTE_WRITE_BATCH_TOOL_DESCRIPTION,
        inputSchema: buildNoteWriteBatchInputSchema(),
      },
      {
        name: 'annotate_pdf',
        description: ANNOTATE_PDF_TOOL_DESCRIPTION,
        inputSchema: buildAnnotatePdfInputSchema(),
      },
      {
        name: 'reader_open',
        description: READER_OPEN_TOOL_DESCRIPTION,
        inputSchema: buildReaderOpenInputSchema(),
      },
      {
        name: 'library_delete',
        description: LIBRARY_DELETE_TOOL_DESCRIPTION,
        inputSchema: buildLibraryDeleteInputSchema(),
      },
      {
        name: 'library_cite',
        description: 'Read-only CSL citation, bibliography and in-memory export tool. Accepts one strict object (additionalProperties false) with action listStyles, listTranslators, citation, bibliography or export. listStyles lists installed CSL styles (including hidden) with safe metadata, q filter and limit/offset pagination (limit 1-100 default 100, offset 0-100000). listTranslators lists installed translators for translatorType export (default), import, web or search with translatorID, label, target and types, q filter and the same pagination. citation and bibliography require style (full style ID or bare short name) and 1-50 distinct itemKeys, optional locale (default en-US, resolved against installed CSL locales), format text (default) or html, and optional libraryID/libraryRef; they return formatted citation or bibliography text with textLength and a 32-character lowercase hex SHA-256 textDigest prefix; styles without a bibliography fall back to a citation list with asCitationList true. export requires format bibtex, ris or csl-json, 1-50 itemKeys and optional libraryID/libraryRef; it uses only the three fixed installed export translators in memory (exportNotes false, exportFileData false, UTF-8, no journal abbreviation overrides), never writes files or downloads data, and returns exportedText plus textLength/textDigest/translator metadata. All responses are readOnly true and executed false. Library resolution defaults to the personal library; libraryID and libraryRef must agree when both are given; read-only group libraries are allowed. Item keys are resolved only in the selected library and must be live regular items. Failures return -32603 with stable codes (invalid_request, conflicting_library, unknown_library, style_not_found, locale_unavailable, translator_unavailable, item_not_found, item_in_trash, not_a_regular_item, identity_mismatch, native_api_unavailable, native_api_shape_unexpected, citation_failed, export_failed, internal_error) and never echo inputs, titles, field values, citation/export text, paths or native errors. The module is strictly read-only and never opens the database, writes files or preferences, installs styles, calls web translators or uses the network. It does not add any library_update tool; existing read and hidden write tools keep their order and behaviour.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['listStyles', 'listTranslators', 'citation', 'bibliography', 'export'],
              description: 'Required action.'
            },
            libraryID: { type: 'integer', minimum: 1, description: 'Optional target library ID (defaults to the personal library). Only valid for citation, bibliography and export.' },
            libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$', description: 'Optional portable library reference (user or group/<groupID>). Must agree with libraryID when both are supplied. Only valid for citation, bibliography and export.' },
            style: { type: 'string', minLength: 1, maxLength: 200, description: 'Required for citation and bibliography: full CSL style ID or bare short style name.' },
            locale: { type: 'string', minLength: 2, maxLength: 35, pattern: '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$', description: 'Optional CSL locale for citation and bibliography (default en-US). Must resolve to an installed locale.' },
            format: { type: 'string', enum: ['text', 'html', 'bibtex', 'ris', 'csl-json'], description: 'Output format: text (default) or html for citation/bibliography; required bibtex, ris or csl-json for export.' },
            itemKeys: { type: 'array', minItems: 1, maxItems: 50, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 }, description: 'Required 1-50 distinct item keys for citation, bibliography and export; order is preserved.' },
            translatorType: { type: 'string', enum: ['export', 'import', 'web', 'search'], description: 'Optional translator type for listTranslators (default export).' },
            q: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional case-insensitive substring filter for listStyles (styleId/title) or listTranslators (label/translatorID).' },
            limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Optional list page size 1-100 (default 100).' },
            offset: { type: 'integer', minimum: 0, maximum: 100000, description: 'Optional list offset 0-100000 (default 0).' }
          },
          allOf: [
            {
              if: { properties: { action: { const: 'listStyles' } }, required: ['action'] },
              then: { not: { anyOf: [{ required: ['libraryID'] }, { required: ['libraryRef'] }, { required: ['style'] }, { required: ['locale'] }, { required: ['format'] }, { required: ['itemKeys'] }, { required: ['translatorType'] }] } }
            },
            {
              if: { properties: { action: { const: 'listTranslators' } }, required: ['action'] },
              then: { not: { anyOf: [{ required: ['libraryID'] }, { required: ['libraryRef'] }, { required: ['style'] }, { required: ['locale'] }, { required: ['format'] }, { required: ['itemKeys'] }] } }
            },
            {
              if: { properties: { action: { const: 'citation' } }, required: ['action'] },
              then: {
                required: ['style', 'itemKeys'],
                properties: { format: { enum: ['text', 'html'] } },
                not: { anyOf: [{ required: ['translatorType'] }, { required: ['q'] }, { required: ['limit'] }, { required: ['offset'] }] }
              }
            },
            {
              if: { properties: { action: { const: 'bibliography' } }, required: ['action'] },
              then: {
                required: ['style', 'itemKeys'],
                properties: { format: { enum: ['text', 'html'] } },
                not: { anyOf: [{ required: ['translatorType'] }, { required: ['q'] }, { required: ['limit'] }, { required: ['offset'] }] }
              }
            },
            {
              if: { properties: { action: { const: 'export' } }, required: ['action'] },
              then: {
                required: ['format', 'itemKeys'],
                properties: { format: { enum: ['bibtex', 'ris', 'csl-json'] } },
                not: { anyOf: [{ required: ['style'] }, { required: ['locale'] }, { required: ['translatorType'] }, { required: ['q'] }, { required: ['limit'] }, { required: ['offset'] }] }
              }
            }
          ]
        },
      },
      {
        name: 'library_settings',
        description: 'Read-only local library settings and local sync status. Accepts exactly one strict empty object (additionalProperties false, no properties). Returns local sync state booleans and timestamps without calling sync, login, network or account checks (available, configured, inProgress, lastSyncAt, autoSync, storageEnabled, groupStorageEnabled, status idle/syncing/unconfigured/unknown), plus the fixed evaluated whitelist of 14 plugin preferences in fixed order with key/type/value/valid/isDefault and a deterministic 32-character lowercase hexadecimal digest over key/value/valid. Never returns credentials, usernames, emails, API keys, tokens, proxies, data directories, server URLs/ports, cookies, sync library lists or any non-whitelist preference. All responses are readOnly:true and executed:false; failures use -32603 stable codes (invalid_request, native_api_unavailable, internal_error) without echoing inputs, preference values or native error text.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
      },
      {
        name: 'write_library_settings',
        description: 'Protected preview-gated whitelist preference write (requires the write preference; hidden from tools/list, /mcp/status and /capabilities while disabled and rejected by the permission gate before validation or preference access). Accepts one strict object (additionalProperties false) with required action set and changes, optional boolean execute (default false) and optional 32-character lowercase hex expectedDigest. changes must be a strict object with 1-14 keys drawn only from the fixed 14 evaluated plugin preferences: content.mode enum minimal/preview/standard/complete/custom; ui.includeMetadata, text.preserveFormatting, text.preserveHeadings, text.preserveLists, text.preserveEmphasis, custom.enableCompression booleans; custom.maxContentLength 100-50000; custom.maxAttachments 1-50; custom.maxNotes 1-100; custom.keywordCount 1-20; custom.smartTruncateLength 50-1000; custom.searchItemLimit 10-1000; custom.maxAnnotationsPerRequest 10-200. Non-whitelist or forbidden categories are rejected with forbidden_preference before reading any preference; invalid values use invalid_preference_value; malformed structure/action/execute/expectedDigest use invalid_request. Without execute:true returns a read-only preview with previewDigest, wouldChange, changedKeys in whitelist order, before/after only for changedKeys. Execute requires a matching fresh expectedDigest (preview_required/preview_stale), writes only whitelist keys through native Zotero.Prefs.set with global=true, reads back fresh values and is a no-op when nothing changes; on write failure or read-back mismatch it restores previous values or clears originally missing keys through native preferences and reports write_failed, readback_mismatch or recovery_failed honestly with recovery {attempted, recovered}. Failures use -32603 stable codes with only safe code/recovery/currentDigest data and never echo keys, values or native error text. It does not add any separate library update tool and never writes files, databases or the network.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'changes'],
          properties: {
            action: {
              type: 'string',
              enum: ['set'],
              description: 'Required action: set.',
            },
            changes: {
              type: 'object',
              additionalProperties: false,
              minProperties: 1,
              maxProperties: 14,
              description: 'One to fourteen whitelisted plugin preference changes.',
              properties: {
                'content.mode': {
                  type: 'string',
                  enum: ['minimal', 'preview', 'standard', 'complete', 'custom'],
                  description: 'Content processing mode (default standard).',
                },
                'ui.includeMetadata': {
                  type: 'boolean',
                  description: 'Include metadata in results (default true).',
                },
                'text.preserveFormatting': {
                  type: 'boolean',
                  description: 'Preserve text formatting (default true).',
                },
                'text.preserveHeadings': {
                  type: 'boolean',
                  description: 'Preserve headings in text output (default true).',
                },
                'text.preserveLists': {
                  type: 'boolean',
                  description: 'Preserve lists in text output (default true).',
                },
                'text.preserveEmphasis': {
                  type: 'boolean',
                  description: 'Preserve emphasis in text output (default false).',
                },
                'custom.maxContentLength': {
                  type: 'integer',
                  minimum: 100,
                  maximum: 50000,
                  description: 'Custom mode maximum content length (default 8000).',
                },
                'custom.maxAttachments': {
                  type: 'integer',
                  minimum: 1,
                  maximum: 50,
                  description: 'Custom mode maximum attachments (default 30).',
                },
                'custom.maxNotes': {
                  type: 'integer',
                  minimum: 1,
                  maximum: 100,
                  description: 'Custom mode maximum notes (default 50).',
                },
                'custom.keywordCount': {
                  type: 'integer',
                  minimum: 1,
                  maximum: 20,
                  description: 'Custom mode keyword count (default 8).',
                },
                'custom.smartTruncateLength': {
                  type: 'integer',
                  minimum: 50,
                  maximum: 1000,
                  description: 'Custom mode smart truncate length (default 500).',
                },
                'custom.searchItemLimit': {
                  type: 'integer',
                  minimum: 10,
                  maximum: 1000,
                  description: 'Custom mode search item limit (default 200).',
                },
                'custom.maxAnnotationsPerRequest': {
                  type: 'integer',
                  minimum: 10,
                  maximum: 200,
                  description: 'Custom mode maximum annotations per request (default 100).',
                },
                'custom.enableCompression': {
                  type: 'boolean',
                  description: 'Custom mode enable compression (default true).',
                },
              },
            },
            execute: {
              type: 'boolean',
              description: 'Optional execution switch (default false: read-only preview).',
            },
            expectedDigest: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description: 'Required with execute:true: the 32-character lowercase hex previewDigest from a fresh preview.',
            },
          },
          allOf: [
            {
              if: {
                properties: { execute: { const: true } },
                required: ['execute'],
              },
              then: { required: ['expectedDigest'] },
            },
            {
              if: { required: ['expectedDigest'] },
              then: {
                properties: { execute: { const: true } },
                required: ['execute'],
              },
            },
          ],
        },
      },
      {
        name: 'operation_log',
        description: 'Read-only operation log and recovery capability table (available while writes are disabled). Accepts one strict object (additionalProperties false): optional action list (default) or capabilities; optional operationId (32 lowercase hex, list only, not combinable with limit/offset/tool/category/outcome); optional integer limit 1-50 (default 20), integer offset 0-10000 (default 0), tool filter over the 20 write tools, category filter reversible/trash_restorable/backup_only/none and outcome filter success/rejected/failed. list returns records newest-first with total/returned/offset/limit/hasMore and sanitized fixed-shape records carrying only counts, booleans, safe keys/ids, 32-hex digests, stable codes and timestamps; capabilities returns the fixed reversible/trash_restorable/backup_only tables and undo_tool routes. Records live in an in-memory ring (latest 200) plus one fixed non-whitelisted plugin preference key (latest 80 JSON array), fail-safe and only written while writes are enabled. This tool is strictly read-only: readOnly true, executed false, no preference writes, no library changes, no files or network. Failures use -32603 stable codes (invalid_request, operation_not_found, internal_error) without echoing inputs or records.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'capabilities'],
              description: 'Optional action: list (default) or capabilities.',
            },
            operationId: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description: 'List only: exact 32-character lowercase hex operation id; cannot be combined with filters or pagination.',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: 'Optional page size 1-50 (default 20).',
            },
            offset: {
              type: 'integer',
              minimum: 0,
              maximum: 10000,
              description: 'Optional offset 0-10000 (default 0).',
            },
            tool: {
              type: 'string',
              enum: [
                'create_collection', 'update_collection', 'delete_collection',
                'add_items_to_collection', 'remove_items_from_collection', 'write_note',
                'write_tag', 'write_metadata', 'write_item', 'write_saved_search',
                'write_library_tag', 'note_write', 'note_write_batch', 'annotate_pdf',
                'reader_open', 'library_delete', 'write_library_settings', 'undo',
                'record_paper_decisions', 'batch_task_control', 'papervault_export',
              ],
              description: 'Optional write tool name filter.',
            },
            category: {
              type: 'string',
              enum: ['reversible', 'trash_restorable', 'backup_only', 'none'],
              description: 'Optional recovery category filter.',
            },
            outcome: {
              type: 'string',
              enum: ['success', 'rejected', 'failed'],
              description: 'Optional outcome filter.',
            },
          },
          allOf: [
            {
              if: {
                properties: { action: { const: 'capabilities' } },
                required: ['action'],
              },
              then: {
                not: {
                  anyOf: [
                    { required: ['operationId'] },
                    { required: ['limit'] },
                    { required: ['offset'] },
                    { required: ['tool'] },
                    { required: ['category'] },
                    { required: ['outcome'] },
                  ],
                },
              },
            },
            {
              if: { required: ['operationId'] },
              then: {
                not: {
                  anyOf: [
                    { required: ['limit'] },
                    { required: ['offset'] },
                    { required: ['tool'] },
                    { required: ['category'] },
                    { required: ['outcome'] },
                  ],
                },
              },
            },
          ],
        },
      },
      {
        name: 'undo',
        description: 'Preview-gated undo for reversible operations recorded by operation_log (requires the write preference; hidden and rejected by the shared permission gate before validation or state access while writes are disabled). Accepts one strict object (additionalProperties false) with required action preview or execute and required operationId (32 lowercase hex), plus expectedDigest (32 lowercase hex) only for execute; preview with expectedDigest is invalid_request and execute without expectedDigest is preview_required. Preview is read-only and reports either undoable true with a deterministic previewDigest and target/change counts for the four undo_tool routes (write_library_settings set, add/remove collection items, write_tag add/object remove) or undoable false with a safe route hint for tool_native, trash_restorable and backup_only records. Execute requires a matching fresh previewDigest (preview_stale otherwise), rejects changed state with undo_conflict and safe currentDigest/expectedDigest data, re-runs the inverse through the existing safe handlers (native whitelist preference writes, collection membership handlers, tag write), verifies a fresh state probe equals beforeDigest and compensates by replaying the original action on failure, reporting write_failed, readback_mismatch or recovery_failed honestly. Non-reversible routes return undo_not_reversible with safe category/route data and zero side effects. In-memory undo contexts are not persisted, so missing contexts return undo_context_unavailable. Failures use -32603 stable codes with only safe code/digest/route/recovery data and never echo keys, tag names, preference values, paths, URLs or native errors.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'operationId'],
          properties: {
            action: {
              type: 'string',
              enum: ['preview', 'execute'],
              description: 'Required action: preview (read-only) or execute (requires expectedDigest).',
            },
            operationId: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description: 'Required 32-character lowercase hex operation id from operation_log.',
            },
            expectedDigest: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description: 'Execute only: the 32-character lowercase hex previewDigest from a fresh preview.',
            },
          },
          allOf: [
            {
              if: {
                properties: { action: { const: 'execute' } },
                required: ['action'],
              },
              then: { required: ['expectedDigest'] },
            },
            {
              if: {
                properties: { action: { const: 'preview' } },
                required: ['action'],
              },
              then: { not: { required: ['expectedDigest'] } },
            },
          ],
        },
      },
      {
        name: 'review_coverage',
        description:
          'Read-only review coverage for an explicit review scope and target list (available while writes are disabled). Never infers review progress from attachment presence, parse tags or index state: checked, excluded and blocked states exist only when recorded through record_paper_decisions, while availability, regularity, trash state and child attachment counts are verified here by read-only native lookups. Accepts one strict object (additionalProperties false) with required scope (1-64 characters A-Z a-z 0-9 . _ - starting with a letter or digit), required itemKeys array of 1-200 Zotero item keys (8 letters or digits; duplicates are de-duplicated by library and key keeping first occurrence order), optional libraryRef user or group/<groupID> and optional positive libraryID. Returns target input/unique/duplicate counts, targetCount, mutually exclusive primary counts (checked, excluded, blocked_missing_attachment, blocked_parse_failed, blocked_other, not_processed, unavailable) whose sum equals targetCount, reason breakdowns (excluded duplicate/out_of_scope/not_relevant/unavailable/language/other; blocked missing_attachment/parse_failed/other; unavailable not_found/lookup_failed/in_trash/not_regular_item), decision summary for the scope and an ordered item checklist (key, status, reasonCode, source caller or plugin, recorded decision summary or null, verified found/regularItem/deleted/attachmentCount/pdfAttachmentCount). Priority: unavailable (not found, lookup failed, in trash, not a regular item) overrides any recorded decision; then a recorded decision maps checked to checked, excluded to excluded with its reason, and blocked reasons missing_attachment/parse_failed/other to blocked_missing_attachment/blocked_parse_failed/blocked_other; then an accessible active regular item with verified zero child attachments is blocked_missing_attachment from plugin verification; otherwise not_processed. Items with attachments are never marked missing and parse_failed is never inferred by the plugin. Decisions are read from one fixed non-whitelisted plugin preference key. Strictly read-only: readOnly true, executed false, no preference writes, no library changes, no files or network. Failures use -32603 stable codes (invalid_request, conflicting_library, unknown_library, store_unavailable, store_corrupt, native_api_unavailable, native_api_shape_unexpected, internal_error) without echoing inputs.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['scope', 'itemKeys'],
          properties: {
            scope: {
              type: 'string',
              pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
              description:
                'Required review scope identifier (1-64 characters; letters, digits, dot, underscore, dash; must start with a letter or digit). Distinct scopes and libraries keep separate decisions.',
            },
            itemKeys: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_REVIEW_TARGETS,
              items: { type: 'string', pattern: '^[A-Za-z0-9]{8}$' },
              description:
                'Required Zotero item keys (8 letters or digits). Duplicates are collapsed by library and key; input/unique/duplicate counts are reported.',
            },
            libraryRef: {
              type: 'string',
              pattern: '^(user|group/[1-9][0-9]*)$',
              description:
                'Optional library selector: user (personal library) or group/<groupID>. Must agree with libraryID when both are supplied.',
            },
            libraryID: {
              type: 'integer',
              minimum: 1,
              description: 'Optional positive local library ID. Defaults to the user library.',
            },
          },
        },
      },
      {
        name: 'record_paper_decisions',
        description:
          'Default-hidden write tool that records per-paper review decisions for an explicit review scope and library (requires the write preference; hidden from tools/list, status and capabilities, and rejected by the shared permission gate before validation or any state access while writes are disabled). Accepts one strict object (additionalProperties false) with required scope (1-64 characters A-Z a-z 0-9 . _ - starting with a letter or digit) and required decisions array of 1-100 strict objects {itemKey (8 letters or digits), decision checked|excluded|blocked, reasonCode}: checked must not carry reasonCode; excluded requires one of duplicate, out_of_scope, not_relevant, unavailable, language, other; blocked requires one of missing_attachment, parse_failed, other; duplicate itemKeys inside one request are rejected; optional libraryRef user or group/<groupID>, optional positive libraryID, optional boolean execute (default false) and expectedDigest (32 lowercase hex, only with execute true). Every target must resolve to an active regular item in the selected library (target_unavailable otherwise) before any write. Without execute true it returns a read-only preview with previewDigest, wouldChange, counts {targets, create, update, unchanged, changed}, capacity {limit 500, current, after, exceeded}, per-item before/after plans and warnings. Execute requires a matching fresh expectedDigest (preview_required, preview_stale with safe currentDigest); an identical already-applied batch is an idempotent no-op with changed false and alreadyApplied true; identical resubmission never creates duplicates or bumps revision, while a changed decision updates the same scope+library+key record and increments revision. Records live only in one fixed non-whitelisted plugin preference key (maximum 500 records; capacity_exceeded rejects overflow) as strict sanitized records with fixed reason codes, revision and timestamps, never free text, titles or notes; library items, notes, tags and attachments are never modified. After writing, a fresh read-back verifies each record; on failure or mismatch the previous stored value is restored and write_failed, readback_mismatch or recovery_failed is reported honestly with safe recovery {attempted, recovered}. Success returns executed true, mode executed, changed, alreadyApplied, verified, readback, counts {targets, created, updated, unchanged, changed, verified} and per-item verified entries. Recording is classified backup_only/backup in operation_log and is not undoable by undo. Failures use -32603 stable codes (invalid_request, preview_required, preview_stale, target_unavailable, capacity_exceeded, conflicting_library, unknown_library, store_unavailable, store_corrupt, write_failed, readback_mismatch, recovery_failed, native_api_unavailable, native_api_shape_unexpected, internal_error) without echoing inputs.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['scope', 'decisions'],
          properties: {
            scope: {
              type: 'string',
              pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
              description:
                'Required review scope identifier (1-64 characters; letters, digits, dot, underscore, dash; must start with a letter or digit). Distinct scopes and libraries keep separate decisions.',
            },
            decisions: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_DECISION_ITEMS,
              description:
                'One to one hundred per-paper decisions; at most one entry per itemKey. Max stored records: ' +
                MAX_DECISION_RECORDS +
                '.',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['itemKey', 'decision'],
                properties: {
                  itemKey: {
                    type: 'string',
                    pattern: '^[A-Za-z0-9]{8}$',
                    description: 'Zotero item key of an active regular item in the selected library.',
                  },
                  decision: {
                    type: 'string',
                    enum: ['checked', 'excluded', 'blocked'],
                    description:
                      'Caller-asserted review decision: checked, excluded or blocked.',
                  },
                  reasonCode: {
                    type: 'string',
                    enum: [
                      ...EXCLUDED_REASON_CODES,
                      ...BLOCKED_REASON_CODES.filter(
                        (code) => !EXCLUDED_REASON_CODES.includes(code),
                      ),
                    ],
                    description:
                      'Fixed reason code: required for excluded (duplicate, out_of_scope, not_relevant, unavailable, language, other) and blocked (missing_attachment, parse_failed, other); forbidden for checked. Free text is never accepted or stored.',
                  },
                },
                allOf: [
                  {
                    if: {
                      properties: { decision: { const: 'checked' } },
                      required: ['decision'],
                    },
                    then: { not: { required: ['reasonCode'] } },
                  },
                  {
                    if: {
                      properties: { decision: { const: 'excluded' } },
                      required: ['decision'],
                    },
                    then: {
                      required: ['reasonCode'],
                      properties: {
                        reasonCode: { enum: [...EXCLUDED_REASON_CODES] },
                      },
                    },
                  },
                  {
                    if: {
                      properties: { decision: { const: 'blocked' } },
                      required: ['decision'],
                    },
                    then: {
                      required: ['reasonCode'],
                      properties: {
                        reasonCode: { enum: [...BLOCKED_REASON_CODES] },
                      },
                    },
                  },
                ],
              },
            },
            libraryRef: {
              type: 'string',
              pattern: '^(user|group/[1-9][0-9]*)$',
              description:
                'Optional library selector: user (personal library) or group/<groupID>. Must agree with libraryID when both are supplied.',
            },
            libraryID: {
              type: 'integer',
              minimum: 1,
              description: 'Optional positive local library ID. Defaults to the user library.',
            },
            execute: {
              type: 'boolean',
              description:
                'Optional boolean (default false). Without true a read-only preview is returned; true requires expectedDigest and writes after verifying each record.',
            },
            expectedDigest: {
              type: 'string',
              pattern: '^[0-9a-f]{32}$',
              description:
                'Execute only: the 32-character lowercase hex previewDigest from a fresh preview. Not allowed unless execute is true.',
            },
          },
          allOf: [
            {
              if: {
                properties: { execute: { const: true } },
                required: ['execute'],
              },
              then: { required: ['expectedDigest'] },
            },
            {
              if: { required: ['expectedDigest'] },
              then: {
                properties: { execute: { const: true } },
                required: ['execute'],
              },
            },
          ],
        },
      },
      {
        name: 'audit_library',
        description: 'Read-only, paged local quality audit of active items and collections. Reports metadata, PDF, MinerU and organization findings with evidence and suggested actions. No downloads or repairs. Use nextOffset until null. Incremental dates are inclusive UTC. Full scans also detect local file changes.',
        inputSchema: auditSchema,
      },
      {
        name: 'batch_task',
        description: 'Read-only batch task queries, previews and rollback previews (available while writes are disabled). Accepts one strict object (additionalProperties false): action preview, list, status, results or rollback_preview. preview requires libraryID/libraryRef, operation {type: add_note|add_tag|remove_tag|add_to_collection|remove_from_collection|update_metadata ...} and selection {itemKeys? 1-1000 keys, collectionKey?, tag?, itemType?}; it resolves a deduplicated fixed target snapshot with per-target initial state, planned changes, protected fields, conflicts and irreversible count (always 0; delete/merge/permanent erase are unsupported), never modifies the library or task store, and returns a deterministic 32-hex previewDigest plus per-item and summary previews. list returns bounded task summaries; status/results require taskId and support offset/limit paging (limit 1-500); results supports resultFilter all|verified|failed|skipped|conflict|unprocessed where the five categories are mutually exclusive and always sum to the fixed target count, and includes failed and conflict lists. rollback_preview requires taskId and returns a read-only per-target rollback plan (restore, partial, unchanged, conflict, unrecoverable) with a deterministic 32-hex previewDigest; rollback restores only targets still matching the task completed state and preserves later manual edits (field-level for update_metadata). Task state lives only in one fixed non-whitelisted local plugin preference key (max 8 tasks, 1000 targets per task, 3000 total targets, 4000000 chars; oldest finished tasks pruned; no time-based expiry; running tasks become interrupted on restart and never auto-resume). Failures use -32603 stable codes without echoing titles, note content, field values or native errors.',
        inputSchema: batchTaskReadSchema,
      },
      {
        name: 'batch_task_control',
        description: 'Default-hidden write tool that starts, resumes, pauses, cancels, retries and rolls back durable batch tasks (requires the write preference; hidden from tools/list, status and capabilities, and rejected by the shared permission gate before validation or any state access while writes are disabled). Accepts one strict object (additionalProperties false): start requires operation, selection, expectedDigest from a fresh batch_task preview and optional libraryID/libraryRef, batchSize 1-25 (default 5) and autoRun (default true); stale previews return preview_stale with currentDigest and zero library writes; duplicate submission of the same preview digest returns the existing task (alreadyExists true) without repeating changes. Task target scope is fixed at start; targets are processed in background chunks so MCP and the Zotero UI are not blocked; each target is marked in_flight and persisted before any library write, then verified by an independent fresh read-back so a crash after write but before progress save is resolved by read-back on resume (expected after state verified, initial state rewritten, anything else failed as unknown_state and never counted as success). resume continues a paused/interrupted/pending task, pause and cancel are serialized after the current target, retry resets failed targets filtered by failureKind/errorCode/targetKeys, rollback requires a fresh rollback_preview expectedDigest and reverts only non-conflicting changes, reporting restored/partial/unchanged/conflict/unrecoverable with per-field details; results never overwrite later manual edits. Supported operations: add_note, add_tag, remove_tag, add_to_collection, remove_from_collection, update_metadata (whitelisted fields only). Delete, merge and permanent erase are not supported; existing single-item tools remain unchanged. No direct SQLite, files, network or background service. Logs keep only recovery-minimal fields (task id, keys, per-target states, stable codes, changed field names and before/after values needed for rollback), never tokens, request headers or unrelated paper text. operation_log classifies control actions as backup_only/backup; undo refuses them (undo_not_reversible), rollback is only via batch_task rollback_preview then batch_task_control rollback.',
        inputSchema: batchTaskControlSchema,
      },
      {
        name: 'parse_resources',
        description: 'Read-only ZoterU / MinerU local resource verification (available while writes are disabled). Accepts one strict object (additionalProperties false): action locate or pending_list, optional libraryID or libraryRef (default personal library). locate requires itemKeys and/or attachmentKeys (1-50 each, 8 uppercase letters or digits) and returns per-target parent/child keys, PDF / Markdown / local image resource states aligned with the 2.1 parse states (verified, label_only, missing_body, empty_body, missing_image, corrupted, renamed_file, multiple_candidates, path_invalid, no_permission, unknown_source, unparsed), missing resource positions, reason codes and next-step suggestions; tags are clues only and renamed candidates are listed without renaming or moving anything. pending_list scans active regular items in the selected library and returns a deterministic, deduplicated pending-parse list (listDigest, counts, pagination) that never includes verified attachments; every listed entry is marked as eligible for an explicit later parse step. Never downloads, re-parses, scans outside the attachment storage directory, follows symbolic links, reads remote images, writes the library or calls the network. Errors use -32603 stable codes without echoing titles or raw paths.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['locate', 'pending_list'] },
            libraryID: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$' },
            itemKeys: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', pattern: '^[A-Z0-9]{8}$' } },
            attachmentKeys: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', pattern: '^[A-Z0-9]{8}$' } },
            limit: { type: 'integer', minimum: 1, maximum: 200 },
            offset: { type: 'integer', minimum: 0, maximum: 1000000 },
          },
        },
      },
      {
        name: 'papervault',
        description: 'Read-only Obsidian / PaperVault discovery, preview and export job inspection (available while writes are disabled; never creates directories or files). Accepts one strict object (additionalProperties false): action vaults (default; lists configured vault names without echoing filesystem paths), preview, status, results or jobs. The vault root is configured outside MCP in a fixed plugin preference key; MCP only selects a vault name and never accepts a filesystem path. preview requires vault, libraryID/libraryRef and itemKeys (1-50); optional colors (1-8 names yellow/red/green/blue/purple/magenta/orange/gray or #rrggbb, default all) and annotationTypes (default [highlight]); it returns a deterministic 32-hex previewDigest, planned per-file action create/update/no_change/conflict, per-item annotation counts, unavailable targets, and conflict lists (human_modified / unknown_file / target_not_regular_file) with hashes and line-level diff summary; existing unknown or manually edited files are never overwritten. status/results/jobs report durable export jobs with five mutually exclusive per-file categories verified/skipped/conflict/failed/pending summing to targetCount. No library writes, no network.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['vaults', 'preview', 'status', 'results', 'jobs'] },
            vault: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$' },
            libraryID: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$' },
            itemKeys: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', pattern: '^[A-Z0-9]{8}$' } },
            colors: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', pattern: '^(yellow|red|green|blue|purple|magenta|orange|gray|#[0-9a-fA-F]{6})$' } },
            annotationTypes: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', enum: ['highlight', 'underline', 'note', 'text', 'image', 'ink', 'strikeout'] } },
            jobId: { type: 'string', pattern: '^[0-9a-f]{16}$' },
            offset: { type: 'integer', minimum: 0, maximum: 1000000 },
            limit: { type: 'integer', minimum: 1, maximum: 200 },
          },
        },
      },
      {
        name: 'citation_keys',
        description: 'Read-only Better BibTeX detection, citation key reading and key consistency comparison (available while writes are disabled). Accepts one strict object (additionalProperties false): action status (no other parameters), read or compare (default compare when itemKeys is supplied, otherwise status); optional libraryID/libraryRef, itemKeys (1-100, default up to 100 active regular items by key) and checkCrossLibrary (default true). Reports Better BibTeX plugin state available/absent/disabled/not_ready/incompatible with installed, enabled, compatible and interface details; reads keys only through a verified local interface and labels the source better_bibtex or native_export; never guesses, generates, pins, overwrites or refreshes keys. compare checks keys against an in-memory Zotero native BibTeX export, reporting consistent/mismatches, missing keys, duplicate keys within the batch and cross-library duplicate keys when the verified interface allows it; when Better BibTeX is unavailable it falls back to the native export explicitly with fallback true and a fallbackReason and keeps the native export usable. No library, file, preference or network writes.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['status', 'read', 'compare'] },
            libraryID: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$' },
            itemKeys: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', pattern: '^[A-Z0-9]{8}$' } },
            checkCrossLibrary: { type: 'boolean' },
          },
          allOf: [
            {
              if: { properties: { action: { const: 'status' } }, required: ['action'] },
              then: {
                not: {
                  anyOf: [
                    { required: ['itemKeys'] },
                    { required: ['libraryID'] },
                    { required: ['libraryRef'] },
                    { required: ['checkCrossLibrary'] },
                  ],
                },
              },
            },
          ],
        },
      },
      {
        name: 'handoff_candidates',
        description: 'Read-only AI4Paper-safe handoff candidates (available while writes are disabled). Accepts one strict object (additionalProperties false): action candidates (default; requires libraryID/libraryRef and itemKeys 1-100) or protect (optional itemKeys); optional maxCandidates 1-100 (default 20). candidates returns minimal structured fields per requested regular item (itemKey, itemType, title, firstCreator, year, DOI when present, source, selection reasonCodes, available true), exact-key dedupe, content dedupe by DOI or normalized title+year with duplicateOf, unavailable reasons (not_found, in_trash, not_regular_item, lookup_failed) and truncation count. Every response includes a read-only protected snapshot digest of existing notes, attachments and status tags (#MinerU-Parse, #MinerU-Parsed) for the requested items (or the whole library for protect) so callers can verify nothing changed before and after handoff. This tool never modifies notes, attachments, tags or the library, never contacts any external or AI4Paper service, never triggers billing and works whether AI4Paper is installed or not.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['candidates', 'protect'] },
            libraryID: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$' },
            itemKeys: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', pattern: '^[A-Z0-9]{8}$' } },
            maxCandidates: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
      {
        name: 'research_status',
        description: 'Read-only unified status of the 2.3/2.4 research tool integrations for MCP clients (available while writes are disabled). Accepts a strict object with only optional action "status". Returns the fixed component matrix (parse_resources local verification without auto-parse/download, configured PaperVault vault names and recent durable export job states, live Better BibTeX plugin state and native fallback availability, AI4Paper handoff-only protection summary, unified retry advisory codes) with version 3.0.0. Performs no library scan, no filesystem writes, no network and no billing calls; failures use stable codes only.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['status'] },
          },
        },
      },
      {
        name: 'papervault_export',
        description: 'Default-hidden write tool that executes or resumes durable PaperVault Markdown export jobs (requires the write preference; hidden from tools/list, status and capabilities and rejected by the shared permission gate before validation while writes are disabled; disabled calls never create directories or files). Accepts one strict object (additionalProperties false): action execute requires vault, libraryID/libraryRef, itemKeys (1-50), optional colors, annotationTypes, expectedDigest (32 lowercase hex from a fresh papervault preview) and optional idempotencyKey (8-64 safe characters); a stale digest returns preview_stale with currentDigest and zero filesystem changes; repeating the same idempotencyKey, digest and export parameters after success (including after a lost response or restart) returns the existing job with alreadyExists true without rewriting; reusing an idempotencyKey with another digest or changed parameters returns idempotency_conflict. On Windows NTFS, files are written via an exclusive Win32 handle-locked temp file (dwShareMode=0) with synchronous SetFileInformationByHandle rename/dispose after target FILE_SHARE_READ baseline and SHA-256 verification; on non-Windows or missing-identity IOUtils fallback paths, atomic create uses move(noOverwrite:true) while unsafe in-place updates (overwrite_requires_native_lock / entity_identity_unavailable) and unguarded temp unlinks (temp_unlink_requires_native_lock) safely degrade by preserving files instead of risking async TOCTOU data loss. Existing unknown, manually modified or deleted update targets become conflicts with bytes preserved without recreating deleted files; concurrent requests on the same target serialize via target_busy; interrupted jobs are resumed by action resume with jobId, verifying original filter intent and reconciling each target by read-back before any new write without expanding scope or overwriting previewed sourceDigests on source drift (returning job_filter_corrupt, resume_filter_unverified or source_changed_requires_preview with requiresPreview). Only temp files whose vault, directory entity, file entity and SHA-256 provenance prove ownership by that jobId inside the verified vault root with native handle lock are deleted, conservatively preserving foreign, tampered, fallback or unverified historical temp files; previewDigest, job, manifest and idempotency checks all bind the canonical vault root identity so changing the root directory for an existing vault name safely blocks stale executions, resumes or replays (`vault_root_changed`/`vault_root_unverified`) until freshly previewed; only the configured vault root and its ZoteroManager subfolder are written; no library writes, no network, no billing and no deletion of user content. Errors use -32603 stable codes with retryable flags and never echo titles, paths, annotation text or native errors.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['execute', 'resume'] },
            vault: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$' },
            libraryID: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            libraryRef: { type: 'string', pattern: '^(user|group/[1-9][0-9]*)$' },
            itemKeys: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', pattern: '^[A-Z0-9]{8}$' } },
            colors: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', pattern: '^(yellow|red|green|blue|purple|magenta|orange|gray|#[0-9a-fA-F]{6})$' } },
            annotationTypes: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', enum: ['highlight', 'underline', 'note', 'text', 'image', 'ink', 'strikeout'] } },
            expectedDigest: { type: 'string', pattern: '^[0-9a-f]{32}$' },
            idempotencyKey: { type: 'string', pattern: '^[A-Za-z0-9._-]{8,64}$' },
            jobId: { type: 'string', pattern: '^[0-9a-f]{16}$' },
          },
        },
      },
    ];

    // Write tools are listed only when write operations are enabled; the
    // decision lives in toolAccess so listing and dispatch cannot diverge.
    tools.forEach(describeLocators);
    return tools;
  }

  private async handleToolCall(
    request: MCPRequest,
    operationId?: string | null,
  ): Promise<MCPResponse> {
    const { name, arguments: input } = request.params;
    const typeChangePreviewRequested =
      name === 'get_item_details' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).typeChangePreview !== undefined;
    const metadataWriteRequested =
      name === 'write_metadata' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).metadataWrite !== undefined;
    const typeChangeWriteRequested =
      name === 'write_metadata' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).typeChangeWrite !== undefined;
    const relatedPreviewRequested =
      name === 'get_item_details' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).relatedPreview !== undefined;
    const relatedWriteRequested =
      name === 'write_metadata' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).relatedWrite !== undefined;
    const manualCreateRequested =
      name === 'write_item' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).manualCreate !== undefined;
    const bibliographyImportRequested =
      name === 'write_item' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      (input as any).bibliographyImport !== undefined;
    const protectedPreviewRequested =
      name === 'get_item_details' &&
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      !!(input as any).metadataPreview &&
      typeof (input as any).metadataPreview === 'object' &&
      !Array.isArray((input as any).metadataPreview) &&
      (input as any).metadataPreview.issueWriteApproval === true;

    try {
      // One shared decision for every tool: unknown names and disabled writes
      // are rejected here, before any argument validation below.
      assertToolCallAllowed(name);
      if (
        name === 'search_library' &&
        !!input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        Object.prototype.hasOwnProperty.call(input, 'statistics')
      ) {
        try {
          const result = await handleLibraryStatistics(input);
          ztoolkit.log(
            `[StreamableMCP] search_library statistics verified scanned=${result.statistics.counts.scannedItems} regular=${result.statistics.counts.regularItems} complete=${result.statistics.complete} limit=${result.statistics.authors.limit}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isLibraryStatisticsError(error)) {
            ztoolkit.log(`[StreamableMCP] search_library statistics rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing search_library: ${error.code}: ${error.message}`,
              { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] search_library statistics failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing search_library: internal_error: Statistics failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'library_settings') {
        try {
          const result = await handleLibrarySettings(input);
          ztoolkit.log(
            `[StreamableMCP] library_settings verified count=${result.preferences.count}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isLibrarySettingsError(error)) {
            ztoolkit.log(`[StreamableMCP] library_settings rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing library_settings: ${error.code}: ${error.message}`,
              { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] library_settings failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing library_settings: internal_error: Library settings failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'write_library_settings') {
        try {
          const result = await handleWriteLibrarySettings(input);
          ztoolkit.log(
            `[StreamableMCP] write_library_settings ${result.mode} verified action=${result.action} changed=${Array.isArray(result.changedKeys) ? result.changedKeys.length : 0}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isLibrarySettingsError(error)) {
            ztoolkit.log(`[StreamableMCP] write_library_settings rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing write_library_settings: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] write_library_settings failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing write_library_settings: internal_error: Library settings write failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'operation_log') {
        try {
          const result = await handleOperationLog(input);
          const count =
            result.action === 'capabilities'
              ? result.categories.reversible.length +
                result.categories.trash_restorable.length +
                result.categories.backup_only.length +
                result.categories.undo_tool_routes.length
              : result.records?.returned ?? 0;
          ztoolkit.log(
            `[StreamableMCP] operation_log ${result.action} verified count=${count}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isOperationLogError(error)) {
            ztoolkit.log(`[StreamableMCP] operation_log rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing operation_log: ${error.code}: ${error.message}`,
              { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] operation_log failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing operation_log: internal_error: Operation log failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'undo') {
        try {
          const result = await handleUndo(input, operationId ?? null);
          const changedCount =
            result && result.counts && typeof result.counts.changed === 'number'
              ? result.counts.changed
              : result && result.changed === true
                ? 1
                : 0;
          const undoable = result && result.undoable === true;
          const label = result && result.action === 'preview' ? 'preview' : 'execute';
          ztoolkit.log(
            `[StreamableMCP] undo ${label} verified changed=${changedCount} undoable=${undoable}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isUndoError(error)) {
            ztoolkit.log(`[StreamableMCP] undo rejected: ${error.code}`);
            const data: any = { code: error.code };
            const details =
              error.details && typeof error.details === 'object' ? error.details : {};
            if (
              typeof details.currentDigest === 'string' &&
              /^[0-9a-f]{32}$/.test(details.currentDigest)
            ) {
              data.currentDigest = details.currentDigest;
            }
            if (
              typeof details.expectedDigest === 'string' &&
              /^[0-9a-f]{32}$/.test(details.expectedDigest)
            ) {
              data.expectedDigest = details.expectedDigest;
            }
            if (
              typeof details.category === 'string' &&
              ['reversible', 'trash_restorable', 'backup_only', 'none'].includes(
                details.category,
              )
            ) {
              data.category = details.category;
            }
            if (
              typeof details.route === 'string' &&
              ['undo_tool', 'tool_native', 'restore', 'backup', 'none'].includes(
                details.route,
              )
            ) {
              data.route = details.route;
            }
            if (
              details.recovery &&
              typeof details.recovery.attempted === 'boolean' &&
              typeof details.recovery.recovered === 'boolean'
            ) {
              data.recovery = {
                attempted: details.recovery.attempted,
                recovered: details.recovery.recovered,
              };
            }
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing undo: ${error.code}: ${error.message}`,
              data,
            );
          }
          ztoolkit.log('[StreamableMCP] undo failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing undo: internal_error: Undo failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'audit_library') {
        try {
          const result = await handleLibraryAudit(input);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result) }],
          });
        } catch (error) {
          const code = isLibraryStatisticsError(error) ? error.code : 'audit_failed';
          return this.createError(request.id ?? null, -32603,
            `Error executing audit_library: ${code}`, { code });
        }
      }
      if (name === 'batch_task') {
        try {
          const result = await handleBatchTask(input);
          ztoolkit.log(
            `[StreamableMCP] batch_task ${result.action || 'query'} verified readOnly=${result.readOnly === true}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isBatchTaskError(error)) {
            ztoolkit.log(`[StreamableMCP] batch_task rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing batch_task: ${error.code}: ${error.message}`,
              safeBatchTaskErrorData(error) ?? { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] batch_task failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing batch_task: internal_error',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'batch_task_control') {
        try {
          const result = await handleBatchTaskControl(input);
          const label =
            result && typeof result.action === 'string' ? result.action : 'control';
          ztoolkit.log(`[StreamableMCP] batch_task_control ${label} processed`);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isBatchTaskError(error)) {
            ztoolkit.log(`[StreamableMCP] batch_task_control rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing batch_task_control: ${error.code}: ${error.message}`,
              safeBatchTaskErrorData(error) ?? { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] batch_task_control failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing batch_task_control: internal_error',
            { code: 'internal_error' },
          );
        }
      }
      const researchHandlers: Record<string, (input: unknown) => Promise<any>> = {
        parse_resources: handleParseResources,
        papervault: handlePaperVault,
        papervault_export: handlePaperVaultExport,
        citation_keys: handleCitationKeys,
        handoff_candidates: handleHandoffCandidates,
        research_status: handleResearchStatus,
      };
      if (Object.prototype.hasOwnProperty.call(researchHandlers, name)) {
        try {
          const result = await researchHandlers[name](input);
          ztoolkit.log(
            `[StreamableMCP] ${name} completed readOnly=${result?.readOnly === true} executed=${result?.executed === true}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isResearchToolError(error)) {
            ztoolkit.log(`[StreamableMCP] ${name} rejected: ${error.code}`);
            const data: any = {
              code: error.code,
              retryable: error.retryable === true,
            };
            if (error.details && typeof error.details === 'object') {
              const currentDigest = (error.details as any).currentDigest;
              if (typeof currentDigest === 'string' && /^[0-9a-f]{32}$/.test(currentDigest)) {
                data.currentDigest = currentDigest;
              }
            }
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing ${name}: ${error.code}`,
              data,
            );
          }
          ztoolkit.log(`[StreamableMCP] ${name} failed: internal_error`);
          return this.createError(
            request.id ?? null,
            -32603,
            `Error executing ${name}: internal_error`,
            { code: 'internal_error', retryable: false },
          );
        }
      }
      if (name === 'review_coverage') {
        try {
          const result = await handleReviewCoverage(input);
          ztoolkit.log(
            `[StreamableMCP] review_coverage verified targets=${result.targetCount} checked=${result.counts?.checked ?? 0} unavailable=${result.counts?.unavailable ?? 0}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isReviewCoverageError(error)) {
            ztoolkit.log(`[StreamableMCP] review_coverage rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing review_coverage: ${error.code}: ${error.message}`,
              { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] review_coverage failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing review_coverage: internal_error: Review coverage failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'record_paper_decisions') {
        try {
          const result = await handleRecordPaperDecisions(input);
          const changed =
            result && result.counts && typeof result.counts.changed === 'number'
              ? result.counts.changed
              : result && result.changed === true
                ? 1
                : 0;
          const label = result && result.mode === 'preview' ? 'preview' : 'execute';
          ztoolkit.log(
            `[StreamableMCP] record_paper_decisions ${label} verified changed=${changed}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isReviewCoverageError(error)) {
            ztoolkit.log(`[StreamableMCP] record_paper_decisions rejected: ${error.code}`);
            const data: any = { code: error.code };
            const details =
              error.details && typeof error.details === 'object' ? error.details : {};
            if (
              typeof details.currentDigest === 'string' &&
              /^[0-9a-f]{32}$/.test(details.currentDigest)
            ) {
              data.currentDigest = details.currentDigest;
            }
            if (
              details.recovery &&
              typeof details.recovery.attempted === 'boolean' &&
              typeof details.recovery.recovered === 'boolean'
            ) {
              data.recovery = {
                attempted: details.recovery.attempted,
                recovered: details.recovery.recovered,
              };
            }
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing record_paper_decisions: ${error.code}: ${error.message}`,
              data,
            );
          }
          ztoolkit.log('[StreamableMCP] record_paper_decisions failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing record_paper_decisions: internal_error: Decision recording failed',
            { code: 'internal_error' },
          );
        }
      }
      if (
        name === 'search_library' &&
        !!input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        Object.prototype.hasOwnProperty.call(input, 'duplicateDetection')
      ) {
        try {
          const result = await handleDuplicateDetection(input);
          ztoolkit.log(
            `[StreamableMCP] search_library duplicateDetection verified scanned=${result.duplicateDetection.scannedCount} groups=${result.duplicateDetection.pagination.totalGroups}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isDuplicateDetectionError(error)) {
            ztoolkit.log(`[StreamableMCP] search_library duplicateDetection rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing search_library: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] search_library duplicateDetection failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing search_library: internal_error: Duplicate detection failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'library_delete') {
        try {
          const result = await handleLibraryDelete(input);
          ztoolkit.log(
            `[StreamableMCP] library_delete ${result.action} ${result.mode} verified`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isLibraryDeleteError(error)) {
            ztoolkit.log(`[StreamableMCP] library_delete rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing library_delete: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] library_delete failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing library_delete: internal_error: Library delete failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'library_cite') {
        try {
          const result = await handleLibraryCite(input);
          const safeCount =
            result.mode === 'listStyles'
              ? result.styles.returned
              : result.mode === 'listTranslators'
                ? result.translators.returned
                : result.itemCount;
          const safeChars = typeof result.textLength === 'number' ? result.textLength : 0;
          ztoolkit.log(
            `[StreamableMCP] library_cite ${result.mode} verified format=${result.format || 'none'} count=${safeCount} chars=${safeChars}`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isLibraryCiteError(error)) {
            ztoolkit.log(`[StreamableMCP] library_cite rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing library_cite: ${error.code}: ${error.message}`,
              { code: error.code },
            );
          }
          ztoolkit.log('[StreamableMCP] library_cite failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing library_cite: internal_error: Library cite failed',
            { code: 'internal_error' },
          );
        }
      }
      if (
        name === 'write_item' &&
        !!input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        Object.prototype.hasOwnProperty.call(input, 'attachmentOps')
      ) {
        try {
          const keys = Object.keys(input);
          if (keys.length !== 1 || keys[0] !== 'attachmentOps') {
            throw new AttachmentOpsError(
              'invalid_request',
              'attachmentOps must be the only write_item property; legacy parameters, action and other branches cannot be mixed',
            );
          }
          const parsed = parseAttachmentOpsEnvelope((input as any).attachmentOps);
          const result = await executeAttachmentOps(parsed);
          ztoolkit.log(
            `[StreamableMCP] write_item attachmentOps ${result.action} ${result.mode} verified`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isAttachmentOpsError(error)) {
            ztoolkit.log(
              `[StreamableMCP] write_item attachmentOps rejected: ${error.code}`,
            );
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing write_item: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] write_item attachmentOps failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing write_item: internal_error: Attachment operation failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'note_write' || name === 'note_write_batch') {
        // Strict, preview-gated note writes branch before generic locator
        // resolution and never reach the legacy write switch.
        try {
          const result = name === 'note_write'
            ? await this.noteWriteSession.handleNoteWrite(input)
            : await this.noteWriteSession.handleNoteWriteBatch(input);
          ztoolkit.log(
            `[StreamableMCP] ${name} ${result.action} ${result.mode} verified`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isNoteWriteError(error)) {
            ztoolkit.log(`[StreamableMCP] ${name} rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing ${name}: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log(`[StreamableMCP] ${name} failed: internal_error`);
          return this.createError(
            request.id ?? null,
            -32603,
            `Error executing ${name}: internal_error: Note write failed`,
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'annotate_pdf' || name === 'reader_open') {
        // Strict, preview-gated annotation update and reader open branch
        // before generic locator resolution; the legacy write switch is never
        // reached and locator injection never runs for these tools.
        try {
          const result = name === 'annotate_pdf'
            ? await handleAnnotatePdf(input)
            : await handleReaderOpen(input);
          ztoolkit.log(
            `[StreamableMCP] ${name} ${result.action} ${result.mode} verified`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isPdfAnnotationError(error)) {
            ztoolkit.log(`[StreamableMCP] ${name} rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing ${name}: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log(`[StreamableMCP] ${name} failed: internal_error`);
          return this.createError(
            request.id ?? null,
            -32603,
            `Error executing ${name}: internal_error: Annotation operation failed`,
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'write_tag') {
        // Strict validation and dispatch happen before generic locator
        // resolution, so malformed requests never touch Zotero.
        try {
          const parsed = parseTagWriteRequest(input);
          const result = await executeTagWrite(parsed);
          ztoolkit.log(`[StreamableMCP] write_tag ${result.action} verified`);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isTagWriteError(error)) {
            ztoolkit.log(`[StreamableMCP] write_tag rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing write_tag: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] write_tag failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing write_tag: internal_error: Tag write failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'write_library_tag') {
        // Strict validation and dispatch happen before generic locator
        // resolution, so malformed requests never touch Zotero.
        try {
          const parsed = parseLibraryTagWriteRequest(input);
          const result = await executeLibraryTagWrite(parsed);
          ztoolkit.log(
            `[StreamableMCP] write_library_tag ${result.action} ${result.mode} verified`,
          );
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isLibraryTagWriteError(error)) {
            ztoolkit.log(
              `[StreamableMCP] write_library_tag rejected: ${error.code}`,
            );
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing write_library_tag: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] write_library_tag failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing write_library_tag: internal_error: Library tag write failed',
            { code: 'internal_error' },
          );
        }
      }
      if (name === 'write_saved_search') {
        // Strict validation and dispatch for saved search writes happen before
        // generic locator resolution, so malformed requests never touch Zotero.
        try {
          const parsed = parseSavedSearchWriteRequest(input);
          const result = await executeSavedSearchWrite(parsed);
          ztoolkit.log(`[StreamableMCP] write_saved_search ${result.action} verified`);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (error) {
          if (isSavedSearchWriteError(error)) {
            ztoolkit.log(`[StreamableMCP] write_saved_search rejected: ${error.code}`);
            return this.createError(
              request.id ?? null,
              -32603,
              `Error executing write_saved_search: ${error.code}: ${error.message}`,
              { code: error.code, ...(error.details || {}) },
            );
          }
          ztoolkit.log('[StreamableMCP] write_saved_search failed: internal_error');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing write_saved_search: internal_error: Saved search write failed',
            { code: 'internal_error' },
          );
        }
      }
      if (bibliographyImportRequested) {
        const keys = Object.keys(input);
        if (keys.length !== 1 || keys[0] !== 'bibliographyImport') {
          const error = new BibliographyBatchError(
            'invalid_request',
            'bibliographyImport must be the only write_item property; legacy parameters, action and manualCreate cannot be mixed',
          );
          ztoolkit.log('[StreamableMCP] Protected bibliography import error: ' + error.code);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(bibliographyBatchEnvelopeFailureResult(error), null, 2) }],
          });
        }
        let parsed: ParsedBibliographyBatchRequest;
        try {
          parsed = parseBibliographyBatchEnvelope((input as any).bibliographyImport);
        } catch (error) {
          const code = isBibliographyBatchError(error) ? error.code : 'invalid_request';
          ztoolkit.log('[StreamableMCP] Protected bibliography import error: ' + code);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(bibliographyBatchEnvelopeFailureResult(error), null, 2) }],
          });
        }
        const result = await this.callProtectedBibliographyImport(parsed);
        return this.createResponse(request.id ?? null, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        });
      }
      if (manualCreateRequested) {
        // Strict protected envelope validation before any lookup. The legacy
        // write_item action/itemType/fields/etc. cannot be mixed.
        const keys = Object.keys(input);
        if (keys.length !== 1 || keys[0] !== 'manualCreate') {
          const error = new ManualCreateError(
            'invalid_request',
            'manualCreate must be the only write_item property; legacy parameters cannot be mixed',
          );
          ztoolkit.log('[StreamableMCP] Protected manual create error: ' + error.code);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(manualCreateEnvelopeFailureResult(error), null, 2) }],
          });
        }
        let parsed: ParsedManualCreateRequest;
        try {
          parsed = parseManualCreateEnvelope((input as any).manualCreate);
        } catch (error) {
          const code = isManualCreateError(error) ? error.code : 'invalid_request';
          ztoolkit.log('[StreamableMCP] Protected manual create error: ' + code);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(manualCreateEnvelopeFailureResult(error), null, 2) }],
          });
        }
        const result = await this.callProtectedManualCreate(parsed);
        return this.createResponse(request.id ?? null, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        });
      }
      if (
        name === 'write_metadata' &&
        input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        (input as any).metadataWrite === undefined &&
        (input as any).typeChangeWrite === undefined &&
        (input as any).relatedWrite === undefined
      ) {
        // Legacy direct writes accept only their documented parameter set;
        // misspelled or unknown top-level keys never fall through to a write.
        const legacyKeys = new Set([
          'itemKey',
          'itemID',
          'libraryID',
          'libraryRef',
          'fields',
          'creators',
        ]);
        const unknownKeys = Object.keys(input).filter((key) => !legacyKeys.has(key));
        if (unknownKeys.length > 0) {
          ztoolkit.log('[StreamableMCP] write_metadata rejected unsupported properties');
          return this.createError(
            request.id ?? null,
            -32603,
            'Error executing write_metadata: write_metadata has unsupported properties',
          );
        }
      }
      if (metadataWriteRequested) {
        // Envelope validation comes before locator resolution and any item
        // lookup. Failure is returned on the write_metadata result shape
        // (success:false) and never falls back to a legacy direct write.
        try {
          parseProtectedWriteEnvelope(input);
        } catch (error) {
          const code = isMetadataWriteError(error) ? error.code : 'invalid_request';
          ztoolkit.log(`[StreamableMCP] Protected metadata write error: ${code}`);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(envelopeFailureResult(error), null, 2) }]
          });
        }
      }
      if (typeChangeWriteRequested) {
        // Same pre-lookup validation for the protected type change envelope.
        // It never falls back to a legacy or metadata direct write.
        try {
          parseTypeChangeWriteEnvelope(input);
        } catch (error) {
          const code = isTypeChangeWriteError(error) ? error.code : 'invalid_request';
          ztoolkit.log('[StreamableMCP] Protected type change write error: ' + code);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(typeChangeEnvelopeFailureResult(error), null, 2) }]
          });
        }
      }
      if (relatedWriteRequested) {
        // Same pre-lookup validation for the protected Related write envelope.
        // It never falls back to a legacy, metadata or type-change write.
        try {
          parseRelatedWriteEnvelope(input);
        } catch (error) {
          const code = isRelatedWriteError(error) ? error.code : 'invalid_request';
          ztoolkit.log('[StreamableMCP] Protected related write error: ' + code);
          return this.createResponse(request.id ?? null, {
            content: [{ type: 'text', text: JSON.stringify(relatedEnvelopeFailureResult(error), null, 2) }]
          });
        }
      }
      if (name === 'get_item_details' && input && typeof input === 'object') {
        const hasMetadataPreview = input.metadataPreview !== undefined;
        const hasTypeChangePreview = input.typeChangePreview !== undefined;
        const hasRelatedPreview = input.relatedPreview !== undefined;
        if (input.issueRelatedApproval !== undefined) {
          if (typeof input.issueRelatedApproval !== 'boolean') {
            throw previewError('Invalid issueRelatedApproval');
          }
          if (!hasRelatedPreview) {
            throw previewError('issueRelatedApproval requires relatedPreview');
          }
        }
        if (
          (hasMetadataPreview && hasRelatedPreview) ||
          (hasTypeChangePreview && hasRelatedPreview)
        ) {
          if (relatedPreviewRequested) {
            throw previewError(hasMetadataPreview
              ? 'metadataPreview and relatedPreview cannot be used together'
              : 'typeChangePreview and relatedPreview cannot be used together');
          }
          throw new Error('relatedPreview cannot be combined with another preview');
        }
        if (input.issueTypeChangeApproval !== undefined) {
          if (typeof input.issueTypeChangeApproval !== 'boolean') {
            throw previewError('Invalid issueTypeChangeApproval');
          }
          if (!hasTypeChangePreview) {
            throw previewError('issueTypeChangeApproval requires typeChangePreview');
          }
        }
        if (hasMetadataPreview && hasTypeChangePreview) {
          if (typeChangePreviewRequested) {
            throw previewError('metadataPreview and typeChangePreview cannot be used together');
          }
          throw new Error('metadataPreview and typeChangePreview cannot be used together');
        }
        if (hasMetadataPreview) {
          // Structural preview errors must reject before any item lookup, even
          // when a numeric itemID locator is supplied.
          parseMetadataPreviewRequest(input.metadataPreview);
        }
        if (hasTypeChangePreview) {
          parseTypeChangePreviewRequest(input.typeChangePreview);
          resolveTypeChangePreviewTarget(
            parseTypeChangePreviewRequest(input.typeChangePreview),
            nativeTypeChangeSchema()
          );
        }
        if (hasRelatedPreview) {
          parseRelatedPreviewRequest(input.relatedPreview);
        }
      }
      const args = await resolveLocators(name, input);

      let result;
      
      switch (name) {
        case 'get_libraries':
          result = await this.callGetLibraries(args);
          break;

        case 'search_libraries':
          if (!args?.q) {
            throw new Error('q is required');
          }
          result = await this.callSearchLibraries(args);
          break;

        case 'search_library':
          result = await this.callSearchLibrary(args);
          break;

        case 'search_annotations':
          // q is optional when colors or tags filters are provided
          if (!args?.q && !args?.colors && !args?.tags) {
            throw new Error('Either q (query), colors, or tags filter is required');
          }
          result = await this.callSearchAnnotations(args);
          break;

        case 'get_item_details':
          if (!args?.itemKey) {
            if (typeChangePreviewRequested || relatedPreviewRequested) {
              throw previewError('itemKey is required');
            }
            throw new Error('itemKey is required');
          }
          result = await this.callGetItemDetails(args);
          break;

        case 'get_annotations':
          if (!args?.itemKey && !args?.annotationId && !args?.annotationIds) {
            throw new Error('Either itemKey, annotationId, or annotationIds is required');
          }
          result = await this.callGetAnnotations(args);
          break;

        case 'get_content':
          if (!args?.itemKey && !args?.attachmentKey) {
            throw new Error('Either itemKey or attachmentKey is required');
          }
          result = await this.callGetContent(args);
          break;

        case 'get_collections':
          result = await this.callGetCollections(args);
          break;

        case 'search_collections':
          result = await this.callSearchCollections(args);
          break;

        case 'get_collection_details':
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          result = await this.callGetCollectionDetails(args);
          break;

        case 'get_collection_items':
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          result = await this.callGetCollectionItems(args);
          break;

        case 'get_subcollections':
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          result = await this.callGetSubcollections(args);
          break;

        case 'create_collection': {
          if (!args?.name) {
            throw new Error('name is required');
          }
          result = await this.callCreateCollection(args);
          break;
        }

        case 'update_collection': {
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          result = await this.callUpdateCollection(args);
          break;
        }

        case 'delete_collection': {
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          result = await this.callDeleteCollection(args);
          break;
        }

        case 'add_items_to_collection': {
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          const addKeys = this.coerceStringArray(args?.itemKeys);
          if (!addKeys || addKeys.length === 0) {
            throw new Error(`itemKeys array is required, e.g. ["ABCD1234"]. Received: ${JSON.stringify(args?.itemKeys)}`);
          }
          result = await this.callAddItemsToCollection({ ...args, itemKeys: addKeys });
          break;
        }

        case 'remove_items_from_collection': {
          if (!args?.collectionKey) {
            throw new Error('collectionKey is required');
          }
          const removeKeys = this.coerceStringArray(args?.itemKeys);
          if (!removeKeys || removeKeys.length === 0) {
            throw new Error(`itemKeys array is required, e.g. ["ABCD1234"]. Received: ${JSON.stringify(args?.itemKeys)}`);
          }
          result = await this.callRemoveItemsFromCollection({ ...args, itemKeys: removeKeys });
          break;
        }

        case 'get_item_abstract':
          if (!args?.itemKey) {
            throw new Error('itemKey is required');
          }
          result = await this.callGetItemAbstract(args);
          break;

        // Write Tools
        case 'write_note': {
          if (!args?.action || !args?.content) {
            throw new Error('action and content are required');
          }
          result = await this.callWriteNote(args);
          break;
        }

        case 'write_metadata': {
          if (!args?.itemKey) {
            throw new Error('itemKey is required');
          }
          if (!args?.fields && !args?.creators && args?.metadataWrite === undefined && args?.typeChangeWrite === undefined && args?.relatedWrite === undefined) {
            throw new Error('At least one of fields or creators is required');
          }
          result = await this.callWriteMetadata(args);
          break;
        }

        case 'write_item': {
          if (!args?.action) {
            throw new Error('action is required');
          }
          result = await this.callWriteItem(args);
          break;
        }

        case 'get_tags':
          result = await getTags(args || {});
          break;

        case 'get_item_types':
          result = await getItemTypes(args || {});
          break;

        case 'get_saved_searches':
          result = await getSavedSearches(args || {});
          break;

        case 'preview_import':
          result = await runPreviewImport(input);
          break;

        case 'preview_bibliography_import':
          result = await runPreviewBibliographyImport(input);
          break;

        case 'preview_identifiers':
          result = await runPreviewIdentifiers(input);
          break;

        default:
          throw new Error(`Unknown tool: ${name}`);
      }

      // Wrap result in MCP content format with proper text type.
      // Keep large results compact: the HTTP layer writes the body in a
      // single synchronous call, so avoid inflating multi-MB payloads.
      const compactJson = JSON.stringify(result);
      return this.createResponse(request.id ?? null, {
        content: [
          {
            type: "text",
            text: compactJson.length > 100000 ? compactJson : JSON.stringify(result, null, 2)
          }
        ]
      });

    } catch (error) {
      if (error instanceof Error && error.message === WRITE_DISABLED_MESSAGE) {
        ztoolkit.log(`[StreamableMCP] Tool call error for ${name}: write operations disabled`);
        return this.createError(request.id ?? null, -32603,
          `Error executing ${name}: ${WRITE_DISABLED_MESSAGE}`);
      }
      if (typeChangePreviewRequested) {
        if (isTypeChangeWriteError(error)) {
          ztoolkit.log('[StreamableMCP] Type change preview error for ' + name + ': ' + error.code);
          return this.createError(request.id ?? null, -32603,
            'Error executing ' + name + ': ' + error.message);
        }
        if (isPreviewSafeError(error)) {
          ztoolkit.log(`[StreamableMCP] Type change preview error for ${name}: ${error.code}`);
          return this.createError(request.id ?? null, -32603,
            `Error executing ${name}: ${error.message}`);
        }
        ztoolkit.log(`[StreamableMCP] Type change preview error for ${name}: unexpected native failure`);
        return this.createError(request.id ?? null, -32603,
          `Error executing ${name}: Type change preview failed unexpectedly`);
      }
      if (metadataWriteRequested) {
        const code = isMetadataWriteError(error) ? error.code : 'invalid_request';
        ztoolkit.log(`[StreamableMCP] Protected metadata write error: ${code}`);
        return this.createError(request.id ?? null, -32603,
          `Error executing ${name}: Protected metadata write failed (${code})`);
      }
      if (typeChangeWriteRequested) {
        const code = isTypeChangeWriteError(error) ? error.code : 'invalid_request';
        ztoolkit.log('[StreamableMCP] Protected type change write error: ' + code);
        return this.createError(request.id ?? null, -32603,
          'Error executing ' + name + ': Protected type change write failed (' + code + ')');
      }
      if (relatedPreviewRequested) {
        if (isRelatedWriteError(error)) {
          ztoolkit.log('[StreamableMCP] Related preview error for ' + name + ': ' + error.code);
          return this.createError(request.id ?? null, -32603,
            'Error executing ' + name + ': ' + error.message);
        }
        if (isPreviewSafeError(error)) {
          ztoolkit.log('[StreamableMCP] Related preview error for ' + name + ': ' + error.code);
          return this.createError(request.id ?? null, -32603,
            'Error executing ' + name + ': ' + error.message);
        }
        ztoolkit.log('[StreamableMCP] Related preview error for ' + name + ': unexpected native failure');
        return this.createError(request.id ?? null, -32603,
          'Error executing ' + name + ': Related relation preview failed unexpectedly');
      }
      if (relatedWriteRequested) {
        const code = isRelatedWriteError(error) ? error.code : 'invalid_request';
        ztoolkit.log('[StreamableMCP] Protected related write error: ' + code);
        return this.createError(request.id ?? null, -32603,
          'Error executing ' + name + ': Protected related write failed (' + code + ')');
      }
      if (protectedPreviewRequested) {
        const code = isMetadataWriteError(error) ? error.code : 'invalid_request';
        ztoolkit.log(`[StreamableMCP] Protected metadata write preview error: ${code}`);
        return this.createError(request.id ?? null, -32603,
          `Error executing ${name}: Protected metadata write preview failed (${code})`);
      }
      if (name === 'preview_import') {
        if (isPreviewImportError(error)) {
          ztoolkit.log('[StreamableMCP] preview_import rejected: ' + error.code);
          return this.createError(request.id ?? null, -32603,
            'Error executing preview_import: ' + error.message);
        }
        ztoolkit.log('[StreamableMCP] preview_import failed: unexpected native failure');
        return this.createError(request.id ?? null, -32603,
          'Error executing preview_import: preview_import failed unexpectedly');
      }
      if (name === 'preview_bibliography_import') {
        if (isBibliographyPreviewError(error)) {
          ztoolkit.log('[StreamableMCP] preview_bibliography_import rejected: ' + error.code);
          return this.createError(request.id ?? null, -32603,
            'Error executing preview_bibliography_import: ' + error.message);
        }
        ztoolkit.log('[StreamableMCP] preview_bibliography_import failed: unexpected native failure');
        return this.createError(request.id ?? null, -32603,
          'Error executing preview_bibliography_import: preview_bibliography_import failed unexpectedly');
      }
      if (name === 'preview_identifiers') {
        if (isIdentifierPreviewError(error)) {
          ztoolkit.log('[StreamableMCP] preview_identifiers rejected: ' + error.code);
          return this.createError(request.id ?? null, -32603,
            'Error executing preview_identifiers: ' + error.message);
        }
        ztoolkit.log('[StreamableMCP] preview_identifiers failed: unexpected native failure');
        return this.createError(request.id ?? null, -32603,
          'Error executing preview_identifiers: preview_identifiers failed unexpectedly');
      }
      ztoolkit.log(`[StreamableMCP] Tool call error for ${name}: ${error}`);
      return this.createError(request.id ?? null, -32603, 
        `Error executing ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async callGetLibraries(args: any): Promise<any> {
    const queryParams = new URLSearchParams();
    for (const [key, value] of Object.entries(args || {})) {
      if (value !== undefined && value !== null) {
        queryParams.append(key, String(value));
      }
    }

    const response = await handleGetLibraries(queryParams);
    const result = response.body ? JSON.parse(response.body) : response;
    return describeLibraries(result, args);
  }

  private async callSearchLibraries(args: any): Promise<any> {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(args || {})) {
      if (value !== undefined && value !== null) {
        searchParams.append(key, String(value));
      }
    }
    const response = await handleSearchLibraries(searchParams);
    const result = response.body ? JSON.parse(response.body) : response;
    return describeLibraries(result, args);
  }

  private async callSearchLibrary(args: any): Promise<any> {
    // Apply mode-based defaults before creating search params
    const effectiveMode = args.mode || MCPSettingsService.get('content.mode');
    const modeConfig = this.getSearchModeConfiguration(effectiveMode);

    // Scoped content search owns its own scope and pagination; it is dispatched
    // before any legacy parameter is flattened into query strings, so structured
    // groups can never degrade into "[object Object]" or a whole-library search.
    if (isContentSearchProvided(args)) {
      const result = await handleContentSearch(args, {
        defaultLimit: modeConfig.limit,
      });
      if (result && typeof result === 'object') {
        result.metadata = {
          ...result.metadata,
          mode: effectiveMode,
          appliedModeConfig: modeConfig,
        };
      }
      return result;
    }

    if (isSavedSearchKeyProvided(args)) {
      const savedSearchKey = assertValidSavedSearchKey(args.savedSearchKey);
      const result = await executeSavedSearch(
        { ...args, savedSearchKey },
        { defaultLimit: modeConfig.limit },
      );
      if (result && typeof result === 'object') {
        result.metadata = {
          ...result.metadata,
          mode: effectiveMode,
          appliedModeConfig: modeConfig,
        };
      }
      return result;
    }

    if (isTrashScopeParameterProvided(args) && !isConditionParameterProvided(args)) {
      throw new Error('trashScope requires conditions');
    }

    if (isConditionParameterProvided(args)) {
      const result = await handleConditionalSearch(args, {
        defaultLimit: modeConfig.limit,
      });
      if (result && typeof result === 'object') {
        result.metadata = {
          ...result.metadata,
          mode: effectiveMode,
          appliedModeConfig: modeConfig,
        };
      }
      return result;
    }

    let targetPagination: { limit: number; offset: number } | null = null;
    if (args.targetMode !== undefined) {
      if (args.targetMode !== 'source' && args.targetMode !== 'target') {
        throw new Error('Invalid targetMode: expected "source" or "target"');
      }
      if (args.targetMode === 'target') {
        if (!args.fulltext && args.itemType !== 'attachment') {
          throw new Error('targetMode "target" requires fulltext or itemType="attachment"');
        }
        if (!args.fulltext && args.key !== undefined) {
          throw new Error('targetMode "target" cannot be combined with key or itemID');
        }
        targetPagination = parseTargetSearchPagination(args, modeConfig.limit);
      }
    }
    
    // Apply mode defaults if not explicitly provided
    const processedArgs = targetPagination
      ? {
          ...args,
          limit: targetPagination.limit,
          offset:
            args.offset === undefined ? undefined : targetPagination.offset,
        }
      : {
          ...args,
          limit: args.limit || modeConfig.limit,
        };
    
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(processedArgs)) {
      if (value !== undefined && value !== null) {
        if (key !== 'mode') { // Don't pass mode to API
          searchParams.append(key, String(value));
        }
      }
    }
    
    const SEARCH_TIMEOUT_MS = 25000; // 25 秒超时，低于 keepAlive 的 30 秒
    const searchPromise = handleSearch(searchParams);
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Search timed out after 25 seconds. Try narrowing your query or reducing the limit.")), SEARCH_TIMEOUT_MS);
    });
    const response = await Promise.race([searchPromise, timeoutPromise]);
    let result = response.body ? JSON.parse(response.body) : response;
    if (
      args.targetMode === 'target' &&
      (response.status >= 400 ||
        (result && typeof result === 'object' && typeof result.error === 'string' && !('results' in result)))
    ) {
      throw new Error(result?.error || 'Search failed');
    }
    
    // Add mode information to metadata
    if (result && typeof result === 'object') {
      result.metadata = {
        ...result.metadata,
        mode: effectiveMode,
        appliedModeConfig: modeConfig
      };
      
      // Remove any unwanted content array if it's empty
      if (Array.isArray(result.content) && result.content.length === 0) {
        delete result.content;
      }
    }
    
    return result;
  }

  private async callSearchAnnotations(args: any): Promise<any> {
    const extractor = new SmartAnnotationExtractor();
    const { q, ...options } = args;
    const result = await extractor.searchAnnotations(q, options);
    return result;
  }

  private async callGetItemDetails(args: any): Promise<any> {
    const { itemKey, itemID, mode, libraryID, metadataPreview, typeChangePreview, issueTypeChangeApproval, relatedPreview, issueRelatedApproval } = args;
    if (metadataPreview !== undefined && typeChangePreview !== undefined) {
      throw previewError('metadataPreview and typeChangePreview cannot be used together');
    }
    if (relatedPreview !== undefined && (metadataPreview !== undefined || typeChangePreview !== undefined)) {
      throw previewError('relatedPreview cannot be combined with metadataPreview or typeChangePreview');
    }
    if (issueTypeChangeApproval !== undefined && typeChangePreview === undefined) {
      throw previewError('issueTypeChangeApproval requires typeChangePreview');
    }
    if (issueTypeChangeApproval !== undefined && typeof issueTypeChangeApproval !== 'boolean') {
      throw previewError('Invalid issueTypeChangeApproval');
    }
    if (issueRelatedApproval !== undefined && relatedPreview === undefined) {
      throw previewError('issueRelatedApproval requires relatedPreview');
    }
    if (issueRelatedApproval !== undefined && typeof issueRelatedApproval !== 'boolean') {
      throw previewError('Invalid issueRelatedApproval');
    }

    // A requested preview is validated and resolved before the legacy read, so
    // an invalid request can never be reported as a successful item read and
    // the omitted case keeps exactly the legacy behaviour (M03a/M03b).
    let context: any = null;
    let previewKind: 'metadata' | 'typeChange' | 'related' | null = null;
    let writeApproval: any = null;
    let conversionApproval: any = null;
    let relatedApproval: any = null;
    if (metadataPreview !== undefined) {
      context = await buildMetadataPreviewContext({
        itemKey,
        itemID,
        libraryID,
        metadataPreview,
      });
      previewKind = 'metadata';
      if (context.request && context.request.issueWriteApproval === true) {
        writeApproval = this.metadataWrites.issueApproval({
          item: context.item,
          request: context.request,
          plan: context.preview,
        });
      }
    } else if (typeChangePreview !== undefined) {
      const parsedTypeChange = parseTypeChangePreviewRequest(typeChangePreview);
      context = await buildTypeChangePreviewContext({
        itemKey,
        itemID,
        libraryID,
        typeChangePreview,
      });
      previewKind = 'typeChange';
      if (issueTypeChangeApproval === true) {
        const approvalRequest: any = {};
        if (parsedTypeChange.targetItemType !== null) {
          approvalRequest.targetItemType = parsedTypeChange.targetItemType;
        }
        if (parsedTypeChange.targetItemTypeID !== null) {
          approvalRequest.targetItemTypeID = parsedTypeChange.targetItemTypeID;
        }
        conversionApproval = this.typeChanges.issueApproval({
          item: context.item,
          request: approvalRequest,
          plan: context.preview,
        });
      }
    }
    if (relatedPreview !== undefined) {
      context = await buildRelatedPreviewContext({
        itemKey,
        itemID,
        libraryID,
        relatedPreview,
        isUntrusted: (item: any) => this.relatedWrites.isCacheUntrusted(item),
      });
      previewKind = 'related';
      if (issueRelatedApproval === true) {
        relatedApproval = this.relatedWrites.issueApproval({
          sourceItem: context.sourceItem,
          relatedItem: context.relatedItem,
          request: context.request,
          plan: context.plan,
        });
      }
    }
    const preview = context === null ? null : context.preview;

    // Import the specific handler for item details
    const { handleGetItem } = await import('./apiHandlers');
    
    // Get effective mode
    const effectiveMode = mode || MCPSettingsService.get('content.mode');
    
    // Create query params with mode-based field selection
    const queryParams = new URLSearchParams();
    if (libraryID !== undefined && libraryID !== null) {
      queryParams.append('libraryID', String(libraryID));
    }
    if (effectiveMode !== 'complete') {
      // Apply field filtering based on mode (this could be enhanced in apiHandlers)
      const modeConfig = this.getItemDetailsModeConfiguration(effectiveMode);
      if (modeConfig.fields) {
        queryParams.append('fields', modeConfig.fields.join(','));
      }
    }
    
    // Call the dedicated item details handler. A preview formats details from
    // the same validated object and snapshot reads, so no second lookup or
    // divergent read can occur.
    const response = await handleGetItem(
      { 1: itemKey },
      queryParams,
      context === null
        ? undefined
        : previewKind === 'related'
          ? context.sourceItem
          : createStableDetailItem(context.item, context.snapshot),
      previewKind === 'typeChange'
        ? { redactNativeErrors: true }
        : previewKind === 'related'
          ? {
              redactNativeErrors: true,
              redactedMessage: 'Unable to read item details for the related preview',
            }
        : previewKind === 'metadata' &&
            context?.request?.issueWriteApproval === true
          ? {
              redactNativeErrors: true,
              redactedMessage: 'Unable to read item details for the metadata preview',
            }
          : undefined,
    );
    let result = response.body ? JSON.parse(response.body) : response;

    if (
      preview !== null &&
      (response.status !== 200 ||
        !result ||
        typeof result !== 'object' ||
        result.error !== undefined)
    ) {
      throw new Error(
        previewKind === 'typeChange'
          ? 'Unable to read item details for the type change preview'
          : previewKind === 'related'
            ? 'Unable to read item details for the related preview'
            : 'Unable to read item details for the metadata preview'
      );
    }
    
    // Add mode information to metadata
    if (result && typeof result === 'object') {
      result.metadata = {
        ...result.metadata,
        mode: effectiveMode,
        appliedModeConfig: this.getItemDetailsModeConfiguration(effectiveMode)
      };
      if (preview !== null) {
        if (previewKind === 'typeChange') {
          result.typeChangePreview = preview;
          if (conversionApproval !== null) {
            result.typeChangeWriteApproval = conversionApproval;
          }
        } else if (previewKind === 'related') {
          result.relatedPreview = preview;
          if (relatedApproval !== null) {
            result.relatedWriteApproval = relatedApproval;
          }
        } else {
          result.metadataPreview = preview;
          if (writeApproval !== null) {
            result.metadataWriteApproval = writeApproval;
          }
        }
      }
    } else if (preview !== null) {
      throw new Error(
        previewKind === 'typeChange'
          ? 'Unable to attach the type change preview to the item response'
          : previewKind === 'related'
            ? 'Unable to attach the related preview to the item response'
            : 'Unable to attach the metadata preview to the item response'
      );
    }
    
    return result;
  }

  private async callGetAnnotations(args: any): Promise<any> {
    const extractor = new SmartAnnotationExtractor();
    const result = await extractor.getAnnotations(args);
    return result;
  }

  private async callGetContent(args: any): Promise<any> {
    const {
      itemKey,
      attachmentKey,
      include,
      format,
      mode,
      contentControl,
      libraryID,
      offset,
      maxLength,
      maxTokens,
      includeCoverage,
      attachmentSource,
    } = args;

    if (includeCoverage !== undefined && typeof includeCoverage !== 'boolean') {
      throw new Error('includeCoverage must be a boolean');
    }
    const attachmentSourceMode = resolveAttachmentSourceMode(attachmentSource);
    if (attachmentSourceMode === 'invalid') {
      throw new Error('attachmentSource must be "cache" or "original"');
    }
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0)) {
      throw new Error('offset must be a non-negative integer');
    }
    if (maxLength !== undefined && (typeof maxLength !== 'number' || !Number.isInteger(maxLength) || maxLength <= 0)) {
      throw new Error('maxLength must be a positive integer');
    }
    if (maxTokens !== undefined && (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0)) {
      throw new Error('maxTokens must be a positive number');
    }

    const extractor = new UnifiedContentExtractor();
    const pagination = { offset, maxLength, maxTokens };
    const coverageOptions = {
      includeCoverage: includeCoverage === true,
      attachmentSource: attachmentSourceMode,
    };

    try {
      let result;

      if (itemKey) {
        result = await extractor.getItemContent(
          itemKey,
          include || {},
          mode,
          contentControl,
          libraryID,
          pagination,
          coverageOptions,
        );
      } else if (attachmentKey) {
        result = await extractor.getAttachmentContent(
          attachmentKey,
          mode,
          contentControl,
          libraryID,
          pagination,
          coverageOptions,
        );
      } else {
        throw new Error('Either itemKey or attachmentKey must be provided');
      }

      if (format === 'text' && itemKey) {
        return extractor.convertToText(result);
      } else if (format === 'text' && attachmentKey) {
        return result?.content || '';
      }

      return result;
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Error in callGetContent: ${error}`, 'error');
      throw error;
    }
  }

  private async callGetCollections(args: any): Promise<any> {
    // Apply mode-based defaults before creating search params
    const effectiveMode = args.mode || MCPSettingsService.get('content.mode');
    const modeConfig = this.getCollectionModeConfiguration(effectiveMode);
    
    // Apply mode defaults if not explicitly provided
    const processedArgs = {
      ...args,
      limit: args.limit || modeConfig.limit
    };
    
    const collectionParams = new URLSearchParams();
    for (const [key, value] of Object.entries(processedArgs)) {
      if (value !== undefined && value !== null) {
        if (key !== 'mode') { // Don't pass mode to API
          collectionParams.append(key, String(value));
        }
      }
    }
    
    const response = await handleGetCollections(collectionParams);
    let result = response.body ? JSON.parse(response.body) : response;
    
    // Add mode information to metadata
    if (result && typeof result === 'object') {
      result.metadata = {
        ...result.metadata,
        mode: effectiveMode,
        appliedModeConfig: modeConfig
      };
    }
    
    return result;
  }

  private async callSearchCollections(args: any): Promise<any> {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(args || {})) {
      if (value !== undefined && value !== null) {
        searchParams.append(key, String(value));
      }
    }
    const response = await handleSearchCollections(searchParams);
    const result = response.body ? JSON.parse(response.body) : response;
    return result;
  }

  private async callGetCollectionDetails(args: any): Promise<any> {
    const { collectionKey, ...otherArgs } = args;
    const detailParams = new URLSearchParams();
    for (const [key, value] of Object.entries(otherArgs)) {
      if (value !== undefined && value !== null) {
        detailParams.append(key, String(value));
      }
    }
    const response = await handleGetCollectionDetails({ 1: collectionKey }, detailParams);
    const result = response.body ? JSON.parse(response.body) : response;
    return result;
  }

  private async callGetCollectionItems(args: any): Promise<any> {
    const { collectionKey, ...otherArgs } = args;
    const itemParams = new URLSearchParams();
    for (const [key, value] of Object.entries(otherArgs)) {
      if (value !== undefined && value !== null) {
        itemParams.append(key, String(value));
      }
    }
    const response = await handleGetCollectionItems({ 1: collectionKey }, itemParams);
    const result = response.body ? JSON.parse(response.body) : response;
    return result;
  }

  private async callGetSubcollections(args: any): Promise<any> {
    const { collectionKey, ...otherArgs } = args;
    const subcollectionParams = new URLSearchParams();
    for (const [key, value] of Object.entries(otherArgs)) {
      if (value !== undefined && value !== null) {
        subcollectionParams.append(key, String(value));
      }
    }
    const response = await handleGetSubcollections({ 1: collectionKey }, subcollectionParams);
    const result = response.body ? JSON.parse(response.body) : response;
    return result;
  }

  private async callCreateCollection(args: any): Promise<any> {
    const response = await handleCreateCollection({
      libraryID: args.libraryID,
      name: args.name,
      parentCollection: args.parentCollection,
    });
    return response.body ? JSON.parse(response.body) : response;
  }

  private async callUpdateCollection(args: any): Promise<any> {
    const { collectionKey, ...body } = args;
    const response = await handleUpdateCollection({ 1: collectionKey }, body);
    return this.readCollectionWriteResponse('update_collection', response);
  }

  private async callDeleteCollection(args: any): Promise<any> {
    const { collectionKey, ...body } = args;
    const response = await handleDeleteCollection({ 1: collectionKey }, body);
    return this.readCollectionWriteResponse('delete_collection', response);
  }

  /**
   * A refused collection write must not reach the client as a successful
   * result, so a non-2xx handler response becomes a tool error (F08).
   */
  private readCollectionWriteResponse(tool: string, response: any): any {
    if (!response.body) {
      return response;
    }
    const payload = JSON.parse(response.body);
    if (response.status >= 400) {
      throw new Error(
        payload?.error || `${tool} failed with status ${response.status}`,
      );
    }
    return payload;
  }

  /**
   * Accept arrays that some MCP clients serialize as strings, e.g.
   * '["KEY1","KEY2"]' or 'KEY1,KEY2' (#71).
   */
  private coerceStringArray(value: unknown): string[] | undefined {
    if (Array.isArray(value)) {
      return value.map(String);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return parsed.map(String);
        } catch {
          // fall through to comma-split
        }
      }
      if (trimmed.length > 0) {
        return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }
    return undefined;
  }

  private async callAddItemsToCollection(args: any): Promise<any> {
    const { collectionKey, itemKeys, libraryID } = args;
    const response = await handleAddItemsToCollection({ 1: collectionKey }, { itemKeys, libraryID });
    return response.body ? JSON.parse(response.body) : response;
  }

  private async callRemoveItemsFromCollection(args: any): Promise<any> {
    const { collectionKey, itemKeys, libraryID } = args;
    const response = await handleRemoveItemsFromCollection({ 1: collectionKey }, { itemKeys, libraryID });
    return response.body ? JSON.parse(response.body) : response;
  }

  private async callGetItemAbstract(args: any): Promise<any> {
    const { itemKey, ...otherArgs } = args;
    const abstractParams = new URLSearchParams();
    for (const [key, value] of Object.entries(otherArgs)) {
      if (value !== undefined && value !== null) {
        abstractParams.append(key, String(value));
      }
    }
    const response = await handleGetItemAbstract({ 1: itemKey }, abstractParams);
    const contentType = response.headers?.['Content-Type'] || '';
    if (contentType.startsWith('text/plain')) {
      // format=text returns a plain-text body that must not be JSON.parsed
      return response.body;
    }
    const result = response.body ? JSON.parse(response.body) : response;
    return result;
  }

  /**
   * Convert Markdown content to HTML suitable for Zotero notes.
   * Auto-detects if content is already HTML and skips conversion.
   */
  private markdownToNoteHtml(markdown: string): string {
    if (!markdown || typeof markdown !== 'string') return '';

    // Detect if content is already HTML
    const trimmed = markdown.trim();
    if (trimmed.startsWith('<') && /<\/.+>/.test(trimmed)) {
      return markdown;
    }

    let html = markdown;

    // Escape HTML entities
    html = html.replace(/&/g, '&amp;')
               .replace(/</g, '&lt;')
               .replace(/>/g, '&gt;');

    // Headings (process longest first)
    html = html.replace(/^######\s+(.+)$/gm, '<h6>$1</h6>');
    html = html.replace(/^#####\s+(.+)$/gm, '<h5>$1</h5>');
    html = html.replace(/^####\s+(.+)$/gm, '<h4>$1</h4>');
    html = html.replace(/^###\s+(.+)$/gm, '<h3>$1</h3>');
    html = html.replace(/^##\s+(.+)$/gm, '<h2>$1</h2>');
    html = html.replace(/^#\s+(.+)$/gm, '<h1>$1</h1>');

    // Bold + italic, bold, italic
    html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

    // Inline code
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

    // Links
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

    // Horizontal rules
    html = html.replace(/^---+$/gm, '<hr/>');

    // Unordered lists (block)
    html = html.replace(/(?:^[-*+]\s+.+$\n?)+/gm, (match) => {
      const items = match.trim().split('\n').map((line: string) => {
        const content = line.replace(/^[-*+]\s+/, '');
        return `<li>${content}</li>`;
      }).join('');
      return `<ul>${items}</ul>\n`;
    });

    // Ordered lists (block)
    html = html.replace(/(?:^\d+\.\s+.+$\n?)+/gm, (match) => {
      const items = match.trim().split('\n').map((line: string) => {
        const content = line.replace(/^\d+\.\s+/, '');
        return `<li>${content}</li>`;
      }).join('');
      return `<ol>${items}</ol>\n`;
    });

    // Paragraphs: split by double newline, wrap plain text blocks in <p>
    const blocks = html.split(/\n\n+/);
    html = blocks.map((block: string) => {
      block = block.trim();
      if (!block) return '';
      if (/^<(h[1-6]|ul|ol|li|blockquote|hr|div|p|pre|table)/i.test(block)) {
        return block;
      }
      block = block.replace(/\n/g, '<br/>');
      return `<p>${block}</p>`;
    }).filter(Boolean).join('\n');

    return html;
  }

  /**
   * Handle write_note tool calls: create, update, append notes
   */
  private async callWriteNote(args: any): Promise<any> {
    const { action, parentKey, noteKey, content, tags, libraryID = Zotero.Libraries.userLibraryID } = args;

    try {
      const htmlContent = this.markdownToNoteHtml(content);

      switch (action) {
        case 'create': {
          const note = new Zotero.Item('note');
          note.libraryID = libraryID;

          if (parentKey) {
            const parentItem = await Zotero.Items.getByLibraryAndKeyAsync(
              libraryID, parentKey
            );
            if (!parentItem) {
              throw new Error(`Parent item not found in library ${libraryID}: ${parentKey}`);
            }
            if (parentItem.isNote()) {
              throw new Error('Cannot attach a note to another note');
            }
            if (parentItem.isAttachment()) {
              throw new Error('Cannot attach a note to an attachment');
            }
            note.parentKey = parentKey;
          }

          note.setNote(htmlContent);

          if (tags && Array.isArray(tags)) {
            for (const tag of tags) {
              note.addTag(tag, 0);
            }
          }

          await note.saveTx();

          ztoolkit.log(`[StreamableMCP] Created note ${note.key}${parentKey ? ' attached to ' + parentKey : ' (standalone)'}`);

          return {
            action: 'create',
            success: true,
            data: {
              noteKey: note.key,
              parentKey: parentKey || null,
              type: parentKey ? 'child' : 'standalone',
              contentPreview: content.substring(0, 200),
              contentLength: content.length,
              tags: tags || [],
              dateCreated: note.dateAdded
            },
            metadata: {
              extractedAt: new Date().toISOString(),
              message: `Note created successfully (key: ${note.key})`
            }
          };
        }

        case 'update': {
          if (!noteKey) {
            throw new Error('noteKey is required for update action');
          }

          const existingNote = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID, noteKey
          );
          if (!existingNote) {
            throw new Error(`Note not found in library ${libraryID}: ${noteKey}`);
          }
          if (!existingNote.isNote()) {
            throw new Error(`Item ${noteKey} is not a note`);
          }

          existingNote.setNote(htmlContent);

          if (tags && Array.isArray(tags)) {
            for (const tag of tags) {
              existingNote.addTag(tag, 0);
            }
          }

          await existingNote.saveTx();

          ztoolkit.log(`[StreamableMCP] Updated note ${noteKey}`);

          return {
            action: 'update',
            success: true,
            data: {
              noteKey,
              contentPreview: content.substring(0, 200),
              contentLength: content.length,
              tags: existingNote.getTags().map((t: any) => t.tag),
              dateModified: existingNote.dateModified
            },
            metadata: {
              extractedAt: new Date().toISOString(),
              message: `Note ${noteKey} updated successfully`
            }
          };
        }

        case 'append': {
          if (!noteKey) {
            throw new Error('noteKey is required for append action');
          }

          const existingNote = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID, noteKey
          );
          if (!existingNote) {
            throw new Error(`Note not found in library ${libraryID}: ${noteKey}`);
          }
          if (!existingNote.isNote()) {
            throw new Error(`Item ${noteKey} is not a note`);
          }

          const currentHtml = existingNote.getNote() || '';
          const appendedHtml = currentHtml + htmlContent;
          existingNote.setNote(appendedHtml);

          if (tags && Array.isArray(tags)) {
            for (const tag of tags) {
              existingNote.addTag(tag, 0);
            }
          }

          await existingNote.saveTx();

          ztoolkit.log(`[StreamableMCP] Appended to note ${noteKey}`);

          return {
            action: 'append',
            success: true,
            data: {
              noteKey,
              appendedContentPreview: content.substring(0, 200),
              appendedContentLength: content.length,
              totalContentLength: appendedHtml.length,
              tags: existingNote.getTags().map((t: any) => t.tag),
              dateModified: existingNote.dateModified
            },
            metadata: {
              extractedAt: new Date().toISOString(),
              message: `Content appended to note ${noteKey} successfully`
            }
          };
        }

        default:
          throw new Error(`Unknown action: ${action}. Use create, update, or append.`);
      }
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Write note error: ${error}`, 'error');
      return {
        success: false,
        error: String(error)
      };
    }
  }

  private async callProtectedMetadataWrite(args: any): Promise<any> {
    let parsed;
    try {
      parsed = parseProtectedWriteEnvelope(args);
    } catch (error) {
      const code = isMetadataWriteError(error) ? error.code : 'invalid_request';
      ztoolkit.log(`[StreamableMCP] Protected metadata write error: ${code}`);
      return envelopeFailureResult(error);
    }
    const resultAction =
      parsed.action === 'execute'
        ? 'metadata_write_execute'
        : parsed.action === 'undoPreview'
          ? 'metadata_undo_preview'
          : 'metadata_undo_execute';
    const libraryID =
      args.libraryID !== undefined
        ? args.libraryID
        : (Zotero as any)?.Libraries?.userLibraryID;
    const locator = {
      itemKey: args.itemKey,
      itemID: args.itemID,
      libraryID,
    };
    try {
      if (parsed.action === 'execute') {
        return await this.metadataWrites.execute({
          ...locator,
          approvalToken: parsed.approvalToken as string,
        });
      }
      if (parsed.action === 'undoPreview') {
        return await this.metadataWrites.undoPreview({
          ...locator,
          operationId: parsed.operationId as string,
        });
      }
      return await this.metadataWrites.undoExecute({
        ...locator,
        undoToken: parsed.undoToken as string,
      });
    } catch (error) {
      if (isMetadataWriteError(error)) {
        ztoolkit.log(`[StreamableMCP] Protected metadata write error: ${error.code}`);
        return {
          success: false,
          action: resultAction,
          status: error.code === 'token_generation_unavailable' ? 'failed' : 'rejected',
          executed: false,
          error: { code: error.code, message: error.message },
        };
      }
      ztoolkit.log('[StreamableMCP] Protected metadata write error: unexpected');
      return {
        success: false,
        action: resultAction,
        status: 'failed',
        executed: false,
        error: { code: 'internal_error', message: 'Protected metadata write failed unexpectedly' },
      };
    }
  }

  private async callProtectedTypeChangeWrite(args: any): Promise<any> {
    let parsed;
    try {
      parsed = parseTypeChangeWriteEnvelope(args);
    } catch (error) {
      const code = isTypeChangeWriteError(error) ? error.code : 'invalid_request';
      ztoolkit.log('[StreamableMCP] Protected type change write error: ' + code);
      return typeChangeEnvelopeFailureResult(error);
    }
    const resultAction =
      parsed.action === 'execute'
        ? 'type_change_execute'
        : parsed.action === 'undoPreview'
          ? 'type_change_undo_preview'
          : 'type_change_undo_execute';
    const libraryID =
      args.libraryID !== undefined
        ? args.libraryID
        : (Zotero as any)?.Libraries?.userLibraryID;
    const locator = {
      itemKey: args.itemKey,
      itemID: args.itemID,
      libraryID,
    };
    try {
      if (parsed.action === 'execute') {
        return await this.typeChanges.execute({
          ...locator,
          approvalToken: parsed.approvalToken as string,
        });
      }
      if (parsed.action === 'undoPreview') {
        return await this.typeChanges.undoPreview({
          ...locator,
          operationId: parsed.operationId as string,
        });
      }
      return await this.typeChanges.undoExecute({
        ...locator,
        undoToken: parsed.undoToken as string,
      });
    } catch (error) {
      if (isTypeChangeWriteError(error)) {
        ztoolkit.log('[StreamableMCP] Protected type change write error: ' + error.code);
        return {
          success: false,
          action: resultAction,
          status: error.code === 'token_generation_unavailable' ? 'failed' : 'rejected',
          executed: false,
          error: { code: error.code, message: error.message },
        };
      }
      ztoolkit.log('[StreamableMCP] Protected type change write error: unexpected');
      return {
        success: false,
        action: resultAction,
        status: 'failed',
        executed: false,
        error: { code: 'internal_error', message: 'Protected type change write failed unexpectedly' },
      };
    }
  }

  private async callProtectedBibliographyImport(
    parsed: ParsedBibliographyBatchRequest,
  ): Promise<any> {
    const resultAction =
      parsed.action === 'prepare'
        ? 'bibliography_import_prepare'
        : parsed.action === 'execute'
          ? 'bibliography_import_execute'
          : parsed.action === 'status'
            ? 'bibliography_import_status'
            : parsed.action === 'abort'
              ? 'bibliography_import_abort'
              : parsed.action === 'retryPrepare'
                ? 'bibliography_import_retry_prepare'
                : parsed.action === 'undoPreview'
                  ? 'bibliography_import_undo_preview'
                  : 'bibliography_import_undo_execute';
    try {
      if (parsed.action === 'prepare') {
        return await this.bibliographyBatches.prepare(
          parsed.input as any,
          parsed.selection as number[],
        );
      }
      if (parsed.action === 'execute') {
        return await this.bibliographyBatches.execute({
          approvalToken: parsed.approvalToken as string,
        });
      }
      if (parsed.action === 'status') {
        return this.bibliographyBatches.status({
          requestId: parsed.requestId as string,
        });
      }
      if (parsed.action === 'abort') {
        return this.bibliographyBatches.abort({
          requestId: parsed.requestId as string,
        });
      }
      if (parsed.action === 'retryPrepare') {
        return await this.bibliographyBatches.retryPrepare({
          requestId: parsed.requestId as string,
        });
      }
      if (parsed.action === 'undoPreview') {
        return await this.bibliographyBatches.undoPreview({
          operationId: parsed.operationId as string,
        });
      }
      return await this.bibliographyBatches.undoExecute({
        undoToken: parsed.undoToken as string,
      });
    } catch (error) {
      const code = isBibliographyBatchError(error) ? error.code : 'internal_error';
      ztoolkit.log('[StreamableMCP] Protected bibliography import error: ' + code);
      return {
        success: false,
        version: 1,
        mode: 'protected_bibliography_import',
        action: resultAction,
        status: code === 'token_generation_unavailable' ? 'failed' : 'rejected',
        executed: false,
        created: false,
        approvalIssued: false,
        error: {
          code,
          message: isBibliographyBatchError(error)
            ? error.message
            : 'Protected bibliography import failed unexpectedly',
        },
      };
    }
  }

  private async callProtectedManualCreate(parsed: ParsedManualCreateRequest): Promise<any> {
    const resultAction =
      parsed.action === 'prepare'
        ? 'manual_create_prepare'
        : parsed.action === 'execute'
          ? 'manual_create_execute'
          : parsed.action === 'undoPreview'
            ? 'manual_create_undo_preview'
            : 'manual_create_undo_execute';
    try {
      if (parsed.action === 'prepare') {
        return await this.manualCreates.prepare(parsed.record as any);
      }
      if (parsed.action === 'execute') {
        return await this.manualCreates.execute({
          approvalToken: parsed.approvalToken as string,
        });
      }
      if (parsed.action === 'undoPreview') {
        return await this.manualCreates.undoPreview({
          operationId: parsed.operationId as string,
        });
      }
      return await this.manualCreates.undoExecute({
        undoToken: parsed.undoToken as string,
      });
    } catch (error) {
      const code = isManualCreateError(error) ? error.code : 'internal_error';
      ztoolkit.log('[StreamableMCP] Protected manual create error: ' + code);
      return {
        success: false,
        version: 1,
        mode: 'protected_manual_create',
        action: resultAction,
        status: code === 'token_generation_unavailable' ? 'failed' : 'rejected',
        executed: false,
        created: false,
        error: {
          code,
          message: isManualCreateError(error)
            ? error.message
            : 'Protected manual create failed unexpectedly',
        },
      };
    }
  }

  private async callProtectedRelatedWrite(args: any): Promise<any> {
    let parsed;
    try {
      parsed = parseRelatedWriteEnvelope(args);
    } catch (error) {
      const code = isRelatedWriteError(error) ? error.code : 'invalid_request';
      ztoolkit.log('[StreamableMCP] Protected related write error: ' + code);
      return relatedEnvelopeFailureResult(error);
    }
    const resultAction =
      parsed.action === 'execute'
        ? 'related_execute'
        : parsed.action === 'undoPreview'
          ? 'related_undo_preview'
          : 'related_undo_execute';
    const libraryID =
      args.libraryID !== undefined
        ? args.libraryID
        : (Zotero as any)?.Libraries?.userLibraryID;
    const locator = {
      itemKey: args.itemKey,
      itemID: args.itemID,
      libraryID,
    };
    try {
      if (parsed.action === 'execute') {
        return await this.relatedWrites.execute({
          ...locator,
          approvalToken: parsed.approvalToken as string,
        });
      }
      if (parsed.action === 'undoPreview') {
        return await this.relatedWrites.undoPreview({
          ...locator,
          operationId: parsed.operationId as string,
        });
      }
      return await this.relatedWrites.undoExecute({
        ...locator,
        undoToken: parsed.undoToken as string,
      });
    } catch (error) {
      if (isRelatedWriteError(error)) {
        ztoolkit.log('[StreamableMCP] Protected related write error: ' + error.code);
        return {
          success: false,
          action: resultAction,
          status: error.code === 'token_generation_unavailable' ? 'failed' : 'rejected',
          executed: false,
          error: { code: error.code, message: error.message },
        };
      }
      ztoolkit.log('[StreamableMCP] Protected related write error: unexpected');
      return {
        success: false,
        action: resultAction,
        status: 'failed',
        executed: false,
        error: { code: 'internal_error', message: 'Protected related write failed unexpectedly' },
      };
    }
  }

  /**
   * Handle write_metadata tool calls: update fields and creators on items
   */
  private async callWriteMetadata(args: any): Promise<any> {
    if (args && args.metadataWrite !== undefined && args?.typeChangeWrite !== undefined) {
      return typeChangeEnvelopeFailureResult(new TypeChangeWriteError('invalid_request', 'typeChangeWrite cannot be combined with metadataWrite'));
    }
    if (
      args &&
      args.relatedWrite !== undefined &&
      (args.metadataWrite !== undefined || args.typeChangeWrite !== undefined)
    ) {
      return relatedEnvelopeFailureResult(
        new RelatedWriteError('invalid_request', 'relatedWrite cannot be combined with another protected write'),
      );
    }
    if (args && args.typeChangeWrite !== undefined) {
      return this.callProtectedTypeChangeWrite(args);
    }
    if (args && args.relatedWrite !== undefined) {
      return this.callProtectedRelatedWrite(args);
    }
    if (args && args.metadataWrite !== undefined) {
      return this.callProtectedMetadataWrite(args);
    }
    const { itemKey, fields, creators, libraryID = Zotero.Libraries.userLibraryID } = args;

    try {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(
        libraryID, itemKey
      );
      if (!item) {
        throw new Error(`Item not found in library ${libraryID}: ${itemKey}`);
      }
      if (!item.isRegularItem()) {
        throw new Error(`Item ${itemKey} is not a regular item (it is a ${item.itemType}). Use write_note for notes.`);
      }

      const updatedFields: Record<string, { before: string; after: string }> = {};
      let creatorsUpdated = false;
      let beforeCreators: any[] = [];
      let afterCreators: any[] = [];

      // Update fields
      if (fields && typeof fields === 'object') {
        for (const [fieldName, value] of Object.entries(fields)) {
          try {
            const before = String(item.getField(fieldName) || '');
            item.setField(fieldName, String(value));
            updatedFields[fieldName] = { before, after: String(value) };
          } catch (fieldError) {
            throw new Error(`Failed to set field "${fieldName}": ${fieldError}`);
          }
        }
      }

      // Update creators
      if (creators && Array.isArray(creators)) {
        beforeCreators = item.getCreators().map((c: any) => ({
          creatorType: Zotero.CreatorTypes.getName(c.creatorTypeID),
          firstName: c.firstName,
          lastName: c.lastName
        }));

        item.setCreators(creators.map((c: any) => {
          const creatorData: any = {
            creatorType: c.creatorType || 'author'
          };
          if (c.name) {
            // Organization / single-field name
            creatorData.name = c.name;
          } else {
            creatorData.firstName = c.firstName || '';
            creatorData.lastName = c.lastName || '';
          }
          return creatorData;
        }));

        creatorsUpdated = true;
        afterCreators = creators;
      }

      await item.saveTx();

      ztoolkit.log(`[StreamableMCP] Updated metadata on ${itemKey}: fields=[${Object.keys(updatedFields).join(', ')}], creators=${creatorsUpdated}`);

      return {
        success: true,
        data: {
          itemKey,
          updatedFields,
          creatorsUpdated,
          ...(creatorsUpdated ? { beforeCreators, afterCreators } : {})
        },
        metadata: {
          extractedAt: new Date().toISOString(),
          message: `Metadata updated on item ${itemKey}`
        }
      };
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Write metadata error: ${error}`, 'error');
      return {
        success: false,
        error: String(error)
      };
    }
  }

  /**
   * Handle write_item tool calls: create items, reparent attachments, and import files
   */
  private async callWriteItem(args: any): Promise<any> {
    const { action, itemType, fields, creators, tags, attachmentKeys, parentKey, filePath, parentItemKey, title, libraryID = Zotero.Libraries.userLibraryID } = args;

    try {
      switch (action) {
        case 'create': {
          if (!itemType) {
            throw new Error('itemType is required for create action (e.g., journalArticle, book, conferencePaper)');
          }

          // Create new item
          const item = new Zotero.Item(itemType);
          item.libraryID = libraryID;

          // Set fields
          if (fields && typeof fields === 'object') {
            for (const [fieldName, value] of Object.entries(fields)) {
              try {
                item.setField(fieldName, String(value));
              } catch (fieldError) {
                throw new Error(`Failed to set field "${fieldName}": ${fieldError}`);
              }
            }
          }

          // Set creators
          if (creators && Array.isArray(creators)) {
            item.setCreators(creators.map((c: any) => {
              const creatorData: any = { creatorType: c.creatorType || 'author' };
              if (c.name) {
                creatorData.name = c.name;
              } else {
                creatorData.firstName = c.firstName || '';
                creatorData.lastName = c.lastName || '';
              }
              return creatorData;
            }));
          }

          // Add tags
          if (tags && Array.isArray(tags)) {
            for (const tag of tags) {
              item.addTag(tag, 0);
            }
          }

          await item.saveTx();

          ztoolkit.log(`[StreamableMCP] Created item ${item.key} (type: ${itemType})`);

          // Re-parent attachments if provided
          const reparentedAttachments: string[] = [];
          if (attachmentKeys && Array.isArray(attachmentKeys)) {
            for (const attKey of attachmentKeys) {
              const attachment = await Zotero.Items.getByLibraryAndKeyAsync(
                libraryID, attKey
              );
              if (!attachment) {
                ztoolkit.log(`[StreamableMCP] Attachment not found in library ${libraryID}: ${attKey}`, 'warn');
                continue;
              }
              if (!attachment.isAttachment()) {
                ztoolkit.log(`[StreamableMCP] Item ${attKey} is not an attachment (type: ${attachment.itemType}), skipping`, 'warn');
                continue;
              }
              attachment.parentKey = item.key;
              await attachment.saveTx();
              reparentedAttachments.push(attKey);
              ztoolkit.log(`[StreamableMCP] Re-parented attachment ${attKey} under ${item.key}`);
            }
          }

          return {
            action: 'create',
            success: true,
            data: {
              itemKey: item.key,
              itemType,
              title: fields?.title || '',
              creatorsCount: creators?.length || 0,
              tagsCount: tags?.length || 0,
              reparentedAttachments,
              dateCreated: item.dateAdded
            },
            metadata: {
              extractedAt: new Date().toISOString(),
              message: `Item created (key: ${item.key}, type: ${itemType})${reparentedAttachments.length > 0 ? `, ${reparentedAttachments.length} attachment(s) attached` : ''}`
            }
          };
        }

        case 'reparent': {
          if (!attachmentKeys || !Array.isArray(attachmentKeys) || attachmentKeys.length === 0) {
            throw new Error('attachmentKeys is required for reparent action');
          }
          if (!parentKey) {
            throw new Error('parentKey is required for reparent action');
          }

          // Verify parent exists
          const parentItem = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID, parentKey
          );
          if (!parentItem) {
            throw new Error(`Parent item not found in library ${libraryID}: ${parentKey}`);
          }
          if (!parentItem.isRegularItem()) {
            throw new Error(`Parent ${parentKey} is not a regular item (type: ${parentItem.itemType})`);
          }

          const results: Array<{ key: string; success: boolean; error?: string }> = [];
          for (const attKey of attachmentKeys) {
            try {
              const attachment = await Zotero.Items.getByLibraryAndKeyAsync(
                libraryID, attKey
              );
              if (!attachment) {
                results.push({ key: attKey, success: false, error: `Not found in library ${libraryID}` });
                continue;
              }
              if (!attachment.isAttachment() && !attachment.isNote()) {
                results.push({ key: attKey, success: false, error: `Not an attachment or note (type: ${attachment.itemType})` });
                continue;
              }
              attachment.parentKey = parentKey;
              await attachment.saveTx();
              results.push({ key: attKey, success: true });
              ztoolkit.log(`[StreamableMCP] Re-parented ${attKey} under ${parentKey}`);
            } catch (attError) {
              results.push({ key: attKey, success: false, error: String(attError) });
            }
          }

          const successCount = results.filter(r => r.success).length;

          return {
            action: 'reparent',
            success: successCount > 0,
            data: {
              parentKey,
              results,
              successCount,
              totalCount: attachmentKeys.length
            },
            metadata: {
              extractedAt: new Date().toISOString(),
              message: `Re-parented ${successCount}/${attachmentKeys.length} item(s) under ${parentKey}`
            }
          };
        }

        case 'import': {
          if (!filePath || typeof filePath !== 'string') {
            throw new Error('filePath is required for import action (absolute path to the file)');
          }
          const importParentKey = parentItemKey || parentKey;
          if (!importParentKey) {
            throw new Error('parentItemKey is required for import action');
          }
          if (!(await IOUtils.exists(filePath))) {
            throw new Error(`File not found: ${filePath}`);
          }

          // Verify parent exists
          const parentItem = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID, importParentKey
          );
          if (!parentItem) {
            throw new Error(`Parent item not found in library ${libraryID}: ${importParentKey}`);
          }
          if (!parentItem.isRegularItem()) {
            throw new Error(`Parent ${importParentKey} is not a regular item (type: ${parentItem.itemType}), cannot attach files`);
          }

          // Import file as attachment
          const attachment = await Zotero.Attachments.importFromFile({
            file: filePath,
            parentItemID: parentItem.id,
            title: title || filePath.split(/[\\/]/).pop() || 'Imported Attachment'
          });

          ztoolkit.log(`[StreamableMCP] Imported file as attachment ${attachment.key} under ${importParentKey}`);

          return {
            action: 'import',
            success: true,
            data: {
              attachmentKey: attachment.key,
              parentItemKey: importParentKey,
              filePath,
              title: attachment.getField('title')
            },
            metadata: {
              extractedAt: new Date().toISOString(),
              message: `File imported as attachment (key: ${attachment.key}) under parent ${importParentKey}`
            }
          };
        }

        default:
          throw new Error(`Unknown action: ${action}. Use create, reparent, or import.`);
      }
    } catch (error) {
      ztoolkit.log(`[StreamableMCP] Write item error: ${error}`, 'error');
      return {
        success: false,
        error: String(error)
      };
    }
  }

  /**
   * Format tool result for MCP response with intelligent content type detection
   */
  private formatToolResult(result: any, toolName: string, args: any): any {
    // Check if client explicitly requested text format
    const requestedTextFormat = args?.format === 'text';
    
    // If result is already a string (text format), wrap it in MCP content format
    if (typeof result === 'string') {
      return {
        content: [
          {
            type: 'text',
            text: result,
          },
        ],
        isError: false,
      };
    }
    
    // For structured data, provide both JSON and formatted options
    if (typeof result === 'object' && result !== null) {
      // If explicitly requested text format, convert to readable text
      if (requestedTextFormat) {
        return {
          content: [
            {
              type: 'text',
              text: this.formatObjectAsText(result, toolName),
            },
          ],
          isError: false,
        };
      }
      
      // Default: provide structured JSON with formatted preview
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
        isError: false,
        // Include raw structured data for programmatic access
        _structuredData: result,
        _contentType: 'application/json'
      };
    }
    
    // Fallback for other types
    return {
      content: [
        {
          type: 'text',
          text: String(result),
        },
      ],
      isError: false,
    };
  }

  /**
   * Format object as human-readable text based on tool type
   */
  private formatObjectAsText(obj: any, toolName: string): string {
    switch (toolName) {
      case 'get_content':
        return this.formatContentAsText(obj);
      case 'search_library':
        return this.formatSearchResultsAsText(obj);
      case 'get_annotations':
        return this.formatAnnotationsAsText(obj);
      default:
        return JSON.stringify(obj, null, 2);
    }
  }

  private formatContentAsText(contentResult: any): string {
    const parts = [];
    
    if (contentResult.title) {
      parts.push(`TITLE: ${contentResult.title}\n`);
    }
    
    if (contentResult.content) {
      if (contentResult.content.abstract) {
        parts.push(`ABSTRACT:\n${contentResult.content.abstract.content}\n`);
      }
      
      if (contentResult.content.attachments) {
        for (const att of contentResult.content.attachments) {
          parts.push(`ATTACHMENT (${att.filename || att.type}):\n${att.content}\n`);
        }
      }
      
      if (contentResult.content.notes) {
        for (const note of contentResult.content.notes) {
          parts.push(`NOTE (${note.title}):\n${note.content}\n`);
        }
      }
    }
    
    return parts.join('\n---\n\n');
  }

  private formatSearchResultsAsText(searchResult: any): string {
    if (!searchResult.results || !Array.isArray(searchResult.results)) {
      return JSON.stringify(searchResult, null, 2);
    }
    
    const parts = [`SEARCH RESULTS (${searchResult.results.length} items):\n`];
    
    searchResult.results.forEach((item: any, index: number) => {
      parts.push(`${index + 1}. ${item.title || 'Untitled'}`);
      if (item.creators && item.creators.length > 0) {
        parts.push(`   Authors: ${item.creators.map((c: any) => c.name || `${c.firstName} ${c.lastName}`).join(', ')}`);
      }
      if (item.date) {
        parts.push(`   Date: ${item.date}`);
      }
      if (item.itemKey) {
        parts.push(`   Key: ${item.itemKey}`);
      }
      parts.push('');
    });
    
    return parts.join('\n');
  }

  private formatAnnotationsAsText(annotationResult: any): string {
    if (!annotationResult.data || !Array.isArray(annotationResult.data)) {
      return JSON.stringify(annotationResult, null, 2);
    }
    
    const parts = [`ANNOTATIONS (${annotationResult.data.length} items):\n`];
    
    annotationResult.data.forEach((ann: any, index: number) => {
      parts.push(`${index + 1}. [${ann.type.toUpperCase()}] ${ann.content}`);
      if (ann.page) {
        parts.push(`   Page: ${ann.page}`);
      }
      if (ann.dateModified) {
        parts.push(`   Modified: ${ann.dateModified}`);
      }
      parts.push('');
    });
    
    return parts.join('\n');
  }

  private createResponse(id: string | number | null, result: any): MCPResponse {
    return {
      jsonrpc: '2.0',
      id,
      result,
    };
  }

  private createError(id: string | number | null, code: number, message: string, data?: any): MCPResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: { code, message, data },
    };
  }

  private isNotificationRequest(request: MCPRequest): boolean {
    return !Object.prototype.hasOwnProperty.call(request, 'id') || request.id === null || request.id === undefined;
  }

  /**
   * Get server status and capabilities
   */
  getStatus() {
    return {
      isInitialized: this.isInitialized,
      serverInfo: this.serverInfo,
      protocolVersion: '2024-11-05',
      supportedMethods: [
        'initialize',
        'initialized', 
        'notifications/initialized',
        'tools/list',
        'tools/call',
        'resources/list',
        'prompts/list',
        'ping'
      ],
      availableTools: getVisibleToolNames(),
      transport: {
        type: "streamable-http",
        keepAliveSupported: false,
        maxConnections: 100
      }
    };
  }

  /**
   * Get search mode configuration
   */
  private getSearchModeConfiguration(mode: string): any {
    const modeConfigs = {
      'minimal': {
        limit: 30
      },
      'preview': {
        limit: 100
      },
      'standard': {
        limit: 200
      },
      'complete': {
        limit: 500
      }
    };

    return modeConfigs[mode as keyof typeof modeConfigs] || modeConfigs['standard'];
  }

  /**
   * Get collection mode configuration
   */
  private getCollectionModeConfiguration(mode: string): any {
    const modeConfigs = {
      'minimal': {
        limit: 20
      },
      'preview': {
        limit: 50
      },
      'standard': {
        limit: 100
      },
      'complete': {
        limit: 500
      }
    };

    return modeConfigs[mode as keyof typeof modeConfigs] || modeConfigs['standard'];
  }

  /**
   * Get item details mode configuration
   */
  private getItemDetailsModeConfiguration(mode: string): any {
    const modeConfigs = {
      'minimal': {
        fields: ['key', 'title', 'creators', 'date', 'itemType']
      },
      'preview': {
        fields: ['key', 'title', 'creators', 'date', 'itemType', 'abstractNote', 'tags', 'collections']
      },
      'standard': {
        fields: null // Include most fields (default behavior)
      },
      'complete': {
        fields: null // Include all fields
      }
    };

    return modeConfigs[mode as keyof typeof modeConfigs] || modeConfigs['standard'];
  }
}

/**
 * Static read-only tool definitions for /capabilities when no MCP server is
 * attached. Uses the same definitions and registry as tools/list, but never
 * includes write tools regardless of the write pref.
 */
export function getReadOnlyToolDefinitions(): any[] {
  const server = new StreamableMCPServer();
  return server
    .getToolDefinitions()
    .filter((tool: any) => getToolAccess(tool.name) === 'read');
}
