import type { Emit } from "./auditOrganization";

type Read<T = any> = { ok: true; value: T } | { ok: false };
type Snapshot = {
  key: string;
  type: string | null;
  fields: Record<string, Read>;
  creators: Read<any[]>;
  titleKey: string;
  year: string | null;
  authorKey: string | null;
  doiKey: string | null;
};

function read(target: any, name: string): Read {
  try {
    if (target == null) return { ok: false };
    return { ok: true, value: target[name] };
  } catch { return { ok: false }; }
}

function call(target: any, name: string, args: any[] = []): Read {
  const method = read(target, name);
  if (!method.ok || typeof method.value !== "function") return { ok: false };
  try { return { ok: true, value: method.value.apply(target, args) }; }
  catch { return { ok: false }; }
}

function text(value: any): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeTitle(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function normalizeDoi(value: string): string | null {
  let doi = value.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi\s*:\s*/i, "").trim();
  doi = doi.replace(/[.,;]+$/, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
}

function applicable(z: any, type: string | null, field: string): boolean | null {
  if (!type) return null;
  try {
    const types = z?.ItemTypes;
    const fields = z?.ItemFields;
    if (!types || !fields || typeof types.getID !== "function" || typeof fields.getID !== "function" || typeof fields.isValidForType !== "function") return null;
    const typeID = types.getID(type);
    const fieldID = fields.getID(field);
    if (!typeID || !fieldID) return null;
    return fields.isValidForType(fieldID, typeID) === true;
  } catch { return null; }
}

function creatorHasAuthor(creators: any[]): boolean {
  return creators.some(c => {
    const role = text(c?.creatorType);
    return (role === "author" || c?.creatorTypeID === 1) && Boolean(text(c?.name) || text(c?.firstName) || text(c?.lastName));
  });
}

function extraDoi(extra: string): string | null {
  const match = extra.match(/(?:^|\n)\s*DOI\s*:\s*([^\r\n]+)/i);
  return match ? normalizeDoi(match[1]) : null;
}

function boundedKeys(keys: string[]): string[] { return keys.slice(0, 20); }
function addIndex(index: Map<string, string[]>, key: string, itemKey: string): void {
  const values = index.get(key);
  if (values) values.push(itemKey);
  else index.set(key, [itemKey]);
}

export type AuditMetadataIndex = {
  doiGroups: Map<string, string[]>;
  titleYearGroups: Map<string, string[]>;
  titleAuthorGroups: Map<string, string[]>;
  doiTitleVariants: Map<string, Map<string, string>>;
};

function buildSnapshot(item: any, key: string, includeSelected: boolean): Snapshot {
  const tr = includeSelected ? read(item, "itemType") : { ok: true as const, value: null };
  const type = tr.ok && typeof tr.value === "string" ? tr.value : null;
  const fieldsToRead = includeSelected ? ["title", "date", "abstractNote", "DOI", "extra"] : ["title", "date", "DOI"];
  const values: Record<string, Read> = {};
  for (const field of fieldsToRead) values[field] = call(item, "getField", [field]);
  const jsonCreators = call(item, "getCreatorsJSON");
  const cr = jsonCreators.ok && Array.isArray(jsonCreators.value) ? jsonCreators : call(item, "getCreators");
  const title = values.title.ok ? text(values.title.value) : null;
  const date = values.date.ok ? text(values.date.value) : null;
  const author = cr.ok && Array.isArray(cr.value) ? cr.value.find(c => (c?.creatorType === "author" || c?.creatorTypeID === 1) && (text(c?.name) || text(c?.firstName) || text(c?.lastName))) : null;
  return {
    key,
    type,
    fields: values,
    creators: cr.ok && Array.isArray(cr.value) ? cr : { ok: false },
    titleKey: title ? normalizeTitle(title) : "",
    year: date?.match(/\b\d{4}\b/)?.[0] ?? null,
    authorKey: author ? normalizeTitle([author.name, author.firstName, author.lastName].filter(Boolean).join(" ")) : null,
    doiKey: values.DOI.ok && text(values.DOI.value) ? normalizeDoi(text(values.DOI.value)!) : null,
  };
}

function buildDuplicateIndex(snapshots: Snapshot[]): AuditMetadataIndex {
  const doiGroups = new Map<string, string[]>();
  const titleYearGroups = new Map<string, string[]>();
  const titleAuthorGroups = new Map<string, string[]>();
  const doiTitleVariants = new Map<string, Map<string, string>>();
  for (const s of snapshots) {
    const normalizedDoi = s.doiKey;
    if (normalizedDoi) {
      addIndex(doiGroups, normalizedDoi, s.key);
      if (s.titleKey) {
        let variants = doiTitleVariants.get(normalizedDoi);
        if (!variants) { variants = new Map(); doiTitleVariants.set(normalizedDoi, variants); }
        if (!variants.has(s.titleKey)) variants.set(s.titleKey, s.key);
      }
    }
    if (s.titleKey.length >= 8 && s.year) {
      const key = `${s.titleKey}\u0000${s.year}`;
      addIndex(titleYearGroups, key, s.key);
    }
    if (s.titleKey.length >= 8 && s.authorKey) {
      const key = `${s.titleKey}\u0000${s.authorKey}`;
      addIndex(titleAuthorGroups, key, s.key);
    }
  }
  return { doiGroups, titleYearGroups, titleAuthorGroups, doiTitleVariants };
}

/** Precompute peer duplicate lookup tables for a fixed library snapshot. */
export function buildAuditMetadataIndex(all: any[]): AuditMetadataIndex {
  const peerSnaps: Snapshot[] = [];
  for (const item of all) {
    const kr = read(item, "key");
    if (!kr.ok || typeof kr.value !== "string" || !kr.value) continue;
    const regular = call(item, "isRegularItem");
    if (!regular.ok || regular.value !== true) continue;
    peerSnaps.push(buildSnapshot(item, kr.value, false));
  }
  return buildDuplicateIndex(peerSnaps);
}

/** Read-only metadata completeness, conflict and evidence-backed duplicate signals. */
export function auditMetadata(
  z: any,
  all: any[],
  selected: Set<string>,
  emit: Emit,
  precomputedIndex?: AuditMetadataIndex,
): void {
  const selectedSnapshots: Snapshot[] = [];
  const allSnapshots: Snapshot[] = [];

  for (const item of all) {
    const kr = read(item, "key");
    if (!kr.ok || typeof kr.value !== "string" || !kr.value) continue;
    const isSelected = selected.has(kr.value);
    if (precomputedIndex && !isSelected) continue;
    const regular = call(item, "isRegularItem");
    if (!regular.ok || regular.value !== true) continue;
    const snap = buildSnapshot(item, kr.value, isSelected);
    if (isSelected) selectedSnapshots.push(snap);
    if (!precomputedIndex) allSnapshots.push(snap);
  }

  const { doiGroups, titleYearGroups, titleAuthorGroups, doiTitleVariants } =
    precomputedIndex ?? buildDuplicateIndex(allSnapshots);

  for (const s of selectedSnapshots) {
    const missing: string[] = [];
    const unreadable: string[] = [];
    for (const field of ["title", "date", "abstractNote"] as const) {
      const applicableField = applicable(z, s.type, field);
      if (applicableField === false) continue;
      if (applicableField === null || !s.fields[field].ok || typeof s.fields[field].value !== "string") {
        unreadable.push(field);
      } else if (!text(s.fields[field].value)) missing.push(field);
    }
    // Zotero 11 supports DOI on books and theses too. Absence there is normal.
    const doiApplicable = s.type === "journalArticle" || s.type === "conferencePaper"
      ? applicable(z, s.type, "DOI") : false;
    if (doiApplicable === true) {
      if (!s.fields.DOI.ok || typeof s.fields.DOI.value !== "string") unreadable.push("DOI");
      else if (!text(s.fields.DOI.value)) missing.push("DOI");
    } else if (doiApplicable === null) unreadable.push("DOI_applicability");
    if (!s.creators.ok) unreadable.push("creators");
    else if (!creatorHasAuthor(s.creators.value)) missing.push("author");

    if (missing.length) emit(s.key, "metadata_missing", { fields: missing, itemType: s.type }, "Review the listed applicable fields and add values only after checking the source record.");
    if (unreadable.length) emit(s.key, "metadata_unreadable", { fields: [...new Set(unreadable)], itemType: s.type }, "Native metadata or field applicability could not be verified; inspect the item before treating any field as missing.");

    const nativeDoi = s.fields.DOI.ok ? text(s.fields.DOI.value) : null;
    const extra = s.fields.extra.ok ? text(s.fields.extra.value) : null;
    const fromExtra = extra ? extraDoi(extra) : null;
    const normalizedNative = nativeDoi ? normalizeDoi(nativeDoi) : null;
    if (normalizedNative && fromExtra && normalizedNative !== fromExtra) {
      emit(s.key, "metadata_conflict_doi_extra", { fields: ["DOI", "extra.DOI"], differing: true }, "Check both DOI values against the publication record and keep the verified value.");
    }
    if (normalizedNative) {
      const peers = doiGroups.get(normalizedNative) ?? [];
      const variants = doiTitleVariants.get(normalizedNative);
      let different: string | undefined;
      if (s.titleKey && variants) {
        for (const [title, key] of variants) {
          if (title !== s.titleKey) { different = key; break; }
        }
      }
      if (different) emit(s.key, "metadata_conflict_same_doi_title", { relatedKeys: [different], relatedCount: peers.length - 1 }, "Compare the titles on these records; a shared DOI does not prove the titles are correct.");
      else if (peers.length > 1) emit(s.key, "metadata_duplicate_doi_candidate", { relatedKeys: boundedKeys(peers.slice(0, 21).filter(k => k !== s.key)), candidateCount: peers.length }, "Review these records as duplicate candidates using their full bibliographic context; no merge was performed.");
    }
    const related = new Set<string>();
    const addSample = (keys: string[] | undefined) => {
      if (!keys) return;
      for (const key of keys) {
        if (key !== s.key) related.add(key);
        if (related.size >= 20) break;
      }
    };
    if (s.titleKey.length >= 8 && s.year) addSample(titleYearGroups.get(`${s.titleKey}\u0000${s.year}`));
    if (related.size < 20 && s.titleKey.length >= 8 && s.authorKey) addSample(titleAuthorGroups.get(`${s.titleKey}\u0000${s.authorKey}`));
    if (related.size) emit(s.key, "metadata_duplicate_title_candidate", { relatedKeys: boundedKeys([...related]), evidence: "normalized_title_and_year_or_author", candidateCountLowerBound: related.size + 1 }, "Review title, year and author together before deciding whether these records describe the same work.");
  }
}
