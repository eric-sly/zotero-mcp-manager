import { isWriteEnabled } from "./toolAccess";
import { previewError } from "./previewSafety";

// Resolve local numeric identifiers at the MCP boundary. Handlers continue
// receiving their original keys. Never interpret a numeric-looking key as an ID.
type Pair = readonly [
  key: string,
  id: string,
  collection?: boolean,
  many?: boolean,
  kind?: "savedSearch",
];
const item: Pair = ["itemKey", "itemID"];
const collection: Pair = ["collectionKey", "collectionID", true];
const parent: Pair = ["parentCollection", "parentCollectionID", true];
const items: Pair = ["itemKeys", "itemIDs", false, true];
const savedSearch: Pair = ["savedSearchKey", "savedSearchID", false, false, "savedSearch"];
const pairs: Record<string, Pair[]> = {
  search_library: [
    ["key", "itemID"],
    ["collection", "collectionID", true],
    savedSearch,
  ],
  get_saved_searches: [savedSearch],
  search_annotations: [items],
  get_item_details: [item],
  get_item_abstract: [item],
  get_content: [item, ["attachmentKey", "attachmentID"]],
  get_annotations: [
    item,
    ["annotationId", "annotationID"],
    ["annotationIds", "annotationIDs", false, true],
  ],
  get_collections: [parent],
  get_collection_details: [collection],
  get_collection_items: [collection],
  get_subcollections: [collection],
  create_collection: [parent],
  update_collection: [collection, parent],
  delete_collection: [collection],
  add_items_to_collection: [collection, items],
  remove_items_from_collection: [collection, items],
  write_note: [
    ["parentKey", "parentID"],
    ["noteKey", "noteID"],
  ],
  write_tag: [item],
  write_metadata: [item],
  write_item: [
    ["attachmentKeys", "attachmentIDs", false, true],
    ["parentKey", "parentID"],
    ["parentItemKey", "parentItemID"],
  ],
};

function libraryList(name: string) {
  return name === "get_libraries" || name === "search_libraries";
}

export function describeLocators(tool: { name: string; inputSchema: any }) {
  if (
    tool.name === "preview_import" ||
    tool.name === "preview_bibliography_import" ||
    tool.name === "preview_identifiers" ||
    tool.name === "write_saved_search" ||
    tool.name === "write_library_tag" ||
    tool.name === "write_tag" ||
    tool.name === "note_write" ||
    tool.name === "note_write_batch" ||
    tool.name === "annotate_pdf" ||
    tool.name === "reader_open" ||
    tool.name === "library_delete" ||
    tool.name === "library_cite" ||
    tool.name === "library_settings" ||
    tool.name === "write_library_settings" ||
    tool.name === "operation_log" ||
    tool.name === "undo" ||
    tool.name === "review_coverage" ||
    tool.name === "record_paper_decisions" ||
    tool.name === "audit_library" ||
    tool.name === "batch_task" ||
    tool.name === "batch_task_control"
  ) {
    return;
  }
  const schema = tool.inputSchema;
  const props = schema.properties;
  if (libraryList(tool.name)) {
    props.includePermissions = {
      type: "boolean",
      default: false,
      description:
        "Include permissions for each returned library. editable and filesEditable are native flags (null if unavailable). canEditItems and canEditFiles also require managerWriteEnabled. These are library-level checks only.",
    };
    props.includeLibraryRef = {
      type: "boolean",
      description:
        "Include libraryRef for portable user/group references where available.",
    };
    return;
  }
  if (tool.name === "get_item_types") return;
  props.libraryRef = {
    type: "string",
    pattern: "^(user|group/[1-9][0-9]*)$",
    description:
      "user (current personal library) or group/<groupID>. Must agree with libraryID when both are supplied.",
  };
  for (const [key, id, , many] of pairs[tool.name] || []) {
    const number = { type: "integer", minimum: 1 };
    props[id] = {
      ...(many ? { type: "array", items: number, minItems: 1 } : number),
      description:
        "Local numeric alternative to " +
        key +
        ". If both are given they must match in the selected library" +
        (many ? " in order." : "."),
    };
    if (schema.required?.includes(key)) {
      schema.required = schema.required.filter((k: string) => k !== key);
      if (!schema.required.length) delete schema.required;
      (schema.allOf ??= []).push({
        anyOf: [{ required: [key] }, { required: [id] }],
      });
    }
  }
}

