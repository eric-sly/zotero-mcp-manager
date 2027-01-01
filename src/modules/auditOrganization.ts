/**
 * Read-only organization quality signals for a fixed library snapshot.
 * The supplied item and collection arrays must contain only live objects from
 * one library. This module never loads, saves, moves, renames, or deletes them.
 */

export type Emit = (
  itemKey: string,
  code: string,
  evidence: Record<string, unknown>,
  suggestion: string,
) => void;

type ReadResult = { ok: boolean; value?: any };

const PROTECTED_TAG_KIND: Record<string, string> = {
  "#MinerU-Parse": "parse",
  "#MinerU-Parsed": "parsed",
};

function readProperty(target: any, property: string): ReadResult {
  try {
    if (target === null || target === undefined) return { ok: false };
    return { ok: true, value: target[property] };
  } catch {
    return { ok: false };
  }
}

function callMethod(target: any, method: string, args: any[] = []): ReadResult {
  const result = readProperty(target, method);
  if (!result.ok || typeof result.value !== "function") return { ok: false };
  try {
    return { ok: true, value: result.value.apply(target, args) };
  } catch {
    return { ok: false };
  }
}

function stringValue(value: any): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveInteger(value: any): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function getIdentity(target: any): { key: string | null; id: number | null; libraryID: number | null } {
  const key = readProperty(target, "key");
  const id = readProperty(target, "id");
  const libraryID = readProperty(target, "libraryID");
  return {
    key: key.ok ? stringValue(key.value) : null,
    id: id.ok ? positiveInteger(id.value) : null,
    libraryID: libraryID.ok ? positiveInteger(libraryID.value) : null,
  };
}

function parentReference(target: any): { key: string | null; id: number | null; present: boolean } {
  const keyRead = readProperty(target, "parentKey");
  const idRead = readProperty(target, "parentID");
  const rawKey = keyRead.ok ? keyRead.value : null;
  const rawId = idRead.ok ? idRead.value : null;
  const key = typeof rawKey === "string" && rawKey.length > 0 ? rawKey : null;
  const id = positiveInteger(rawId);
  return { key, id, present: key !== null || id !== null };
}

function itemKind(item: any): "regular" | "attachment" | "note" | "annotation" | "other" {
  for (const [kind, method] of [
    ["regular", "isRegularItem"],
    ["attachment", "isAttachment"],
    ["note", "isNote"],
    ["annotation", "isAnnotation"],
  ] as const) {
    const result = callMethod(item, method);
    if (result.ok && result.value === true) return kind;
  }
  return "other";
}

function parentKindAllowed(childKind: string, parentKind: string): boolean {
  if (childKind === "attachment" || childKind === "note") return parentKind === "regular";
  if (childKind === "annotation") return parentKind === "attachment";
  return false;
}

