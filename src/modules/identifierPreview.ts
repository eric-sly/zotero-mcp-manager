/**
 * Offline read-only identifier preview for DOI, ISBN, PMID and arXiv values.
 *
 * Recognizes bare numbers, canonical prefixes and supported resolver URLs
 * locally (never fetching, following or resolving DNS), normalizes values,
 * validates syntax/checksums, reports ambiguities and groups equivalent
 * inputs while conserving input order and counts. It scans regular items of
 * one target library (including trashed items) once per request using native
 * identifier fields plus explicitly labeled Extra lines and trusted URL
 * fields, then reports active/trashed, exact/possible/version-conflict matches
 * and conflicting signals. It never creates or saves items, never writes to
 * the database, never accesses files and never performs network requests.
 */

import { isWriteEnabled } from "./toolAccess";
import { nativeMetadataSchema } from "./metadataPreview";
import {
  isPreviewImportError,
  normalizeDoi,
  readPreviewCandidateField,
  resolvePreviewLibrary,
} from "./previewImport";
import { identifierTypeForLine } from "./bibliographyPreview";
import { libraryPermissions } from "./objectLocator";

type Json = Record<string, any>;

export const IDENTIFIER_PREVIEW_VERSION = 1;
export const MAX_IDENTIFIER_ITEMS = 50;
export const MAX_IDENTIFIER_LENGTH = 2048;
export const DEFAULT_IDENTIFIER_PAGE_LIMIT = 25;
export const MAX_IDENTIFIER_PAGE_LIMIT = 50;
export const MAX_IDENTIFIER_MATCHES_PER_GROUP = 25;
export const MAX_IDENTIFIER_OUTPUT_CHARS = 400000;
export const IDENTIFIER_TYPE_HINTS = ["doi", "isbn", "pmid", "arxiv"] as const;
const SUPPORTED_TYPES = new Set(["doi", "isbn", "pmid", "arxiv"]);
const SCAN_CHUNK_SIZE = 200;
const MAX_STORED_FIELD_LENGTH = 8192;
const NON_REGULAR_TYPES = new Set(["attachment", "note", "annotation"]);

export class IdentifierPreviewError extends Error {
  readonly code: string;

  constructor(code: string) {
    super("preview_identifiers rejected (" + code + ")");
    this.name = "IdentifierPreviewError";
    this.code = code;
  }
}

export function isIdentifierPreviewError(
  error: unknown,
): error is IdentifierPreviewError {
  return error instanceof IdentifierPreviewError;
}

