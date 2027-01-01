/**
 * Minimal result contract for FUTURE explicit external identifier resolution
 * (M04e2+). This module is pure and offline: it interprets synthetic
 * in-memory response fixtures only. It performs no network request, does not
 * accept arbitrary URLs, never auto-selects a candidate and never exposes any
 * fixture injection entry through the MCP server.
 *
 * Source APIs, rate limits, authentication and response fields must each be
 * verified separately before a source is considered production-ready.
 */

import { parseIdentifierInput } from "./identifierPreview";

type Json = Record<string, any>;

export const RESOLUTION_CONTRACT_VERSION = 1;
export const RESOLUTION_IDENTIFIER_TYPES = ["doi", "isbn", "pmid", "arxiv"] as const;

export interface ResolutionRequest {
  identifierType: "doi" | "isbn" | "pmid" | "arxiv";
  normalized: string;
  equivalenceKey: string;
  version?: number | null;
}

export interface SourceResolutionFixture {
  source?: unknown;
  status?: unknown;
  timeout?: unknown;
  body?: unknown;
}

function isPlainObject(value: unknown): value is Json {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isSupportedType(value: unknown): value is ResolutionRequest["identifierType"] {
  return (
    typeof value === "string" &&
    (RESOLUTION_IDENTIFIER_TYPES as readonly string[]).includes(value)
  );
}

function sortUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function normalizeRequest(request: unknown): ResolutionRequest | null {
  if (!isPlainObject(request)) return null;
  if (!isSupportedType(request.identifierType)) return null;
  if (typeof request.normalized !== "string" || !request.normalized) return null;
  if (typeof request.equivalenceKey !== "string" || !request.equivalenceKey) {
    return null;
  }
  let version: number | null = null;
  if (request.version !== undefined && request.version !== null) {
    if (
      typeof request.version !== "number" ||
      !Number.isSafeInteger(request.version) ||
      request.version < 1
    ) {
      return null;
    }
    version = request.version;
  }
  return {
    identifierType: request.identifierType,
    normalized: request.normalized,
    equivalenceKey: request.equivalenceKey,
    version,
  };
}

interface ParsedCandidateIdentifier {
  normalized: string;
  equivalenceKey: string;
  version: number | null;
}

function interpretCandidateRecord(
  record: unknown,
): { ok: true; candidate: Json; normalizedIdentifiers: Record<string, ParsedCandidateIdentifier> } | { ok: false; reason: string } {
  if (!isPlainObject(record)) return { ok: false, reason: "invalid_candidate_shape" };
  const allowed = new Set(["sourceRecordId", "identifiers", "title", "year"]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    return { ok: false, reason: "invalid_candidate_shape" };
  }
  if (
    typeof record.sourceRecordId !== "string" ||
    record.sourceRecordId.trim() === ""
  ) {
    return { ok: false, reason: "invalid_candidate_shape" };
  }
  if (!isPlainObject(record.identifiers)) {
    return { ok: false, reason: "invalid_candidate_shape" };
  }
  if (
    record.title !== undefined &&
    record.title !== null &&
    typeof record.title !== "string"
  ) {
    return { ok: false, reason: "invalid_candidate_shape" };
  }
  if (
    record.year !== undefined &&
    record.year !== null &&
    typeof record.year !== "string"
  ) {
    return { ok: false, reason: "invalid_candidate_shape" };
  }
  const normalizedIdentifiers: Record<string, ParsedCandidateIdentifier> = {};
  for (const [key, value] of Object.entries(record.identifiers)) {
    if (!isSupportedType(key)) {
      return { ok: false, reason: "invalid_candidate_shape" };
    }
    if (typeof value !== "string" || !value.trim()) {
      return { ok: false, reason: "invalid_candidate_shape" };
    }
    const parsed = parseIdentifierInput(value, key);
    if (parsed.status !== "valid" || parsed.type !== key) {
      return { ok: false, reason: "candidate_identifier_invalid" };
    }
    normalizedIdentifiers[key] = {
      normalized: parsed.normalized as string,
      equivalenceKey: parsed.equivalenceKey as string,
      version: parsed.version,
    };
  }
  const identifiersOut: Json = {};
  for (const key of RESOLUTION_IDENTIFIER_TYPES) {
    const entry = normalizedIdentifiers[key];
    if (!entry) continue;
    // ISBN is canonically represented as ISBN-13 for cross-source comparison.
    identifiersOut[key] =
      key === "isbn" ? entry.equivalenceKey : entry.normalized;
  }
  return {
    ok: true,
    normalizedIdentifiers,
    candidate: {
      source: "",
      sourceRecordId: record.sourceRecordId,
      identifiers: identifiersOut,
      title: record.title === undefined ? null : record.title,
      year: record.year === undefined || record.year === null ? null : record.year,
    },
  };
}

function makeOutcome(
  source: string,
  request: ResolutionRequest,
  outcome: string,
  options: {
    httpStatus?: number | null;
    retryable?: boolean;
    candidates?: Json[];
    reasons?: string[];
    rejectedCandidateCount?: number;
  } = {},
): Json {
  const candidates = options.candidates || [];
  return {
    contractVersion: RESOLUTION_CONTRACT_VERSION,
    source,
    request: {
      identifierType: request.identifierType,
      normalized: request.normalized,
      equivalenceKey: request.equivalenceKey,
      version: request.version ?? null,
    },
    outcome,
    retryable: options.retryable === true,
    httpStatus: options.httpStatus ?? null,
    candidateCount: candidates.length,
    candidates,
    rejectedCandidateCount: options.rejectedCandidateCount || 0,
    reasons: sortUnique(options.reasons || []),
    selectedCandidate: null,
    autoSelected: false,
    externalRequestPerformed: false,
    sourceVerification: "fixture_memory_only",
  };
}

/**
 * Interpret ONE synthetic source response fixture against a normalized
 * request. Returns a stable outcome without selecting any candidate.
 */
export function interpretSourceResolution(
  rawRequest: unknown,
  fixture: SourceResolutionFixture,
): Json {
  const request = normalizeRequest(rawRequest);
  const source =
    isPlainObject(fixture) && typeof fixture.source === "string" && fixture.source.trim()
      ? fixture.source
      : "";
  if (!request) {
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      source,
      request: null,
      outcome: "invalid_request",
      retryable: false,
      httpStatus: null,
      candidateCount: 0,
      candidates: [],
      rejectedCandidateCount: 0,
      reasons: ["invalid_request"],
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  if (!isPlainObject(fixture)) {
    return makeOutcome(source, request, "invalid_response", {
      reasons: ["fixture_not_object"],
    });
  }
  if (!source) {
    return makeOutcome("", request, "invalid_response", {
      reasons: ["source_missing"],
    });
  }
  if (fixture.timeout === true) {
    return makeOutcome(source, request, "timeout", {
      retryable: true,
      reasons: ["source_timeout"],
    });
  }
  const status = fixture.status;
  if (typeof status !== "number" || !Number.isSafeInteger(status)) {
    return makeOutcome(source, request, "invalid_response", {
      reasons: ["status_missing"],
    });
  }
  const httpStatus = status;
  if (status === 408 || status === 504) {
    return makeOutcome(source, request, "timeout", {
      httpStatus,
      retryable: true,
      reasons: ["source_timeout"],
    });
  }
  if (status === 429) {
    return makeOutcome(source, request, "rate_limited", {
      httpStatus,
      retryable: true,
      reasons: ["source_rate_limited"],
    });
  }
  if (status < 200 || status >= 300) {
    return makeOutcome(source, request, "error", {
      httpStatus,
      retryable: status >= 500,
      reasons: [status >= 500 ? "source_server_error" : "source_client_error"],
    });
  }
  if (!isPlainObject(fixture.body) || !Array.isArray(fixture.body.records)) {
    return makeOutcome(source, request, "invalid_response", {
      httpStatus,
      reasons: ["invalid_response_body"],
    });
  }
  const records: unknown[] = fixture.body.records;
  if (records.length === 0) {
    return makeOutcome(source, request, "no_result", {
      httpStatus,
      reasons: ["no_records"],
    });
  }
  const candidates: Json[] = [];
  const rejectedReasons: string[] = [];
  let rejectedCount = 0;
  for (const record of records) {
    const interpreted = interpretCandidateRecord(record);
    if (!interpreted.ok) {
      rejectedCount += 1;
      return makeOutcome(source, request, "invalid_response", {
        httpStatus,
        reasons: [interpreted.reason],
        rejectedCandidateCount: rejectedCount,
      });
    }
    const parsed = interpreted.normalizedIdentifiers[request.identifierType];
    if (!parsed) {
      return makeOutcome(source, request, "identifier_mismatch", {
        httpStatus,
        candidates: [],
        reasons: ["expected_identifier_missing"],
        rejectedCandidateCount: records.length,
      });
    }
    let matches = parsed.equivalenceKey === request.equivalenceKey;
    if (matches && request.identifierType === "arxiv") {
      if (
        request.version !== null &&
        request.version !== undefined &&
        parsed.version !== null &&
        parsed.version !== request.version
      ) {
        matches = false;
        return makeOutcome(source, request, "identifier_mismatch", {
          httpStatus,
          candidates: [],
          reasons: ["arxiv_version_mismatch"],
          rejectedCandidateCount: records.length,
        });
      }
    }
    if (!matches) {
      return makeOutcome(source, request, "identifier_mismatch", {
        httpStatus,
        candidates: [],
        reasons: ["returned_identifier_differs"],
        rejectedCandidateCount: records.length,
      });
    }
    const candidate = { ...interpreted.candidate, source };
    candidates.push(candidate);
  }
  if (candidates.length === 1) {
    return makeOutcome(source, request, "unique", {
      httpStatus,
      candidates,
      reasons: [],
    });
  }
  return makeOutcome(source, request, "multiple", {
    httpStatus,
    candidates,
    reasons: ["multiple_candidates"],
  });
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function candidateSignature(candidate: Json): {
  identifiers: Record<string, string>;
  title: string;
  year: string | null;
} {
  return {
    identifiers: { ...(candidate.identifiers || {}) },
    title: normalizeTitle(candidate.title),
    year: typeof candidate.year === "string" && candidate.year ? candidate.year : null,
  };
}

function candidatesConflict(a: Json, b: Json): boolean {
  const sa = candidateSignature(a);
  const sb = candidateSignature(b);
  for (const key of Object.keys(sa.identifiers)) {
    if (
      hasOwn(sb.identifiers, key) &&
      sa.identifiers[key] !== sb.identifiers[key]
    ) {
      return true;
    }
  }
  if (sa.year !== null && sb.year !== null && sa.year !== sb.year) return true;
  if (sa.title && sb.title && sa.title !== sb.title) return true;
  return false;
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * Aggregate synthetic source response fixtures. Conflicting unique sources
 * produce source_conflict; agreeing sources still never auto-select.
 */
export function interpretResolutionFixtures(
  rawRequest: unknown,
  fixtures: unknown,
): Json {
  const request = normalizeRequest(rawRequest);
  const emptyOutcome = (
    outcome: string,
    reasons: string[] = [],
  ): Json => ({
    contractVersion: RESOLUTION_CONTRACT_VERSION,
    sourceOutcomes: [],
    outcome,
    retryable: false,
    candidateCount: 0,
    candidates: [],
    sourcesAgree: null,
    incomplete: false,
    reasons: sortUnique(reasons),
    selectedCandidate: null,
    autoSelected: false,
    externalRequestPerformed: false,
    sourceVerification: "fixture_memory_only",
  });
  if (!request) return emptyOutcome("invalid_request", ["invalid_request"]);
  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    return emptyOutcome("invalid_response", ["fixtures_missing"]);
  }
  const sourceOutcomes: Json[] = [];
  for (const fixture of fixtures) {
    sourceOutcomes.push(interpretSourceResolution(request, fixture as any));
  }
  const candidates: Json[] = [];
  for (const sourceOutcome of sourceOutcomes) {
    if (
      sourceOutcome.outcome === "unique" ||
      sourceOutcome.outcome === "multiple"
    ) {
      for (const candidate of sourceOutcome.candidates) candidates.push(candidate);
    }
  }
  const failed = sourceOutcomes.filter(
    (entry) => entry.outcome === "timeout" || entry.outcome === "rate_limited" || entry.outcome === "error",
  );
  const mismatch = sourceOutcomes.find(
    (entry) => entry.outcome === "identifier_mismatch",
  );
  if (mismatch) {
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome: "identifier_mismatch",
      retryable: false,
      candidateCount: 0,
      candidates: [],
      sourcesAgree: null,
      incomplete: true,
      reasons: sortUnique(
        mismatch.reasons.map((r: string) => "source_" + r).concat(
          failed.map((entry) => "source_" + entry.outcome),
        ),
      ),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  const invalidResponse = sourceOutcomes.find(
    (entry) => entry.outcome === "invalid_response",
  );
  if (invalidResponse) {
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome: "invalid_response",
      retryable: false,
      candidateCount: 0,
      candidates: [],
      sourcesAgree: null,
      incomplete: true,
      reasons: sortUnique(
        invalidResponse.reasons.length
          ? invalidResponse.reasons
          : ["invalid_response"],
      ),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  const reasons: string[] = [];
  for (const entry of sourceOutcomes) {
    if (entry.outcome === "timeout") reasons.push("source_timeout");
    else if (entry.outcome === "rate_limited") reasons.push("source_rate_limited");
    else if (entry.outcome === "error") reasons.push("source_error");
    else if (entry.outcome === "invalid_response") reasons.push("source_invalid_response");
    else if (entry.outcome === "identifier_mismatch") reasons.push("source_identifier_mismatch");
  }
  const uniqueSources = sourceOutcomes.filter((entry) => entry.outcome === "unique");
  const multipleSource = sourceOutcomes.some((entry) => entry.outcome === "multiple");
  const incomplete = failed.length > 0 || sourceOutcomes.some((entry) => entry.outcome === "invalid_response" || entry.outcome === "identifier_mismatch");
  if (candidates.length > 0) {
    let sourcesAgree: boolean | null = null;
    let conflict = false;
    if (uniqueSources.length >= 2) {
      sourcesAgree = true;
      for (let i = 0; i < uniqueSources.length && !conflict; i += 1) {
        const c1 = uniqueSources[i].candidates[0];
        for (let j = i + 1; j < uniqueSources.length; j += 1) {
          const c2 = uniqueSources[j].candidates[0];
          if (candidatesConflict(c1, c2)) {
            conflict = true;
            break;
          }
        }
      }
      if (conflict) sourcesAgree = false;
    }
    let outcome: string;
    if (conflict) {
      outcome = "source_conflict";
      reasons.push("sources_disagree");
    } else if (multipleSource) {
      outcome = "multiple";
      reasons.push("multiple_candidates");
    } else {
      outcome = "unique";
    }
    const retryable = incomplete && failed.some((entry) => entry.retryable === true);
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome,
      retryable,
      candidateCount: candidates.length,
      candidates,
      sourcesAgree,
      incomplete,
      reasons: sortUnique(reasons),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  // No accepted candidates.
  const outcomes = sourceOutcomes.map((entry) => entry.outcome);
  if (outcomes.includes("no_result")) {
    const allNoResult = outcomes.every((outcome) => outcome === "no_result");
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome: "no_result",
      retryable: incomplete && failed.some((entry) => entry.retryable === true),
      candidateCount: 0,
      candidates: [],
      sourcesAgree: null,
      incomplete: !allNoResult,
      reasons: sortUnique(reasons),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  if (outcomes.includes("rate_limited")) {
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome: "rate_limited",
      retryable: true,
      candidateCount: 0,
      candidates: [],
      sourcesAgree: null,
      incomplete: true,
      reasons: sortUnique(reasons.concat(["source_rate_limited"])),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  if (outcomes.includes("timeout")) {
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome: "timeout",
      retryable: true,
      candidateCount: 0,
      candidates: [],
      sourcesAgree: null,
      incomplete: true,
      reasons: sortUnique(reasons.concat(["source_timeout"])),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  if (outcomes.includes("error")) {
    return {
      contractVersion: RESOLUTION_CONTRACT_VERSION,
      sourceOutcomes,
      outcome: "error",
      retryable: failed.some((entry) => entry.retryable === true),
      candidateCount: 0,
      candidates: [],
      sourcesAgree: null,
      incomplete: true,
      reasons: sortUnique(reasons.concat(["source_error"])),
      selectedCandidate: null,
      autoSelected: false,
      externalRequestPerformed: false,
      sourceVerification: "fixture_memory_only",
    };
  }
  // All successful sources reported no result (or some failed alongside).
  const allNoResult = outcomes.every((outcome) => outcome === "no_result");
  return {
    contractVersion: RESOLUTION_CONTRACT_VERSION,
    sourceOutcomes,
    outcome: "no_result",
    retryable: incomplete && failed.some((entry) => entry.retryable === true),
    candidateCount: 0,
    candidates: [],
    sourcesAgree: null,
    incomplete: !allNoResult,
    reasons: sortUnique(reasons.concat(allNoResult ? [] : [])),
    selectedCandidate: null,
    autoSelected: false,
    externalRequestPerformed: false,
    sourceVerification: "fixture_memory_only",
  };
}
