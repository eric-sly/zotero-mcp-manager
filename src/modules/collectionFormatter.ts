import { formatItem, formatItems } from "./itemFormatter";

declare let Zotero: any;

function resolveCollectionHierarchy(
  collection: Zotero.Collection,
  cache?: Map<string, Zotero.Collection | null>,
): { path: string; depth: number } {
  const pathParts: string[] = [];
  const visited = new Set<string>();
  let current: Zotero.Collection | null = collection;

  while (current) {
    const visitKey = `${current.libraryID}:${current.key}`;
    if (visited.has(visitKey)) break;
    visited.add(visitKey);
    pathParts.unshift(current.name);
    if (current.parentKey) {
      const parentCacheKey: string = `${current.libraryID}:${current.parentKey}`;
      if (cache && cache.has(parentCacheKey)) {
        current = cache.get(parentCacheKey) ?? null;
      } else {
        const fetched: any = Zotero.Collections.getByLibraryAndKey(
          current.libraryID,
          current.parentKey
        ) ?? null;
        if (cache) cache.set(parentCacheKey, fetched);
        current = fetched;
      }
    } else {
      current = null;
    }
  }

  return {
    path: pathParts.join(" > "),
    depth: Math.max(0, pathParts.length - 1),
  };
}

/**
 * Get the full hierarchical path of a collection
 * @param collection - The Zotero.Collection object
 * @returns Full path like "Parent > Child > Grandchild"
 */
export function getCollectionPath(collection: Zotero.Collection): string {
  return resolveCollectionHierarchy(collection).path;
}

/**
 * Get the depth level of a collection in the hierarchy
 * @param collection - The Zotero.Collection object
 * @returns Depth level (0 for root, 1 for first-level child, etc.)
 */
export function getCollectionDepth(collection: Zotero.Collection): number {
  return resolveCollectionHierarchy(collection).depth;
}

/**
 * Formats a single Zotero collection object into a detailed JSON format.
 * @param collection - The Zotero.Collection object.
 * @returns A formatted collection object.
 */
export function formatCollection(collection: Zotero.Collection) {
  if (!collection) {
    return null;
  }
  const { path, depth } = resolveCollectionHierarchy(collection);
  return {
    key: collection.key,
    version: collection.version,
    libraryID: collection.libraryID,
    name: collection.name,
    path,
    depth,
    parentCollection: collection.parentKey,
    relations: collection.getRelations(),
  };
}

/**
 * Formats a single Zotero collection object into a brief JSON format.
 * @param collection - The Zotero.Collection object.
 * @returns A formatted brief collection object with full path.
 */
export function formatCollectionBrief(
  collection: Zotero.Collection,
  cache?: Map<string, Zotero.Collection | null>,
) {
  if (!collection) {
    return null;
  }
  const { path, depth } = resolveCollectionHierarchy(collection, cache);
  return {
    key: collection.key,
    name: collection.name,
    path,
    depth,
    parentCollection: collection.parentKey,
  };
}

/**
 * Formats an array of Zotero collection objects.
 * @param collections - An array of Zotero.Collection objects.
 * @returns An array of formatted collection objects.
 */
export function formatCollectionList(collections: Zotero.Collection[]) {
  const cache = new Map<string, Zotero.Collection | null>();
  for (const c of collections) {
    if (c && c.key) cache.set(`${c.libraryID}:${c.key}`, c);
  }
  return collections.map((c) => formatCollectionBrief(c, cache));
}

/**
 * Recursively builds a hierarchical tree of a collection and all its descendants.
 * @param collection - The root Zotero.Collection object.
 * @returns A formatted collection object with nested `subcollections` arrays.
 */
export function formatCollectionTree(collection: Zotero.Collection): any {
  const formatted: any = formatCollectionBrief(collection);
  const childCollectionIDs = collection.getChildCollections(true);
  if (childCollectionIDs.length > 0) {
    const children = Zotero.Collections.get(childCollectionIDs) as Zotero.Collection[];
    formatted.subcollections = children.map(formatCollectionTree);
  } else {
    formatted.subcollections = [];
  }
  return formatted;
}

/**
 * Formats collection details, including items and subcollections.
 * @param collection - The Zotero.Collection object.
 * @param options - Formatting options.
 * @returns Detailed collection information.
 */
export async function formatCollectionDetails(
  collection: Zotero.Collection,
  options: {
    includeItems?: boolean;
    includeSubcollections?: boolean;
    itemsLimit?: number;
  } = {},
) {
  const details = formatCollection(collection);
  if (!details) {
    return null;
  }

  const childItemIDs = collection.getChildItems(true);
  const childCollectionIDs = collection.getChildCollections(true);

  const response: any = {
    ...details,
    meta: {
      numItems: childItemIDs.length,
      numCollections: childCollectionIDs.length,
    },
  };

  if (options.includeItems) {
    const limit = options.itemsLimit || childItemIDs.length;
    const items = Zotero.Items.get(childItemIDs.slice(0, limit));
    response.items = await formatItems(items);
  }

  if (options.includeSubcollections) {
    const collections = Zotero.Collections.get(childCollectionIDs);
    response.subcollections = formatCollectionList(collections);
  }

  return response;
}