function isPlainObject(value: unknown): value is Json {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function safeRead(object: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: object[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function sortUniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function emptyGroup(): Json {
  return { totalCount: 0, returnedCount: 0, truncated: false, items: [] };
}

function finalizeGroup(entries: Json[]): Json {
  const sorted = [...entries].sort((a, b) =>
    String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0,
  );
  const visible = sorted.slice(0, MAX_IDENTIFIER_MATCHES_PER_GROUP);
  return {
    totalCount: sorted.length,
    returnedCount: visible.length,
    truncated: sorted.length > visible.length,
    items: visible,
  };
}

interface ParsedIdentifier {
  status: "valid" | "invalid" | "ambiguous" | "unsupported";
  type: string | null;
  detectedTypes: string[];
  normalized: string | null;
  equivalenceKey: string | null;
  version: number | null;
  format: string | null;
  validation: { syntax: string; checksum: string };
  changes: string[];
  reasons: string[];
  ambiguities: Json[];
}

function makeParsed(partial: Partial<ParsedIdentifier>): ParsedIdentifier {
  return {
    status: partial.status || "invalid",
    type: hasOwn(partial, "type") ? (partial.type as any) : null,
    detectedTypes: partial.detectedTypes || [],
    normalized: partial.normalized ?? null,
    equivalenceKey: partial.equivalenceKey ?? null,
    version: partial.version ?? null,
    format: partial.format ?? null,
    validation: partial.validation || {
      syntax: "not_applicable",
      checksum: "not_applicable",
    },
    changes: sortUniqueStrings(partial.changes || []),
    reasons: sortUniqueStrings(partial.reasons || []),
    ambiguities: partial.ambiguities || [],
  };
}

function invalidParsed(
  type: string | null,
  reasons: string[],
  options: {
    changes?: string[];
    detectedTypes?: string[];
    validation?: { syntax: string; checksum: string };
  } = {},
): ParsedIdentifier {
  return makeParsed({
    status: "invalid",
    type,
    detectedTypes: options.detectedTypes || (type ? [type] : []),
    validation: options.validation || {
      syntax: "invalid",
      checksum: "not_applicable",
    },
    changes: options.changes || [],
    reasons,
  });
}

/* ------------------------------------------------------------------ */
/* Identifier normalization and validation                             */
/* ------------------------------------------------------------------ */

function checksumIsbn10(compact: string): boolean {
  if (!/^\d{9}[\dX]$/.test(compact)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    const ch = compact[i];
    const value = ch === "X" ? 10 : Number(ch);
    sum += (10 - i) * value;
  }
  return sum % 11 === 0;
}

function ean13CheckDigit(first12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  }
  return (10 - (sum % 10)) % 10;
}

function isbn10To13(compact10: string): string {
  const first12 = "978" + compact10.slice(0, 9);
  return first12 + String(ean13CheckDigit(first12));
}

function checksumIssn(compact8: string): boolean {
  if (!/^\d{7}[\dX]$/.test(compact8)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    sum += Number(compact8[i]) * (8 - i);
  }
  const check = (11 - (sum % 11)) % 11;
  const expected = check === 10 ? "X" : String(check);
  return compact8[7] === expected;
}

function parseDoiValue(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  const result = normalizeDoi(raw);
  if (!result.ok) {
    return invalidParsed("doi", [result.code], { changes });
  }
  return makeParsed({
    status: "valid",
    type: "doi",
    detectedTypes: ["doi"],
    normalized: result.normalized,
    equivalenceKey: result.normalized,
    validation: { syntax: "valid", checksum: "not_applicable" },
    changes: [...changes, ...result.changes],
    reasons: [],
  });
}

function parseIsbnCore(
  value: string,
  prefixLength: number | null,
  changes: string[],
): ParsedIdentifier {
  let work = value;
  if (/[\u0000-\u001f\u007f]/.test(work)) {
    return invalidParsed("isbn", ["control_character"], { changes });
  }
  if (/[^0-9Xx\- ]/.test(work)) {
    return invalidParsed("isbn", ["invalid_isbn_format"], {
      changes,
      validation: { syntax: "invalid", checksum: "not_applicable" },
    });
  }
  const compactRaw = work.replace(/[- ]/g, "");
  if (compactRaw !== work) changes = [...changes, "separators_removed"];
  const compact = compactRaw.toUpperCase();
  if (compactRaw !== compact) changes = [...changes, "uppercase_x"];
  if (/^\d{9}[\dX]$/.test(compact)) {
    if (prefixLength === 13) {
      return invalidParsed("isbn", ["isbn_prefix_length_mismatch"], { changes });
    }
    if (!checksumIsbn10(compact)) {
      return invalidParsed("isbn", ["invalid_isbn_checksum"], {
        changes,
        validation: { syntax: "valid", checksum: "invalid" },
      });
    }
    const isbn13 = isbn10To13(compact);
    return makeParsed({
      status: "valid",
      type: "isbn",
      detectedTypes: ["isbn"],
      normalized: compact,
      equivalenceKey: isbn13,
      format: "isbn10",
      validation: { syntax: "valid", checksum: "valid" },
      changes,
      reasons: [],
    });
  }
  if (/^\d{13}$/.test(compact)) {
    if (prefixLength === 10) {
      return invalidParsed("isbn", ["isbn_prefix_length_mismatch"], { changes });
    }
    const eanChecksumValid =
      ean13CheckDigit(compact.slice(0, 12)) === Number(compact[12]);
    if (!compact.startsWith("978") && !compact.startsWith("979")) {
      return invalidParsed("isbn", ["ean_not_isbn"], {
        changes,
        validation: {
          syntax: "valid",
          checksum: eanChecksumValid ? "valid" : "invalid",
        },
      });
    }
    if (!eanChecksumValid) {
      return invalidParsed("isbn", ["invalid_isbn_checksum"], {
        changes,
        validation: { syntax: "valid", checksum: "invalid" },
      });
    }
    return makeParsed({
      status: "valid",
      type: "isbn",
      detectedTypes: ["isbn"],
      normalized: compact,
      equivalenceKey: compact,
      format: "isbn13",
      validation: { syntax: "valid", checksum: "valid" },
      changes,
      reasons: [],
    });
  }
  return invalidParsed(
    "isbn",
    [prefixLength !== null ? "isbn_prefix_length_mismatch" : "invalid_isbn_format"],
    {
      changes,
      validation: { syntax: "invalid", checksum: "not_applicable" },
    },
  );
}

function parseIsbnValue(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  let value = raw;
  let prefixLength: number | null = null;
  const prefix = /^isbn(?:\s*-\s*(10|13))?\s*:?\s*/i.exec(value);
  if (prefix) {
    if (prefix[1]) prefixLength = Number(prefix[1]);
    value = value.slice(prefix[0].length);
    changes = [...changes, "prefix_removed"];
  }
  if (!value.trim()) {
    return invalidParsed("isbn", ["isbn_empty"], {
      changes,
      validation: { syntax: "invalid", checksum: "not_applicable" },
    });
  }
  if (value !== value.trim()) changes = [...changes, "trimmed"];
  value = value.trim();
  // A 10/13-character compact value with separators can be formatted groups.
  if (/[^0-9Xx\- ]/.test(value)) {
    return invalidParsed("isbn", ["invalid_isbn_format"], {
      changes,
      validation: { syntax: "invalid", checksum: "not_applicable" },
    });
  }
  return parseIsbnCore(value, prefixLength, changes);
}

function parsePmidDigits(
  digits: string,
  changes: string[],
): ParsedIdentifier {
  if (!/^\d+$/.test(digits)) {
    return invalidParsed("pmid", ["invalid_pmid"], { changes });
  }
  if (digits.length > 9) {
    return invalidParsed("pmid", ["invalid_pmid"], { changes });
  }
  let normalized = digits.replace(/^0+(?=\d)/, "");
  if (normalized !== digits) changes = [...changes, "leading_zeros_removed"];
  if (!normalized || /^0+$/.test(digits)) {
    return invalidParsed("pmid", ["invalid_pmid"], { changes });
  }
  return makeParsed({
    status: "valid",
    type: "pmid",
    detectedTypes: ["pmid"],
    normalized,
    equivalenceKey: normalized,
    validation: { syntax: "valid", checksum: "not_applicable" },
    changes,
    reasons: [],
  });
}

function parsePmidValue(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  let value = raw;
  const prefix = /^pmid\s*:\s*/i.exec(value);
  if (prefix) {
    value = value.slice(prefix[0].length);
    changes = [...changes, "prefix_removed"];
  }
  if (value !== value.trim()) changes = [...changes, "trimmed"];
  value = value.trim();
  if (!value) return invalidParsed("pmid", ["invalid_pmid"], { changes });
  return parsePmidDigits(value, changes);
}

function parseIssnValue(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  let value = raw;
  const prefix = /^issn\s*:\s*/i.exec(value);
  if (prefix) {
    value = value.slice(prefix[0].length);
    changes = [...changes, "prefix_removed"];
  }
  if (value !== value.trim()) changes = [...changes, "trimmed"];
  value = value.trim();
  if (!/^\d{4}-?\d{3}[\dXx]$/i.test(value)) {
    return invalidParsed("issn", ["invalid_issn"], { changes });
  }
  const compact = value.replace(/-/g, "").toUpperCase();
  if (value.length === 8) changes = [...changes, "hyphen_inserted"];
  if (/x$/.test(value)) changes = [...changes, "uppercase_x"];
  if (!checksumIssn(compact)) {
    return invalidParsed("issn", ["invalid_issn_checksum"], {
      changes,
      validation: { syntax: "valid", checksum: "invalid" },
    });
  }
  const normalized = compact.slice(0, 4) + "-" + compact.slice(4);
  return makeParsed({
    status: "unsupported",
    type: "issn",
    detectedTypes: ["issn"],
    normalized,
    equivalenceKey: null,
    validation: { syntax: "valid", checksum: "valid" },
    changes,
    reasons: ["issn_insufficient_to_identify_work"],
  });
}

function parsePmcidValue(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  let value = raw;
  const prefix = /^pmcid\s*:\s*/i.exec(value);
  if (prefix) {
    value = value.slice(prefix[0].length);
    changes = [...changes, "prefix_removed"];
  }
  if (value !== value.trim()) changes = [...changes, "trimmed"];
  value = value.trim();
  if (!/^PMC\d+$/i.test(value)) {
    return invalidParsed("pmcid", ["invalid_pmcid"], { changes });
  }
  const digits = value.slice(3);
  if (/^0+$/.test(digits)) {
    return invalidParsed("pmcid", ["invalid_pmcid"], { changes });
  }
  const normalizedDigits = digits.replace(/^0+(?=\d)/, "");
  if (normalizedDigits !== digits) changes = [...changes, "leading_zeros_removed"];
  return makeParsed({
    status: "unsupported",
    type: "pmcid",
    detectedTypes: ["pmcid"],
    normalized: "PMC" + normalizedDigits,
    equivalenceKey: null,
    validation: { syntax: "valid", checksum: "not_applicable" },
    changes,
    reasons: ["pmcid_not_supported_as_pmid"],
  });
}

function parseArxivCore(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  let value = raw;
  if (value !== value.trim()) changes = [...changes, "trimmed"];
  value = value.trim();
  if (!value) return invalidParsed("arxiv", ["arxiv_empty"], { changes });
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return invalidParsed("arxiv", ["control_character"], { changes });
  }
  if (/\s/.test(value)) {
    return invalidParsed("arxiv", ["invalid_arxiv_id"], {
      changes: [...changes, "internal_whitespace"],
    });
  }
  let basePart = value;
  let version: number | null = null;
  const versionMatch = /^(.*?)(?:v([0-9]+))?$/.exec(value);
  if (versionMatch && versionMatch[2] !== undefined) {
    const versionText = versionMatch[2];
    // Reject zero/leading-zero, overly long, non-finite and unsafe versions
    // before any numeric conversion. Never accept a rounded or Infinite value.
    if (!/^[1-9]\d*$/.test(versionText) || versionText.length > 16) {
      return invalidParsed("arxiv", ["invalid_arxiv_version"], { changes });
    }
    const versionNumber = Number(versionText);
    if (
      !Number.isSafeInteger(versionNumber) ||
      versionNumber <= 0 ||
      String(versionNumber) !== versionText
    ) {
      return invalidParsed("arxiv", ["invalid_arxiv_version"], { changes });
    }
    version = versionNumber;
    basePart = versionMatch[1];
  }
  if (!basePart) {
    return invalidParsed("arxiv", ["invalid_arxiv_id"], { changes });
  }
  let lower = basePart.toLowerCase();
  if (lower !== basePart) changes = [...changes, "lowercased"];
  basePart = lower;
  let format: string;
  let newMatch: RegExpExecArray | null;
  let oldMatch: RegExpExecArray | null;
  if ((newMatch = /^(\d{2})(\d{2})\.(\d{4,5})$/.exec(basePart))) {
    const month = Number(newMatch[2]);
    if (month < 1 || month > 12) {
      return invalidParsed("arxiv", ["invalid_arxiv_id", "invalid_arxiv_month"], {
        changes,
        detectedTypes: ["arxiv"],
      });
    }
    format = "arxiv_new";
  } else if (
    (oldMatch = /^([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)?)\/(\d{2})(\d{2})(\d{3})$/.exec(
      basePart,
    ))
  ) {
    const month = Number(oldMatch[3]);
    if (month < 1 || month > 12) {
      return invalidParsed("arxiv", ["invalid_arxiv_id", "invalid_arxiv_month"], {
        changes,
        detectedTypes: ["arxiv"],
      });
    }
    format = "arxiv_old";
  } else {
    return invalidParsed("arxiv", ["invalid_arxiv_id"], { changes });
  }
  const normalized = basePart + (version !== null ? "v" + version : "");
  return makeParsed({
    status: "valid",
    type: "arxiv",
    detectedTypes: ["arxiv"],
    normalized,
    equivalenceKey: basePart,
    version,
    format,
    validation: { syntax: "valid", checksum: "not_applicable" },
    changes,
    reasons: [],
  });
}

function parseArxivValue(
  raw: string,
  changes: string[],
): ParsedIdentifier {
  let value = raw;
  const prefix = /^arxiv\s*:\s*/i.exec(value);
  if (prefix) {
    value = value.slice(prefix[0].length);
    changes = [...changes, "prefix_removed"];
  }
  if (value !== value.trim()) changes = [...changes, "trimmed"];
  value = value.trim();
  if (!value) return invalidParsed("arxiv", ["arxiv_empty"], { changes });
  return parseArxivCore(value, changes);
}

function safeDecodeComponent(value: string): { ok: true; value: string; decoded: boolean } | { ok: false } {
  try {
    const decoded = decodeURIComponent(value);
    return { ok: true, value: decoded, decoded: decoded !== value };
  } catch {
    return { ok: false };
  }
}

function unsupportedParsed(
  type: string,
  reasons: string[],
  changes: string[],
): ParsedIdentifier {
  return makeParsed({
    status: "unsupported",
    type,
    detectedTypes: [type],
    normalized: null,
    equivalenceKey: null,
    validation: { syntax: "valid", checksum: "not_applicable" },
    changes,
    reasons,
  });
}

function parseUrlValue(
  rawUrl: string,
  changes: string[],
): { result: ParsedIdentifier | null; detectedType: string | null } {
  const value = rawUrl;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(value);
  let rest: string;
  if (!schemeMatch) {
    if (
      !/^(?:dx\.doi\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|www\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov|pmc\.ncbi\.nlm\.nih\.gov|arxiv\.org|www\.arxiv\.org|export\.arxiv\.org)\//i.test(
        value,
      )
    ) {
      return { result: null, detectedType: null };
    }
    rest = value;
  } else {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      return {
        result: unsupportedParsed("url", ["unsupported_url_scheme"], changes),
        detectedType: "url",
      };
    }
    rest = value.slice(schemeMatch[0].length);
  }
  if (!rest || /\s/.test(rest)) {
    return {
      result: invalidParsed("url", ["url_invalid_format"], {
        changes,
        validation: { syntax: "invalid", checksum: "not_applicable" },
      }),
      detectedType: "url",
    };
  }
  const parsed = /^([^\/?#\\]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(rest);
  if (!parsed) {
    return {
      result: invalidParsed("url", ["url_invalid_format"], {
        changes,
        validation: { syntax: "invalid", checksum: "not_applicable" },
      }),
      detectedType: "url",
    };
  }
  const host = parsed[1].toLowerCase();
  const path = parsed[2] || "";
  const hadQueryOrFragment = Boolean(parsed[3] || parsed[4]);
  if (!host || host.includes("@") || host.includes(":") || host.includes("\\")) {
    return {
      result: unsupportedParsed("url", ["unsupported_url_host"], changes),
      detectedType: "url",
    };
  }
  const baseChanges = hadQueryOrFragment
    ? [...changes, "query_or_fragment_removed"]
    : [...changes];
  if (host === "doi.org" || host === "dx.doi.org") {
    return { result: parseDoiValue(value, changes), detectedType: "doi" };
  }
  if (host === "pubmed.ncbi.nlm.nih.gov") {
    const m = /^\/(\d+)\/?$/.exec(path);
    if (!m) {
      return {
        result: invalidParsed("pmid", ["pmid_url_unsupported"], {
          changes: baseChanges,
          validation: { syntax: "invalid", checksum: "not_applicable" },
        }),
        detectedType: "pmid",
      };
    }
    const res = parsePmidDigits(m[1], baseChanges);
    if (res.status === "invalid") res.type = "pmid";
    return { result: res, detectedType: "pmid" };
  }
  if (host === "www.ncbi.nlm.nih.gov" || host === "ncbi.nlm.nih.gov") {
    const pmidMatch = /^\/pubmed\/(\d+)\/?$/i.exec(path);
    if (pmidMatch) {
      const res = parsePmidDigits(pmidMatch[1], baseChanges);
      if (res.status === "invalid") res.type = "pmid";
      return { result: res, detectedType: "pmid" };
    }
    const pmcMatch = /^\/pmc\/articles\/(PMC\d+)\/?$/i.exec(path);
    if (pmcMatch) {
      return {
        result: parsePmcidValue(pmcMatch[1], baseChanges),
        detectedType: "pmcid",
      };
    }
    return {
      result: unsupportedParsed("url", ["unsupported_url_host"], baseChanges),
      detectedType: "url",
    };
  }
  if (host === "pmc.ncbi.nlm.nih.gov") {
    const pmcMatch = /^\/articles\/(PMC\d+)\/?$/i.exec(path);
    if (!pmcMatch) {
      return {
        result: invalidParsed("pmcid", ["pmcid_url_unsupported"], {
          changes: baseChanges,
        }),
        detectedType: "pmcid",
      };
    }
    return {
      result: parsePmcidValue(pmcMatch[1], baseChanges),
      detectedType: "pmcid",
    };
  }
  if (host === "arxiv.org" || host === "www.arxiv.org" || host === "export.arxiv.org") {
    const m = /^\/(abs|pdf)\/(.+)$/.exec(path);
    if (!m) {
      return {
        result: invalidParsed("arxiv", ["arxiv_url_unsupported"], {
          changes: baseChanges,
        }),
        detectedType: "arxiv",
      };
    }
    let idText = m[2];
    if (idText.endsWith("/")) idText = idText.slice(0, -1);
    const urlChanges = [...baseChanges];
    if (m[1] === "pdf" && idText.toLowerCase().endsWith(".pdf")) {
      idText = idText.slice(0, -4);
      urlChanges.push("pdf_suffix_removed");
    }
    const decoded = safeDecodeComponent(idText);
    if (!decoded.ok) {
      return {
        result: invalidParsed("arxiv", ["arxiv_invalid_escape"], {
          changes: urlChanges,
        }),
        detectedType: "arxiv",
      };
    }
    if (decoded.decoded) urlChanges.push("percent_decoded");
    if (/[\u0000-\u001f\u007f]/.test(decoded.value) || /\s/.test(decoded.value)) {
      return {
        result: invalidParsed("arxiv", ["invalid_arxiv_id"], {
          changes: urlChanges,
        }),
        detectedType: "arxiv",
      };
    }
    return {
      result: parseArxivCore(decoded.value, urlChanges),
      detectedType: "arxiv",
    };
  }
  return {
    result: unsupportedParsed("url", ["unsupported_url_host"], baseChanges),
    detectedType: "url",
  };
}

function looksLikeUrl(value: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return true;
  return /^(?:dx\.doi\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|www\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov|pmc\.ncbi\.nlm\.nih\.gov|arxiv\.org|www\.arxiv\.org|export\.arxiv\.org)\//i.test(
    value,
  );
}

