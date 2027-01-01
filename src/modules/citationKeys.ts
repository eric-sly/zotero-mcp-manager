/**
 * 2.3c Better BibTeX integration (read-only).
 *
 * - Detects installed / enabled / not ready / incompatible / absent states
 *   through AddonManager and the local Zotero.BetterBibTeX object.
 * - Reads citation keys only through a verified local interface; keys are
 *   never guessed, generated, pinned, overwritten or refreshed.
 * - Compares keys with the Zotero native BibTeX export (in-memory via
 *   library_cite) and always preserves the native export path.
 */

import {
  assertStrictObject,
  ensureItemLoaded,
  getAllActiveItems,
  hasOwn,
  jsonDigest,
  parseKeyList,
  researchFail,
  resolveResearchLibrary,
  sha256Hex,
} from "./researchSupport";
import { handleLibraryCite } from "./libraryCite";

type Json = Record<string, any>;

export const BETTER_BIBTEX_ADDON_ID = "better-bibtex@iris-advies.com";
const NATIVE_BIBTEX_TRANSLATOR_ID = "9cb70025-a888-4a29-a210-93ec52da40d4";

export type BetterBibTeXStatus =
  | "available"
  | "absent"
  | "disabled"
  | "not_ready"
  | "incompatible";

function detectInterface(api: any): { kind: string } | null {
  if (!api || typeof api !== "object") return null;
  if (api.KeyManager && typeof api.KeyManager.get === "function") {
    return { kind: "key_manager_get" };
  }
  if (typeof api.citekey === "function") {
    return { kind: "citekey_function" };
  }
  return null;
}

export async function detectBetterBibTeX(z: any): Promise<Json> {
  let addon: any = null;
  let addonManagerChecked = false;
  try {
    const manager = (globalThis as any).AddonManager;
    if (manager && typeof manager.getAddonByID === "function") {
      addonManagerChecked = true;
      addon = await manager.getAddonByID(BETTER_BIBTEX_ADDON_ID);
    }
  } catch {
    addon = null;
  }
  const api = z && typeof z === "object" ? z.BetterBibTeX : undefined;
  const apiPresent = !!api && typeof api === "object";
  const base = {
    addonID: BETTER_BIBTEX_ADDON_ID,
    addonManagerChecked,
    apiObjectPresent: apiPresent,
  };
  if (!addon && !apiPresent) {
    return {
      ...base,
      status: "absent" as BetterBibTeXStatus,
      installed: false,
      enabled: false,
      compatible: null,
      interfaceAvailable: false,
      interfaceKind: null,
      reason: "plugin_not_installed",
    };
  }
  let installed = apiPresent;
  let enabled = apiPresent;
  let compatible: boolean | null = null;
  if (addon) {
    installed = true;
    compatible =
      typeof addon.isCompatible === "boolean"
        ? addon.isCompatible
        : !addon.appDisabled;
    const active =
      addon.isActive !== undefined
        ? addon.isActive !== false
        : !addon.userDisabled && !addon.appDisabled;
    enabled = !addon.appDisabled && !addon.userDisabled && active;
    if (compatible === false || addon.appDisabled === true) {
      return {
        ...base,
        status: "incompatible" as BetterBibTeXStatus,
        installed: true,
        enabled: false,
        compatible: false,
        interfaceAvailable: false,
        interfaceKind: null,
        reason: "plugin_incompatible",
      };
    }
    if (!enabled) {
      return {
        ...base,
        status: "disabled" as BetterBibTeXStatus,
        installed: true,
        enabled: false,
        compatible,
        interfaceAvailable: false,
        interfaceKind: null,
        reason: "plugin_disabled",
      };
    }
  }
  const iface = detectInterface(api);
  if (!iface) {
    return {
      ...base,
      status: "not_ready" as BetterBibTeXStatus,
      installed,
      enabled,
      compatible,
      interfaceAvailable: false,
      interfaceKind: null,
      reason: apiPresent ? "interface_unavailable" : "plugin_object_missing",
    };
  }
  return {
    ...base,
    status: "available" as BetterBibTeXStatus,
    installed,
    enabled,
    compatible,
    interfaceAvailable: true,
    interfaceKind: iface.kind,
    reason: null,
  };
}

