/**
 * M03a · read-only metadata modification preview for a single regular item.
 *
 * The planner is a pure function over (snapshot, request, schema). It never
 * calls a Zotero setter, save, erase or database write, so a preview can
 * never change the library. Recomputing the same plan immediately before an
 * eventual write (M03c) is what makes that later stage verifiable.
 *
 * Everything here is deliberately explicit: blocked system fields, unknown
 * fields, fields that are not valid for the item type, conflicting aliases of
 * one base field, unknown or disallowed creator roles, and ambiguous creator
 * names are all hard errors. A single invalid element makes the whole preview
 * non-executable instead of being silently dropped.
 */

import { libraryPermissions } from "./objectLocator";
import { isWriteEnabled } from "./toolAccess";
import { isPreviewSafeError, previewError } from "./previewSafety";

type Json = Record<string, any>;

export const METADATA_PREVIEW_VERSION = 1;

/**
 * Field names that must never be routed through a metadata field update, with
 * a stable reason. Zotero would reject most of these anyway, but an explicit
 * block keeps the boundary (system state, type switching, tags, collections,
 * attachments, relations, annotations) visible to the caller.
 */
const BLOCKED_FIELDS: Record<string, string> = {
  itemType: "item_type_change",
  itemTypeID: "item_type_change",
  typeName: "item_type_change",
  key: "system_field",
  id: "system_field",
  itemID: "system_field",
  libraryID: "system_field",
  version: "system_field",
  dateAdded: "system_field",
  dateModified: "system_field",
  deleted: "system_field",
  synced: "system_field",
  parentItem: "parent_not_supported",
  parentItemID: "parent_not_supported",
  parentKey: "parent_not_supported",
  tags: "tags_not_supported",
  collections: "collections_not_supported",
  attachments: "attachments_not_supported",
  notes: "notes_not_supported",
  relations: "relations_not_supported",
  creators: "creators_not_supported",
  annotationType: "annotation_not_supported",
  annotationText: "annotation_not_supported",
  annotationComment: "annotation_not_supported",
  annotationColor: "annotation_not_supported",
  annotationPageLabel: "annotation_not_supported",
  annotationSortIndex: "annotation_not_supported",
  annotationPosition: "annotation_not_supported",
  annotationAuthorName: "annotation_not_supported",
  annotationIsExternal: "annotation_not_supported",
};

/** Creator kinds. Organization and person name fields are mutually exclusive. */
export type CreatorKind = "person" | "organization";

export interface NormalizedCreator {
  creatorType: string;
  creatorTypeID: number;
  kind: CreatorKind;
  firstName: string;
  lastName: string;
  name: string;
}

export interface RequestedField {
  name: string;
  value: string | null;
}

export interface MetadataPreviewRequest {
  fields: RequestedField[] | null;
  creators: Json[] | null;
  onlyFillEmpty: boolean;
  protectedFields: string[];
  protectedCreators: boolean;
  /** M03c: request a bound, expiring approval for a later protected write. */
  issueWriteApproval?: boolean;
}

export interface MetadataSchema {
  /** Native field ID for a field name, or null when the name is unknown. */
  resolveFieldName(name: string): number | null;
  fieldName(fieldID: number): string;
  /** Type-specific field ID for a field ID that may be a base field. */
  typeFieldID(fieldID: number, itemTypeID: number): number | null;
  /** Base field ID for a field that is valid for the item type. */
  baseFieldID(fieldID: number, itemTypeID: number): number;
  resolveCreatorType(name: string): number | null;
  creatorTypeName(id: number): string;
  creatorTypeIDsForItemType(itemTypeID: number): number[];
}

export interface MetadataSnapshot {
  itemKey: string;
  libraryID: number;
  itemType: string;
  itemTypeID: number;
  version: number | null;
  dateModified: string | null;
  /** Reads one already-resolved field. Must not write. */
  readField(fieldName: string): string;
  creators: NormalizedCreator[];
}

export interface MetadataPreviewPermissions {
  editable: boolean | null;
  filesEditable: boolean | null;
  managerWriteEnabled: boolean;
  canEditItems: boolean;
  canEditFiles: boolean;
}

