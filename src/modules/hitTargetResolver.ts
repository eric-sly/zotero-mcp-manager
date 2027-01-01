type AnyItem = any;

export type HitSourceType = "attachment" | "note" | "annotation";

export interface ResolvedHitTarget {
  kind: HitSourceType;
  source: AnyItem;
  sourceID: number;
  sourceKey: string;
  sourceLibraryID: number;
  directParentKey: string | null;
  target: AnyItem;
  targetID: number;
  targetKey: string;
  targetLibraryID: number;
}

export const HIT_TARGET_ERRORS = {
  sourceIdentity: "Unable to determine source item identity",
  sourceType: "Invalid source item type",
  sourceLibrary: "Source item outside the selected library",
  sourceDeleted: "Unable to verify source item deletion state",
  attachmentParent: "Invalid attachment parent relation",
  attachmentParentMissing: "Attachment parent not found",
  attachmentParentLibrary: "Attachment parent outside the selected library",
  attachmentParentType: "Invalid attachment parent type",
  annotationParent: "Invalid annotation parent relation",
  annotationParentMissing: "Annotation parent not found",
  annotationParentLibrary: "Annotation parent outside the selected library",
  annotationParentType: "Invalid annotation parent type",
  noteParent: "Invalid note parent relation",
  noteParentMissing: "Note parent not found",
  noteParentLibrary: "Note parent outside the selected library",
  noteParentType: "Invalid note parent type",
  targetIdentity: "Unable to determine target item identity",
  targetDeleted: "Unable to verify target item deletion state",
  targetLibrary: "Target item outside the selected library",
} as const;

function readProp(obj: any, prop: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: obj?.[prop] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function readIdentity(
  item: AnyItem,
  isSource: boolean,
): { id: number; key: string; libraryID: number; deleted: boolean } {
  const identityError = isSource
    ? HIT_TARGET_ERRORS.sourceIdentity
    : HIT_TARGET_ERRORS.targetIdentity;
  const libraryError = isSource
    ? HIT_TARGET_ERRORS.sourceLibrary
    : HIT_TARGET_ERRORS.targetLibrary;
  const deletedError = isSource
    ? HIT_TARGET_ERRORS.sourceDeleted
    : HIT_TARGET_ERRORS.targetDeleted;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(identityError);
  }
  let id: any;
  let key: any;
  let libraryID: any;
  let deleted: any;
  try {
    id = item.id;
    key = item.key;
  } catch {
    throw new Error(identityError);
  }
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof key !== "string" ||
    key.length === 0
  ) {
    throw new Error(identityError);
  }
  try {
    libraryID = item.libraryID;
  } catch {
    throw new Error(libraryError);
  }
  if (
    typeof libraryID !== "number" ||
    !Number.isSafeInteger(libraryID) ||
    libraryID <= 0
  ) {
    throw new Error(libraryError);
  }
  try {
    deleted = item.deleted;
  } catch {
    throw new Error(deletedError);
  }
  if (typeof deleted !== "boolean") {
    throw new Error(deletedError);
  }
  return { id, key, libraryID, deleted };
}

function checkTypeFlag(
  item: AnyItem,
  method: string,
  errorMessage: string,
  expected: boolean,
): void {
  let value: any;
  try {
    if (typeof item?.[method] !== "function") throw new Error();
    value = item[method]();
  } catch {
    throw new Error(errorMessage);
  }
  if (value !== expected) throw new Error(errorMessage);
}

function readParentRefs(
  item: AnyItem,
  relationError: string,
): { parentID: number | null; parentKey: string | null } {
  const ids: number[] = [];
  for (const prop of ["parentItemID", "parentID"]) {
    const r = readProp(item, prop);
    if (!r.ok) throw new Error(relationError);
    const value = r.value;
    if (value === undefined || value === null || value === false) continue;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error(relationError);
    }
    ids.push(value);
  }
  if (ids.length && ids.some((v) => v !== ids[0])) {
    throw new Error(relationError);
  }
  const keyResult = readProp(item, "parentKey");
  if (!keyResult.ok) throw new Error(relationError);
  let parentKey: string | null = null;
  const rawKey = keyResult.value;
  if (
    rawKey !== undefined &&
    rawKey !== null &&
    rawKey !== false &&
    rawKey !== ""
  ) {
    if (typeof rawKey !== "string") throw new Error(relationError);
    parentKey = rawKey;
  }
  return { parentID: ids[0] ?? null, parentKey };
}

