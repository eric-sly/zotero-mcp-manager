/**
 * API Endpoint Handlers for zotero-manager-mcp
 */


import { formatItem, formatItems } from "./itemFormatter";
import {
  formatCollection,
  formatCollectionBrief,
  formatCollectionList,
  formatCollectionDetails,
  formatCollectionTree,
} from "./collectionFormatter";
import { handleSearchRequest, MCPError } from "./searchEngine";

declare let ztoolkit: ZToolkit;

// Define a simple interface for HTTP responses, aligning with what httpServer expects.
interface HttpResponse {
  status: number;
  statusText: string;
  headers?: Record<string, string>;
  body?: string;
}

function resolveLibraryID(query: URLSearchParams): number {
  const rawLibraryID = query.get("libraryID");
  if (rawLibraryID === null) {
    return Zotero.Libraries.userLibraryID;
  }

  // Treat empty or whitespace-only values the same as an omitted libraryID.
  if (!rawLibraryID.trim()) {
    return Zotero.Libraries.userLibraryID;
  }

  const libraryID = Number(rawLibraryID);
  if (!Number.isInteger(libraryID) || !Number.isFinite(libraryID)) {
    throw new MCPError(400, "Invalid libraryID: must be an integer");
  }

  return libraryID;
}

/**
 * Handles the /ping endpoint for health checks.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handlePing(): Promise<HttpResponse> {
  return {
    status: 200,
    statusText: "OK",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      message: "pong",
      timestamp: new Date().toISOString(),
    }),
  };
}

/**
 * Handles listing all available Zotero libraries.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetLibraries(
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const limit = parseInt(query.get("limit") || "100", 10);
    const offset = parseInt(query.get("offset") || "0", 10);

    const allLibraries = Zotero.Libraries.getAll();
    const total = allLibraries.length;
    const paginated = allLibraries.slice(offset, offset + limit);
    const libraries = paginated.map((library) => ({
      libraryID: library.libraryID,
      name: library.name,
      libraryType: library.libraryType,
    }));

    return {
      status: 200,
      statusText: "OK",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Total-Count": total.toString(),
      },
      body: JSON.stringify(libraries),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    Zotero.logError(error);
    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles searching Zotero libraries by name.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleSearchLibraries(
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const q = query.get("q");
    if (!q) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing query parameter 'q'" }),
      };
    }

    const limit = parseInt(query.get("limit") || "100", 10);
    const offset = parseInt(query.get("offset") || "0", 10);
    const lowerCaseQuery = q.toLowerCase();

    const matchedLibraries = Zotero.Libraries.getAll().filter((library) =>
      library.name.toLowerCase().includes(lowerCaseQuery),
    );

    const total = matchedLibraries.length;
    const paginated = matchedLibraries.slice(offset, offset + limit);
    const libraries = paginated.map((library) => ({
      libraryID: library.libraryID,
      name: library.name,
      libraryType: library.libraryType,
    }));

    return {
      status: 200,
      statusText: "OK",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Total-Count": total.toString(),
      },
      body: JSON.stringify(libraries),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles the /items/:itemKey endpoint to retrieve a single item.
 * @param params - URL parameters, where params[1] is the itemKey.
 * @param query - URL query parameters, may contain 'fields'.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetItem(
  params: Record<string, string>,
  query: URLSearchParams,
  resolvedItem?: any,
  options?: { redactNativeErrors?: boolean; redactedMessage?: string },
): Promise<HttpResponse> {
  const itemKey = params[1];
  if (!itemKey) {
    return {
      status: 400,
      statusText: "Bad Request",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "Missing itemKey parameter" }),
    };
  }

  try {
    const libraryID = resolveLibraryID(query);
    const item =
      resolvedItem ??
      (await Zotero.Items.getByLibraryAndKeyAsync(libraryID, itemKey));

    if (!item) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: `Item with key ${itemKey} not found` }),
      };
    }

    const fieldsParam = query.get("fields");
    const fields = fieldsParam ? fieldsParam.split(",") : undefined;
    const formattedItem = await formatItem(item, fields, options);

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(formattedItem),
    };
  } catch (e) {
    if (options?.redactNativeErrors === true) {
      const message =
        options.redactedMessage ||
        "Unable to read item details for the type change preview";
      Zotero.logError(new Error(message));
      return {
        status: 500,
        statusText: "Internal Server Error",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: message }),
      };
    }
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles the /search endpoint to search for items.
 * @param query - URL query parameters for the search.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleSearch(
  query: URLSearchParams,
): Promise<HttpResponse> {
  ztoolkit.log("[MCP ApiHandlers] handleSearch called");

  try {
    // Convert URLSearchParams to a plain object for handleSearchRequest
    // Convert URLSearchParams to a plain object, handling tags specifically
    const searchParams: Record<string, any> = {};
    for (const [key, value] of query.entries()) {
      if (key === "tags") {
        // Split comma-separated tags into an array
        searchParams[key] = value
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
      } else {
        searchParams[key] = value;
      }
    }

    const libraryID = resolveLibraryID(query);
    if (query.has("libraryID")) {
      searchParams.libraryID = libraryID;
    }

    // Backward compatibility: if 'tag' is present but 'tags' is not, use 'tag'
    if (searchParams.tag && !searchParams.tags) {
      searchParams.tags = [searchParams.tag];
    }

    // Set default values for new tag parameters if not provided
    if (searchParams.tags) {
      searchParams.tagMode = searchParams.tagMode || "any";
      searchParams.tagMatch = searchParams.tagMatch || "exact";
    }

    ztoolkit.log(
      `[MCP ApiHandlers] Converted search params: ${JSON.stringify(searchParams)}`,
    );

    const searchResult = await handleSearchRequest(searchParams);

    ztoolkit.log(
      `[MCP ApiHandlers] Search engine returned ${searchResult.results?.length || 0} results`,
    );

    // The search result from searchEngine already contains formatted items.
    const response = {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(searchResult),
    };

    ztoolkit.log(
      `[MCP ApiHandlers] Returning response with body length: ${response.body.length}`,
    );

    return response;
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    ztoolkit.log(
      `[MCP ApiHandlers] Error in handleSearch: ${error.message}`,
      "error",
    );
    ztoolkit.log(`[MCP ApiHandlers] Error stack: ${error.stack}`, "error");
    Zotero.logError(error);

    // Check if it's a custom error with a status code
    const status = (error as any).status || 500;

    const errorResponse = {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: error.message }),
    };

    ztoolkit.log(
      `[MCP ApiHandlers] Returning error response: ${errorResponse.status} ${errorResponse.statusText}`,
      "error",
    );

    return errorResponse;
  }
}

/**
 * Handles GET /collections endpoint.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetCollections(
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const libraryID = resolveLibraryID(query);
    const limit = parseInt(query.get("limit") || "100", 10);
    const offset = parseInt(query.get("offset") || "0", 10);
    const sort = query.get("sort") || "name";
    const direction = query.get("direction") || "asc";
    const recursive = query.get("recursive") === "true";
    const parentCollection = query.get("parentCollection");
    const allLevels = query.get("allLevels") === "true";
    if (allLevels && (recursive || parentCollection)) {
      throw new MCPError(400, "allLevels cannot be combined with recursive or parentCollection");
    }

    let collections: Zotero.Collection[] = [];
    if (parentCollection) {
      const parent = await Zotero.Collections.getByLibraryAndKeyAsync(
        libraryID,
        parentCollection,
      );
      if (!parent) {
        return {
          status: 404,
          statusText: "Not Found",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            error: `Parent collection ${parentCollection} not found`,
          }),
        };
      }
      const childIDs = parent.getChildCollections(true);
      collections = Zotero.Collections.get(childIDs) as Zotero.Collection[];
    } else {
      collections = [...Zotero.Collections.getByLibrary(libraryID, allLevels)];
    }

    // Sorting
    collections.sort((a: any, b: any) => {
      const aVal = a[sort] || "";
      const bVal = b[sort] || "";
      if (aVal < bVal) return direction === "asc" ? -1 : 1;
      if (aVal > bVal) return direction === "asc" ? 1 : -1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    // When recursive, return the full nested tree (pagination does not apply)
    if (recursive) {
      const tree = collections.map(formatCollectionTree);
      return {
        status: 200,
        statusText: "OK",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Total-Count": collections.length.toString(),
        },
        body: JSON.stringify(tree),
      };
    }

    const total = collections.length;
    const paginated = collections.slice(offset, offset + limit);

    return {
      status: 200,
      statusText: "OK",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Total-Count": total.toString(),
      },
      body: JSON.stringify(formatCollectionList(paginated)),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles GET /collections/search endpoint.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleSearchCollections(
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const q = query.get("q");
    if (!q) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing query parameter 'q'" }),
      };
    }
    const libraryID = resolveLibraryID(query);
    const limit = parseInt(query.get("limit") || "100", 10);
    const offset = parseInt(query.get("offset") || "0", 10);

    const allCollections = Zotero.Collections.getByLibrary(libraryID, true) || [];
    const lowerCaseQuery = q.toLowerCase();

    const matchedCollections = allCollections.filter(
      (collection: Zotero.Collection) =>
        collection.name.toLowerCase().includes(lowerCaseQuery),
    );

    const collections = matchedCollections;
    const total = collections.length;
    const paginated = collections.slice(offset, offset + limit);

    return {
      status: 200,
      statusText: "OK",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Total-Count": total.toString(),
      },
      body: JSON.stringify(formatCollectionList(paginated)),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles GET /collections/:collectionKey endpoint.
 * @param params - URL parameters.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetCollectionDetails(
  params: Record<string, string>,
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }
    const libraryID = resolveLibraryID(query);

    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found`,
        }),
      };
    }

    const options = {
      includeItems: query.get("includeItems") === "true",
      includeSubcollections: query.get("includeSubcollections") === "true",
      itemsLimit: parseInt(query.get("itemsLimit") || "50", 10),
    };

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(await formatCollectionDetails(collection, options)),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles GET /collections/:collectionKey/items endpoint.
 * @param params - URL parameters.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetCollectionItems(
  params: Record<string, string>,
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    ztoolkit.log(`[ApiHandlers] Getting collection items for key: ${collectionKey}`);
    
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }
    const libraryID = resolveLibraryID(query);

    ztoolkit.log(`[ApiHandlers] Using libraryID: ${libraryID}`);

    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      ztoolkit.log(`[ApiHandlers] Collection not found: ${collectionKey} in library ${libraryID}`, "error");
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found`,
        }),
      };
    }

    ztoolkit.log(`[ApiHandlers] Found collection: ${collection.name}`);

    const limit = parseInt(query.get("limit") || "100", 10);
    const offset = parseInt(query.get("offset") || "0", 10);
    const fields = query.get("fields")?.split(",");

    ztoolkit.log(`[ApiHandlers] Pagination: limit=${limit}, offset=${offset}`);
    ztoolkit.log(`[ApiHandlers] Fields requested: ${fields?.join(", ") || "default"}`);

    const itemIDs = collection.getChildItems(true);
    const total = itemIDs.length;
    ztoolkit.log(`[ApiHandlers] Collection contains ${total} items, IDs: [${itemIDs.slice(0, 5).join(", ")}${itemIDs.length > 5 ? "..." : ""}]`);
    
    const paginatedIDs = itemIDs.slice(offset, offset + limit);
    ztoolkit.log(`[ApiHandlers] Paginated IDs: [${paginatedIDs.join(", ")}]`);
    
    const items = Zotero.Items.get(paginatedIDs);
    ztoolkit.log(`[ApiHandlers] Retrieved ${items.length} item objects from Zotero`);

    ztoolkit.log(`[ApiHandlers] Starting formatItems...`);
    const formattedItems = await formatItems(items, fields);
    ztoolkit.log(`[ApiHandlers] Formatted ${formattedItems.length} items`);

    return {
      status: 200,
      statusText: "OK",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Total-Count": total.toString(),
      },
      body: JSON.stringify(formattedItems),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    ztoolkit.log(`[ApiHandlers] Error in handleGetCollectionItems: ${error.message}`, "error");
    ztoolkit.log(`[ApiHandlers] Error stack: ${error.stack}`, "error");
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles GET /collections/:collectionKey/subcollections endpoint.
 * @param params - URL parameters.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetSubcollections(
  params: Record<string, string>,
  query: URLSearchParams,
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    ztoolkit.log(`[ApiHandlers] Getting subcollections for key: ${collectionKey}`);
    
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }
    
    const libraryID = resolveLibraryID(query);

    ztoolkit.log(`[ApiHandlers] Using libraryID: ${libraryID}`);

    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      ztoolkit.log(`[ApiHandlers] Collection not found: ${collectionKey} in library ${libraryID}`, "error");
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found`,
        }),
      };
    }

    ztoolkit.log(`[ApiHandlers] Found collection: ${collection.name}`);

    const limit = parseInt(query.get("limit") || "100", 10);
    const offset = parseInt(query.get("offset") || "0", 10);
    const includeRecursive = query.get("recursive") === "true";

    ztoolkit.log(`[ApiHandlers] Pagination: limit=${limit}, offset=${offset}, recursive=${includeRecursive}`);

    // Get subcollections IDs (second parameter is includeTrashed)
    const subcollectionIDs = collection.getChildCollections(true, false);
    const total = subcollectionIDs.length;
    ztoolkit.log(`[ApiHandlers] Collection contains ${total} subcollections, IDs: [${subcollectionIDs.slice(0, 5).join(", ")}${subcollectionIDs.length > 5 ? "..." : ""}]`);

    // If recursive is enabled, build the full nested tree (pagination does not apply)
    if (includeRecursive) {
      const subcollections = Zotero.Collections.get(subcollectionIDs) as Zotero.Collection[];
      const tree = subcollections.map(formatCollectionTree);
      ztoolkit.log(`[ApiHandlers] Returning recursive tree with ${tree.length} top-level subcollections`);
      return {
        status: 200,
        statusText: "OK",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Total-Count": total.toString(),
        },
        body: JSON.stringify(tree),
      };
    }

    const paginatedIDs = subcollectionIDs.slice(offset, offset + limit);
    ztoolkit.log(`[ApiHandlers] Paginated IDs: [${paginatedIDs.join(", ")}]`);

    const subcollections = Zotero.Collections.get(paginatedIDs) as Zotero.Collection[];
    ztoolkit.log(`[ApiHandlers] Retrieved ${subcollections.length} subcollection objects from Zotero`);

    // Format subcollections
    const formattedSubcollections = formatCollectionList(subcollections);

    ztoolkit.log(`[ApiHandlers] Formatted ${formattedSubcollections.length} subcollections`);

    return {
      status: 200,
      statusText: "OK",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Total-Count": total.toString(),
      },
      body: JSON.stringify(formattedSubcollections),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    ztoolkit.log(`[ApiHandlers] Error in handleGetSubcollections: ${error.message}`, "error");
    ztoolkit.log(`[ApiHandlers] Error stack: ${error.stack}`, "error");
    Zotero.logError(error);
    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

// REMOVED: handleGetPDFContent - replaced by unified get_content tool


// REMOVED: handleSearchAnnotations - replaced by SmartAnnotationExtractor in MCP tools

/**
 * Handles GET /items/:itemKey/notes endpoint.
 * @param params - URL parameters, where params[1] is the itemKey.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetItemNotes(
  params: Record<string, string>,
  query: URLSearchParams,
): Promise<HttpResponse> {
  const itemKey = params[1];
  if (!itemKey) {
    return {
      status: 400,
      statusText: "Bad Request",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "Missing itemKey parameter" }),
    };
  }

  ztoolkit.log(`[MCP ApiHandlers] Getting notes for item ${itemKey}`);

  try {
    // Note: This function should be replaced by unified content tools
    // For now, return empty result to maintain compatibility
    const allNotes: any[] = [];

    // 添加分页支持
    const limit = Math.min(parseInt(query.get("limit") || "20", 10), 100);
    const offset = parseInt(query.get("offset") || "0", 10);
    const totalCount = allNotes.length;
    const paginatedNotes = allNotes.slice(offset, offset + limit);

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        // 元数据在前
        pagination: {
          limit,
          offset,
          total: totalCount,
          hasMore: offset + limit < totalCount,
        },
        totalCount,
        version: "2.0",
        endpoint: "items/notes",
        itemKey,
        // 数据在后
        notes: paginatedNotes,
      }),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    ztoolkit.log(
      `[MCP ApiHandlers] Error in handleGetItemNotes: ${error.message}`,
      "error",
    );
    Zotero.logError(error);

    if (error.message.includes("not found")) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: error.message }),
      };
    }

    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles GET /items/:itemKey/annotations endpoint.
 * @param params - URL parameters, where params[1] is the itemKey.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetItemAnnotations(
  params: Record<string, string>,
  query: URLSearchParams,
): Promise<HttpResponse> {
  const itemKey = params[1];
  if (!itemKey) {
    return {
      status: 400,
      statusText: "Bad Request",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "Missing itemKey parameter" }),
    };
  }

  ztoolkit.log(`[MCP ApiHandlers] Getting annotations for item ${itemKey}`);

  try {
    // Note: This function should be replaced by SmartAnnotationExtractor
    // For now, return empty result to maintain compatibility
    const annotations: any[] = [];

    // Apply optional filtering
    let filteredAnnotations = annotations;

    const typeFilter = query.get("type");
    if (typeFilter) {
      const types = typeFilter.split(",").map((t) => t.trim());
      filteredAnnotations = annotations.filter((ann) =>
        types.includes(ann.type),
      );
    }

    const colorFilter = query.get("color");
    if (colorFilter) {
      filteredAnnotations = filteredAnnotations.filter(
        (ann) => ann.color === colorFilter,
      );
    }

    // 添加分页支持
    const limit = Math.min(parseInt(query.get("limit") || "20", 10), 100);
    const offset = parseInt(query.get("offset") || "0", 10);
    const totalCount = filteredAnnotations.length;
    const paginatedAnnotations = filteredAnnotations.slice(offset, offset + limit);

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        // 元数据在前
        pagination: {
          limit,
          offset,
          total: totalCount,
          hasMore: offset + limit < totalCount,
        },
        totalCount,
        version: "2.0",
        endpoint: "items/annotations",
        itemKey,
        // 数据在后
        annotations: paginatedAnnotations,
      }),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    ztoolkit.log(
      `[MCP ApiHandlers] Error in handleGetItemAnnotations: ${error.message}`,
      "error",
    );
    Zotero.logError(error);

    if (error.message.includes("not found")) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: error.message }),
      };
    }

    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "An unexpected error occurred" }),
    };
  }
}


// REMOVED: handleGetAnnotationById - replaced by SmartAnnotationExtractor in MCP tools

// REMOVED: handleGetAnnotationsBatch - replaced by SmartAnnotationExtractor in MCP tools

// REMOVED: handleGetItemFulltext - replaced by unified get_content tool

/**
 * Handles GET /items/:itemKey/abstract endpoint.
 * @param params - URL parameters, where params[1] is the itemKey.
 * @param query - URL query parameters.
 * @returns A promise that resolves to an HttpResponse.
 */