function chooseHint(
  generic: ParsedIdentifier,
  genericDetectedType: string | null,
  rawValue: string,
  hint: string | null,
  baseChanges: string[],
): ParsedIdentifier {
  if (!hint) return generic;
  if (genericDetectedType && genericDetectedType !== hint) {
    return invalidParsed(genericDetectedType, ["type_hint_conflict"], {
      changes: generic.changes,
      detectedTypes: [genericDetectedType],
      validation: { syntax: "invalid", checksum: "not_applicable" },
    });
  }
  if (generic.status === "ambiguous") {
    if (generic.ambiguities.some((entry) => entry.type === hint)) {
      const hinted = parseByType(rawValue, hint, baseChanges);
      if (hinted.status === "valid") {
        hinted.changes = sortUniqueStrings([
          ...hinted.changes,
          "resolved_by_type_hint",
        ]);
      }
      return hinted;
    }
    return invalidParsed(null, ["type_hint_conflict"], {
      changes: generic.changes,
      detectedTypes: generic.ambiguities.map((entry) => entry.type),
      validation: { syntax: "valid", checksum: "not_applicable" },
    });
  }
  if (genericDetectedType) {
    // Same strong type; hint does not change the result.
    return generic;
  }
  if (generic.status === "invalid" && generic.reasons.includes("unrecognized_identifier_format")) {
    return parseByType(rawValue, hint, baseChanges);
  }
  return generic;
}

function parseByType(
  rawValue: string,
  type: string,
  baseChanges: string[],
): ParsedIdentifier {
  if (type === "doi") return parseDoiValue(rawValue, baseChanges);
  if (type === "isbn") return parseIsbnValue(rawValue, baseChanges);
  if (type === "pmid") return parsePmidValue(rawValue, baseChanges);
  if (type === "arxiv") return parseArxivValue(rawValue, baseChanges);
  return invalidParsed(null, ["unrecognized_identifier_format"], {
    changes: baseChanges,
  });
}

function parseGeneric(
  value: string,
  baseChanges: string[],
): { result: ParsedIdentifier; detectedType: string | null } {
  // Explicit prefixes have priority.
  if (/^doi\s*:/i.test(value)) {
    return { result: parseDoiValue(value, baseChanges), detectedType: "doi" };
  }
  if (/^isbn/i.test(value) && /^isbn(?:(?:\s*-\s*)?1[03])?\s*:?/i.test(value)) {
    const rest = value.replace(/^isbn(?:(?:\s*-\s*)?1[03])?\s*:?\s*/i, "");
    if (rest !== value) {
      return { result: parseIsbnValue(value, baseChanges), detectedType: "isbn" };
    }
  }
  if (/^pmid\s*:/i.test(value)) {
    return { result: parsePmidValue(value, baseChanges), detectedType: "pmid" };
  }
  if (/^pmcid\s*:/i.test(value)) {
    return { result: parsePmcidValue(value, baseChanges), detectedType: "pmcid" };
  }
  if (/^issn\s*:/i.test(value)) {
    return { result: parseIssnValue(value, baseChanges), detectedType: "issn" };
  }
  if (/^arxiv\s*:/i.test(value)) {
    return { result: parseArxivValue(value, baseChanges), detectedType: "arxiv" };
  }
  if (looksLikeUrl(value)) {
    const urlParsed = parseUrlValue(value, baseChanges);
    if (urlParsed.result) {
      return { result: urlParsed.result, detectedType: urlParsed.detectedType };
    }
  }
  if (/^10\.\d/.test(value)) {
    return { result: parseDoiValue(value, baseChanges), detectedType: "doi" };
  }
  const lineType = identifierTypeForLine(value);
  if (lineType === "doi") {
    return { result: parseDoiValue(value, baseChanges), detectedType: "doi" };
  }
  if (lineType === "issn" && !/^\d{1,9}$/.test(value)) {
    return { result: parseIssnValue(value, baseChanges), detectedType: "issn" };
  }
  if (lineType === "arxiv" || /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)?\/\d{7}(?:v\d+)?$/i.test(value)) {
    return { result: parseArxivValue(value, baseChanges), detectedType: "arxiv" };
  }
  if (lineType === "pmid" || (/^\d+$/.test(value) && value.length <= 9)) {
    if (/^\d+$/.test(value)) {
      const digits = value;
      const pmidCandidate =
        digits.length <= 9 && !/^0+$/.test(digits)
          ? parsePmidDigits(digits, baseChanges)
          : invalidParsed("pmid", ["invalid_pmid"], { changes: baseChanges });
      const issnCandidate =
        digits.length === 8 && checksumIssn(digits.toUpperCase())
          ? {
              type: "issn",
              normalized: digits.slice(0, 4) + "-" + digits.slice(4),
              supported: false,
              checksum: "valid",
              reasons: ["issn_insufficient_to_identify_work"],
            }
          : null;
      if (issnCandidate && pmidCandidate.status === "valid") {
        return {
          result: makeParsed({
            status: "ambiguous",
            type: null,
            detectedTypes: ["issn", "pmid"],
            normalized: null,
            equivalenceKey: null,
            validation: { syntax: "valid", checksum: "not_applicable" },
            changes: baseChanges,
            reasons: ["ambiguous_bare_number"],
            ambiguities: [
              {
                type: "pmid",
                normalized: pmidCandidate.normalized,
                supported: true,
                checksum: "not_applicable",
                reasons: [],
              },
              issnCandidate,
            ],
          }),
          detectedType: null,
        };
      }
      if (issnCandidate) {
        return {
          result: makeParsed({
            status: "unsupported",
            type: "issn",
            detectedTypes: ["issn"],
            normalized: issnCandidate.normalized,
            equivalenceKey: null,
            validation: { syntax: "valid", checksum: "valid" },
            changes: baseChanges,
            reasons: ["issn_insufficient_to_identify_work"],
          }),
          detectedType: "issn",
        };
      }
      return { result: pmidCandidate, detectedType: "pmid" };
    }
    return { result: invalidParsed("pmid", ["invalid_pmid"], { changes: baseChanges }), detectedType: "pmid" };
  }
  if (lineType === "isbn" || /^97[89]/.test(value)) {
    return { result: parseIsbnValue(value, baseChanges), detectedType: "isbn" };
  }
  if (/^PMC/i.test(value)) {
    return { result: parsePmcidValue(value, baseChanges), detectedType: "pmcid" };
  }
  if (lineType === "url") {
    const urlParsed = parseUrlValue(value, baseChanges);
    if (urlParsed.result) {
      return { result: urlParsed.result, detectedType: urlParsed.detectedType };
    }
  }
  return {
    result: invalidParsed(null, ["unrecognized_identifier_format"], {
      changes: baseChanges,
    }),
    detectedType: null,
  };
}

/**
 * Parse one caller-supplied identifier value offline. Exported for the
 * resolution-result contract and repository tests; never accesses the
 * network or Zotero globals.
 */
export function parseIdentifierInput(
  rawValue: string,
  typeHint: string | null = null,
): ParsedIdentifier {
  if (typeof rawValue !== "string") {
    return invalidParsed(null, ["identifier_not_string"], {});
  }
  let value = rawValue;
  const changes: string[] = [];
  const trimmed = value.trim();
  if (trimmed !== value) changes.push("trimmed");
  value = trimmed;
  if (!value) {
    return invalidParsed(null, ["empty_identifier"], { changes });
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return invalidParsed(null, ["control_character"], { changes });
  }
  const generic = parseGeneric(value, changes);
  const result = chooseHint(
    generic.result,
    generic.detectedType,
    value,
    typeHint && SUPPORTED_TYPES.has(typeHint) ? typeHint : null,
    changes,
  );
  return result;
}