async function loadItemByID(id: number): Promise<AnyItem | null> {
  const api = (Zotero as any).Items;
  if (typeof api?.getAsync !== "function") return null;
  let loaded: any;
  try {
    loaded = await api.getAsync([id]);
  } catch {
    return null;
  }
  if (!Array.isArray(loaded)) return null;
  for (const item of loaded) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    let itemID: any;
    try {
      itemID = item.id;
    } catch {
      continue;
    }
    if (itemID === id) return item;
  }
  return null;
}

async function loadItemByKey(
  libraryID: number,
  key: string,
): Promise<AnyItem | null> {
  const api = (Zotero as any).Items;
  if (typeof api?.getByLibraryAndKeyAsync !== "function") return null;
  try {
    const item = await api.getByLibraryAndKeyAsync(libraryID, key);
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    let itemKey: any;
    let itemLibraryID: any;
    try {
      itemKey = item.key;
      itemLibraryID = item.libraryID;
    } catch {
      return null;
    }
    if (itemKey !== key || itemLibraryID !== libraryID) return null;
    return item;
  } catch {
    return null;
  }
}

async function loadParent(
  parentID: number | null,
  parentKey: string | null,
  libraryID: number,
  errors: {
    relation: string;
    missing: string;
    library: string;
  },
): Promise<AnyItem | null> {
  let parent: AnyItem | null = null;
  if (parentID !== null) {
    parent = await loadItemByID(parentID);
  } else if (parentKey !== null) {
    parent = await loadItemByKey(libraryID, parentKey);
  }
  if (!parent) throw new Error(errors.missing);
  const identity = readIdentity(parent, false);
  if (parentID !== null && identity.id !== parentID) {
    throw new Error(errors.relation);
  }
  if (parentKey !== null && identity.key !== parentKey) {
    throw new Error(errors.relation);
  }
  if (identity.libraryID !== libraryID) {
    throw new Error(errors.library);
  }
  if (identity.deleted) return null;
  return parent;
}

function assertSourceType(item: AnyItem, kind: HitSourceType): void {
  if (kind === "attachment") {
    checkTypeFlag(item, "isAttachment", HIT_TARGET_ERRORS.sourceType, true);
  } else if (kind === "note") {
    checkTypeFlag(item, "isNote", HIT_TARGET_ERRORS.sourceType, true);
  } else {
    checkTypeFlag(item, "isAnnotation", HIT_TARGET_ERRORS.sourceType, true);
  }
}

function validateTarget(
  target: AnyItem,
  libraryID: number,
  requireRegular: boolean,
  relationError: string,
  typeError: string,
): { id: number; key: string; libraryID: number } {
  const identity = readIdentity(target, false);
  if (identity.libraryID !== libraryID) {
    throw new Error(HIT_TARGET_ERRORS.targetLibrary);
  }
  if (requireRegular) {
    try {
      if (typeof target.isRegularItem !== "function") throw new Error();
      const regular = target.isRegularItem();
      if (typeof regular !== "boolean" || regular !== true) throw new Error();
    } catch {
      throw new Error(typeError);
    }
  }
  return identity;
}

function isEmbeddedImageAttachment(item: AnyItem): boolean {
  try {
    if (typeof item?.isEmbeddedImageAttachment === "function") {
      return item.isEmbeddedImageAttachment() === true;
    }
    return item?.attachmentLinkMode === 4;
  } catch {
    return false;
  }
}

function validateAttachmentParentTarget(
  parent: AnyItem,
  attachment: AnyItem,
  libraryID: number,
  typeError: string,
): { id: number; key: string; libraryID: number } {
  const identity = readIdentity(parent, false);
  if (identity.libraryID !== libraryID) {
    throw new Error(HIT_TARGET_ERRORS.targetLibrary);
  }
  let regular = false;
  try {
    regular =
      typeof parent.isRegularItem === "function" &&
      parent.isRegularItem() === true;
  } catch {
    throw new Error(typeError);
  }
  if (regular) return identity;
  let isNote = false;
  try {
    isNote =
      typeof parent.isNote === "function" && parent.isNote() === true;
  } catch {
    throw new Error(typeError);
  }
  if (isNote && isEmbeddedImageAttachment(attachment)) {
    return identity;
  }
  throw new Error(typeError);
}