function positiveInteger(value: any): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function isPlainObject(value: unknown): value is Json {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/**
 * Native schema adapter. Every lookup is defensive: a missing or throwing
 * native API degrades to "unknown" instead of inventing a field or a role.
 */
export function nativeMetadataSchema(): MetadataSchema {
  const fields = (Zotero as any)?.ItemFields;
  const creators = (Zotero as any)?.CreatorTypes;
  return {
    resolveFieldName(name: string): number | null {
      try {
        return positiveInteger(fields?.getID ? fields.getID(name) : null);
      } catch {
        return null;
      }
    },
    fieldName(fieldID: number): string {
      try {
        const name = fields?.getName ? fields.getName(fieldID) : "";
        return typeof name === "string" ? name : "";
      } catch {
        return "";
      }
    },
    typeFieldID(fieldID: number, itemTypeID: number): number | null {
      try {
        if (fields?.isValidForType && fields.isValidForType(fieldID, itemTypeID)) {
          return fieldID;
        }
      } catch {
        // fall through to the base-field mapping
      }
      try {
        return positiveInteger(
          fields?.getFieldIDFromTypeAndBase
            ? fields.getFieldIDFromTypeAndBase(itemTypeID, fieldID)
            : null,
        );
      } catch {
        return null;
      }
    },
    baseFieldID(fieldID: number, itemTypeID: number): number {
      try {
        const base = positiveInteger(
          fields?.getBaseIDFromTypeAndField
            ? fields.getBaseIDFromTypeAndField(itemTypeID, fieldID)
            : null,
        );
        if (base !== null) return base;
      } catch {
        // fall through
      }
      return fieldID;
    },
    resolveCreatorType(name: string): number | null {
      try {
        return positiveInteger(creators?.getID ? creators.getID(name) : null);
      } catch {
        return null;
      }
    },
    creatorTypeName(id: number): string {
      try {
        const name = creators?.getName ? creators.getName(id) : "";
        return typeof name === "string" && name ? name : "unknown";
      } catch {
        return "unknown";
      }
    },
    creatorTypeIDsForItemType(itemTypeID: number): number[] {
      let list: any;
      try {
        list = creators?.getTypesForItemType
          ? creators.getTypesForItemType(itemTypeID)
          : [];
      } catch {
        return [];
      }
      const ids: number[] = [];
      for (const entry of Array.isArray(list) ? list : []) {
        const id = positiveInteger(entry?.id);
        if (id !== null) ids.push(id);
      }
      return ids;
    },
  };
}

/**
 * Structural validation only. Field and role legality needs the item type and
 * is resolved by the planner.
 */
export function parseMetadataPreviewRequest(raw: unknown): MetadataPreviewRequest {
  if (!isPlainObject(raw)) {
    throw new Error("metadataPreview must be an object");
  }
  const unknownKeys = Object.keys(raw).filter(
    (key) =>
      ![
        "fields",
        "creators",
        "onlyFillEmpty",
        "protectedFields",
        "protectedCreators",
        "issueWriteApproval",
      ].includes(key),
  );
  if (unknownKeys.length) {
    throw new Error(
      "metadataPreview has unsupported properties: " + unknownKeys.sort().join(", "),
    );
  }
  const fields: RequestedField[] | null =
    raw.fields === undefined
      ? null
      : (() => {
          if (!isPlainObject(raw.fields)) {
            throw new Error("metadataPreview.fields must be an object");
          }
          const entries: RequestedField[] = [];
          for (const [name, value] of Object.entries(raw.fields as Json)) {
            if (value !== null && typeof value !== "string") {
              throw new Error(
                "metadataPreview.fields." + name + " must be a string or null",
              );
            }
            entries.push({ name, value: value as string | null });
          }
          return entries;
        })();
  const creators: Json[] | null =
    raw.creators === undefined
      ? null
      : (() => {
          if (!Array.isArray(raw.creators)) {
            throw new Error("metadataPreview.creators must be an array");
          }
          const list: Json[] = [];
          for (let index = 0; index < raw.creators.length; index += 1) {
            const entry = raw.creators[index];
            if (!isPlainObject(entry)) {
              throw new Error(
                "metadataPreview.creators[" + index + "] must be an object",
              );
            }
            const extra = Object.keys(entry).filter(
              (key) =>
                !["creatorType", "firstName", "lastName", "name"].includes(key),
            );
            if (extra.length) {
              throw new Error(
                "metadataPreview.creators[" +
                  index +
                  "] has unsupported properties: " +
                  extra.sort().join(", "),
              );
            }
            list.push(entry);
          }
          return list;
        })();
  const hasFieldWork = fields !== null && fields.length > 0;
  // An explicit empty creator list is a real request: it clears every creator.
  const hasCreatorWork = creators !== null;
  if (!hasFieldWork && !hasCreatorWork) {
    throw new Error(
      "metadataPreview requires at least one of fields or creators",
    );
  }
  return {
    fields,
    creators,
    onlyFillEmpty: readBoolean(raw, "onlyFillEmpty"),
    protectedFields: readProtectedFields(raw),
    protectedCreators: readBoolean(raw, "protectedCreators"),
    issueWriteApproval: readBoolean(raw, "issueWriteApproval"),
  };
}

function readBoolean(raw: Json, key: string): boolean {
  const value = raw[key];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new Error("metadataPreview." + key + " must be a boolean");
  }
  return value;
}