/* ------------------------------------------------------------------ */
/* Request validation                                                  */
/* ------------------------------------------------------------------ */

interface IdentifierRequestItem {
  value: string;
  typeHint: string | null;
}

interface IdentifierRequest {
  libraryID?: number;
  identifiers: IdentifierRequestItem[];
  typeHint: string | null;
  offset: number;
  limit: number;
}

function parseRequest(raw: unknown): IdentifierRequest {
  if (!isPlainObject(raw)) {
    throw new IdentifierPreviewError("invalid_request");
  }
  const allowed = new Set([
    "libraryID",
    "identifiers",
    "typeHint",
    "offset",
    "limit",
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) {
    throw new IdentifierPreviewError("unsupported_property");
  }
  let libraryID: number | undefined;
  if (raw.libraryID !== undefined) {
    const id = positiveInteger(raw.libraryID);
    if (id === null) throw new IdentifierPreviewError("invalid_library_id");
    libraryID = id;
  }
  let typeHint: string | null = null;
  if (raw.typeHint !== undefined) {
    if (
      typeof raw.typeHint !== "string" ||
      !(IDENTIFIER_TYPE_HINTS as readonly string[]).includes(raw.typeHint)
    ) {
      throw new IdentifierPreviewError("invalid_type_hint");
    }
    typeHint = raw.typeHint;
  }
  if (!Array.isArray(raw.identifiers)) {
    throw new IdentifierPreviewError("identifiers_not_array");
  }
  if (raw.identifiers.length === 0) {
    throw new IdentifierPreviewError("missing_identifiers");
  }
  if (raw.identifiers.length > MAX_IDENTIFIER_ITEMS) {
    throw new IdentifierPreviewError("too_many_identifiers");
  }
  const identifiers: IdentifierRequestItem[] = [];
  for (const entry of raw.identifiers) {
    if (typeof entry === "string") {
      if (entry.length > MAX_IDENTIFIER_LENGTH) {
        throw new IdentifierPreviewError("identifier_too_long");
      }
      identifiers.push({ value: entry, typeHint: null });
      continue;
    }
    if (isPlainObject(entry)) {
      const keys = Object.keys(entry);
      if (keys.some((key) => key !== "value" && key !== "typeHint")) {
        throw new IdentifierPreviewError("unsupported_identifier_property");
      }
      if (typeof entry.value !== "string") {
        throw new IdentifierPreviewError("invalid_identifier_entry");
      }
      if (entry.value.length > MAX_IDENTIFIER_LENGTH) {
        throw new IdentifierPreviewError("identifier_too_long");
      }
      let hint: string | null = null;
      if (entry.typeHint !== undefined) {
        if (
          typeof entry.typeHint !== "string" ||
          !(IDENTIFIER_TYPE_HINTS as readonly string[]).includes(entry.typeHint)
        ) {
          throw new IdentifierPreviewError("invalid_type_hint");
        }
        hint = entry.typeHint;
      }
      identifiers.push({ value: entry.value, typeHint: hint });
      continue;
    }
    throw new IdentifierPreviewError("invalid_identifier_entry");
  }
  let offset = 0;
  if (raw.offset !== undefined) {
    if (
      typeof raw.offset !== "number" ||
      !Number.isSafeInteger(raw.offset) ||
      raw.offset < 0
    ) {
      throw new IdentifierPreviewError("invalid_offset");
    }
    offset = raw.offset;
  }
  let limit = DEFAULT_IDENTIFIER_PAGE_LIMIT;
  if (raw.limit !== undefined) {
    if (
      typeof raw.limit !== "number" ||
      !Number.isSafeInteger(raw.limit) ||
      raw.limit < 1
    ) {
      throw new IdentifierPreviewError("invalid_limit");
    }
    limit = Math.min(raw.limit, MAX_IDENTIFIER_PAGE_LIMIT);
  }
  return { libraryID, identifiers, typeHint, offset, limit };
}

/* ------------------------------------------------------------------ */
/* Library scanning and matching                                       */
/* ------------------------------------------------------------------ */

type StoredIdentifierType = "doi" | "isbn" | "pmid" | "arxiv";

interface StoredOccurrence {
  identifierType: StoredIdentifierType;
  normalized: string;
  equivalenceKey: string;
  version: number | null;
  source: "native_field" | "labeled_extra" | "url_field";
  field: string;
  label: string | null;
}

interface UnresolvedOccurrence {
  identifierType: string;
  source: string;
  field: string;
  label: string | null;
}

interface IndexedLibraryItem {
  key: string;
  itemType: string;
  deleted: boolean;
  occurrences: StoredOccurrence[];
  unresolved: UnresolvedOccurrence[];
}

interface LibraryIdentifierIndex {
  complete: boolean;
  status: "complete" | "incomplete" | "not_scanned";
  candidateTotal: number | null;
  scannedCount: number;
  unreadableCount: number;
  malformedValueCount: number;
  uncertainIsbnFieldCount: number;
  searchCalls: number;
  itemLoadCalls: number;
  incompleteReasons: string[];
  fieldAvailability: Record<string, boolean>;
  items: IndexedLibraryItem[];
  maps: Record<StoredIdentifierType, Map<string, Array<{ item: IndexedLibraryItem; occ: StoredOccurrence }>>>;
}

function addReason(list: string[], reason: string): void {
  if (!list.includes(reason)) list.push(reason);
}

const MAX_ISBN_SPLIT_TOKENS = 512;

interface IsbnFieldSplitResult {
  parsed: ParsedIdentifier[];
  malformed: number;
  issues: string[];
}

function isbnTokenCompact(token: string): string | null {
  if (!/^[0-9Xx-]+$/.test(token)) return null;
  const compact = token.replace(/-/g, "").toUpperCase();
  if (!compact || !/^[0-9X]+$/.test(compact) || compact.length > 13) return null;
  return compact;
}

/**
 * Split one ISBN field (native or explicitly labeled Extra content) into
 * provably valid ISBN-10/13 numbers. Explicit separators are parsed first;
 * within each segment, whitespace-separated tokens are resolved with a linear
 * bounded dynamic program so grouped spaces inside one ISBN and multiple
 * ISBNs in one field both work. Bad tokens are hard boundaries (never glued
 * across arbitrary text), ambiguous or over-limit decompositions disclose
 * uncertainty and are not indexed.
 */
function splitIsbnFieldContent(raw: string): IsbnFieldSplitResult {
  const parsed: ParsedIdentifier[] = [];
  let malformed = 0;
  const issues: string[] = [];
  const addIssue = (code: string): void => {
    addReason(issues, code);
  };
  const segments = raw
    .split(/[,;|\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const rawSegment of segments) {
    let prefixLength: number | null = null;
    let remainder = rawSegment;
    const prefix = /^isbn(?:\s*-\s*(10|13))?\s*:?\s*/i.exec(remainder);
    if (prefix) {
      if (prefix[1]) prefixLength = Number(prefix[1]);
      remainder = remainder.slice(prefix[0].length).trim();
    }
    if (!remainder) {
      malformed += 1;
      continue;
    }
    const tokens = remainder.split(/\s+/).filter(Boolean);
    // A single token without a length-changing prefix keeps legacy single-
    // candidate behavior: an invalid value is counted as malformed but does
    // not by itself imply a split ambiguity.
    if (tokens.length === 1) {
      const one = parseIsbnValue(rawSegment, []);
      if (one.status === "valid") parsed.push(one);
      else malformed += 1;
      continue;
    }
    if (tokens.length > MAX_ISBN_SPLIT_TOKENS) {
      addIssue("isbn_field_split_limit");
      malformed += 1;
      continue;
    }
    interface SplitToken {
      index: number;
      compact: string;
    }
    const subchunks: SplitToken[][] = [];
    let current: SplitToken[] = [];
    const flush = (): void => {
      if (current.length > 0) {
        subchunks.push(current);
        current = [];
      }
    };
    let tokenIndex = 0;
    for (const token of tokens) {
      const compact = isbnTokenCompact(token);
      if (compact === null) {
        flush();
        addIssue("isbn_field_unresolved_fragment");
        malformed += 1;
      } else {
        current.push({ index: tokenIndex, compact });
      }
      tokenIndex += 1;
    }
    flush();
    for (const sub of subchunks) {
      const n = sub.length;
      const ways: number[] = new Array(n + 1).fill(0);
      ways[0] = 1;
      const choice: Array<{ start: number; parsed: ParsedIdentifier } | null> =
        new Array(n + 1).fill(null);
      for (let i = 0; i < n; i += 1) {
        if (ways[i] === 0) continue;
        let compactAcc = "";
        for (let j = i; j < n; j += 1) {
          compactAcc += sub[j].compact;
          if (compactAcc.length > 13) break;
          if (compactAcc.length !== 10 && compactAcc.length !== 13) continue;
          const spanPrefix = sub[i].index === 0 ? prefixLength : null;
          const candidate = parseIsbnCore(compactAcc, spanPrefix, []);
          if (candidate.status !== "valid" || candidate.type !== "isbn") continue;
          if (ways[j + 1] === 0) {
            choice[j + 1] = { start: i, parsed: candidate };
          }
          ways[j + 1] = Math.min(2, ways[j + 1] + ways[i]);
        }
      }
      if (ways[n] === 0) {
        addIssue("isbn_field_unresolved_fragment");
        malformed += 1;
        continue;
      }
      if (ways[n] > 1) {
        addIssue("isbn_field_ambiguous");
        malformed += 1;
        continue;
      }
      const parts: ParsedIdentifier[] = [];
      let cursor = n;
      while (cursor > 0) {
        const picked = choice[cursor];
        if (!picked) break;
        parts.push(picked.parsed);
        cursor = picked.start;
      }
      parts.reverse();
      for (const part of parts) parsed.push(part);
    }
  }
  return { parsed, malformed, issues };
}

function recordParsedOccurrence(
  parsed: ParsedIdentifier,
  source: StoredOccurrence["source"],
  field: string,
  label: string | null,
  occurrenceSink: StoredOccurrence[],
  unresolvedSink: UnresolvedOccurrence[],
): boolean {
  if (parsed.status === "valid" && SUPPORTED_TYPES.has(parsed.type || "")) {
    occurrenceSink.push({
      identifierType: parsed.type as StoredIdentifierType,
      normalized: parsed.normalized as string,
      equivalenceKey: parsed.equivalenceKey as string,
      version: parsed.version,
      source,
      field,
      label,
    });
    return true;
  }
  if (parsed.status === "invalid" && parsed.type && SUPPORTED_TYPES.has(parsed.type)) {
    unresolvedSink.push({
      identifierType: parsed.type,
      source,
      field,
      label,
    });
    return false;
  }
  return true;
}

function parseNativeField(
  type: StoredIdentifierType,
  value: string,
  occurrenceSink: StoredOccurrence[],
  unresolvedSink: UnresolvedOccurrence[],
  index: LibraryIdentifierIndex,
): number {
  let malformed = 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (trimmed.length > MAX_STORED_FIELD_LENGTH) {
    addReason(index.incompleteReasons, "field_value_too_long");
    unresolvedSink.push({ identifierType: type, source: "native_field", field: typeLabel(type), label: null });
    return 1;
  }
  if (type === "isbn") {
    const split = splitIsbnFieldContent(trimmed);
    for (const parsed of split.parsed) {
      if (!recordParsedOccurrence(parsed, "native_field", "ISBN", null, occurrenceSink, unresolvedSink)) {
        malformed += 1;
      }
    }
    if (split.issues.length > 0) {
      for (const issue of split.issues) {
        addReason(index.incompleteReasons, issue);
        index.uncertainIsbnFieldCount += 1;
        unresolvedSink.push({ identifierType: "isbn", source: "native_field", field: "ISBN", label: null });
      }
    } else if (split.malformed > 0 && split.parsed.length === 0) {
      unresolvedSink.push({ identifierType: "isbn", source: "native_field", field: "ISBN", label: null });
    }
    return split.malformed;
  }
  const parsed = parseByType(trimmed, type, []);
  if (!recordParsedOccurrence(parsed, "native_field", typeLabel(type), null, occurrenceSink, unresolvedSink)) {
    malformed += 1;
  }
  return malformed;
}

function typeLabel(type: StoredIdentifierType): string {
  if (type === "doi") return "DOI";
  if (type === "isbn") return "ISBN";
  if (type === "pmid") return "PMID";
  return "archiveID";
}

function parseExtraField(
  value: string,
  occurrenceSink: StoredOccurrence[],
  unresolvedSink: UnresolvedOccurrence[],
  index: LibraryIdentifierIndex,
): number {
  let malformed = 0;
  const lines = value.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.length > MAX_STORED_FIELD_LENGTH) {
      addReason(index.incompleteReasons, "extra_line_too_long");
      continue;
    }
    const match = /^\s*([A-Za-z][A-Za-z0-9 _-]{0,30}?)\s*:\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const rawLabel = match[1].trim().toLowerCase().replace(/\s+/g, " ");
    const map: Record<string, StoredIdentifierType> = {
      doi: "doi",
      isbn: "isbn",
      pmid: "pmid",
      arxiv: "arxiv",
      "arxiv id": "arxiv",
    };
    const type = map[rawLabel];
    if (!type) continue;
    const content = match[2].trim();
    if (type === "isbn") {
      const split = splitIsbnFieldContent(content);
      for (const parsed of split.parsed) {
        if (!recordParsedOccurrence(parsed, "labeled_extra", "extra", rawLabel, occurrenceSink, unresolvedSink)) {
          malformed += 1;
        }
      }
      if (split.issues.length > 0) {
        for (const issue of split.issues) {
          addReason(index.incompleteReasons, issue);
          index.uncertainIsbnFieldCount += 1;
          unresolvedSink.push({ identifierType: "isbn", source: "labeled_extra", field: "extra", label: rawLabel });
        }
      } else if (split.malformed > 0 && split.parsed.length === 0) {
        unresolvedSink.push({ identifierType: "isbn", source: "labeled_extra", field: "extra", label: rawLabel });
      }
      malformed += split.malformed;
      continue;
    }
    const parsed = parseByType(content, type, []);
    if (!recordParsedOccurrence(parsed, "labeled_extra", "extra", rawLabel, occurrenceSink, unresolvedSink)) {
      malformed += 1;
    }
  }
  return malformed;
}