export async function resolveAttachmentHit(
  item: AnyItem,
  libraryID: number,
): Promise<ResolvedHitTarget | null> {
  assertSourceType(item, "attachment");
  const sourceIdentity = readIdentity(item, true);
  if (sourceIdentity.libraryID !== libraryID) {
    throw new Error(HIT_TARGET_ERRORS.sourceLibrary);
  }
  if (sourceIdentity.deleted) return null;
  const refs = readParentRefs(item, HIT_TARGET_ERRORS.attachmentParent);
  if (refs.parentID === null && refs.parentKey === null) {
    const targetIdentity = validateTarget(
      item,
      libraryID,
      false,
      HIT_TARGET_ERRORS.attachmentParent,
      HIT_TARGET_ERRORS.attachmentParentType,
    );
    return {
      kind: "attachment",
      source: item,
      sourceID: sourceIdentity.id,
      sourceKey: sourceIdentity.key,
      sourceLibraryID: sourceIdentity.libraryID,
      directParentKey: null,
      target: item,
      targetID: targetIdentity.id,
      targetKey: targetIdentity.key,
      targetLibraryID: targetIdentity.libraryID,
    };
  }
  const parent = await loadParent(refs.parentID, refs.parentKey, libraryID, {
    relation: HIT_TARGET_ERRORS.attachmentParent,
    missing: HIT_TARGET_ERRORS.attachmentParentMissing,
    library: HIT_TARGET_ERRORS.attachmentParentLibrary,
  });
  if (!parent) return null;
  const targetIdentity = validateAttachmentParentTarget(
    parent,
    item,
    libraryID,
    HIT_TARGET_ERRORS.attachmentParentType,
  );
  return {
    kind: "attachment",
    source: item,
    sourceID: sourceIdentity.id,
    sourceKey: sourceIdentity.key,
    sourceLibraryID: sourceIdentity.libraryID,
    directParentKey: targetIdentity.key,
    target: parent,
    targetID: targetIdentity.id,
    targetKey: targetIdentity.key,
    targetLibraryID: targetIdentity.libraryID,
  };
}

export async function resolveNoteHit(
  item: AnyItem,
  libraryID: number,
): Promise<ResolvedHitTarget | null> {
  assertSourceType(item, "note");
  const sourceIdentity = readIdentity(item, true);
  if (sourceIdentity.libraryID !== libraryID) {
    throw new Error(HIT_TARGET_ERRORS.sourceLibrary);
  }
  if (sourceIdentity.deleted) return null;
  const refs = readParentRefs(item, HIT_TARGET_ERRORS.noteParent);
  if (refs.parentID === null && refs.parentKey === null) {
    validateTarget(
      item,
      libraryID,
      false,
      HIT_TARGET_ERRORS.noteParent,
      HIT_TARGET_ERRORS.noteParentType,
    );
    return {
      kind: "note",
      source: item,
      sourceID: sourceIdentity.id,
      sourceKey: sourceIdentity.key,
      sourceLibraryID: sourceIdentity.libraryID,
      directParentKey: null,
      target: item,
      targetID: sourceIdentity.id,
      targetKey: sourceIdentity.key,
      targetLibraryID: sourceIdentity.libraryID,
    };
  }
  const parent = await loadParent(refs.parentID, refs.parentKey, libraryID, {
    relation: HIT_TARGET_ERRORS.noteParent,
    missing: HIT_TARGET_ERRORS.noteParentMissing,
    library: HIT_TARGET_ERRORS.noteParentLibrary,
  });
  if (!parent) return null;
  let annotation = false;
  try {
    if (typeof parent.isAnnotation !== "function") throw new Error();
    annotation = parent.isAnnotation();
    if (typeof annotation !== "boolean") throw new Error();
  } catch {
    throw new Error(HIT_TARGET_ERRORS.noteParentType);
  }
  if (annotation) throw new Error(HIT_TARGET_ERRORS.noteParentType);
  const targetIdentity = validateTarget(
    parent,
    libraryID,
    false,
    HIT_TARGET_ERRORS.noteParent,
    HIT_TARGET_ERRORS.noteParentType,
  );
  return {
    kind: "note",
    source: item,
    sourceID: sourceIdentity.id,
    sourceKey: sourceIdentity.key,
    sourceLibraryID: sourceIdentity.libraryID,
    directParentKey: targetIdentity.key,
    target: parent,
    targetID: targetIdentity.id,
    targetKey: targetIdentity.key,
    targetLibraryID: targetIdentity.libraryID,
  };
}