export async function handleGetItemAbstract(
  params: Record<string, string>,
  query: URLSearchParams,
): Promise<HttpResponse> {
  const itemKey = params[1];
  if (!itemKey) {
    return {
      status: 400,
      statusText: "Bad Request",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "Missing itemKey parameter" }),
    };
  }

  ztoolkit.log(`[MCP ApiHandlers] Getting abstract for item ${itemKey}`);

  try {
    const libraryID = resolveLibraryID(query);
    const item = await Zotero.Items.getByLibraryAndKeyAsync(
      libraryID,
      itemKey,
    );

    if (!item) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: `Item with key ${itemKey} not found` }),
      };
    }

    const abstract = item.getField("abstractNote");

    if (!abstract) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "No abstract found for this item" }),
      };
    }

    const format = query.get("format") || "json";
    
    if (format === "text") {
      return {
        status: 200,
        statusText: "OK",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: abstract,
      };
    } else {
      return {
        status: 200,
        statusText: "OK",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          itemKey,
          title: item.getDisplayTitle(),
          abstract,
          length: abstract.length,
          extractedAt: new Date().toISOString()
        }, null, 2),
      };
    }
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const status = (error as any).status || 500;
    ztoolkit.log(
      `[MCP ApiHandlers] Error in handleGetItemAbstract: ${error.message}`,
      "error",
    );
    Zotero.logError(error);

    return {
      status,
      statusText: status === 400 ? "Bad Request" : "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: status === 400 ? error.message : "An unexpected error occurred" }),
    };
  }
}

