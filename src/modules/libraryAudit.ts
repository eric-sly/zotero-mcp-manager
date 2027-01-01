import { LibraryStatisticsError, resolveLibrary } from "./libraryStatistics";
import { auditMetadata, buildAuditMetadataIndex, type AuditMetadataIndex } from "./auditMetadata";
import { auditFiles } from "./auditFiles";
import { auditMineru } from "./auditMineru";
import { auditOrganization, buildAuditOrganizationIndex, type AuditOrganizationIndex, type Emit } from "./auditOrganization";

const utc = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$";
export const auditSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    libraryID: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    libraryRef: { type: "string", pattern: "^(user|group/[1-9][0-9]*)$" },
    since: { type: "string", pattern: utc, description: "Inclusive UTC timestamp, e.g. 2026-01-01T00:00:00Z." },
    dateField: { type: "string", enum: ["dateAdded", "dateModified"], default: "dateModified" },
    offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    hashDuplicates: { type: "boolean", default: false, description: "Compare local content only for same-size candidates." },
  },
};

function invalid(): never {
  throw new LibraryStatisticsError("invalid_request", "Invalid audit parameters");
}

function parse(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) invalid();
  const args = input as Record<string, any>;
  for (const k of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(auditSchema.properties, k) || args[k] === undefined) invalid();
  }
  const { libraryRef, libraryID, dateField = "dateModified", since, offset = 0, limit = 50, hashDuplicates = false } = args;
  if (libraryID !== undefined && (!Number.isSafeInteger(libraryID) || libraryID < 1)) invalid();
  if (libraryRef !== undefined && libraryRef !== "user" &&
    (typeof libraryRef !== "string" || !/^group\/[1-9][0-9]*$/.test(libraryRef) ||
      !Number.isSafeInteger(Number(libraryRef.slice(6))))) invalid();
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > 200 || typeof hashDuplicates !== "boolean") invalid();
  if (dateField !== "dateAdded" && dateField !== "dateModified") invalid();
  if (since !== undefined) {
    if (typeof since !== "string" || !new RegExp(utc).test(since) || !Number.isFinite(Date.parse(since))) invalid();
    const canonical = since.length === 20 ? since.slice(0, -1) + ".000Z" : since;
    if (new Date(since).toISOString() !== canonical) invalid();
  }
  return { libraryRef, libraryID, dateField, since, offset, limit, hashDuplicates };
}

function active(rows: any[], libraryID: number): any[] {
  if (!Array.isArray(rows)) throw new Error("invalid native list");
  const seen = new Set<string>();
  return rows.filter(row => {
    if (row?.libraryID !== libraryID || typeof row.key !== "string" ||
        !/^[A-Z0-9]{8}$/.test(row.key) || seen.has(row.key)) {
      throw new Error("invalid native identity");
    }
    seen.add(row.key);
    return !row.deleted;
  });
}

// Zotero SQL dates are UTC. Include undated rows rather than silently losing them.
function changed(row: any, field: string, threshold: number) {
  const value = row[field];
  const time = typeof value === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
    ? Date.parse(value.replace(" ", "T") + "Z")
    : typeof value === "string" && value.endsWith("Z") ? Date.parse(value) : NaN;
  return !Number.isFinite(time) || time >= threshold;
}

type AuditDbCache = {
  key: string;
  notifierRef: any;
  epoch: number;
  dbSignature: string;
  builtAt: number;
  targets: Array<{ kind: "item" | "collection"; key: string }>;
  metadataIndex: AuditMetadataIndex;
  orgIndex: AuditOrganizationIndex;
};

const AUDIT_DB_CACHE_TTL_MS = 60_000;
let auditNotifierEpoch = 0;
let registeredNotifierRef: any = null;
let auditDbCache: AuditDbCache | null = null;

function ensureAuditNotifier(z: any): boolean {
  const notifier = z?.Notifier;
  if (!notifier || typeof notifier.registerObserver !== "function") return false;
  if (registeredNotifierRef !== notifier) {
    registeredNotifierRef = notifier;
    auditDbCache = null;
    try {
      notifier.registerObserver(
        {
          notify() {
            auditNotifierEpoch++;
            auditDbCache = null;
          },
        },
        ["item", "collection", "tag", "item-tag", "collection-item", "trash", "bucket"],
        "zotero-mcp-manager-audit-cache",
      );
    } catch {
      return false;
    }
  }
  return true;
}