function readProtectedFields(raw: Json): string[] {
  const value = raw.protectedFields;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("metadataPreview.protectedFields must be an array");
  }
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(
        "metadataPreview.protectedFields must contain non-empty field names",
      );
    }
    names.push(entry);
  }
  return names;
}

interface ResolvedField {
  id: number;
  name: string;
  baseID: number;
  baseName: string;
}

function resolveField(
  rawName: string,
  itemType: string,
  itemTypeID: number,
  schema: MetadataSchema,
  kind: "field" | "protected",
): ResolvedField {
  const blocked = hasOwn(BLOCKED_FIELDS, rawName)
    ? BLOCKED_FIELDS[rawName]
    : undefined;
  if (blocked) {
    throw new Error(
      (kind === "protected" ? "Blocked protected metadata field: " : "Blocked metadata field: ") +
        rawName +
        " (" +
        blocked +
        ")",
    );
  }
  const fieldID = schema.resolveFieldName(rawName);
  if (fieldID === null) {
    throw new Error(
      (kind === "protected"
        ? "Unknown protected metadata field: "
        : "Unknown metadata field: ") + rawName,
    );
  }
  const typeFieldID = schema.typeFieldID(fieldID, itemTypeID);
  if (typeFieldID === null) {
    throw new Error(
      "Metadata field " + rawName + " is not valid for item type " + itemType,
    );
  }
  const name = schema.fieldName(typeFieldID) || rawName;
  if (hasOwn(BLOCKED_FIELDS, name)) {
    throw new Error(
      (kind === "protected" ? "Blocked protected metadata field: " : "Blocked metadata field: ") +
        name +
        " (" +
        BLOCKED_FIELDS[name] +
        ")",
    );
  }
  const baseID = schema.baseFieldID(typeFieldID, itemTypeID);
  const baseName = schema.fieldName(baseID) || name;
  return { id: typeFieldID, name, baseID, baseName };
}

function normalizeCreator(
  raw: Json,
  index: number,
  itemType: string,
  itemTypeID: number,
  schema: MetadataSchema,
): NormalizedCreator {
  const prefix = "metadataPreview.creators[" + index + "]";
  const rawType = raw.creatorType;
  if (typeof rawType !== "string" || rawType.length === 0) {
    throw new Error(prefix + ".creatorType is required and must be a string");
  }
  const creatorTypeID = schema.resolveCreatorType(rawType);
  if (creatorTypeID === null) {
    throw new Error("Unknown creator type: " + rawType);
  }
  if (!schema.creatorTypeIDsForItemType(itemTypeID).includes(creatorTypeID)) {
    throw new Error(
      "Creator type " + rawType + " is not allowed for item type " + itemType,
    );
  }
  const creatorType = schema.creatorTypeName(creatorTypeID) || rawType;
  const hasName = hasOwn(raw, "name");
  const hasPersonal = hasOwn(raw, "firstName") || hasOwn(raw, "lastName");
  if (hasName && hasPersonal) {
    throw new Error(
      prefix + " must provide name or firstName/lastName, not both",
    );
  }
  if (!hasName && !hasPersonal) {
    throw new Error(prefix + " must provide name or firstName/lastName");
  }
  if (hasName) {
    if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
      throw new Error(prefix + ".name must be a non-empty string");
    }
    return {
      creatorType,
      creatorTypeID,
      kind: "organization",
      firstName: "",
      lastName: "",
      name: raw.name,
    };
  }
  const firstName = raw.firstName === undefined ? "" : raw.firstName;
  if (typeof firstName !== "string") {
    throw new Error(prefix + ".firstName must be a string");
  }
  if (typeof raw.lastName !== "string" || raw.lastName.trim().length === 0) {
    throw new Error(prefix + ".lastName must be a non-empty string");
  }
  return {
    creatorType,
    creatorTypeID,
    kind: "person",
    firstName,
    lastName: raw.lastName,
    name: "",
  };
}