/**
 * Handles creating a new collection.
 */
export async function handleCreateCollection(
  body: { name: string; parentCollection?: string; libraryID?: number },
): Promise<HttpResponse> {
  try {
    if (!body.name || body.name.trim().length === 0) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing required parameter 'name'" }),
      };
    }

    const libraryID = body.libraryID ?? Zotero.Libraries.userLibraryID;
    const collection = new Zotero.Collection();
    (collection as any).libraryID = libraryID;
    collection.name = body.name.trim();

    if (body.parentCollection) {
      const parent = await Zotero.Collections.getByLibraryAndKeyAsync(
        libraryID,
        body.parentCollection,
      );
      if (!parent) {
        return {
          status: 404,
          statusText: "Not Found",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            error: `Parent collection ${body.parentCollection} not found in library ${libraryID}`,
          }),
        };
      }
      collection.parentKey = body.parentCollection;
    }

    await collection.saveTx();
    ztoolkit.log(`[ApiHandlers] Created collection: ${collection.key} - ${collection.name}`);

    return {
      status: 201,
      statusText: "Created",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(formatCollectionBrief(collection)),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    Zotero.logError(error);
    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: error.message }),
    };
  }
}

/**
 * Handles updating an existing collection (rename/move).
 */
export async function handleUpdateCollection(
  params: Record<string, string>,
  body: {
    name?: string;
    parentCollection?: string;
    deleted?: boolean;
    libraryID?: number;
  },
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }

    const libraryID = body.libraryID ?? Zotero.Libraries.userLibraryID;
    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found in library ${libraryID}`,
        }),
      };
    }

    if (body.deleted === true) {
      return collectionMutationResponse(400, {
        success: false,
        error:
          "deleted: true is not supported by update_collection. Use delete_collection " +
          "to move a collection and its descendants to the trash (recoverable), or " +
          "delete_collection with permanent: true for irreversible deletion.",
      });
    }

    if (body.deleted === false) {
      // Restore path: only the trash flag may change, so a restore can never
      // silently rename or reparent the collection.
      if (body.name !== undefined || body.parentCollection !== undefined) {
        return collectionMutationResponse(400, {
          success: false,
          error:
            "Cannot rename or move a collection while restoring it from the trash. " +
            "Call update_collection with only collectionKey and deleted: false, then " +
            "apply the rename or move separately.",
        });
      }

      if (collection.deleted !== true) {
        return collectionMutationResponse(400, {
          success: false,
          inTrash: false,
          error: `Collection ${collectionKey} is not in the trash, so there is nothing to restore.`,
        });
      }

      const previousName = collection.name;
      const previousParentCollection = collection.parentKey;
      collection.deleted = false;
      await collection.saveTx();

      const restored = Zotero.Collections.get(collection.id);
      if (!restored || restored.deleted === true) {
        return collectionMutationResponse(500, {
          success: false,
          inTrash: true,
          error: `Zotero did not restore collection ${collectionKey}; it is still in the trash.`,
        });
      }

      ztoolkit.log(
        `[ApiHandlers] Restored collection from trash: ${collectionKey}`,
      );

      return collectionMutationResponse(200, {
        ...formatCollectionBrief(collection),
        inTrash: false,
        restored: true,
        unchanged: {
          name: previousName === collection.name,
          parentCollection: previousParentCollection === collection.parentKey,
        },
      });
    }

    // Validate the complete request before mutating the in-memory collection,
    // so a rejected move can never leave a rename or reparent behind.
    let nextName: string | undefined;
    let nextParentKey: string | false | undefined;

    if (body.name !== undefined) {
      if (body.name.trim().length === 0) {
        return {
          status: 400,
          statusText: "Bad Request",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ error: "Collection name cannot be empty" }),
        };
      }
      nextName = body.name.trim();
    }

    if (body.parentCollection !== undefined) {
      if (body.parentCollection === "") {
        // Move to top level
        nextParentKey = false;
      } else {
        if (body.parentCollection === collectionKey) {
          return {
            status: 400,
            statusText: "Bad Request",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ error: "Cannot move a collection into itself" }),
          };
        }
        const parent = await Zotero.Collections.getByLibraryAndKeyAsync(
          libraryID,
          body.parentCollection,
        );
        if (!parent) {
          return {
            status: 404,
            statusText: "Not Found",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              error: `Parent collection ${body.parentCollection} not found in library ${libraryID}`,
            }),
          };
        }
        if (collection.hasDescendent("collection", parent.id)) {
          return {
            status: 400,
            statusText: "Bad Request",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              error: "Cannot move a collection into one of its descendants",
            }),
          };
        }
        nextParentKey = body.parentCollection;
      }
    }

    if (nextName !== undefined) {
      collection.name = nextName;
    }
    if (nextParentKey !== undefined) {
      if (nextParentKey === false) {
        (collection as any).parentKey = false;
      } else {
        collection.parentKey = nextParentKey;
      }
    }

    await collection.saveTx();
    ztoolkit.log(`[ApiHandlers] Updated collection: ${collection.key} - ${collection.name}`);

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        ...formatCollectionBrief(collection),
        inTrash: collection.deleted === true,
        restored: false,
      }),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    Zotero.logError(error);
    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: error.message }),
    };
  }
}

/**
 * JSON envelope shared by the collection delete/restore paths (F08).
 */
function collectionMutationResponse(
  status: number,
  payload: unknown,
): HttpResponse {
  return {
    status,
    statusText:
      status === 200
        ? "OK"
        : status === 400
          ? "Bad Request"
          : "Internal Server Error",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  };
}

/**
 * Whether the library has a trash at all. Without one, Zotero's collection
 * trash path erases items instead of trashing them, so callers must refuse
 * rather than fall back to a permanent delete.
 */
function libraryHasTrashSupport(libraryID: number): boolean {
  const libraries = Zotero.Libraries as unknown as {
    hasTrash?: (id: number) => boolean;
  };
  if (typeof libraries?.hasTrash !== "function") return false;
  try {
    return libraries.hasTrash(libraryID) === true;
  } catch {
    return false;
  }
}

/**
 * Walk a collection and every descendant collection through Zotero's own
 * parent relations, so the trash path and the reported statistics describe
 * the same set of collections.
 */
function collectCollectionSubtree(
  root: Zotero.Collection,
  includeTrashed = false,
): {
  collections: Zotero.Collection[];
  collectionIDs: Set<number>;
} {
  const collections: Zotero.Collection[] = [];
  const collectionIDs = new Set<number>();
  const queue: Zotero.Collection[] = [root];

  while (queue.length > 0) {
    const current = queue.shift() as Zotero.Collection;
    if (!current || collectionIDs.has(current.id)) continue;
    collectionIDs.add(current.id);
    collections.push(current);

    for (const childID of
      current.getChildCollections(true, includeTrashed) || []) {
      if (collectionIDs.has(childID)) continue;
      const child = Zotero.Collections.get(childID);
      if (child) queue.push(child);
    }
  }

  return { collections, collectionIDs };
}

/**
 * Every item stored directly in any collection of a subtree.
 */
function collectSubtreeItems(
  collections: Zotero.Collection[],
): Zotero.Item[] {
  const itemIDs = new Set<number>();
  for (const collection of collections) {
    for (const itemID of collection.getChildItems(true) || []) {
      itemIDs.add(itemID);
    }
  }

  const items: Zotero.Item[] = [];
  for (const itemID of itemIDs) {
    const item = Zotero.Items.get(itemID);
    if (item) items.push(item);
  }
  return items;
}

/**
 * Items that will also leave their other collections when the subtree is
 * trashed with deleteItems=true, which is the surprising half of a collection
 * delete.
 */
function describeMultiCollectionItems(
  items: Zotero.Item[],
  subtreeCollectionIDs: Set<number>,
): Array<{ key: string; otherCollections: string[] }> {
  const entries: Array<{ key: string; otherCollections: string[] }> = [];

  for (const item of items) {
    const otherIDs = item
      .getCollections()
      .filter((collectionID) => !subtreeCollectionIDs.has(collectionID));
    if (otherIDs.length === 0) continue;

    entries.push({
      key: item.key,
      otherCollections: otherIDs.map((collectionID) => {
        const other = Zotero.Collections.get(collectionID);
        return other ? other.key : String(collectionID);
      }),
    });
  }

  return entries;
}

/**
 * Report items that belong to other collections and would leave them when
 * deleteItems actually moves items. When no items move (deleteItems=false or
 * deleteItems skipped because the collection is already in the trash), the
 * report is empty and says so instead of listing items that stay put.
 */
function buildMultiCollectionReport(
  entries: Array<{ key: string; otherCollections: string[] }>,
  deleteItemsEffective: boolean,
): {
  count: number;
  keys: string[];
  items: Array<{ key: string; otherCollections: string[] }>;
  deleteItems: boolean;
  note: string;
} {
  if (!deleteItemsEffective) {
    return {
      count: 0,
      keys: [],
      items: [],
      deleteItems: false,
      note:
        "deleteItems does not apply to this call, so no items move and no item leaves its other collections.",
    };
  }
  return {
    count: entries.length,
    keys: entries.map((entry) => entry.key),
    items: entries,
    deleteItems: true,
    note:
      entries.length > 0
        ? "These items also belong to other collections and leave those collections when deleteItems moves them to the trash."
        : "No item in this subtree also belongs to another collection.",
  };
}

/**
 * Why the recoverable path is unavailable, or null when it can run. Every
 * blocker is a hard refusal: the caller must never fall back to erasing.
 */
function describeCollectionTrashBlocker(
  collection: Zotero.Collection,
  libraryID: number,
  deleteItems: boolean,
): { reason: string; message: string } | null {
  if (collection.deleted === true) {
    return {
      reason: "already-in-trash",
      message:
        `Collection ${collection.key} is already in the trash. Use update_collection ` +
        `with deleted: false to restore it, or delete_collection with permanent: true ` +
        `to erase it irreversibly.`,
    };
  }

  if (!libraryHasTrashSupport(libraryID)) {
    return {
      reason: "library-has-no-trash",
      message:
        `Refusing to delete collection ${collection.key}: library ${libraryID} has no trash. ` +
        (deleteItems
          ? "With deleteItems=true the items in the collection and its subcollections would be permanently erased instead of moved to the trash, and the collection itself could not be restored. "
          : "The collection itself could not be moved to the trash, so deleting it would be irreversible. ") +
        "Nothing was deleted. Call delete_collection with permanent: true if irreversible deletion is really intended.",
    };
  }

  const trashable = collection as unknown as { trash?: unknown };
  if (
    typeof trashable.trash !== "function" ||
    typeof collection.saveTx !== "function"
  ) {
    return {
      reason: "collection-trash-unsupported",
      message:
        `Refusing to delete collection ${collection.key}: this Zotero version cannot move ` +
        "collections to the trash, so the deletion could not be undone. Nothing was deleted. " +
        "Call delete_collection with permanent: true if irreversible deletion is really intended.",
    };
  }

  return null;
}

/**
 * Handles deleting a collection.
 *
 * The default path moves the collection and its descendant collections to the
 * Zotero trash, which is recoverable. Passing permanent: true is the only way
 * to erase them, and it is never reached by accident.
 */
export async function handleDeleteCollection(
  params: Record<string, string>,
  body: { deleteItems?: boolean; permanent?: boolean; libraryID?: number },
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }

    const libraryID = body.libraryID ?? Zotero.Libraries.userLibraryID;
    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found in library ${libraryID}`,
        }),
      };
    }

    const name = collection.name;
    const deleteItems = body.deleteItems === true;
    const permanent = body.permanent === true;

    // Measure the whole subtree before mutating anything, so the response
    // describes what actually changed instead of what was intended. A
    // collection already in the trash is erased together with its trashed
    // descendants, so its subtree walk must include trashed collections.
    const collectionWasInTrash = collection.deleted === true;
    // Zotero's Collection#_eraseData always calls getDescendents(false, null,
    // true) and erases every descendant, including ones already in the trash,
    // no matter whether the root itself is trashed. Collection#trash uses
    // getDescendents(false, null, false) and skips trashed descendants. Match
    // each branch so the reported statistics and key lists are complete.
    const subtreeIncludesTrashed = permanent === true;
    const { collections: subtreeCollections, collectionIDs } =
      collectCollectionSubtree(collection, subtreeIncludesTrashed);
    // For a live root, eraseTx moves items via trash() before erasing the
    // collections. Skip entire trashed branches for items, even when a
    // descendant below a trashed parent is itself live. Keep the full set of
    // erased collection IDs when classifying outside memberships. A root
    // already in the trash retains its historical subtree inventory.
    const itemCollections =
      permanent &&
      !collectionWasInTrash &&
      subtreeCollections.some((c) => c.deleted)
        ? collectCollectionSubtree(collection).collections
        : subtreeCollections;
    const subtreeItems = collectSubtreeItems(itemCollections);
    const multiCollectionItems = describeMultiCollectionItems(
      subtreeItems,
      collectionIDs,
    );

    const before = {
      directItems: collection.getChildItems(true).length,
      descendantCollections: subtreeCollections.length - 1,
      descendantItems: subtreeItems.length,
    };
    const descendantCollectionKeys = subtreeCollections
      .slice(1)
      .map((entry) => entry.key);
    const affected = {
      collections: subtreeCollections.length,
      collectionKeys: subtreeCollections.map((entry) => entry.key),
      descendantCollectionKeys,
      items: subtreeItems.length,
    };
    // Legacy fields keep their original meaning for existing callers.
    const legacyDeleted = {
      key: collectionKey,
      name,
      numItems: before.directItems,
      numSubcollections: collection.getChildCollections(
        true,
        subtreeIncludesTrashed,
      ).length,
      itemsDeleted: deleteItems,
    };

    if (permanent) {
      // Explicitly requested, and the only branch allowed to erase.
      const libraryHasTrash = libraryHasTrashSupport(libraryID);
      // Zotero's Collection#_eraseData skips trash() for a collection that is
      // already in the trash, so deleteItems has no effect in that case: the
      // items stay in the library.
      const deleteItemsApplied =
        deleteItems && !collectionWasInTrash && subtreeItems.length > 0;
      const itemsMovedToTrash = deleteItemsApplied && libraryHasTrash;
      const itemsErased = deleteItemsApplied && !libraryHasTrash;
      const permanentMultiCollectionReport = buildMultiCollectionReport(
        multiCollectionItems,
        deleteItemsApplied,
      );
      let itemNote: string;
      if (collectionWasInTrash) {
        itemNote =
          "The collection was already in the trash before this call, so Zotero erases only the collection records and skips trashing its items: deleteItems has no effect and the items remain in the library.";
      } else if (!deleteItems) {
        itemNote = "deleteItems was false, so the items remain in the library.";
      } else if (!deleteItemsApplied) {
        itemNote =
          "There were no eligible items in the live subtree. No items were moved or erased.";
      } else if (libraryHasTrash) {
        itemNote =
          "Items in the live subtree were moved to the Zotero trash and can still be restored individually.";
      } else {
        itemNote =
          "This library has no trash, so items in the live subtree were erased as well.";
      }
      await collection.eraseTx({ deleteItems });
      ztoolkit.log(
        `[ApiHandlers] Permanently deleted collection: ${collectionKey} - ${name}`,
      );

      return collectionMutationResponse(200, {
        success: true,
        mode: "permanent",
        movedToTrash: false,
        // "recoverable" is about the collection subtree only: items follow
        // their own trash semantics, which eraseTx already preserved.
        recoverable: false,
        permanentlyDeleted: true,
        // The legacy field must report the effect, not the request: when the
        // collection was already trashed, deleteItems was skipped.
        deleted: { ...legacyDeleted, itemsDeleted: deleteItemsApplied },
        before,
        affected,
        multiCollectionItems: permanentMultiCollectionReport,
        permanent: {
          collectionsErased: true,
          collectionsRecoverable: false,
          collectionWasInTrash,
          deleteItemsRequested: deleteItems,
          deleteItemsApplied,
          itemsMovedToTrash,
          itemsErased,
          itemsRecoverable: !itemsErased,
          note: `The collection ${collectionKey} and its descendant collections were permanently deleted and cannot be restored. ${itemNote}`,
        },
        restore: null,
      });
    }

    const blocker = describeCollectionTrashBlocker(
      collection,
      libraryID,
      deleteItems,
    );
    if (blocker) {
      ztoolkit.log(
        `[ApiHandlers] Refused to delete collection ${collectionKey}: ${blocker.reason}`,
      );
      return collectionMutationResponse(400, {
        success: false,
        refused: true,
        reason: blocker.reason,
        error: blocker.message,
        deleted: legacyDeleted,
        before,
        affected,
        multiCollectionItems: buildMultiCollectionReport(
          multiCollectionItems,
          false,
        ),
      });
    }

    // Zotero's own path: _saveData sees the deleted flag and calls
    // Collection#trash({ ...env, isNew }), where env.options is this object.
    collection.deleted = true;
    await collection.saveTx({ deleteItems } as any);

    // Self-check by reading the state back instead of trusting the write.
    const reread = Zotero.Collections.get(collection.id);
    if (!reread || reread.deleted !== true) {
      return collectionMutationResponse(500, {
        success: false,
        reason: "trash-not-applied",
        error:
          `Zotero did not move collection ${collectionKey} to the trash; ` +
          "nothing was erased and the collection is unchanged.",
        deleted: legacyDeleted,
        before,
        affected,
        multiCollectionItems: buildMultiCollectionReport(
          multiCollectionItems,
          false,
        ),
      });
    }

    ztoolkit.log(
      `[ApiHandlers] Moved collection to trash: ${collectionKey} - ${name}`,
    );

    return collectionMutationResponse(200, {
      success: true,
      mode: "trash",
      movedToTrash: true,
      recoverable: true,
      permanentlyDeleted: false,
      deleted: legacyDeleted,
      before,
      affected,
      multiCollectionItems: buildMultiCollectionReport(
        multiCollectionItems,
        deleteItems,
      ),
      trash: {
        deleteItems,
        itemsMovedToTrash: deleteItems,
        collectionsTrashed: subtreeCollections.filter(
          (entry) => entry.deleted === true,
        ).length,
      },
      verified: {
        inTrash: reread.deleted === true,
      },
      restore: {
        tool: "update_collection",
        arguments: { collectionKey, deleted: false },
        restoresOnlyThisCollection: true,
        descendantCollectionsRemaining: descendantCollectionKeys.length,
        descendantCollectionKeys,
        hint:
          `update_collection { collectionKey: "${collectionKey}", deleted: false } restores only this collection. ` +
          (descendantCollectionKeys.length > 0
            ? `Its ${descendantCollectionKeys.length} descendant collection(s) are still in the trash and must be restored individually with update_collection { collectionKey, deleted: false }: ${descendantCollectionKeys.join(", ")}. `
            : "It has no descendant collections to restore. ") +
          (deleteItems
            ? "Items moved to the trash must be restored separately in Zotero."
            : "No items were moved to the trash."),
      },
    });
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    Zotero.logError(error);
    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: error.message }),
    };
  }
}