function mixHash(h: number, str: string): number {
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function computeDbSignature(all: any[], collections: any[]): string {
  let h = 0x811c9dc5;
  h = mixHash(h, `${all.length}:${collections.length}`);
  for (const item of all) {
    const id = item?.id ?? 0;
    const key = item?.key ?? "";
    const ver = item?.version ?? "";
    const mod = item?.dateModified ?? "";
    const pid = item?.parentID ?? "";
    h = mixHash(h, `|${id}:${key}:${ver}:${mod}:${pid}`);
  }
  for (const col of collections) {
    const id = col?.id ?? 0;
    const key = col?.key ?? "";
    const ver = col?.version ?? "";
    const name = col?.name ?? "";
    const pk = col?.parentKey ?? "";
    h = mixHash(h, `#${id}:${key}:${ver}:${name}:${pk}`);
  }
  return `${all.length}:${collections.length}:${h.toString(16).padStart(8, "0")}`;
}

export async function handleLibraryAudit(input: unknown) {
  const args = parse(input);
  const libraryID = resolveLibrary(args);
  const z = (globalThis as any).Zotero;
  const startedAt = new Date().toISOString();
  const hasNotifier = ensureAuditNotifier(z);
  const all = active(await z.Items.getAll(libraryID, false, false, false), libraryID);
  const collections = active(await z.Collections.getByLibrary(libraryID, true, false), libraryID);

  const cacheKey = `${libraryID}|${args.since ?? ""}|${args.dateField}`;
  const dbSignature = hasNotifier ? computeDbSignature(all, collections) : "";
  const now = Date.now();
  const cached =
    hasNotifier &&
    auditDbCache &&
    auditDbCache.notifierRef === z.Notifier &&
    auditDbCache.epoch === auditNotifierEpoch &&
    auditDbCache.key === cacheKey &&
    auditDbCache.dbSignature === dbSignature &&
    now - auditDbCache.builtAt <= AUDIT_DB_CACHE_TTL_MS
      ? auditDbCache
      : null;

  let targets: Array<{ kind: "item" | "collection"; key: string }>;
  let selectedItemCount: number;
  if (cached) {
    targets = cached.targets;
    selectedItemCount = targets.length - collections.length;
  } else {
    const byId = new Map(all.map(item => [item.id, item]));
    const scope = new Set<string>();
    const threshold = args.since ? Date.parse(args.since) : 0;
    for (const item of all) {
      if (args.since && !changed(item, args.dateField, threshold)) continue;
      scope.add(item.key);
      // A new or changed attachment also changes its parent's coverage.
      if (args.since && item.parentID) {
        const parent = byId.get(item.parentID);
        if (parent) scope.add(parent.key);
      }
    }
    selectedItemCount = scope.size;
    // Collection membership changes are not reliably reflected in collection dates.
    targets = [
      ...Array.from(scope).sort().map(key => ({ kind: "item" as const, key })),
      ...collections.map(c => c.key as string).sort().map(key => ({ kind: "collection" as const, key })),
    ];
  }

  const page = targets.slice(args.offset, args.offset + args.limit);
  const items = new Set(page.filter(t => t.kind === "item").map(t => t.key));
  const folders = new Set(page.filter(t => t.kind === "collection").map(t => t.key));
  const counts: Record<string, number> = {};
  const findings: Array<Record<string, unknown>> = [];
  const emitter = (kind: string, selected: Set<string>): Emit => (key, code, evidence, suggestion) => {
    if (!selected.has(key)) throw new Error("out of scope finding");
    counts[code] = (counts[code] ?? 0) + 1;
    findings.push({ libraryID, kind, key, code, evidence, suggestion });
  };
  const emit = emitter("item", items);

  let metadataIndex = cached?.metadataIndex;
  let orgIndex = cached?.orgIndex;

  if (page.length) {
    // Prime native caches in bounded chunks (skipping annotations and non-selected peers on
    // verified cached pagination pages) and time-slice yields so the UI stays responsive.
    let lastYield = Date.now();
    const maybeYield = async () => {
      if (Date.now() - lastYield >= 25) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = Date.now();
      }
    };
    const selectedItemIds = new Set<number>();
    if (items.size > 0) {
      for (const item of all) {
        if (items.has(item.key) && typeof item.id === "number") selectedItemIds.add(item.id);
      }
    }
    const willBuildMultiPageCache = !cached && hasNotifier && args.offset + page.length < targets.length;
    const loadCandidates: any[] = [];
    for (const item of all) {
      if (typeof item.loadAllData !== "function") continue;
      const isSelected = items.has(item.key);
      if (isSelected) {
        loadCandidates.push(item);
        continue;
      }
      if (cached) {
        // On cached pages, only direct attachment/note children of selected items need eager loading.
        const isChildOfSelected =
          (items.has(item.parentKey) || (typeof item.parentID === "number" && selectedItemIds.has(item.parentID))) &&
          !(typeof item.isAnnotation === "function" && item.isAnnotation());
        if (isChildOfSelected) loadCandidates.push(item);
        continue;
      }
      if (typeof item.isAnnotation === "function" && item.isAnnotation()) continue;
      // Non-selected notes are not inspected by metadata/file/MinerU checks unless needed for org cache.
      if (!willBuildMultiPageCache && typeof item.isNote === "function" && item.isNote()) continue;
      loadCandidates.push(item);
    }
    for (let i = 0; i < loadCandidates.length; i += 64) {
      const chunk = loadCandidates.slice(i, i + 64);
      await Promise.all(chunk.map((item) => item.loadAllData()));
      await maybeYield();
    }
    if (willBuildMultiPageCache) {
      metadataIndex = buildAuditMetadataIndex(all);
      orgIndex = buildAuditOrganizationIndex(all, collections);
      auditDbCache = {
        key: cacheKey,
        notifierRef: z.Notifier,
        epoch: auditNotifierEpoch,
        dbSignature,
        builtAt: Date.now(),
        targets,
        metadataIndex,
        orgIndex,
      };
    }
    if (items.size) {
      await auditMetadata(z, all, items, emit, metadataIndex);
      await maybeYield();
      await auditFiles(z, all, items, emit, { hashDuplicates: args.hashDuplicates });
      await maybeYield();
      await auditMineru(z, all, items, emit);
      await maybeYield();
    }
    await auditOrganization(z, all, collections, items, folders, emit, emitter("collection", folders), orgIndex);
  }
  const end = args.offset + page.length;
  return {
    success: true, readOnly: true, executed: false, libraryID, startedAt,
    scope: { since: args.since ?? null, dateField: args.dateField, hashDuplicates: args.hashDuplicates,
      activeItems: all.length, selectedItems: selectedItemCount, collections: collections.length },
    pagination: { offset: args.offset, limit: args.limit, total: targets.length,
      nextOffset: end < targets.length ? end : null },
    targets: page, counts, findings,
  };
}