function creatorKey(creator: NormalizedCreator): string {
  return [
    creator.creatorTypeID,
    creator.kind,
    creator.firstName,
    creator.lastName,
    creator.name,
  ].join("\u0000");
}

function displayName(creator: NormalizedCreator): string {
  if (creator.kind === "organization") return creator.name;
  return [creator.firstName, creator.lastName].filter(Boolean).join(" ");
}

function sameCreatorLists(
  left: NormalizedCreator[],
  right: NormalizedCreator[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((creator, index) => creatorKey(creator) === creatorKey(right[index]));
}

function multisetMissing(
  left: NormalizedCreator[],
  right: NormalizedCreator[],
): number {
  const counts = new Map<string, number>();
  for (const creator of right) {
    const key = creatorKey(creator);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let missing = 0;
  for (const creator of left) {
    const key = creatorKey(creator);
    const available = counts.get(key) || 0;
    if (available > 0) counts.set(key, available - 1);
    else missing += 1;
  }
  return missing;
}

function identityKey(creator: NormalizedCreator): string {
  return [creator.kind, creator.firstName, creator.lastName, creator.name].join(
    "\u0000",
  );
}

/**
 * Matches duplicate identities deterministically by occurrence order: the k-th
 * occurrence of an identity in the current list pairs with the k-th occurrence
 * in the requested list. Relative order is compared over matched identities
 * only, so insertions/removals never hide a reorder of retained members and a
 * pure role swap of distinguishable people is not reported as a reorder.
 */
function analyzeCreatorOrderAndRoles(
  current: NormalizedCreator[],
  requested: NormalizedCreator[],
): { orderChanged: boolean; roleChanged: boolean } {
  const occurrences = (creators: NormalizedCreator[]) => {
    const counts = new Map<string, number>();
    return creators.map((creator) => {
      const identity = identityKey(creator);
      const occurrence = counts.get(identity) || 0;
      counts.set(identity, occurrence + 1);
      return {
        token: identity + "\u0001" + occurrence,
        role: creator.creatorTypeID,
      };
    });
  };
  const currentEntries = occurrences(current);
  const requestedEntries = occurrences(requested);
  const currentRoles = new Map(
    currentEntries.map((entry) => [entry.token, entry.role]),
  );
  const requestedRoles = new Map(
    requestedEntries.map((entry) => [entry.token, entry.role]),
  );
  const matched = new Set(
    [...currentRoles.keys()].filter((token) => requestedRoles.has(token)),
  );
  const currentSequence = currentEntries
    .filter((entry) => matched.has(entry.token))
    .map((entry) => entry.token);
  const requestedSequence = requestedEntries
    .filter((entry) => matched.has(entry.token))
    .map((entry) => entry.token);
  const orderChanged =
    currentSequence.length !== requestedSequence.length ||
    currentSequence.some((token, index) => token !== requestedSequence[index]);
  let roleChanged = false;
  for (const token of matched) {
    if (currentRoles.get(token) !== requestedRoles.get(token)) {
      roleChanged = true;
      break;
    }
  }
  return { orderChanged, roleChanged };
}

/**
 * Builds the deterministic preview plan. Pure: identical inputs produce
 * identical output, and nothing is written anywhere.
 */
export function buildMetadataPreviewPlan(
  snapshot: MetadataSnapshot,
  request: MetadataPreviewRequest,
  schema: MetadataSchema,
  permissions: MetadataPreviewPermissions,
): Json {
  const warnings: Json[] = [];
  if (permissions.editable === false) {
    warnings.push({
      code: "library_not_editable",
      message: "The selected library is read-only for metadata.",
    });
  } else if (permissions.editable === null) {
    warnings.push({
      code: "library_permission_unknown",
      message: "The library metadata permission could not be read.",
    });
  }
  if (!permissions.managerWriteEnabled) {
    warnings.push({
      code: "write_gate_disabled",
      message:
        "Manager write operations are currently disabled; the preview is unaffected.",
    });
  }

  const protectedBaseIDs = new Set<number>();
  for (const name of request.protectedFields) {
    const resolved = resolveField(
      name,
      snapshot.itemType,
      snapshot.itemTypeID,
      schema,
      "protected",
    );
    protectedBaseIDs.add(resolved.baseID);
  }

  // Every requested field is resolved before any current value is read, so an
  // unknown, blocked, type-invalid or aliased field makes the whole preview
  // non-executable without touching a single field.
  const resolvedFields: Array<{ resolved: ResolvedField; entry: RequestedField }> = [];
  const seenBases = new Map<number, string>();
  for (const entry of request.fields || []) {
    const resolved = resolveField(
      entry.name,
      snapshot.itemType,
      snapshot.itemTypeID,
      schema,
      "field",
    );
    const previous = seenBases.get(resolved.baseID);
    if (previous !== undefined) {
      throw new Error(
        "Conflicting metadata field aliases: " +
          previous +
          " and " +
          entry.name +
          " both map to " +
          resolved.baseName,
      );
    }
    seenBases.set(resolved.baseID, entry.name);
    resolvedFields.push({ resolved, entry });
  }

  const fieldPlans: Json[] = [];
  for (const { resolved, entry } of resolvedFields) {
    let current: string;
    try {
      current = snapshot.readField(resolved.name);
    } catch {
      throw new Error("Unable to read metadata field " + resolved.name);
    }
    const requested = entry.value === null ? "" : entry.value;
    const cleared = entry.value === null || entry.value === "";
    const fieldWarnings: string[] = [];
    if (!cleared && requested.trim().length === 0) {
      fieldWarnings.push("whitespace_only_value");
    }
    let action: string;
    let reason: string;
    if (protectedBaseIDs.has(resolved.baseID)) {
      action = "protected";
      reason = "protected_field";
    } else if (request.onlyFillEmpty && current.trim().length > 0) {
      action = "non_empty_skipped";
      reason = "current_value_not_empty";
    } else if (current === requested) {
      action = "unchanged";
      reason = "no_change";
    } else {
      action = "change";
      reason = "value_changed";
      if (current.trim().length > 0) {
        fieldWarnings.push(cleared ? "potential_data_loss" : "value_overwritten");
      }
    }
    fieldPlans.push({
      field: resolved.name,
      requestedName: entry.name,
      baseField: resolved.baseName,
      fieldID: resolved.id,
      current,
      requested,
      result: action === "change" ? requested : current,
      action,
      reason,
      warnings: fieldWarnings,
    });
  }

  let creatorPlan: Json | null = null;
  let creatorAction: string | null = null;
  let requestedCreators: NormalizedCreator[] = [];
  let reordered = false;
  if (request.creators !== null) {
    requestedCreators = request.creators.map((raw, index) =>
      normalizeCreator(
        raw,
        index,
        snapshot.itemType,
        snapshot.itemTypeID,
        schema,
      ),
    );
    const currentCreators = snapshot.creators;
    const added = multisetMissing(requestedCreators, currentCreators);
    const removed = multisetMissing(currentCreators, requestedCreators);
    // added/removed describe the requested list relative to the current list
    // (by full entry identity including role, preserving duplicates). Order and
    // role changes are analyzed separately over retained identities.
    const { orderChanged: orderDiffers, roleChanged: rolesDiffer } =
      analyzeCreatorOrderAndRoles(currentCreators, requestedCreators);
    let action: string;
    let reason: string;
    if (request.protectedCreators) {
      action = "protected";
      reason = "protected_creators";
    } else if (request.onlyFillEmpty && currentCreators.length > 0) {
      action = "non_empty_skipped";
      reason = "current_creators_not_empty";
    } else if (sameCreatorLists(currentCreators, requestedCreators)) {
      action = "unchanged";
      reason = "no_change";
    } else {
      action = "change";
      reason = "creators_replaced";
    }
    // A protected, skipped or unchanged creator list keeps its current order
    // and roles, so the plan must not claim a planned order or role change.
    reordered = action === "change" && orderDiffers;
    const roleChanged = action === "change" && rolesDiffer;
    creatorAction = action;
    const duplicateCounts = new Map<string, number>();
    for (const creator of requestedCreators) {
      const label = displayName(creator);
      duplicateCounts.set(label, (duplicateCounts.get(label) || 0) + 1);
    }
    const duplicateNames = [...duplicateCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    creatorPlan = {
      provided: true,
      action,
      reason,
      current: currentCreators,
      requested: requestedCreators,
      result: action === "change" ? requestedCreators : currentCreators,
      orderChanged: reordered,
      roleChanged,
      added,
      removed,
      duplicateNames,
      count: requestedCreators.length,
    };
  }

  const fieldCounts = {
    total: fieldPlans.length,
    changed: fieldPlans.filter((plan) => plan.action === "change").length,
    unchanged: fieldPlans.filter((plan) => plan.action === "unchanged").length,
    protected: fieldPlans.filter((plan) => plan.action === "protected").length,
    nonEmptySkipped: fieldPlans.filter(
      (plan) => plan.action === "non_empty_skipped",
    ).length,
  };
  const creatorUnit = request.creators === null ? 0 : 1;
  const actions = {
    changed: fieldCounts.changed + (creatorAction === "change" ? 1 : 0),
    unchanged: fieldCounts.unchanged + (creatorAction === "unchanged" ? 1 : 0),
    protected: fieldCounts.protected + (creatorAction === "protected" ? 1 : 0),
    nonEmptySkipped:
      fieldCounts.nonEmptySkipped + (creatorAction === "non_empty_skipped" ? 1 : 0),
  };
  const units = fieldCounts.total + creatorUnit;
  if (
    actions.changed + actions.unchanged + actions.protected + actions.nonEmptySkipped !==
    units
  ) {
    throw new Error("Metadata preview action counts are inconsistent");
  }

  const changedFields = fieldPlans
    .filter((plan) => plan.action === "change")
    .map((plan) => plan.field);
  const clearedFields = fieldPlans
    .filter((plan) => plan.action === "change" && plan.result === "")
    .map((plan) => plan.field);
  const potentialDataLoss = new Set<string>(clearedFields);
  if (
    creatorAction === "change" &&
    snapshot.creators.length > 0 &&
    requestedCreators.length === 0
  ) {
    potentialDataLoss.add("creators");
  }
  const overwrittenFields = fieldPlans
    .filter(
      (plan) =>
        plan.action === "change" &&
        plan.result !== "" &&
        plan.current.trim().length > 0,
    )
    .map((plan) => plan.field);

  return {
    version: METADATA_PREVIEW_VERSION,
    mode: "preview",
    readOnly: true,
    executed: false,
    status: actions.changed === 0 ? "no_changes" : "planned",
    executable: true,
    target: {
      itemKey: snapshot.itemKey,
      libraryID: snapshot.libraryID,
      itemType: snapshot.itemType,
      itemTypeID: snapshot.itemTypeID,
      version: snapshot.version,
      dateModified: snapshot.dateModified,
    },
    request: {
      fields: request.fields === null
        ? null
        : Object.fromEntries(
            (request.fields || []).map((entry) => [entry.name, entry.value]),
          ),
      creators: request.creators,
      onlyFillEmpty: request.onlyFillEmpty,
      protectedFields: request.protectedFields,
      protectedCreators: request.protectedCreators,
    },
    fields: fieldPlans,
    creators: creatorPlan,
    counts: {
      fields: fieldCounts,
      creators: {
        provided: request.creators !== null,
        action: creatorAction,
        requested: requestedCreators.length,
      },
      actions,
      units,
    },
    summary: {
      targets: 1,
      fieldsChanged: changedFields,
      fieldsCleared: clearedFields,
      fieldsOverwritten: overwrittenFields,
      creatorsChanged: creatorAction === "change",
      creatorOrderChanged: reordered,
      potentialDataLoss: [...potentialDataLoss],
    },
    permissions,
    warnings,
  };
}

function normalizeNativeCreator(
  raw: any,
  schema: MetadataSchema,
): NormalizedCreator {
  const creatorTypeID = positiveInteger(raw?.creatorTypeID) ?? 0;
  const creatorType =
    creatorTypeID > 0 ? schema.creatorTypeName(creatorTypeID) : "unknown";
  if (raw?.fieldMode === 1) {
    return {
      creatorType,
      creatorTypeID,
      kind: "organization",
      firstName: "",
      lastName: "",
      name: typeof raw?.lastName === "string" ? raw.lastName : "",
    };
  }
  return {
    creatorType,
    creatorTypeID,
    kind: "person",
    firstName: typeof raw?.firstName === "string" ? raw.firstName : "",
    lastName: typeof raw?.lastName === "string" ? raw.lastName : "",
    name: "",
  };
}

function normalizeNativeCreatorStrict(
  raw: any,
  index: number,
  schema: MetadataSchema,
): NormalizedCreator {
  const message =
    "Unable to interpret existing creator at index " +
    index +
    " in metadata preview";
  const fail = () => previewError(message);
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw fail();
    const creatorTypeID = positiveInteger(raw.creatorTypeID);
    if (creatorTypeID === null) throw fail();
    const creatorType = schema.creatorTypeName(creatorTypeID);
    if (!creatorType || creatorType === "unknown") throw fail();
    const fieldMode = raw.fieldMode === undefined ? 0 : raw.fieldMode;
    if (fieldMode !== 0 && fieldMode !== 1) throw fail();
    if (typeof raw.firstName !== "string" || typeof raw.lastName !== "string") {
      throw fail();
    }
    if (fieldMode === 1) {
      return {
        creatorType,
        creatorTypeID,
        kind: "organization",
        firstName: "",
        lastName: "",
        name: raw.lastName,
      };
    }
    return {
      creatorType,
      creatorTypeID,
      kind: "person",
      firstName: raw.firstName,
      lastName: raw.lastName,
      name: "",
    };
  } catch (error) {
    if (isPreviewSafeError(error)) throw error;
    throw fail();
  }
}

/** Reads a single regular item into an immutable preview snapshot. */
export function createMetadataSnapshot(
  item: any,
  schema: MetadataSchema = nativeMetadataSchema(),
  options?: { requireCreators?: boolean; strictFieldTypes?: boolean },
): MetadataSnapshot {
  let rawItemTypeID: unknown;
  try {
    rawItemTypeID = item?.itemTypeID;
  } catch {
    rawItemTypeID = undefined;
  }
  const itemTypeID = positiveInteger(rawItemTypeID) ?? 0;
  let itemType = "";
  try {
    itemType = itemTypeID > 0 ? String(Zotero.ItemTypes.getName(itemTypeID) || "") : "";
  } catch {
    itemType = "";
  }
  if (!itemType) itemType = "unknown";
  const fieldCache = new Map<string, string>();
  const readField = (fieldName: string): string => {
    const cached = fieldCache.get(fieldName);
    if (cached !== undefined) return cached;
    const value = item.getField(fieldName);
    if (options?.strictFieldTypes === true && typeof value !== "string") {
      throw previewError("Field value is not a native string");
    }
    const normalized =
      value === null || value === undefined || value === false
        ? ""
        : typeof value === "string"
          ? value
          : String(value);
    fieldCache.set(fieldName, normalized);
    return normalized;
  };
  const requireCreators = options?.requireCreators === true;
  let rawCreators: any;
  let creatorsReadable = true;
  try {
    rawCreators = item.getCreators();
  } catch {
    creatorsReadable = false;
  }
  if (
    requireCreators &&
    (!creatorsReadable || !Array.isArray(rawCreators))
  ) {
    throw previewError("Unable to read existing creators for metadata preview");
  }
  let creators: NormalizedCreator[] = [];
  if (creatorsReadable && Array.isArray(rawCreators)) {
    creators = requireCreators
      ? rawCreators.map((entry: any, index: number) =>
          normalizeNativeCreatorStrict(entry, index, schema),
        )
      : rawCreators.map((entry: any) => normalizeNativeCreator(entry, schema));
  }
  let rawVersion: unknown;
  try {
    rawVersion = item?.version;
  } catch {
    rawVersion = undefined;
  }
  const version = positiveInteger(rawVersion);
  let rawKey: unknown;
  try {
    rawKey = item?.key;
  } catch {
    rawKey = undefined;
  }
  let itemKey = "";
  try {
    itemKey = String(rawKey ?? "");
  } catch {
    itemKey = "";
  }
  let rawLibraryID: unknown;
  try {
    rawLibraryID = item?.libraryID;
  } catch {
    rawLibraryID = undefined;
  }
  const libraryID = positiveInteger(rawLibraryID) ?? 0;
  let rawDateModified: unknown;
  try {
    rawDateModified = item?.dateModified;
  } catch {
    rawDateModified = undefined;
  }
  return {
    itemKey,
    libraryID,
    itemType,
    itemTypeID,
    version,
    dateModified:
      typeof rawDateModified === "string" && rawDateModified
        ? rawDateModified
        : null,
    readField,
    creators,
  };
}

/**
 * Wraps a validated item so the legacy detail formatter reuses the exact same
 * snapshot reads as the preview (key, type, fields, creators). Other detail
 * sections (tags, notes, attachments, collections) keep their existing rules.
 */
export function createStableDetailItem(
  item: any,
  snapshot: MetadataSnapshot,
): any {
  const getField = (name: string): string => {
    if (name === "key") return snapshot.itemKey;
    try {
      return snapshot.readField(name);
    } catch {
      return "";
    }
  };
  const getCreators = () =>
    snapshot.creators.map((creator) =>
      creator.kind === "organization"
        ? {
            firstName: "",
            lastName: creator.name,
            creatorTypeID: creator.creatorTypeID,
            fieldMode: 1,
          }
        : {
            firstName: creator.firstName,
            lastName: creator.lastName,
            creatorTypeID: creator.creatorTypeID,
            fieldMode: 0,
          },
    );
  return {
    key: snapshot.itemKey,
    itemTypeID: snapshot.itemTypeID,
    get itemType() {
      try {
        return item?.itemType;
      } catch {
        return undefined;
      }
    },
    getField,
    getCreators,
    getTags: (...args: any[]) => item.getTags(...args),
    getNotes: (...args: any[]) => item.getNotes(...args),
    getAttachments: (...args: any[]) => item.getAttachments(...args),
    getCollections: () => item.getCollections(),
    getFilePath: () =>
      typeof item.getFilePath === "function" ? item.getFilePath() : "",
  };
}

export interface MetadataPreviewContext {
  preview: Json;
  item: any;
  snapshot: MetadataSnapshot;
  request: MetadataPreviewRequest;
}

/**
 * Builds the preview for one validated item and returns the context needed to
 * format get_item_details from the same stable reads. Read-only: the only
 * native calls are item lookup, field/creator reads and schema lookups.
 */
export async function buildMetadataPreviewContext(args: {
  itemKey: string;
  itemID?: number;
  libraryID?: number;
  metadataPreview: unknown;
}): Promise<MetadataPreviewContext> {
  const request = parseMetadataPreviewRequest(args.metadataPreview);
  if (typeof args.itemKey !== "string" || args.itemKey.length === 0) {
    throw new Error("Invalid itemKey");
  }
  let libraryID: number | null;
  if (args.libraryID === undefined) {
    libraryID = positiveInteger((Zotero as any)?.Libraries?.userLibraryID);
  } else {
    // An explicit library selector must be valid: never fall back to the user
    // library because the requested one was malformed or unknown.
    libraryID = positiveInteger(args.libraryID);
  }
  if (libraryID === null) {
    throw new Error("Invalid libraryID");
  }
  let requestedItemID: number | undefined;
  if (args.itemID !== undefined) {
    const parsedItemID = positiveInteger(args.itemID);
    if (parsedItemID === null) throw new Error("Invalid itemID");
    requestedItemID = parsedItemID;
  }
  const libraries = (Zotero as any)?.Libraries;
  if (typeof libraries?.get === "function" && !libraries.get(libraryID)) {
    throw new Error("Unknown library: " + libraryID);
  }
  const item = await (Zotero as any).Items.getByLibraryAndKeyAsync(
    libraryID,
    args.itemKey,
  );
  if (!item || positiveInteger(item.libraryID) !== libraryID) {
    throw new Error("Metadata preview target not found in the selected library");
  }
  let deleted: unknown;
  let deletedReadable = true;
  try {
    deleted = item.deleted;
  } catch {
    deletedReadable = false;
  }
  if (!deletedReadable) {
    throw new Error("Metadata preview target deletion state could not be read");
  }
  if (deleted === true) {
    throw new Error("Metadata preview target is in the trash");
  }
  if (deleted !== false) {
    throw new Error("Metadata preview target deletion state could not be confirmed");
  }
  let regular = false;
  try {
    regular =
      typeof item.isRegularItem === "function" && item.isRegularItem() === true;
  } catch {
    regular = false;
  }
  if (!regular) {
    throw new Error("Metadata preview requires a regular item");
  }
  if (requestedItemID !== undefined) {
    let nativeID: number | null = null;
    try {
      nativeID = positiveInteger(item.id);
    } catch {
      nativeID = null;
    }
    if (nativeID !== requestedItemID) {
      throw new Error("Metadata preview target identity could not be confirmed");
    }
  }
  const schema = nativeMetadataSchema();
  const snapshot = createMetadataSnapshot(item, schema, {
    requireCreators: request.creators !== null,
  });
  // The resolved object must still be the requested target with a readable
  // type; otherwise a plan could be computed for a different item.
  if (
    !snapshot.itemKey ||
    snapshot.itemKey !== args.itemKey ||
    snapshot.libraryID !== libraryID ||
    snapshot.itemTypeID <= 0 ||
    snapshot.itemType === "unknown"
  ) {
    throw new Error("Metadata preview target identity could not be confirmed");
  }
  const permissions = libraryPermissions(libraryID, isWriteEnabled());
  const preview = buildMetadataPreviewPlan(snapshot, request, schema, permissions);
  return { preview, item, snapshot, request };
}

/**
 * Builds the preview plan for one validated item.
 */
export async function buildMetadataPreview(args: {
  itemKey: string;
  itemID?: number;
  libraryID?: number;
  metadataPreview: unknown;
}): Promise<Json> {
  return (await buildMetadataPreviewContext(args)).preview;
}