export function libraryPermissions(
  libraryID: number,
  managerWriteEnabled: boolean,
) {
  // Missing native flags must not imply permission. Read independently, since
  // a library type may implement one capability but not the other.
  const flag = (field: "editable" | "filesEditable") => {
    try {
      const library = Zotero.Libraries.get(libraryID);
      if (!library) return null;
      const value = library[field];
      return typeof value === "boolean" ? value : null;
    } catch {
      return null;
    }
  };
  const editable = flag("editable");
  const filesEditable = flag("filesEditable");
  const canEditItems = managerWriteEnabled && editable === true;
  return {
    editable,
    filesEditable,
    managerWriteEnabled,
    canEditItems,
    canEditFiles: canEditItems && filesEditable === true,
  };
}

export function describeLibraries(
  rows: any,
  options?: { includeLibraryRef?: boolean; includePermissions?: boolean },
) {
  const refs = options?.includeLibraryRef === true;
  const permissions = options?.includePermissions === true;
  if (!Array.isArray(rows) || (!refs && !permissions)) return rows;
  const writes = permissions && isWriteEnabled();
  return rows.map((row) => {
    const result = { ...row };
    if (refs && row.libraryID === Zotero.Libraries.userLibraryID) {
      result.libraryRef = "user";
    } else if (refs && row.libraryType === "group") {
      const groupID = Zotero.Groups.getGroupIDFromLibraryID(row.libraryID);
      if (groupID) result.libraryRef = "group/" + groupID;
    }
    if (permissions)
      result.permissions = libraryPermissions(row.libraryID, writes);
    return result;
  });
}

function fail(safe: boolean, message: string): Error {
  return safe ? previewError(message) : new Error(message);
}

function positive(value: unknown, field: string, safe = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw fail(safe, "Invalid positive integer for " + field);
  }
  return value;
}

function readUserLibraryID(safe: boolean): number {
  try {
    return Zotero.Libraries.userLibraryID;
  } catch (error) {
    if (safe) throw previewError("Preview library could not be resolved");
    throw error;
  }
}

function resolveLibrary(args: Record<string, any>, safe = false) {
  const { libraryRef, libraryID } = args;
  const user = readUserLibraryID(safe);
  if (libraryRef === undefined)
    return libraryID === undefined
      ? user
      : positive(libraryID, "libraryID", safe);
  let resolved = user;
  if (libraryRef !== "user") {
    if (typeof libraryRef !== "string" || !/^group\/[1-9]\d*$/.test(libraryRef))
      throw fail(safe, "Invalid libraryRef");
    const group = positive(Number(libraryRef.slice(6)), "groupID", safe);
    let local: any;
    try {
      local = Zotero.Groups.getLibraryIDFromGroupID(group);
    } catch (error) {
      if (safe) {
        throw previewError("Preview group library could not be resolved");
      }
      throw error;
    }
    if (!local) throw fail(safe, "Unknown group library");
    resolved = local;
  }
  if (libraryID !== undefined && libraryID !== resolved)
    throw fail(safe, "Conflicting libraryRef and libraryID");
  return resolved;
}