function parseUrlField(
  value: string,
  occurrenceSink: StoredOccurrence[],
  unresolvedSink: UnresolvedOccurrence[],
): number {
  let malformed = 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (!looksLikeUrl(trimmed)) return 0;
  if (trimmed.length > MAX_STORED_FIELD_LENGTH) return 0;
  const parsed = parseUrlValue(trimmed, []);
  if (!parsed.result) return 0;
  const res = parsed.result;
  if (res.status === "valid" && SUPPORTED_TYPES.has(res.type || "")) {
    occurrenceSink.push({
      identifierType: res.type as StoredIdentifierType,
      normalized: res.normalized as string,
      equivalenceKey: res.equivalenceKey as string,
      version: res.version,
      source: "url_field",
      field: "url",
      label: null,
    });
    return 0;
  }
  if (
    res.status === "invalid" &&
    res.type &&
    SUPPORTED_TYPES.has(res.type) &&
    !res.reasons.includes("unsupported_url_host")
  ) {
    unresolvedSink.push({
      identifierType: res.type,
      source: "url_field",
      field: "url",
      label: null,
    });
    malformed += 1;
  }
  return malformed;
}

async function buildLibraryIdentifierIndex(
  libraryID: number,
): Promise<LibraryIdentifierIndex> {
  const maps: LibraryIdentifierIndex["maps"] = {
    doi: new Map(),
    isbn: new Map(),
    pmid: new Map(),
    arxiv: new Map(),
  };
  const index: LibraryIdentifierIndex = {
    complete: false,
    status: "incomplete",
    candidateTotal: null,
    scannedCount: 0,
    unreadableCount: 0,
    malformedValueCount: 0,
    uncertainIsbnFieldCount: 0,
    searchCalls: 0,
    itemLoadCalls: 0,
    incompleteReasons: [],
    fieldAvailability: {},
    items: [],
    maps,
  };
  const schema = nativeMetadataSchema();
  const fieldIDs: Record<string, number | null> = {
    DOI: schema.resolveFieldName("DOI"),
    ISBN: schema.resolveFieldName("ISBN"),
    PMID: schema.resolveFieldName("PMID"),
    archiveID: schema.resolveFieldName("archiveID"),
    repository: schema.resolveFieldName("repository"),
    extra: schema.resolveFieldName("extra") ?? schema.resolveFieldName("Extra"),
    url: schema.resolveFieldName("url"),
  };
  const fieldNames: Record<string, string | null> = {};
  for (const canonical of Object.keys(fieldIDs)) {
    const id = fieldIDs[canonical];
    const available = id !== null && id > 0;
    index.fieldAvailability[canonical] = available;
    fieldNames[canonical] = available
      ? schema.fieldName(id as number) || canonical
      : null;
    if (!available && canonical !== "repository") {
      addReason(index.incompleteReasons, "field_unavailable_" + canonical.toLowerCase());
    }
  }
  const Z = Zotero as any;
  const SearchCtor = Z?.Search;
  if (typeof SearchCtor !== "function") {
    addReason(index.incompleteReasons, "search_unavailable");
    return index;
  }
  let scope: any;
  try {
    scope = new SearchCtor();
    if (
      typeof scope.addCondition !== "function" ||
      typeof scope.search !== "function"
    ) {
      addReason(index.incompleteReasons, "search_unavailable");
      return index;
    }
    scope.libraryID = libraryID;
    scope.addCondition("itemType", "isNot", "attachment");
    scope.addCondition("itemType", "isNot", "note");
    scope.addCondition("itemType", "isNot", "annotation");
    scope.addCondition("includeDeleted", "true", "");
  } catch {
    addReason(index.incompleteReasons, "search_failed");
    return index;
  }
  let rawIDs: any;
  try {
    index.searchCalls += 1;
    rawIDs = await scope.search();
  } catch {
    addReason(index.incompleteReasons, "search_failed");
    return index;
  }
  if (!Array.isArray(rawIDs)) {
    addReason(index.incompleteReasons, "invalid_search_result");
    return index;
  }
  index.candidateTotal = rawIDs.length;
  const ids: number[] = [];
  const seenIds = new Set<number>();
  for (const raw of rawIDs) {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
      addReason(index.incompleteReasons, "invalid_candidate_id");
      continue;
    }
    if (!seenIds.has(raw)) {
      seenIds.add(raw);
      ids.push(raw);
    }
  }
  const loader = Z?.Items?.getAsync;
  if (typeof loader !== "function") {
    addReason(index.incompleteReasons, "item_loader_unavailable");
    return index;
  }
  const processedIds = new Set<number>();
  const typeApi = Z?.ItemTypes;
  const typeNameFor = (itemTypeID: any): string | null => {
    if (!typeApi || typeof typeApi.getName !== "function") return null;
    if (positiveInteger(itemTypeID) === null) return null;
    try {
      const name = typeApi.getName(itemTypeID);
      return typeof name === "string" && name.length > 0 ? name : null;
    } catch {
      return null;
    }
  };
  for (let start = 0; start < ids.length; start += SCAN_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + SCAN_CHUNK_SIZE);
    let loaded: any;
    try {
      index.itemLoadCalls += 1;
      loaded = await loader.call(Z.Items, chunk);
    } catch {
      addReason(index.incompleteReasons, "candidate_load_failed");
      index.unreadableCount += chunk.length;
      continue;
    }
    if (!Array.isArray(loaded)) {
      addReason(index.incompleteReasons, "candidate_load_failed");
      index.unreadableCount += chunk.length;
      continue;
    }
    const loadedIds = new Set<number>();
    for (const item of loaded) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        addReason(index.incompleteReasons, "candidate_load_invalid");
        index.unreadableCount += 1;
        continue;
      }
      const idRead = safeRead(item, "id");
      const itemId = idRead.ok ? positiveInteger(idRead.value) : null;
      if (itemId === null || !chunk.includes(itemId)) {
        addReason(index.incompleteReasons, "candidate_load_invalid");
        index.unreadableCount += 1;
        continue;
      }
      loadedIds.add(itemId);
      const libraryRead = safeRead(item, "libraryID");
      if (libraryRead.value !== libraryID) {
        addReason(index.incompleteReasons, "candidate_library_mismatch");
        index.unreadableCount += 1;
        continue;
      }
      const deletedRead = safeRead(item, "deleted");
      if (typeof deletedRead.value !== "boolean") {
        addReason(index.incompleteReasons, "candidate_deleted_state_unverified");
        index.unreadableCount += 1;
        continue;
      }
      const keyRead = safeRead(item, "key");
      if (typeof keyRead.value !== "string" || keyRead.value.length === 0) {
        addReason(index.incompleteReasons, "candidate_identity_unverified");
        index.unreadableCount += 1;
        continue;
      }
      if (processedIds.has(itemId)) continue;
      processedIds.add(itemId);
      const typeRead = safeRead(item, "itemTypeID");
      const typeName = typeNameFor(typeRead.value);
      if (typeName === null) {
        addReason(index.incompleteReasons, "candidate_type_unverified");
        index.unreadableCount += 1;
        continue;
      }
      if (NON_REGULAR_TYPES.has(typeName)) {
        addReason(index.incompleteReasons, "candidate_not_regular");
        index.unreadableCount += 1;
        continue;
      }
      index.scannedCount += 1;
      const values: Record<string, string> = {};
      let unreadable = false;
      for (const canonical of Object.keys(fieldNames)) {
        const fieldName = fieldNames[canonical];
        if (!fieldName) continue;
        const read = readPreviewCandidateField(item, fieldName, false);
        if (!read.ok) {
          addReason(index.incompleteReasons, "candidate_field_unreadable");
          index.unreadableCount += 1;
          unreadable = true;
          break;
        }
        values[canonical] = read.value;
      }
      if (unreadable) continue;
      const occurrences: StoredOccurrence[] = [];
      const unresolved: UnresolvedOccurrence[] = [];
      let malformed = 0;
      malformed += parseNativeField("doi", values.DOI || "", occurrences, unresolved, index);
      malformed += parseNativeField("isbn", values.ISBN || "", occurrences, unresolved, index);
      malformed += parseNativeField("pmid", values.PMID || "", occurrences, unresolved, index);
      const archiveRaw = values.archiveID || "";
      if (archiveRaw.trim()) {
        const repositoryAvailable = index.fieldAvailability.repository === true;
        const repositoryValue = (values.repository || "").trim();
        const repositoryLower = repositoryValue.toLowerCase();
        const arxivRepositoryNames = new Set([
          "arxiv",
          "arxiv.org",
          "www.arxiv.org",
          "export.arxiv.org",
          "https://arxiv.org",
          "https://arxiv.org/",
          "http://arxiv.org",
          "http://arxiv.org/",
        ]);
        if (!repositoryAvailable) {
          // Runtime schema lacks the repository field entirely: preserve the
          // legacy archiveID-as-arXiv reading only with an explicit limitation.
          addReason(
            index.incompleteReasons,
            "repository_field_unavailable_archive_id_fallback",
          );
          malformed += parseNativeField(
            "arxiv",
            archiveRaw,
            occurrences,
            unresolved,
            index,
          );
        } else if (!repositoryValue) {
          addReason(index.incompleteReasons, "archive_repository_missing");
        } else if (arxivRepositoryNames.has(repositoryLower)) {
          malformed += parseNativeField(
            "arxiv",
            archiveRaw,
            occurrences,
            unresolved,
            index,
          );
        } else if (
          repositoryLower.includes("arxiv") ||
          [
            "unknown",
            "unknown repository",
            "unclear",
            "ambiguous",
            "n/a",
            "na",
            "?",
            "none",
            "multiple",
          ].includes(repositoryLower)
        ) {
          addReason(index.incompleteReasons, "archive_repository_ambiguous");
        }
        // Explicit non-arXiv repository values never index archiveID as arXiv.
      }
      malformed += parseExtraField(values.extra || "", occurrences, unresolved, index);
      malformed += parseUrlField(values.url || "", occurrences, unresolved);
      index.malformedValueCount += malformed;
      // Repeated representations of the same identifier within one item/source
      // are indexed once (matching already groups by item Key).
      const uniqueOccurrences: StoredOccurrence[] = [];
      const seenOccurrences = new Set<string>();
      for (const occ of occurrences) {
        const occKey = [
          occ.identifierType,
          occ.equivalenceKey,
          occ.version === null ? "null" : String(occ.version),
          occ.source,
          occ.field,
          occ.label || "",
        ].join("|");
        if (seenOccurrences.has(occKey)) continue;
        seenOccurrences.add(occKey);
        uniqueOccurrences.push(occ);
      }
      const indexed: IndexedLibraryItem = {
        key: keyRead.value,
        itemType: typeName,
        deleted: deletedRead.value,
        occurrences: uniqueOccurrences,
        unresolved,
      };
      index.items.push(indexed);
      for (const occ of uniqueOccurrences) {
        const map = maps[occ.identifierType];
        const key = occ.equivalenceKey;
        let list = map.get(key);
        if (!list) {
          list = [];
          map.set(key, list);
        }
        list.push({ item: indexed, occ });
      }
    }
    for (const id of chunk) {
      if (!loadedIds.has(id)) {
        addReason(index.incompleteReasons, "candidate_load_failed");
        index.unreadableCount += 1;
      }
    }
  }
  index.complete = index.incompleteReasons.length === 0;
  index.status = index.complete ? "complete" : "incomplete";
  return index;
}