/**
 * Handles adding items to a collection.
 */
export async function handleAddItemsToCollection(
  params: Record<string, string>,
  body: { itemKeys: string[]; libraryID?: number },
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }

    if (!body.itemKeys || !Array.isArray(body.itemKeys) || body.itemKeys.length === 0) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing or empty itemKeys array" }),
      };
    }

    const libraryID = body.libraryID ?? Zotero.Libraries.userLibraryID;
    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found in library ${libraryID}`,
        }),
      };
    }

    const added: string[] = [];
    const notFound: string[] = [];
    const alreadyInCollection: string[] = [];

    for (const itemKey of body.itemKeys) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, itemKey);
      if (!item) {
        notFound.push(itemKey);
        continue;
      }
      if (collection.hasItem(item)) {
        alreadyInCollection.push(itemKey);
        continue;
      }
      added.push(itemKey);
    }

    if (added.length > 0) {
      const itemIDs = (await Promise.all(added.map(
        (key: string) => Zotero.Items.getByLibraryAndKeyAsync(libraryID, key),
      ))).map((item) => (item as Zotero.Item).id);
      await Zotero.DB.executeTransaction(async () => {
        await collection.addItems(itemIDs);
      });
    }

    ztoolkit.log(
      `[ApiHandlers] Added ${added.length} items to collection ${collectionKey}`,
    );

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        success: true,
        collectionKey,
        added,
        notFound,
        alreadyInCollection,
      }),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    Zotero.logError(error);
    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: error.message }),
    };
  }
}

/**
 * Handles removing items from a collection.
 */
export async function handleRemoveItemsFromCollection(
  params: Record<string, string>,
  body: { itemKeys: string[]; libraryID?: number },
): Promise<HttpResponse> {
  try {
    const collectionKey = params[1];
    if (!collectionKey) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing collectionKey parameter" }),
      };
    }

    if (!body.itemKeys || !Array.isArray(body.itemKeys) || body.itemKeys.length === 0) {
      return {
        status: 400,
        statusText: "Bad Request",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Missing or empty itemKeys array" }),
      };
    }

    const libraryID = body.libraryID ?? Zotero.Libraries.userLibraryID;
    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
      libraryID,
      collectionKey,
    );

    if (!collection) {
      return {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          error: `Collection with key ${collectionKey} not found in library ${libraryID}`,
        }),
      };
    }

    const removed: string[] = [];
    const notFound: string[] = [];
    const notInCollection: string[] = [];

    for (const itemKey of body.itemKeys) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, itemKey);
      if (!item) {
        notFound.push(itemKey);
        continue;
      }
      if (!collection.hasItem(item)) {
        notInCollection.push(itemKey);
        continue;
      }
      removed.push(itemKey);
    }

    if (removed.length > 0) {
      const itemIDs = (await Promise.all(removed.map(
        (key: string) => Zotero.Items.getByLibraryAndKeyAsync(libraryID, key),
      ))).map((item) => (item as Zotero.Item).id);
      await Zotero.DB.executeTransaction(async () => {
        await collection.removeItems(itemIDs);
      });
    }

    ztoolkit.log(
      `[ApiHandlers] Removed ${removed.length} items from collection ${collectionKey}`,
    );

    return {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        success: true,
        collectionKey,
        removed,
        notFound,
        notInCollection,
      }),
    };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    Zotero.logError(error);
    return {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: error.message }),
    };
  }
}