export async function resolveAnnotationHit(
  item: AnyItem,
  libraryID: number,
): Promise<ResolvedHitTarget | null> {
  assertSourceType(item, "annotation");
  const sourceIdentity = readIdentity(item, true);
  if (sourceIdentity.libraryID !== libraryID) {
    throw new Error(HIT_TARGET_ERRORS.sourceLibrary);
  }
  if (sourceIdentity.deleted) return null;
  const refs = readParentRefs(item, HIT_TARGET_ERRORS.annotationParent);
  if (refs.parentID === null && refs.parentKey === null) {
    throw new Error(HIT_TARGET_ERRORS.annotationParent);
  }
  const attachment = await loadParent(refs.parentID, refs.parentKey, libraryID, {
    relation: HIT_TARGET_ERRORS.annotationParent,
    missing: HIT_TARGET_ERRORS.annotationParentMissing,
    library: HIT_TARGET_ERRORS.annotationParentLibrary,
  });
  if (!attachment) return null;
  let attachmentFlag: any;
  let attachmentAnnotationFlag: any;
  try {
    if (typeof attachment.isAttachment !== "function") throw new Error();
    attachmentFlag = attachment.isAttachment();
    attachmentAnnotationFlag =
      typeof attachment.isAnnotation === "function"
        ? attachment.isAnnotation()
        : false;
  } catch {
    throw new Error(HIT_TARGET_ERRORS.annotationParentType);
  }
  if (attachmentFlag !== true || attachmentAnnotationFlag === true) {
    throw new Error(HIT_TARGET_ERRORS.annotationParentType);
  }
  const attachmentIdentity = readIdentity(attachment, false);
  if (attachmentIdentity.libraryID !== libraryID) {
    throw new Error(HIT_TARGET_ERRORS.annotationParentLibrary);
  }
  if (attachmentIdentity.deleted) return null;
  const attachmentRefs = readParentRefs(
    attachment,
    HIT_TARGET_ERRORS.attachmentParent,
  );
  if (attachmentRefs.parentID === null && attachmentRefs.parentKey === null) {
    return {
      kind: "annotation",
      source: item,
      sourceID: sourceIdentity.id,
      sourceKey: sourceIdentity.key,
      sourceLibraryID: sourceIdentity.libraryID,
      directParentKey: attachmentIdentity.key,
      target: attachment,
      targetID: attachmentIdentity.id,
      targetKey: attachmentIdentity.key,
      targetLibraryID: attachmentIdentity.libraryID,
    };
  }
  const parent = await loadParent(
    attachmentRefs.parentID,
    attachmentRefs.parentKey,
    libraryID,
    {
      relation: HIT_TARGET_ERRORS.attachmentParent,
      missing: HIT_TARGET_ERRORS.attachmentParentMissing,
      library: HIT_TARGET_ERRORS.attachmentParentLibrary,
    },
  );
  if (!parent) return null;
  const targetIdentity = validateAttachmentParentTarget(
    parent,
    attachment,
    libraryID,
    HIT_TARGET_ERRORS.attachmentParentType,
  );
  return {
    kind: "annotation",
    source: item,
    sourceID: sourceIdentity.id,
    sourceKey: sourceIdentity.key,
    sourceLibraryID: sourceIdentity.libraryID,
    directParentKey: attachmentIdentity.key,
    target: parent,
    targetID: targetIdentity.id,
    targetKey: targetIdentity.key,
    targetLibraryID: targetIdentity.libraryID,
  };
}