function emptyMatches(
  status: string,
  reason: string,
  complete = false,
): Json {
  return {
    status,
    complete,
    exact: { active: emptyGroup(), trashed: emptyGroup() },
    possible: { active: emptyGroup(), trashed: emptyGroup() },
    versionConflicts: { active: emptyGroup(), trashed: emptyGroup() },
    multipleExactActive: false,
    multipleExactAny: false,
    conflictCount: 0,
    reasons: [reason],
  };
}

function sourceSortKey(entry: Json): string {
  const source = String(entry.source || "");
  const order =
    source === "native_field"
      ? "0"
      : source === "labeled_extra"
        ? "1"
        : "2";
  return [order, String(entry.field || ""), String(entry.label || "")].join(
    "\u0000",
  );
}

function lookupIdentifierMatches(
  parsed: ParsedIdentifier,
  index: LibraryIdentifierIndex,
): Json {
  if (!index || index.status === "not_scanned") {
    return emptyMatches("not_searched", "library_not_scanned", false);
  }
  const type = parsed.type as StoredIdentifierType;
  const map = index.maps[type];
  const entries = map.get(parsed.equivalenceKey as string) || [];
  const byItem = new Map<string, { item: IndexedLibraryItem; occs: StoredOccurrence[] }>();
  for (const entry of entries) {
    let bucket = byItem.get(entry.item.key);
    if (!bucket) {
      bucket = { item: entry.item, occs: [] };
      byItem.set(entry.item.key, bucket);
    }
    bucket.occs.push(entry.occ);
  }
  const exactActive: Json[] = [];
  const exactTrashed: Json[] = [];
  const possibleActive: Json[] = [];
  const possibleTrashed: Json[] = [];
  const vcActive: Json[] = [];
  const vcTrashed: Json[] = [];
  for (const bucket of byItem.values()) {
    const item = bucket.item;
    const occs = bucket.occs;
    const itemOccsOfType = item.occurrences.filter(
      (o) => o.identifierType === type,
    );
    const unresolvedOfType = item.unresolved.filter(
      (u) => u.identifierType === type,
    );
    let matchKind: "exact" | "possible" | "version_conflict" | null = null;
    const basis: string[] = [];
    const conflicts: string[] = [];
    const entry: Json = {
      key: item.key,
      itemType: item.itemType,
      deleted: item.deleted,
      identifierType: type,
      matchKind: "exact",
      basis,
      sources: [],
      conflicts,
    };
    if (type === "doi" || type === "isbn" || type === "pmid") {
      matchKind = "exact";
      basis.push(
        type === "doi"
          ? "normalized_doi_exact"
          : type === "isbn"
            ? "normalized_isbn13_equivalent"
            : "normalized_pmid_exact",
      );
    } else {
      const inputVersion = parsed.version;
      const versions = sortUniqueStrings(
        occs.map((o) => (o.version === null ? "null" : String(o.version))),
      ).map((v) => (v === "null" ? null : Number(v)));
      entry.storedVersions = versions;
      entry.inputVersion = inputVersion;
      if (inputVersion === null) {
        if (versions.includes(null)) {
          matchKind = "exact";
          basis.push("normalized_arxiv_base_exact");
          if (versions.some((v) => v !== null)) {
            conflicts.push("arxiv_other_version_present");
          }
        } else {
          matchKind = "possible";
          basis.push("normalized_arxiv_version_unspecified");
        }
      } else if (versions.includes(inputVersion)) {
        matchKind = "exact";
        basis.push("normalized_arxiv_version_exact");
        if (versions.some((v) => v !== inputVersion)) {
          conflicts.push("arxiv_other_version_present");
        }
      } else if (versions.includes(null)) {
        matchKind = "possible";
        basis.push("normalized_arxiv_stored_version_unspecified");
        if (versions.some((v) => v !== null)) {
          conflicts.push("arxiv_other_version_present");
        }
      } else {
        matchKind = "version_conflict";
        basis.push("normalized_arxiv_same_base_version_mismatch");
        conflicts.push("arxiv_version_mismatch");
        const nonNull = versions.filter((v) => v !== null) as number[];
        entry.storedVersion = nonNull.length ? Math.min(...nonNull) : null;
      }
      if (matchKind !== "version_conflict" && versions.length === 1 && versions[0] !== null) {
        entry.storedVersion = versions[0];
      } else if (matchKind !== "version_conflict" && versions.length === 1 && versions[0] === null) {
        entry.storedVersion = null;
      }
    }
    // sources from occurrences supporting this classification
    const sourceMap = new Map<string, Json>();
    for (const occ of occs) {
      if (type === "isbn" || type === "doi" || type === "pmid") {
        // all occurrences in this bucket share the equivalence key
      } else {
        const inputVersion = parsed.version;
        if (matchKind === "exact" && inputVersion !== null && occ.version !== inputVersion) {
          continue;
        }
        if (matchKind === "exact" && inputVersion === null && occ.version !== null) {
          continue;
        }
        if (matchKind === "possible" && inputVersion !== null && occ.version !== null) {
          continue;
        }
        if (matchKind === "possible" && inputVersion === null && occ.version === null) {
          continue;
        }
      }
      const key = occ.source + "|" + occ.field + "|" + (occ.label || "");
      if (!sourceMap.has(key)) {
        const ref: Json = { source: occ.source, field: occ.field };
        if (occ.label) ref.label = occ.label;
        sourceMap.set(key, ref);
      }
    }
    entry.sources = [...sourceMap.values()].sort((a, b) =>
      sourceSortKey(a) < sourceSortKey(b) ? -1 : sourceSortKey(a) > sourceSortKey(b) ? 1 : 0,
    );
    if (type !== "isbn") {
      for (const occ of itemOccsOfType) {
        if (occ.equivalenceKey !== parsed.equivalenceKey) {
          addReason(conflicts, "conflicting_" + type + "_values");
        }
      }
    }
    if (unresolvedOfType.length > 0 && type !== "isbn") {
      addReason(conflicts, "malformed_" + type + "_value");
    }
    entry.matchKind = matchKind;
    if (item.deleted) {
      if (matchKind === "exact") exactTrashed.push(entry);
      else if (matchKind === "possible") possibleTrashed.push(entry);
      else vcTrashed.push(entry);
    } else {
      if (matchKind === "exact") exactActive.push(entry);
      else if (matchKind === "possible") possibleActive.push(entry);
      else vcActive.push(entry);
    }
  }
  const exact = {
    active: finalizeGroup(exactActive),
    trashed: finalizeGroup(exactTrashed),
  };
  const possible = {
    active: finalizeGroup(possibleActive),
    trashed: finalizeGroup(possibleTrashed),
  };
  const versionConflicts = {
    active: finalizeGroup(vcActive),
    trashed: finalizeGroup(vcTrashed),
  };
  const activeExact = exactActive.length;
  const activePossible = possibleActive.length;
  const trashedExact = exactTrashed.length;
  const trashedPossible = possibleTrashed.length;
  const versionConflictTotal = vcActive.length + vcTrashed.length;
  let status: string;
  if (activeExact > 1) status = "multiple_matches";
  else if (activeExact === 1) status = "match";
  else if (activePossible > 1) status = "multiple_matches";
  else if (activePossible === 1) status = "match";
  else if (trashedExact > 1 || (trashedExact === 0 && trashedPossible > 1)) {
    status = "multiple_matches";
  } else if (trashedExact > 0 || trashedPossible > 0) {
    status = "match";
  } else if (versionConflictTotal > 0) {
    status = "version_conflict_only";
  } else {
    status = index.complete ? "no_match" : "read_incomplete";
  }
  const allEntries = [
    ...exactActive,
    ...exactTrashed,
    ...possibleActive,
    ...possibleTrashed,
    ...vcActive,
    ...vcTrashed,
  ];
  const conflictCount = allEntries.filter((e) => e.conflicts.length > 0).length;
  const reasons: string[] = [];
  if (!index.complete) reasons.push("library_scan_incomplete");
  if (status === "match" || status === "multiple_matches") reasons.push("library_matches_present");
  if (status === "multiple_matches") reasons.push("multiple_matches_present");
  if (status === "version_conflict_only") reasons.push("version_conflicts_present");
  if (status === "no_match") reasons.push("no_match_in_selected_library");
  if (status === "read_incomplete") reasons.push("scan_incomplete_no_zero_hit_claim");
  if (activeExact + activePossible === 0 && (trashedExact + trashedPossible) > 0) {
    reasons.push("trashed_matches_only");
  }
  if (versionConflictTotal > 0 && status !== "version_conflict_only") {
    reasons.push("version_conflicts_present");
  }
  if (conflictCount > 0) reasons.push("conflicting_signals_present");
  return {
    status,
    complete: index.complete,
    exact,
    possible,
    versionConflicts,
    multipleExactActive: activeExact > 1,
    multipleExactAny: activeExact + trashedExact > 1,
    conflictCount,
    reasons: sortUniqueStrings(reasons),
  };
}