export async function resolveLocators(name: string, args: any) {
  if (
    name === "preview_import" ||
    name === "preview_bibliography_import" ||
    name === "preview_identifiers" ||
    name === "write_library_tag" ||
    name === "library_delete" ||
    name === "library_cite" ||
    name === "library_settings" ||
    name === "write_library_settings" ||
    name === "operation_log" ||
    name === "undo" ||
    name === "review_coverage" ||
    name === "record_paper_decisions" ||
    name === "audit_library" ||
    name === "batch_task" ||
    name === "batch_task_control"
  ) {
    return args;
  }
  if (!args || libraryList(name) || name === "get_item_types") return args;
  const supplied = (pairs[name] || []).filter(
    ([, id]) => args[id] !== undefined,
  );
  if (!supplied.length && args.libraryRef === undefined) return args;
  // metadataPreview, type change preview and protected writes retain and verify
  // the explicit numeric ID; every other tool keeps its existing locator behavior.
  const previewLookup =
    name === "get_item_details" &&
    (args.metadataPreview !== undefined ||
      args.typeChangePreview !== undefined ||
      args.relatedPreview !== undefined);
  const protectedWriteLookup =
    name === "write_metadata" &&
    (args.metadataWrite !== undefined ||
      args.typeChangeWrite !== undefined ||
      args.relatedWrite !== undefined);
  const strictLookup = previewLookup || protectedWriteLookup;
  const libraryID = resolveLibrary(args, strictLookup);
  const result = { ...args, libraryID };
  delete result.libraryRef;
  for (const [key, id, isCollection, many, kind] of supplied) {
    const values = many ? args[id] : [args[id]];
    if (!Array.isArray(values) || !values.length)
      throw fail(strictLookup, "Expected non-empty array for " + id);
    const keys: string[] = [];
    for (const value of values) {
      const local = positive(value, id, strictLookup);
      let obj: any;
      try {
        obj =
          kind === "savedSearch"
            ? await (Zotero as any).Searches.getAsync(local)
            : isCollection
              ? await Zotero.Collections.getAsync(local)
              : await Zotero.Items.getAsync(local);
      } catch (error) {
        if (strictLookup) {
          throw previewError("Unable to resolve " + id + " for the preview");
        }
        throw error;
      }
      let objLibraryID: unknown;
      let objKey: unknown;
      try {
        objLibraryID = obj?.libraryID;
        objKey = obj?.key;
      } catch (error) {
        if (strictLookup) {
          throw previewError(
            "Preview target lookup returned unusable item data",
          );
        }
        throw error;
      }
      if (
        !obj ||
        objLibraryID !== libraryID ||
        !objKey ||
        (strictLookup && typeof objKey !== "string")
      ) {
        throw fail(strictLookup, id + " not found in selected library");
      }
      if (strictLookup && id === "itemID" && !isCollection && !kind) {
        let nativeID: unknown;
        try {
          nativeID = obj.id;
        } catch {
          nativeID = undefined;
        }
        if (
          typeof nativeID !== "number" ||
          !Number.isSafeInteger(nativeID) ||
          nativeID <= 0 ||
          nativeID !== local ||
          typeof objKey !== "string"
        ) {
          throw previewError(
            "itemID lookup returned a mismatched item identity",
          );
        }
      }
      keys.push(objKey as string);
    }
    const suppliedKeys = many ? args[key] : [args[key]];
    if (
      args[key] !== undefined &&
      (!Array.isArray(suppliedKeys) ||
        suppliedKeys.length !== keys.length ||
        keys.some((k, i) => k !== suppliedKeys[i]))
    ) {
      throw fail(strictLookup, "Conflicting " + key + " and " + id);
    }
    result[key] = many ? keys : keys[0];
    if (strictLookup && id === "itemID") {
      result[id] = many ? [...values] : values[0];
    } else {
      delete result[id];
    }
  }
  // Import accepts both spellings for the same parent. Check the fallback
  // too so it cannot silently override a resolved numeric identifier.
  if (
    name === "write_item" &&
    args.action === "import" &&
    (args.parentID !== undefined || args.parentItemID !== undefined) &&
    result.parentKey !== undefined &&
    result.parentItemKey !== undefined &&
    result.parentKey !== result.parentItemKey
  )
    throw new Error("Conflicting import parents");
  return result;
}
