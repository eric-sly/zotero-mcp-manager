/**
 * 2.3d AI4Paper-safe handoff candidates (read-only).
 *
 * - Protects existing notes, attachments and status tags: this module only
 *   reads them and returns a comparable digest snapshot. Nothing is written.
 * - Returns structured candidates for an explicit library and key list with
 *   minimal fields, source, selection reasons and unavailable reasons.
 * - Deduplicates repeated keys and duplicate DOI / normalized title+year
 *   candidates.
 * - Never sends data to any external service, never triggers billing and
 *   works independently of whether AI4Paper is installed or enabled.
 */

import {
  assertStrictObject,
  boundedInt,
  ensureItemLoaded,
  getAllActiveItems,
  hasOwn,
  itemTags,
  jsonDigest,
  parseKeyList,
  researchFail,
  resolveResearchLibrary,
  sha256Hex,
} from "./researchSupport";

type Json = Record<string, any>;

export const PROTECTED_STATUS_TAGS = ["#MinerU-Parse", "#MinerU-Parsed"] as const;

function safeField(item: any, field: string): string {
  try {
    const value = item.getField(field);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function firstCreator(item: any): string | null {
  try {
    const creators =
      typeof item.getCreators === "function" ? item.getCreators() : [];
    if (!Array.isArray(creators) || !creators.length) return null;
    const first = creators[0];
    if (!first || typeof first !== "object") return null;
    const value =
      (typeof first.lastName === "string" && first.lastName.trim()) ||
      (typeof first.name === "string" && first.name.trim()) ||
      (typeof first.firstName === "string" && first.firstName.trim()) ||
      "";
    return value ? String(value).slice(0, 80) : null;
  } catch {
    return null;
  }
}

function yearOf(item: any): string | null {
  const date = safeField(item, "date");
  const match = /(1[5-9]\d\d|20\d\d|21\d\d)/.exec(date);
  return match ? match[1] : null;
}

function normText(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function noteContent(item: any): string {
  try {
    const note = item.getNote();
    return typeof note === "string" ? note : "";
  } catch {
    return "";
  }
}

async function buildProtectedSnapshot(
  parents: any[],
  childrenByParent: Map<number, any[]>,
): Promise<Json> {
  const records: Json[] = [];
  let totalNotes = 0;
  let totalAttachments = 0;
  let totalStatusTags = 0;
  for (const parent of parents) {
    await ensureItemLoaded(parent);
    const children = childrenByParent.get(parent.id) ?? [];
    for (const child of children) {
      await ensureItemLoaded(child);
    }
    const noteRows: string[] = [];
    const attachmentRows: string[] = [];
    const statusTags: string[] = [];
    for (const tag of itemTags(parent)) {
      if ((PROTECTED_STATUS_TAGS as readonly string[]).includes(tag)) {
        statusTags.push("item:" + tag);
      }
    }
    for (const child of children) {
      const childTags = itemTags(child).filter((tag) =>
        (PROTECTED_STATUS_TAGS as readonly string[]).includes(tag),
      );
      for (const tag of childTags) statusTags.push(child.key + ":" + tag);
      if (typeof child.isNote === "function" && child.isNote()) {
        noteRows.push(child.key + ":" + sha256Hex(noteContent(child)));
      } else if (typeof child.isAttachment === "function" && child.isAttachment()) {
        let filename = "";
        let contentType = "";
        try {
          filename = String(child.attachmentFilename ?? "");
        } catch {
          filename = "";
        }
        try {
          contentType = String(child.attachmentContentType ?? "");
        } catch {
          contentType = "";
        }
        attachmentRows.push(
          child.key + ":" + sha256Hex(contentType + "\u0000" + filename),
        );
      }
    }
    noteRows.sort();
    attachmentRows.sort();
    statusTags.sort();
    totalNotes += noteRows.length;
    totalAttachments += attachmentRows.length;
    totalStatusTags += statusTags.length;
    records.push({
      itemKey: parent.key,
      notes: noteRows.length,
      attachments: attachmentRows.length,
      statusTags: statusTags.length,
      digest: jsonDigest({ noteRows, attachmentRows, statusTags }),
    });
  }
  records.sort((a, b) => (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0));
  return {
    itemCount: records.length,
    notes: totalNotes,
    attachments: totalAttachments,
    statusTags: totalStatusTags,
    statusTagNames: PROTECTED_STATUS_TAGS.slice(),
    digest: jsonDigest(records),
    items: records,
    mode: "read_only_snapshot",
  };
}

export async function handleHandoffCandidates(input: unknown): Promise<Json> {
  const args = assertStrictObject(input, [
    "action",
    "libraryID",
    "libraryRef",
    "itemKeys",
    "maxCandidates",
  ]);
  const action = (args.action ?? "candidates") as string;
  if (action !== "candidates" && action !== "protect") {
    researchFail("invalid_request", "action must be candidates or protect");
  }
  if (action === "candidates" && !hasOwn(args, "itemKeys")) {
    researchFail("invalid_request", "itemKeys is required for candidates");
  }
  const maxCandidates = boundedInt(args.maxCandidates, "maxCandidates", 1, 100, 20);
  const libraryID = resolveResearchLibrary(args);
  const requestedKeys = hasOwn(args, "itemKeys")
    ? parseKeyList(args.itemKeys, "itemKeys", 1, 100)
    : [];
  const z = (globalThis as any).Zotero;
  const active = await getAllActiveItems(z, libraryID);
  const byKey = new Map(active.map((item) => [item.key, item]));
  const childrenByParent = new Map<number, any[]>();
  for (const item of active) {
    if (item.parentID) {
      const list = childrenByParent.get(item.parentID) ?? [];
      list.push(item);
      childrenByParent.set(item.parentID, list);
    }
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  const isRegular = (item: any) =>
    typeof item.isRegularItem === "function" && item.isRegularItem();

  // Targets for the protected snapshot: requested regular items, or every
  // active regular item in the library for protect-without-keys.
  let snapshotParents: any[];
  if (requestedKeys.length) {
    snapshotParents = requestedKeys
      .map((key) => byKey.get(key))
      .filter((item) => item && isRegular(item));
  } else {
    snapshotParents = active.filter(isRegular);
  }
  const protectedSnapshot = await buildProtectedSnapshot(snapshotParents, childrenByParent);

  if (action === "protect") {
    return {
      success: true,
      readOnly: true,
      executed: false,
      networkUsed: false,
      externalCalls: 0,
      billingTasks: 0,
      ai4paperRequired: false,
      action: "protect",
      libraryID,
      protected: protectedSnapshot,
      notesModified: 0,
      attachmentsModified: 0,
      tagsModified: 0,
    };
  }

  const candidates: Json[] = [];
  const deduplicated: Json[] = [];
  const unavailable: Json[] = [];
  const seenDoi = new Map<string, string>();
  const seenTitleYear = new Map<string, string>();
  let overLimit = 0;

  for (const key of requestedKeys) {
    const item = byKey.get(key);
    if (!item) {
      let reason = "not_found";
      try {
        const found = await z.Items.getByLibraryAndKeyAsync(libraryID, key);
        if (found && found.deleted) reason = "in_trash";
      } catch {
        reason = "lookup_failed";
      }
      unavailable.push({ itemKey: key, reason });
      continue;
    }
    if (!isRegular(item)) {
      unavailable.push({ itemKey: key, reason: "not_regular_item" });
      continue;
    }
    const title = safeField(item, "title").trim();
    const doi = safeField(item, "DOI").trim().toLowerCase();
    const year = yearOf(item);
    const normalizedTitle = normText(title);
    const titleKey = normalizedTitle ? normalizedTitle + "|" + (year ?? "") : "";
    const duplicateOf =
      (doi && seenDoi.get(doi)) || (titleKey && seenTitleYear.get(titleKey)) || null;
    if (duplicateOf) {
      deduplicated.push({
        itemKey: key,
        duplicateOf,
        reason: "duplicate_candidate",
      });
      continue;
    }
    if (candidates.length >= maxCandidates) {
      overLimit++;
      continue;
    }
    if (doi) seenDoi.set(doi, key);
    if (titleKey) seenTitleYear.set(titleKey, key);
    const children = childrenByParent.get(item.id) ?? [];
    const attachments = children.filter(
      (child) => typeof child.isAttachment === "function" && child.isAttachment(),
    );
    const notes = children.filter(
      (child) => typeof child.isNote === "function" && child.isNote(),
    );
    const hasPdf = attachments.some((att) => {
      try {
        if (typeof att.isPDFAttachment === "function" && att.isPDFAttachment()) return true;
      } catch {
        // ignore
      }
      return /\.pdf$/i.test(String(att.attachmentFilename ?? ""));
    });
    const hasMarkdown = attachments.some(
      (att) =>
        /^(text\/(x-)?markdown)(;|$)/i.test(String(att.attachmentContentType ?? "")) ||
        /\.(md|markdown)$/i.test(String(att.attachmentFilename ?? "")),
    );
    const reasonCodes = ["explicit_key_request"];
    if (hasPdf) reasonCodes.push("has_pdf_attachment");
    if (hasMarkdown) reasonCodes.push("has_markdown_attachment");
    if (notes.length) reasonCodes.push("has_notes");
    if (itemTags(item).length) reasonCodes.push("has_tags");
    const entry: Json = {
      itemKey: item.key,
      itemType: typeof item.itemType === "string" ? item.itemType : null,
      title: title.slice(0, 500),
      firstCreator: firstCreator(item),
      year,
      source: { libraryID, itemKey: item.key, origin: "zotero_library" },
      reasonCodes,
      available: true,
    };
    if (doi) entry.doi = doi;
    candidates.push(entry);
  }

  return {
    success: true,
    readOnly: true,
    executed: false,
    networkUsed: false,
    externalCalls: 0,
    billingTasks: 0,
    ai4paperRequired: false,
    action: "candidates",
    libraryID,
    requestedCount: requestedKeys.length,
    candidateCount: candidates.length,
    maxCandidates,
    candidates,
    deduplicated,
    unavailable,
    truncatedCount: overLimit,
    protected: protectedSnapshot,
    notesModified: 0,
    attachmentsModified: 0,
    tagsModified: 0,
  };
}