/* ------------------------------------------------------------------ */
/* Main preview                                                        */
/* ------------------------------------------------------------------ */

function cloneJson(value: Json): Json {
  return JSON.parse(JSON.stringify(value));
}

async function resolveTargetLibrary(requested: number | undefined): Promise<{
  libraryID: number;
  library: any;
}> {
  try {
    const resolved = resolvePreviewLibrary(requested);
    const library = resolved.library;
    const typeRead = safeRead(library, "libraryType");
    if (!typeRead.ok || typeof typeRead.value !== "string" || !typeRead.value) {
      throw new IdentifierPreviewError("library_type_unverified");
    }
    if (typeRead.value === "feed") {
      throw new IdentifierPreviewError("library_type_unsupported");
    }
    const deletedRead = safeRead(library, "deleted");
    if (!deletedRead.ok) {
      throw new IdentifierPreviewError("library_deleted_state_unverified");
    }
    if (deletedRead.value === true) {
      throw new IdentifierPreviewError("library_deleted");
    }
    if (deletedRead.value !== undefined && typeof deletedRead.value !== "boolean") {
      throw new IdentifierPreviewError("library_deleted_state_unverified");
    }
    return { libraryID: resolved.libraryID, library };
  } catch (error) {
    if (isIdentifierPreviewError(error)) throw error;
    if (isPreviewImportError(error)) {
      throw new IdentifierPreviewError(error.code);
    }
    throw new IdentifierPreviewError("library_unverifiable");
  }
}