function stableNameKey(name: string): string {
  // FNV-1a provides a non-reversible grouping token without returning names.
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function collectionName(collection: any): string | null {
  const name = readProperty(collection, "name");
  return name.ok && typeof name.value === "string" ? name.value : null;
}

function collectionParentKey(collection: any): string | null {
  const parent = readProperty(collection, "parentKey");
  return parent.ok && typeof parent.value === "string" && parent.value.length > 0
    ? parent.value
    : null;
}

function tagSummary(item: any): Record<string, number> {
  const result = callMethod(item, "getTags");
  const tags = result.ok && Array.isArray(result.value) ? result.value : [];
  const summary = {
    total: tags.length,
    manual: 0,
    automatic: 0,
    protected: 0,
    protectedParse: 0,
    protectedParsed: 0,
    unknownType: 0,
  };
  for (const tagRow of tags) {
    const tag = readProperty(tagRow, "tag");
    const type = readProperty(tagRow, "type");
    const tagName = tag.ok && typeof tag.value === "string" ? tag.value : null;
    if (tagName && Object.prototype.hasOwnProperty.call(PROTECTED_TAG_KIND, tagName)) {
      summary.protected++;
      if (PROTECTED_TAG_KIND[tagName] === "parse") summary.protectedParse++;
      else summary.protectedParsed++;
    }
    if (type.ok && (type.value === 0 || (tagName && type.value === undefined))) summary.manual++;
    else if (type.ok && type.value === 1) summary.automatic++;
    else summary.unknownType++;
  }
  return summary;
}

export type AuditOrganizationIndex = {
  itemsByKey: Map<string, any>;
  itemsByID: Map<number, any>;
  collectionsByKey: Map<string, any>;
  collectionsByID: Map<number, any>;
  itemKinds: Map<any, string>;
  membershipByCollection: Map<number, Set<string>>;
  namedCollections: Map<string, Array<{ key: string; path: string[]; nameKey: string }>>;
  collectionPaths: Map<string, { keys: string[]; missingParent: string | null; cycle: boolean }>;
};

function computeAncestorPath(
  collection: any,
  collectionsByKey: Map<string, any>,
): { keys: string[]; missingParent: string | null; cycle: boolean } {
  const keys: string[] = [];
  const seen = new Set<string>();
  let parentKey = collectionParentKey(collection);
  while (parentKey) {
    if (seen.has(parentKey)) return { keys, missingParent: null, cycle: true };
    seen.add(parentKey);
    const parent = collectionsByKey.get(parentKey);
    if (!parent) return { keys, missingParent: parentKey, cycle: false };
    keys.unshift(parentKey);
    parentKey = collectionParentKey(parent);
    if (keys.length > 256) return { keys, missingParent: null, cycle: true };
  }
  return { keys, missingParent: null, cycle: false };
}

function readItemCollectionIds(item: any): number[] {
  const result = callMethod(item, "getCollections");
  const collectionIDs = result.ok && Array.isArray(result.value) ? result.value : [];
  return [...new Set(collectionIDs.map(positiveInteger).filter((id): id is number => id !== null))];
}

/** Precompute collection/item lookup and membership indexes for paginated audits. */
export function buildAuditOrganizationIndex(all: any[], collections: any[]): AuditOrganizationIndex {
  const itemsByKey = new Map<string, any>();
  const itemsByID = new Map<number, any>();
  const collectionsByKey = new Map<string, any>();
  const collectionsByID = new Map<number, any>();
  const itemKinds = new Map<any, string>();
  const membershipByCollection = new Map<number, Set<string>>();

  for (const item of all) {
    const identity = getIdentity(item);
    if (identity.key) itemsByKey.set(identity.key, item);
    if (identity.id !== null) itemsByID.set(identity.id, item);
    itemKinds.set(item, itemKind(item));
  }
  for (const collection of collections) {
    const identity = getIdentity(collection);
    if (identity.key) collectionsByKey.set(identity.key, collection);
    if (identity.id !== null) collectionsByID.set(identity.id, collection);
  }
  for (const item of all) {
    const identity = getIdentity(item);
    if (!identity.key) continue;
    const ids = readItemCollectionIds(item);
    for (const collectionID of ids) {
      let members = membershipByCollection.get(collectionID);
      if (!members) {
        members = new Set<string>();
        membershipByCollection.set(collectionID, members);
      }
      members.add(identity.key);
    }
  }

  const namedCollections = new Map<string, Array<{ key: string; path: string[]; nameKey: string }>>();
  const collectionPaths = new Map<string, { keys: string[]; missingParent: string | null; cycle: boolean }>();
  for (const collection of collections) {
    const identity = getIdentity(collection);
    const name = collectionName(collection);
    if (!identity.key || name === null) continue;
    const path = computeAncestorPath(collection, collectionsByKey);
    collectionPaths.set(identity.key, path);
    const normalized = name.trim().toLowerCase();
    if (!normalized) continue;
    const entry = { key: identity.key, path: path.keys, nameKey: stableNameKey(normalized) };
    const peers = namedCollections.get(normalized) ?? [];
    peers.push(entry);
    namedCollections.set(normalized, peers);
  }

  return {
    itemsByKey,
    itemsByID,
    collectionsByKey,
    collectionsByID,
    itemKinds,
    membershipByCollection,
    namedCollections,
    collectionPaths,
  };
}

/**
 * Emits organization findings only for keys requested in the two selection
 * sets. `all` is indexed once (or reused via `precomputedIndex`); memberships and
 * parent relationships are then analyzed for the requested targets.
 */
export function auditOrganization(
  z: any,
  all: any[],
  collections: any[],
  selected: Set<string>,
  selectedCollections: Set<string>,
  emit: Emit,
  emitCollection: Emit,
  precomputedIndex?: AuditOrganizationIndex,
): void {
  void z;
  let itemsByKey: Map<string, any>;
  let itemsByID: Map<number, any>;
  let collectionsByKey: Map<string, any>;
  let collectionsByID: Map<number, any>;
  let itemKinds: Map<any, string>;
  let membershipByCollection: Map<number, Set<string>> | null = null;
  let namedCollections: Map<string, Array<{ key: string; path: string[]; nameKey: string }>> | null = null;
  let collectionPaths: Map<string, { keys: string[]; missingParent: string | null; cycle: boolean }> | null = null;

  if (precomputedIndex) {
    ({
      itemsByKey,
      itemsByID,
      collectionsByKey,
      collectionsByID,
      itemKinds,
      membershipByCollection,
      namedCollections,
      collectionPaths,
    } = precomputedIndex);
  } else {
    itemsByKey = new Map<string, any>();
    itemsByID = new Map<number, any>();
    collectionsByKey = new Map<string, any>();
    collectionsByID = new Map<number, any>();
    itemKinds = new Map<any, string>();
    for (const item of all) {
      const identity = getIdentity(item);
      if (identity.key) itemsByKey.set(identity.key, item);
      if (identity.id !== null) itemsByID.set(identity.id, item);
      itemKinds.set(item, itemKind(item));
    }
    for (const collection of collections) {
      const identity = getIdentity(collection);
      if (identity.key) collectionsByKey.set(identity.key, collection);
      if (identity.id !== null) collectionsByID.set(identity.id, collection);
    }
    if (selectedCollections.size > 0) {
      membershipByCollection = new Map<number, Set<string>>();
      for (const item of all) {
        const identity = getIdentity(item);
        if (!identity.key) continue;
        for (const collectionID of readItemCollectionIds(item)) {
          let members = membershipByCollection.get(collectionID);
          if (!members) {
            members = new Set<string>();
            membershipByCollection.set(collectionID, members);
          }
          members.add(identity.key);
        }
      }
      namedCollections = new Map();
      collectionPaths = new Map();
      for (const collection of collections) {
        const identity = getIdentity(collection);
        const name = collectionName(collection);
        if (!identity.key || name === null) continue;
        const path = computeAncestorPath(collection, collectionsByKey);
        collectionPaths.set(identity.key, path);
        const normalized = name.trim().toLowerCase();
        if (!normalized) continue;
        const entry = { key: identity.key, path: path.keys, nameKey: stableNameKey(normalized) };
        const peers = namedCollections.get(normalized) ?? [];
        peers.push(entry);
        namedCollections.set(normalized, peers);
      }
    }
  }

  for (const selectedKey of selected) {
    const item = itemsByKey.get(selectedKey);
    if (!item) continue;
    const identity = getIdentity(item);
    if (!identity.key) continue;
    const ids = readItemCollectionIds(item);
    const keys = ids.map((id) => collectionsByID.get(id)).map((collection) => getIdentity(collection).key).filter((key): key is string => key !== null).sort();
    const missingMemberships = ids.filter((id) => !collectionsByID.has(id));
    if (keys.length > 1) {
      emit(identity.key, "duplicate_membership", {
        collectionCount: keys.length,
        collectionKeys: keys,
      }, "Review whether membership in multiple collections is intentional; no collection change was made.");
    }
    if (missingMemberships.length > 0) {
      emit(identity.key, "missing_collection_reference", { unresolvedCollectionCount: missingMemberships.length }, "Review the item’s collection references against the live collection tree.");
    }
    emit(identity.key, "tag_summary", tagSummary(item), "Use manual and automatic counts as organization metadata only; tag counts do not establish parsing success.");

    const kind = itemKinds.get(item) ?? "other";
    const parent = parentReference(item);
    if (!parent.present) continue;
    const byKey = parent.key ? itemsByKey.get(parent.key) : null;
    const byID = parent.id !== null ? itemsByID.get(parent.id) : null;
    if ((parent.key && !byKey) || (parent.id !== null && !byID)) {
      emit(identity.key, "missing_parent", {
        parentKeyPresent: parent.key !== null,
        parentIDPresent: parent.id !== null,
      }, "Check whether the parent is missing, in another library, or in the trash before changing this relationship.");
      continue;
    }
    if (byKey && byID && byKey !== byID) {
      emit(identity.key, "parent_reference_mismatch", { parentKey: parent.key, parentID: parent.id }, "Verify the parent key and ID resolve to the same native item.");
      continue;
    }
    const parentItem = byKey ?? byID;
    if (!parentItem) continue;
    const parentIdentity = getIdentity(parentItem);
    const parentType = itemKinds.get(parentItem) ?? itemKind(parentItem);
    if (parentItem === item || parentIdentity.libraryID !== identity.libraryID || !parentKindAllowed(kind, parentType)) {
      emit(identity.key, "invalid_parent_relationship", {
        childKind: kind,
        parentKind: parentType,
        parentKey: parentIdentity.key,
        sameLibrary: parentIdentity.libraryID === identity.libraryID,
        selfParent: parentItem === item,
      }, "Review the parent-child relationship and preserve the original objects until the intended structure is verified.");
    }
  }

  for (const colKey of selectedCollections) {
    const collection = collectionsByKey.get(colKey);
    if (!collection) continue;
    const identity = getIdentity(collection);
    if (!identity.key) continue;
    const name = collectionName(collection) ?? "";
    const path = collectionPaths?.get(identity.key) ?? computeAncestorPath(collection, collectionsByKey);
    const memberCount = identity.id === null ? 0 : (membershipByCollection?.get(identity.id)?.size ?? 0);
    if (memberCount === 0) {
      emitCollection(identity.key, "empty_collection", { memberCount: 0 }, "Review whether this empty collection is still needed; no collection was changed.");
    }
    if (path.missingParent) {
      emitCollection(identity.key, "missing_collection_parent", { parentKey: path.missingParent }, "Review the collection hierarchy before moving or merging this collection.");
    }
    if (path.cycle) {
      emitCollection(identity.key, "collection_parent_cycle", { ancestryDepth: path.keys.length }, "Repair the collection hierarchy only after confirming the intended parent chain.");
    }
    const normalized = name.trim().toLowerCase();
    const peers = normalized ? namedCollections?.get(normalized) ?? [] : [];
    const distinctPaths = new Map<string, string[]>();
    for (const peer of peers) distinctPaths.set(peer.path.join("/"), peer.path);
    if (peers.length > 1 && distinctPaths.size > 1) {
      const peerKeys = peers.map((peer) => peer.key).sort();
      const pathKeys = [...distinctPaths.entries()].map(([signature, keys]) => ({ signature, collectionKeys: keys }));
      emitCollection(identity.key, "same_name_different_paths", {
        normalizedNameKey: stableNameKey(normalized),
        peerCount: peers.length,
        peerKeys,
        parentPaths: pathKeys,
      }, "Review the matching names and their different parent paths before considering a merge; name equality alone is not sufficient evidence.");
    }
  }
}
