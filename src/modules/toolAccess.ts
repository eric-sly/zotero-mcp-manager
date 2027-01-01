/**
 * Single source of truth for tool access classification and for the write
 * permission decision (F07).
 *
 * Both the tool enumeration (tools/list, getStatus) and the tool execution
 * path (tools/call) resolve visibility and permission here, so a tool can
 * never be listed or dispatched under a different rule than the other path
 * applies.
 *
 * This module must not touch the Zotero globals at import time; the pref is
 * read lazily inside isWriteEnabled().
 */

export const WRITE_ENABLED_PREF_KEY =
  'extensions.zotero.zotero-mcp-manager.write.enabled';

export const WRITE_DISABLED_MESSAGE =
  'Write operations are currently disabled. Please go to Zotero → Tools → Add-ons → zotero-manager-mcp → Preferences, and enable "Write Operations" to use this feature.';

export type ToolAccess = 'read' | 'write';

/**
 * Explicit registry of every exposed MCP tool. Names are never inferred from
 * prefixes or patterns: a tool that is not registered here is treated as
 * unknown (denied) by both visibility and dispatch.
 */
export const TOOL_ACCESS: Record<string, ToolAccess> = {
  get_libraries: 'read',
  search_library: 'read',
  search_libraries: 'read',
  search_annotations: 'read',
  get_item_details: 'read',
  get_annotations: 'read',
  get_content: 'read',
  get_collections: 'read',
  search_collections: 'read',
  get_collection_details: 'read',
  get_collection_items: 'read',
  get_subcollections: 'read',
  create_collection: 'write',
  update_collection: 'write',
  delete_collection: 'write',
  add_items_to_collection: 'write',
  remove_items_from_collection: 'write',
  get_item_abstract: 'read',
  write_note: 'write',
  write_tag: 'write',
  write_metadata: 'write',
  write_item: 'write',
  get_tags: 'read',
  get_item_types: 'read',
  get_saved_searches: 'read',
  preview_import: 'read',
  preview_bibliography_import: 'read',
  preview_identifiers: 'read',
  write_saved_search: 'write',
  write_library_tag: 'write',
  note_write: 'write',
  note_write_batch: 'write',
  annotate_pdf: 'write',
  reader_open: 'write',
  library_delete: 'write',
  library_cite: 'read',
  library_settings: 'read',
  write_library_settings: 'write',
  operation_log: 'read',
  undo: 'write',
  review_coverage: 'read',
  record_paper_decisions: 'write',
  audit_library: 'read',
  batch_task: 'read',
  batch_task_control: 'write',
  parse_resources: 'read',
  papervault: 'read',
  citation_keys: 'read',
  handoff_candidates: 'read',
  research_status: 'read',
  papervault_export: 'write',
};

export function getToolAccess(name: string): ToolAccess | undefined {
  return Object.prototype.hasOwnProperty.call(TOOL_ACCESS, name)
    ? TOOL_ACCESS[name]
    : undefined;
}

/**
 * Write operations are enabled only when the pref holds the boolean true.
 */
export function isWriteEnabled(): boolean {
  return (Zotero.Prefs.get(WRITE_ENABLED_PREF_KEY, true) as unknown) === true;
}

/**
 * A tool is visible when it is read-only, or when it is a write tool and
 * writes are enabled. Unregistered names are never visible.
 */
export function isToolVisible(name: string): boolean {
  const access = getToolAccess(name);
  if (access === 'read') {
    return true;
  }
  return access === 'write' && isWriteEnabled();
}

export function filterVisibleTools<T extends { name: string }>(
  tools: readonly T[],
): T[] {
  const writeEnabled = isWriteEnabled();
  return tools.filter((tool) => {
    const access = getToolAccess(tool.name);
    return access === 'read' || (access === 'write' && writeEnabled);
  });
}

export function getVisibleToolNames(): string[] {
  return filterVisibleTools(Object.keys(TOOL_ACCESS).map((name) => ({ name })))
    .map((tool) => tool.name);
}

/**
 * Throws when a call must not be dispatched. Must run before argument
 * validation so a disabled write is always reported as a permission error.
 */
export function assertToolCallAllowed(name: string): void {
  const access = getToolAccess(name);
  if (!access) {
    throw new Error(`Unknown tool: ${name}`);
  }
  if (access === 'write' && !isWriteEnabled()) {
    throw new Error(WRITE_DISABLED_MESSAGE);
  }
}