export async function previewIdentifiers(raw: unknown): Promise<Json> {
  const request = parseRequest(raw);
  const writeEnabled = isWriteEnabled();
  const { libraryID, library } = await resolveTargetLibrary(request.libraryID);
  const libraryTypeRead = safeRead(library, "libraryType");
  const permissions = libraryPermissions(libraryID, writeEnabled);

  const parsedItems: Array<{
    sourceIndex: number;
    requestedHint: string | null;
    parsed: ParsedIdentifier;
  }> = [];
  for (let i = 0; i < request.identifiers.length; i += 1) {
    const entry = request.identifiers[i];
    const hint = entry.typeHint || request.typeHint;
    parsedItems.push({
      sourceIndex: i + 1,
      requestedHint: hint,
      parsed: parseIdentifierInput(entry.value, hint),
    });
  }

  // Intra-batch equivalence groups (computed over all processed inputs,
  // independent of pagination).
  interface GroupInfo {
    groupId: string;
    groupSize: number;
    members: number[];
  }
  const groupsByKey = new Map<string, GroupInfo>();
  const parsedGroups: Array<GroupInfo | null> = parsedItems.map((item) => {
    if (item.parsed.status !== "valid") return null;
    const key = item.parsed.type + "|" + item.parsed.equivalenceKey;
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        groupId: "identifier_group_" + (groupsByKey.size + 1),
        groupSize: 0,
        members: [],
      };
      groupsByKey.set(key, group);
    }
    group.groupSize += 1;
    group.members.push(item.sourceIndex);
    return group;
  });

  const intraFor = (index: number): Json => {
    const item = parsedItems[index];
    const group = parsedGroups[index];
    if (!group || !item.parsed.equivalenceKey) {
      return {
        groupId: null,
        groupSize: 0,
        equivalentSourceIndexes: [],
        exactDuplicateSourceIndexes: [],
        versionDifferenceSourceIndexes: [],
        hasEquivalentDuplicate: false,
        hasExactDuplicate: false,
        hasVersionDifference: false,
        isFirstInGroup: false,
      };
    }
    const exactDuplicates: number[] = [];
    const versionDifferences: number[] = [];
    for (const memberIndex of group.members) {
      const other = parsedItems[memberIndex - 1];
      if (memberIndex === item.sourceIndex) continue;
      const sameType = other.parsed.type === item.parsed.type;
      const sameEquivalence =
        other.parsed.equivalenceKey === item.parsed.equivalenceKey;
      if (!sameType || !sameEquivalence) continue;
      if (item.parsed.type === "arxiv") {
        if (other.parsed.version === item.parsed.version) {
          exactDuplicates.push(memberIndex);
        } else {
          versionDifferences.push(memberIndex);
        }
      } else if (other.parsed.normalized === item.parsed.normalized) {
        exactDuplicates.push(memberIndex);
      }
      // Equivalent but differently represented ISBN forms stay in the same
      // equivalence group without being counted as exact textual duplicates.
    }
    const exactWithSelf = [...exactDuplicates, item.sourceIndex].sort(
      (a, b) => a - b,
    );
    return {
      groupId: group.groupId,
      groupSize: group.groupSize,
      equivalentSourceIndexes: [...group.members].sort((a, b) => a - b),
      exactDuplicateSourceIndexes: exactWithSelf,
      versionDifferenceSourceIndexes: versionDifferences.sort((a, b) => a - b),
      hasEquivalentDuplicate: group.groupSize > 1,
      hasExactDuplicate: exactDuplicates.length > 0,
      hasVersionDifference: versionDifferences.length > 0,
      isFirstInGroup: group.members[0] === item.sourceIndex,
    };
  };

  const validCountPre = parsedItems.filter((i) => i.parsed.status === "valid").length;
  let index: LibraryIdentifierIndex | null = null;
  if (validCountPre > 0) {
    index = await buildLibraryIdentifierIndex(libraryID);
  }
  const lookupCache = new Map<string, Json>();
  let lookupRequestCount = 0;
  const items: Json[] = parsedItems.map((entry, i) => {
    const parsed = entry.parsed;
    let matches: Json;
    if (parsed.status !== "valid" || !index) {
      const reason =
        parsed.status === "invalid"
          ? "invalid_identifier"
          : parsed.status === "ambiguous"
            ? "ambiguous_identifier"
            : "unsupported_identifier";
      matches = emptyMatches("not_searched", reason, false);
    } else {
      lookupRequestCount += 1;
      const cacheKey =
        parsed.type +
        "|" +
        (parsed.equivalenceKey || "") +
        "|" +
        (parsed.version === null ? "" : String(parsed.version));
      const cached = lookupCache.get(cacheKey);
      if (cached) {
        matches = cloneJson(cached);
      } else {
        matches = lookupIdentifierMatches(parsed, index);
        lookupCache.set(cacheKey, cloneJson(matches));
      }
    }
    return {
      sourceIndex: entry.sourceIndex,
      status: parsed.status,
      typeHintApplied: entry.requestedHint,
      recognized:
        parsed.status !== "invalid" ||
        parsed.type !== null ||
        parsed.ambiguities.length > 0,
      type: parsed.type,
      detectedTypes: parsed.detectedTypes,
      normalized: parsed.normalized,
      equivalenceKey: parsed.equivalenceKey,
      version: parsed.version,
      format: parsed.format,
      validation: parsed.validation,
      changes: parsed.changes,
      reasons: parsed.reasons,
      ambiguities: parsed.ambiguities,
      intraBatch: intraFor(i),
      matches,
      externalLookup: { performed: false, status: "not_performed" },
      approvalRequired: false,
      executed: false,
      written: false,
    };
  });

  const statusCounts = { valid: 0, invalid: 0, ambiguous: 0, unsupported: 0 };
  const matchStatusCounts: Record<string, number> = {
    match: 0,
    multiple_matches: 0,
    version_conflict_only: 0,
    no_match: 0,
    read_incomplete: 0,
    not_searched: 0,
  };
  let matchedActiveCount = 0;
  let matchedTrashedOnlyCount = 0;
  let incompleteMatchCount = 0;
  let conflictItems = 0;
  let versionConflictItems = 0;
  let trashedMatchItems = 0;
  let multipleExactItems = 0;
  for (const item of items) {
    statusCounts[item.status as keyof typeof statusCounts] += 1;
    matchStatusCounts[item.matches.status] =
      (matchStatusCounts[item.matches.status] || 0) + 1;
    if (!item.matches.complete && item.status === "valid") incompleteMatchCount += 1;
    const activeTotal =
      item.matches.exact.active.totalCount +
      item.matches.possible.active.totalCount;
    const trashTotal =
      item.matches.exact.trashed.totalCount +
      item.matches.possible.trashed.totalCount;
    if (activeTotal > 0) matchedActiveCount += 1;
    else if (
      (item.matches.status === "match" ||
        item.matches.status === "multiple_matches") &&
      trashTotal > 0
    ) {
      matchedTrashedOnlyCount += 1;
    }
    if (trashTotal > 0) trashedMatchItems += 1;
    if (item.matches.conflictCount > 0) conflictItems += 1;
    if (
      item.matches.versionConflicts.active.totalCount +
        item.matches.versionConflicts.trashed.totalCount >
      0
    ) {
      versionConflictItems += 1;
    }
    if (item.matches.multipleExactActive) multipleExactItems += 1;
  }
  const processedCount = items.length;
  const start = Math.min(request.offset, processedCount);
  const sliceEnd = Math.min(processedCount, start + request.limit);
  const returned: Json[] = [];
  let outputChars = 0;
  for (let i = start; i < sliceEnd; i += 1) {
    const item = items[i];
    const size = JSON.stringify(item).length;
    if (returned.length > 0 && outputChars + size > MAX_IDENTIFIER_OUTPUT_CHARS) {
      break;
    }
    returned.push(item);
    outputChars += size;
  }
  const beforeOffsetCount = start;
  const afterLimitCount = processedCount - sliceEnd;
  const outputTruncatedCount = sliceEnd - start - returned.length;
  const omittedCount = beforeOffsetCount + afterLimitCount + outputTruncatedCount;
  const pagination = {
    offset: request.offset,
    limit: request.limit,
    processedCount,
    returnedCount: returned.length,
    omittedCount,
    beforeOffsetCount,
    afterLimitCount,
    outputTruncated: outputTruncatedCount > 0,
    outputTruncatedCount,
    truncated: returned.length < processedCount,
  };

  const duplicateGroups = [...groupsByKey.values()].filter((g) => g.groupSize > 1);
  const itemsInDuplicateGroups = duplicateGroups.reduce(
    (sum, g) => sum + g.groupSize,
    0,
  );
  const repeatedInputCount = duplicateGroups.reduce(
    (sum, g) => sum + g.groupSize - 1,
    0,
  );
  const statusSum =
    statusCounts.valid +
    statusCounts.invalid +
    statusCounts.ambiguous +
    statusCounts.unsupported;
  const matchStatusSum = Object.values(matchStatusCounts).reduce(
    (sum, n) => sum + n,
    0,
  );
  const libraryComplete = !index ? false : index.complete;
  const libraryScanned = index !== null;
  const warnings: string[] = [];
  if (beforeOffsetCount > 0 || afterLimitCount > 0) warnings.push("identifiers_paginated");
  if (outputTruncatedCount > 0) warnings.push("output_truncated");
  if (statusCounts.invalid > 0) warnings.push("invalid_identifiers_present");
  if (statusCounts.ambiguous > 0) warnings.push("ambiguous_identifiers_present");
  if (statusCounts.unsupported > 0) warnings.push("unsupported_identifiers_present");
  if (libraryScanned && !libraryComplete) warnings.push("library_scan_incomplete");
  if (index && index.malformedValueCount > 0) warnings.push("malformed_library_identifier_present");
  if (index && index.uncertainIsbnFieldCount > 0) warnings.push("isbn_split_uncertain_present");
  if (duplicateGroups.length > 0) warnings.push("intra_batch_duplicates_present");
  if (items.some((i) => i.intraBatch.hasVersionDifference)) {
    warnings.push("intra_batch_version_differences_present");
  }
  if (multipleExactItems > 0) warnings.push("multiple_exact_matches_present");
  if (trashedMatchItems > 0) warnings.push("trashed_matches_present");
  if (conflictItems > 0) warnings.push("conflicting_signals_present");
  if (versionConflictItems > 0) warnings.push("version_conflicts_present");
  if (items.some((i) => i.matches.exact.active.truncated || i.matches.exact.trashed.truncated || i.matches.possible.active.truncated || i.matches.possible.trashed.truncated || i.matches.versionConflicts.active.truncated || i.matches.versionConflicts.trashed.truncated)) {
    warnings.push("match_list_truncated");
  }

  const indexFieldAvailability = index
    ? index.fieldAvailability
    : {
        DOI: true,
        ISBN: true,
        PMID: true,
        archiveID: true,
        repository: true,
        extra: true,
        url: true,
      };
  const libraryOut: Json = {
    libraryID,
    libraryType: libraryTypeRead.value,
    scanned: libraryScanned,
    status: index ? index.status : "not_scanned",
    scope: "target_library_regular_items_including_trash",
    complete: libraryComplete,
    candidateTotal: index ? index.candidateTotal : null,
    candidateScannedCount: index ? index.scannedCount : 0,
    candidateLoadedCount: index ? index.items.length : 0,
    unreadableCount: index ? index.unreadableCount : 0,
    malformedValueCount: index ? index.malformedValueCount : 0,
    uncertainIsbnFieldCount: index ? index.uncertainIsbnFieldCount : 0,
    searchCount: index ? index.searchCalls : 0,
    itemLoadCalls: index ? index.itemLoadCalls : 0,
    fieldsChecked: ["DOI", "ISBN", "PMID", "archiveID", "repository", "extra", "url"],
    fieldAvailability: indexFieldAvailability,
    extraPolicy: "explicit_labeled_lines_only",
    urlPolicy: "trusted_identifier_hosts_only_never_fetched",
    incompleteReasons: index
      ? [...index.incompleteReasons]
      : ["no_valid_identifiers_to_search"],
    externalLookupPerformed: false,
  };

  return {
    identifierPreviewVersion: IDENTIFIER_PREVIEW_VERSION,
    tool: "preview_identifiers",
    readOnly: true,
    executed: false,
    imported: false,
    approvalRequired: false,
    executionAvailable: false,
    writesPerformed: false,
    status: libraryScanned && !libraryComplete ? "incomplete" : "complete",
    target: {
      libraryID,
      libraryType: libraryTypeRead.value,
      exists: true,
      deleted: false,
      valid: true,
      permissions,
      writeGate: { enabled: writeEnabled },
    },
    permissions,
    writeGate: { enabled: writeEnabled },
    externalLookup: {
      performed: false,
      status: "not_performed",
      reason: "offline_only",
      networkRequests: 0,
      fixtureInputAccepted: false,
      autoSelection: false,
    },
    sideEffects: {
      writes: 0,
      itemsCreated: 0,
      itemSettersCalled: 0,
      databaseWrites: 0,
      filesAccessed: 0,
      networkRequests: 0,
      approvalsIssued: 0,
      externalLookups: 0,
    },
    library: libraryOut,
    pagination,
    summary: {
      inputCount: processedCount,
      processedCount,
      returnedCount: returned.length,
      omittedCount,
      validCount: statusCounts.valid,
      invalidCount: statusCounts.invalid,
      ambiguousCount: statusCounts.ambiguous,
      unsupportedCount: statusCounts.unsupported,
      statusCounts: {
        valid: statusCounts.valid,
        invalid: statusCounts.invalid,
        ambiguous: statusCounts.ambiguous,
        unsupported: statusCounts.unsupported,
      },
      matchStatusCounts,
      matchedCount:
        matchStatusCounts.match + matchStatusCounts.multiple_matches,
      matchedActiveCount,
      matchedTrashedOnlyCount,
      matchedTrashedCount: trashedMatchItems,
      noMatchCount: matchStatusCounts.no_match,
      versionConflictOnlyCount: matchStatusCounts.version_conflict_only,
      readIncompleteCount: matchStatusCounts.read_incomplete,
      notSearchedCount: matchStatusCounts.not_searched,
      incompleteMatchCount,
      multipleExactItemCount: multipleExactItems,
      conflictItemCount: conflictItems,
      versionConflictItemCount: versionConflictItems,
      duplicateGroupCount: duplicateGroups.length,
      itemsInDuplicateGroups,
      repeatedInputCount,
      libraryScanCount: libraryScanned ? 1 : 0,
      searchCount: index ? index.searchCalls : 0,
      itemLoadCalls: index ? index.itemLoadCalls : 0,
      candidateTotal: index ? index.candidateTotal : null,
      candidateScannedCount: index ? index.scannedCount : 0,
      unreadableCount: index ? index.unreadableCount : 0,
      malformedValueCount: index ? index.malformedValueCount : 0,
      uncertainIsbnFieldCount: index ? index.uncertainIsbnFieldCount : 0,
      lookupRequestCount,
      lookupEvaluationCount: lookupCache.size,
      statusCountSum: statusSum,
      matchStatusCountSum: matchStatusSum,
      countsConserved:
        returned.length + omittedCount === processedCount &&
        statusSum === processedCount &&
        matchStatusSum === processedCount,
    },
    items: returned,
    warnings: sortUniqueStrings(warnings),
  };
}