async function readKeyFromInterface(api: any, kind: string, item: any): Promise<string | null> {
  try {
    let value: any;
    if (kind === "key_manager_get") {
      value = api.KeyManager.get(item.id, {});
      if (value && typeof value.then === "function") value = await value;
      if (value && typeof value === "object" && typeof value.citekey === "string") {
        value = value.citekey;
      }
    } else if (kind === "citekey_function") {
      value = api.citekey(item, "");
      if (value && typeof value.then === "function") value = await value;
    }
    if (typeof value === "string" && value.trim().length > 0 && value.length <= 200) {
      return value.trim();
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Native BibTeX export parsing (in-memory only)
// ---------------------------------------------------------------------------

export function parseBibtexEntries(text: string): Array<{
  type: string;
  key: string;
  title: string | null;
  author: string | null;
  year: string | null;
}> {
  const entries: Array<{
    type: string;
    key: string;
    title: string | null;
    author: string | null;
    year: string | null;
  }> = [];
  let index = 0;
  while (index < text.length) {
    const at = text.indexOf("@", index);
    if (at < 0) break;
    const head = /^@([A-Za-z]+)\s*\{\s*([^,\s{}]+)\s*,/.exec(text.slice(at));
    if (!head) {
      index = at + 1;
      continue;
    }
    const type = head[1];
    const key = head[2];
    let cursor = at + head[0].length;
    let depth = 1;
    const bodyStart = cursor;
    while (cursor < text.length && depth > 0) {
      const ch = text[cursor];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      cursor++;
    }
    const body = text.slice(bodyStart, cursor - 1);
    const field = (name: string): string | null => {
      const re = new RegExp("(?:^|[,{\\s])" + name + "\\s*=\\s*", "i");
      const match = re.exec(body);
      if (!match) return null;
      let pos = match.index + match[0].length;
      while (pos < body.length && /\s/.test(body[pos])) pos++;
      if (body[pos] === "{") {
        let d = 1;
        const start = pos + 1;
        pos++;
        while (pos < body.length && d > 0) {
          if (body[pos] === "{") d++;
          else if (body[pos] === "}") d--;
          pos++;
        }
        return body.slice(start, pos - 1);
      }
      if (body[pos] === '"') {
        const start = pos + 1;
        pos++;
        while (pos < body.length && body[pos] !== '"') pos++;
        return body.slice(start, pos);
      }
      const start = pos;
      while (pos < body.length && !/[,}\s]/.test(body[pos])) pos++;
      return body.slice(start, pos);
    };
    entries.push({
      type,
      key,
      title: field("title"),
      author: field("author"),
      year: field("year") ?? field("date"),
    });
    index = cursor;
  }
  return entries;
}

function normalizeTitle(value: unknown): string {
  return String(value ?? "")
    .replace(/[{}]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

async function nativeBibtexExport(
  libraryID: number,
  itemKeys: string[],
): Promise<
  | { available: true; translatorId: string; textDigest: string; entryCount: number; text: string }
  | { available: false; reason: string }
> {
  try {
    const result = await handleLibraryCite({
      action: "export",
      format: "bibtex",
      libraryID,
      itemKeys,
    });
    if (!result || typeof result.exportedText !== "string") {
      return { available: false, reason: "native_export_empty" };
    }
    return {
      available: true,
      translatorId: NATIVE_BIBTEX_TRANSLATOR_ID,
      textDigest: sha256Hex(result.exportedText).slice(0, 32),
      entryCount: parseBibtexEntries(result.exportedText).length,
      text: result.exportedText,
    };
  } catch (error) {
    const code =
      error && typeof (error as any).code === "string" ? (error as any).code : "native_export_failed";
    return { available: false, reason: code };
  }
}

function normalizeAuthorToken(value: unknown): string {
  return String(value ?? "")
    .replace(/[{}]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function itemAuthorYear(item: any): { author: string; year: string } {
  let author = "";
  try {
    const creators = typeof item.getCreators === "function" ? item.getCreators() : [];
    if (Array.isArray(creators) && creators.length) {
      const first = creators[0];
      if (first && typeof first === "object") {
        author = normalizeAuthorToken(
          first.lastName || first.name || first.firstName || "",
        );
      }
    }
  } catch {
    author = "";
  }
  let year = "";
  try {
    const date = String(item.getField("date") ?? "");
    const match = /(1[5-9]\d\d|20\d\d|21\d\d)/.exec(date);
    if (match) year = match[1];
  } catch {
    year = "";
  }
  return { author, year };
}

function entryAuthorYear(entry: ReturnType<typeof parseBibtexEntries>[number]): {
  author: string;
  year: string;
} {
  const rawAuthor = String(entry.author ?? "").split(/\s+and\s+/i)[0] ?? "";
  const primary = rawAuthor.includes(",") ? rawAuthor.split(",")[0] : rawAuthor.split(/\s+/).at(-1) ?? rawAuthor;
  const author = normalizeAuthorToken(primary);
  const match = /(1[5-9]\d\d|20\d\d|21\d\d)/.exec(String(entry.year ?? ""));
  return { author, year: match ? match[1] : "" };
}

function mapNativeEntries(
  items: any[],
  entries: ReturnType<typeof parseBibtexEntries>,
): Map<string, string> {
  const parsedEntries = entries.map((entry) => ({
    key: entry.key,
    title: normalizeTitle(entry.title),
    ...entryAuthorYear(entry),
  }));
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  const itemInfos = items.map((item) => {
    let title = "";
    try {
      title = normalizeTitle(item.getField("title"));
    } catch {
      title = "";
    }
    return { item, title, ...itemAuthorYear(item) };
  });
  const passes: Array<(it: typeof itemInfos[number], en: typeof parsedEntries[number]) => boolean> = [
    (it, en) => !!it.title && !!it.author && !!it.year && it.title === en.title && it.author === en.author && it.year === en.year,
    (it, en) => !!it.title && !!it.year && it.title === en.title && it.year === en.year,
    (it, en) => !!it.title && !!it.author && it.title === en.title && it.author === en.author,
    (it, en) => !!it.title && it.title === en.title,
  ];
  for (const predicate of passes) {
    for (const info of itemInfos) {
      if (mapped.has(info.item.key)) continue;
      const match = parsedEntries.find((en) => !used.has(en.key) && predicate(info, en));
      if (match) {
        mapped.set(info.item.key, match.key);
        used.add(match.key);
      }
    }
  }
  // Remaining items are matched by export order when the counts agree.
  if (mapped.size < items.length) {
    const remainingEntries = entries.filter((entry) => !used.has(entry.key));
    const remainingItems = items.filter((item) => !mapped.has(item.key));
    if (remainingEntries.length === remainingItems.length) {
      remainingItems.forEach((item, i) => {
        mapped.set(item.key, remainingEntries[i].key);
        used.add(remainingEntries[i].key);
      });
    }
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleCitationKeys(input: unknown): Promise<Json> {
  const args = assertStrictObject(input, [
    "action",
    "libraryID",
    "libraryRef",
    "itemKeys",
    "checkCrossLibrary",
  ]);
  const action = (args.action ?? (hasOwn(args, "itemKeys") ? "compare" : "status")) as string;
  if (!["status", "read", "compare"].includes(action)) {
    researchFail("invalid_request", "action must be status, read or compare");
  }
  if (hasOwn(args, "checkCrossLibrary") && typeof args.checkCrossLibrary !== "boolean") {
    researchFail("invalid_request", "checkCrossLibrary must be boolean");
  }
  const z = (globalThis as any).Zotero;
  const plugin = await detectBetterBibTeX(z);

  if (action === "status") {
    if (hasOwn(args, "libraryID") || hasOwn(args, "libraryRef") || hasOwn(args, "itemKeys")) {
      researchFail("invalid_request", "status accepts no library or item parameters");
    }
    return {
      success: true,
      readOnly: true,
      executed: false,
      networkUsed: false,
      action: "status",
      betterBibTeX: plugin,
      source: plugin.status === "available" ? "better_bibtex" : "none",
      fallbackAvailable: true,
      nativeExportPreserved: true,
      keyMutation: false,
    };
  }

  const libraryID = resolveResearchLibrary(args);
  const items = await getAllActiveItems(z, libraryID);
  const byKey = new Map(items.map((item) => [item.key, item]));
  let requestedKeys: string[];
  if (hasOwn(args, "itemKeys")) {
    requestedKeys = parseKeyList(args.itemKeys, "itemKeys", 1, 100);
  } else {
    requestedKeys = items
      .filter((item) => typeof item.isRegularItem === "function" && item.isRegularItem())
      .map((item) => item.key as string)
      .sort()
      .slice(0, 100);
    if (!requestedKeys.length) {
      researchFail("invalid_request", "no regular items available in the selected library");
    }
  }

  const located: Array<{ itemKey: string; item: any | null; reason?: string }> = [];
  for (const key of requestedKeys) {
    const item = byKey.get(key);
    if (!item) {
      located.push({ itemKey: key, item: null, reason: "not_found_or_trashed" });
    } else if (!(typeof item.isRegularItem === "function" && item.isRegularItem())) {
      located.push({ itemKey: key, item: null, reason: "not_regular_item" });
    } else {
      located.push({ itemKey: key, item });
    }
  }
  const resolvedItems = located
    .filter((row) => row.item)
    .map((row) => row.item);
  for (const item of resolvedItems) {
    await ensureItemLoaded(item);
  }

  let source: "better_bibtex" | "native_export" | "none" = "none";
  let interfaceKind: string | null = null;
  let bbtResults: Map<string, string | null> | null = null;
  let bbtReason: string | null = null;
  if (plugin.status === "available") {
    source = "better_bibtex";
    interfaceKind = plugin.interfaceKind;
    bbtResults = new Map();
    const api = z.BetterBibTeX;
    let failures = 0;
    for (const item of resolvedItems) {
      const value = await readKeyFromInterface(api, plugin.interfaceKind, item);
      bbtResults.set(item.key, value);
      if (value === null) failures++;
    }
    if (resolvedItems.length > 0 && failures === resolvedItems.length) {
      // The interface exists but produced no usable key at all: treat as not
      // ready rather than silently fabricating or switching meaning.
      source = "native_export";
      interfaceKind = null;
      bbtResults = null;
      bbtReason = "interface_returned_no_keys";
      plugin.status = "not_ready";
      plugin.reason = bbtReason;
      plugin.interfaceAvailable = true;
    }
  }

  const keyEntries: Json[] = [];
  let nativeAvailable = action === "compare";
  let nativeMap = new Map<string, string>();
  let nativeInfo: Json = { performed: false, available: null };
  if (source === "better_bibtex" && bbtResults) {
    for (const row of located) {
      if (!row.item) {
        keyEntries.push({
          itemKey: row.itemKey,
          key: null,
          status: "unavailable",
          reason: row.reason,
          source: "better_bibtex",
        });
        continue;
      }
      const key = bbtResults.get(row.itemKey) ?? null;
      if (key) {
        keyEntries.push({
          itemKey: row.itemKey,
          key,
          status: "ok",
          reason: null,
          source: "better_bibtex",
        });
      } else {
        keyEntries.push({
          itemKey: row.itemKey,
          key: null,
          status: "missing_key",
          reason: "interface_returned_no_key",
          source: "better_bibtex",
        });
      }
    }
  } else {
    // Native export fallback (also used for compare when BBT is unavailable).
    if (plugin.status !== "available" && !bbtReason) {
      bbtReason = plugin.reason;
    }
    let nativeResult: Awaited<ReturnType<typeof nativeBibtexExport>> | null = null;
    if (resolvedItems.length > 0) {
      nativeResult = await nativeBibtexExport(
        libraryID,
        resolvedItems.map((item) => item.key as string),
      );
    }
    if (nativeResult && nativeResult.available) {
      const entries = parseBibtexEntries(nativeResult.text);
      nativeMap = mapNativeEntries(resolvedItems, entries);
      nativeInfo = {
        performed: true,
        available: true,
        translatorId: nativeResult.translatorId,
        entryCount: nativeResult.entryCount,
        textDigest: nativeResult.textDigest,
      };
      for (const row of located) {
        if (!row.item) {
          keyEntries.push({
            itemKey: row.itemKey,
            key: null,
            status: "unavailable",
            reason: row.reason,
            source: "native_export",
          });
          continue;
        }
        const key = nativeMap.get(row.itemKey) ?? null;
        keyEntries.push({
          itemKey: row.itemKey,
          key,
          status: key ? "ok" : "missing_key",
          reason: key ? null : "no_native_bibtex_entry",
          source: "native_export",
        });
      }
      if (source === "none") source = "native_export";
      nativeAvailable = true;
    } else {
      nativeInfo = {
        performed: resolvedItems.length > 0,
        available: false,
        reason: nativeResult && !nativeResult.available ? nativeResult.reason : "no_regular_items",
      };
      nativeAvailable = false;
      for (const row of located) {
        keyEntries.push({
          itemKey: row.itemKey,
          key: null,
          status: "unavailable",
          reason: row.item ? "key_source_unavailable" : row.reason,
          source: "none",
        });
      }
    }
  }

  // Duplicate keys inside the requested batch.
  const byCiteKey = new Map<string, string[]>();
  for (const row of keyEntries) {
    if (row.status !== "ok" || !row.key) continue;
    const list = byCiteKey.get(row.key) ?? [];
    list.push(row.itemKey);
    byCiteKey.set(row.key, list);
  }
  const duplicateKeys = [...byCiteKey.entries()]
    .filter(([, keys]) => keys.length > 1)
    .map(([key, keys]) => ({ key, itemKeys: keys.slice().sort() }));

  // Cross-library duplicate detection (only with a verified BBT interface).
  const crossLibraryDuplicates: Json[] = [];
  let crossLibraryChecked = false;
  let crossLibraryReason: string | null = null;
  const wantCross = args.checkCrossLibrary !== false && action === "compare";
  if (wantCross) {
    if (plugin.status === "available" && interfaceKind && bbtResults) {
      try {
        const libsApi = z.Libraries;
        const allLibs =
          libsApi && typeof libsApi.getAll === "function" ? libsApi.getAll() : null;
        if (Array.isArray(allLibs)) {
          crossLibraryChecked = true;
          const ownKeys = new Set(
            keyEntries.filter((row) => row.status === "ok").map((row) => row.key),
          );
          for (const lib of allLibs) {
            const otherID = lib && typeof lib.libraryID === "number" ? lib.libraryID : null;
            if (!otherID || otherID === libraryID) continue;
            if (lib.onlyLocal || lib.onlySyncable) continue;
            let otherItems: any[] = [];
            try {
              otherItems = await getAllActiveItems(z, otherID);
            } catch {
              continue;
            }
            const seen = new Set<string>();
            for (const other of otherItems.slice(0, 2000)) {
              if (!(typeof other.isRegularItem === "function" && other.isRegularItem())) continue;
              const k = await readKeyFromInterface(z.BetterBibTeX, interfaceKind, other);
              if (!k || !ownKeys.has(k) || seen.has(k)) continue;
              seen.add(k);
              crossLibraryDuplicates.push({
                key: k,
                itemKeys: [
                  ...keyEntries
                    .filter((row) => row.key === k && row.status === "ok")
                    .map((row) => row.itemKey),
                  other.key,
                ].sort(),
                libraryIDs: [libraryID, otherID],
              });
            }
          }
        } else {
          crossLibraryReason = "libraries_api_unavailable";
        }
      } catch {
        crossLibraryChecked = false;
        crossLibraryReason = "cross_library_lookup_failed";
      }
    } else {
      crossLibraryReason = "requires_better_bibtex_interface";
    }
  }

  const result: Json = {
    success: true,
    readOnly: true,
    executed: false,
    networkUsed: false,
    keyMutation: false,
    action,
    libraryID,
    betterBibTeX: plugin,
    source,
    fallback: source === "native_export" && plugin.status !== "available",
    fallbackReason: source === "native_export" && plugin.status !== "available" ? bbtReason : null,
    nativeExportPreserved: true,
    interfaceKind,
    requestedCount: requestedKeys.length,
    keyCount: keyEntries.filter((row) => row.status === "ok").length,
    missingKeyCount: keyEntries.filter((row) => row.status !== "ok").length,
    keys: keyEntries,
    duplicateKeys,
    crossLibraryChecked,
    crossLibraryReason,
    crossLibraryDuplicates,
    nativeExport: nativeInfo,
  };

  if (action === "compare" && source === "better_bibtex" && resolvedItems.length > 0) {
    const nativeResult = await nativeBibtexExport(
      libraryID,
      resolvedItems.map((item) => item.key as string),
    );
    if (nativeResult.available) {
      const entries = parseBibtexEntries(nativeResult.text);
      nativeMap = mapNativeEntries(resolvedItems, entries);
      Object.assign(nativeInfo, {
        performed: true,
        available: true,
        translatorId: nativeResult.translatorId,
        entryCount: nativeResult.entryCount,
        textDigest: nativeResult.textDigest,
      });
      nativeAvailable = true;
    } else {
      Object.assign(nativeInfo, {
        performed: true,
        available: false,
        reason: nativeResult.reason,
      });
      nativeAvailable = false;
    }
  }

  if (action === "compare") {
    const mismatches: Json[] = [];
    if (source === "better_bibtex" && bbtResults) {
      if (nativeAvailable) {
        for (const row of located) {
          if (!row.item) continue;
          const bbtKey = bbtResults.get(row.itemKey) ?? null;
          const nativeKey = nativeMap.get(row.itemKey) ?? null;
          if (bbtKey && nativeKey && bbtKey !== nativeKey) {
            mismatches.push({
              itemKey: row.itemKey,
              reason: "key_differs",
              betterBibTeXKeyPresent: true,
              nativeKeyPresent: true,
            });
          } else if (bbtKey && !nativeKey) {
            mismatches.push({
              itemKey: row.itemKey,
              reason: "native_entry_unmatched",
              betterBibTeXKeyPresent: true,
              nativeKeyPresent: false,
            });
          } else if (!bbtKey && nativeKey) {
            mismatches.push({
              itemKey: row.itemKey,
              reason: "better_bibtex_key_missing",
              betterBibTeXKeyPresent: false,
              nativeKeyPresent: true,
            });
          } else if (!bbtKey && !nativeKey) {
            mismatches.push({
              itemKey: row.itemKey,
              reason: "both_keys_missing",
              betterBibTeXKeyPresent: false,
              nativeKeyPresent: false,
            });
          }
        }
        const resolvedCount = located.filter((row) => row.item).length;
        result.comparison = {
          performed: true,
          consistent: mismatches.length === 0,
          compared: resolvedCount,
          matched: resolvedCount - mismatches.length,
          mismatches,
          nativeExportAvailable: true,
        };
      } else {
        result.comparison = {
          performed: false,
          consistent: null,
          compared: 0,
          matched: 0,
          mismatches: [],
          nativeExportAvailable: false,
          reason: "native_export_unavailable",
        };
      }
    } else {
      result.comparison = {
        performed: false,
        consistent: null,
        compared: 0,
        matched: 0,
        mismatches: [],
        nativeExportAvailable: nativeAvailable,
        reason: bbtReason ?? "better_bibtex_unavailable",
        note: "Keys reported here come from the Zotero native BibTeX export only.",
      };
    }
  }

  result.resultDigest = jsonDigest({
    libraryID,
    source,
    keys: keyEntries.map((row) => [row.itemKey, row.key, row.status, row.source]),
    duplicateKeys,
  });
  return result;
}
