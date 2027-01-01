// Synthetic in-memory tests for the future external-resolution result contract.
// No network, Zotero object, database, file or production resolver is used.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

let networkCalls = 0;
globalThis.fetch = async () => {
  networkCalls++;
  throw new Error("network trap");
};
globalThis.XMLHttpRequest = function () {
  networkCalls++;
  throw new Error("xhr trap");
};

const { outputFiles } = await build({
  stdin: {
    contents:
      'export * from "./identifierResolutionContract";\n',
    resolveDir: fileURLToPath(new URL("../src/modules/", import.meta.url)),
  },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const mod = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const { RESOLUTION_CONTRACT_VERSION, interpretSourceResolution, interpretResolutionFixtures } = mod;

const DOI = "10.8300/synth.001";
const ISBN13 = "9780306406157";
const ISBN13_B = "9783161484100";
const PMID = "31415926";
const ARXIV = "2401.12345";

const req = (type, normalized, equivalenceKey, version = null) => ({
  identifierType: type,
  normalized,
  equivalenceKey,
  version,
});

function assertNoSelection(out) {
  assert.equal(out.selectedCandidate, null);
  assert.equal(out.autoSelected, false);
  assert.equal(out.externalRequestPerformed === true, false);
}

test("contract version and pure in-memory behavior", () => {
  assert.equal(RESOLUTION_CONTRACT_VERSION, 1);
  const out = interpretSourceResolution(req("doi", DOI, DOI), {
    source: "synthetic_a",
    status: 200,
    body: { records: [] },
  });
  assert.equal(out.outcome, "no_result");
  assertNoSelection(out);
  assert.equal(networkCalls, 0);
});

test("unique hit returns one normalized candidate without auto-selecting", () => {
  const out = interpretSourceResolution(req("doi", DOI, DOI), {
    source: "synthetic_crossref",
    status: 200,
    body: {
      records: [
        {
          sourceRecordId: "rec-001",
          identifiers: { doi: "https://doi.org/10.8300/SYNTH.001", isbn: "0-306-40615-2", pmid: "31415926" },
          title: "Synthetic Record One",
          year: "2024",
        },
      ],
    },
  });
  assert.equal(out.outcome, "unique");
  assert.equal(out.candidateCount, 1);
  assert.equal(out.candidates[0].source, "synthetic_crossref");
  assert.equal(out.candidates[0].sourceRecordId, "rec-001");
  assert.equal(out.candidates[0].identifiers.doi, DOI);
  assert.equal(out.candidates[0].identifiers.isbn, ISBN13);
  assert.equal(out.candidates[0].identifiers.pmid, PMID);
  assert.equal(out.candidates[0].title, "Synthetic Record One");
  assert.equal(out.candidates[0].year, "2024");
  assert.equal(out.retryable, false);
  assertNoSelection(out);
});

test("multiple candidates are all returned without choosing a first one", () => {
  const out = interpretSourceResolution(req("pmid", PMID, PMID), {
    source: "synthetic_pubmed",
    status: 200,
    body: {
      records: [
        { sourceRecordId: "rec-a", identifiers: { pmid: PMID }, title: "Synthetic A", year: "2024" },
        { sourceRecordId: "rec-b", identifiers: { pmid: PMID }, title: "Synthetic B", year: "2024" },
      ],
    },
  });
  assert.equal(out.outcome, "multiple");
  assert.equal(out.candidateCount, 2);
  assert.deepEqual(out.candidates.map((c) => c.sourceRecordId), ["rec-a", "rec-b"]);
  assertNoSelection(out);
});

test("no result is distinct from timeout, rate limit and error", () => {
  const no = interpretSourceResolution(req("arxiv", ARXIV, ARXIV), {
    source: "synthetic_arxiv",
    status: 200,
    body: { records: [] },
  });
  assert.equal(no.outcome, "no_result");
  assert.equal(no.retryable, false);
  const to1 = interpretSourceResolution(req("arxiv", ARXIV, ARXIV), {
    source: "synthetic_arxiv",
    timeout: true,
  });
  assert.equal(to1.outcome, "timeout");
  assert.equal(to1.retryable, true);
  const to2 = interpretSourceResolution(req("arxiv", ARXIV, ARXIV), {
    source: "synthetic_arxiv",
    status: 504,
  });
  assert.equal(to2.outcome, "timeout");
  assert.equal(to2.retryable, true);
  const rl = interpretSourceResolution(req("arxiv", ARXIV, ARXIV), {
    source: "synthetic_arxiv",
    status: 429,
  });
  assert.equal(rl.outcome, "rate_limited");
  assert.equal(rl.retryable, true);
  const err5 = interpretSourceResolution(req("arxiv", ARXIV, ARXIV), {
    source: "synthetic_arxiv",
    status: 503,
  });
  assert.equal(err5.outcome, "error");
  assert.equal(err5.retryable, true);
  const err4 = interpretSourceResolution(req("arxiv", ARXIV, ARXIV), {
    source: "synthetic_arxiv",
    status: 400,
    body: { error: "bad request" },
  });
  assert.equal(err4.outcome, "error");
  assert.equal(err4.retryable, false);
  for (const out of [no, to1, to2, rl, err5, err4]) assertNoSelection(out);
  assert.equal(networkCalls, 0);
});

test("invalid response shapes are rejected explicitly", () => {
  for (const fixture of [
    { source: "synthetic_a", status: 200 },
    { source: "synthetic_a", status: 200, body: null },
    { source: "synthetic_a", status: 200, body: { records: "bad" } },
    { source: "synthetic_a", status: 200, body: { records: [null] } },
    { source: "synthetic_a", status: 200, body: { records: [{ sourceRecordId: "", identifiers: { doi: DOI } }] } },
    { source: "synthetic_a", status: 200, body: { records: [{ sourceRecordId: "x", identifiers: { doi: 123 } }] } },
    { source: "synthetic_a", status: 200, body: { records: [{ sourceRecordId: "x", identifiers: { doi: DOI }, title: 5 }] } },
    { source: "", status: 200, body: { records: [] } },
    { status: 200, body: { records: [] } },
  ]) {
    const out = interpretSourceResolution(req("doi", DOI, DOI), fixture);
    assert.equal(out.outcome, "invalid_response", JSON.stringify(fixture));
    assert.equal(out.candidateCount, 0);
    assertNoSelection(out);
  }
});

test("identifier mismatch is reported for DOI, ISBN, PMID and arXiv version", () => {
  const cases = [
    ["doi", req("doi", DOI, DOI), { doi: "10.8300/other.001" }, "returned_identifier_differs"],
    ["isbn", req("isbn", ISBN13, ISBN13), { isbn: "9783161484100" }, "returned_identifier_differs"],
    ["pmid", req("pmid", PMID, PMID), { pmid: "12345678" }, "returned_identifier_differs"],
    ["arxiv", req("arxiv", ARXIV + "v2", ARXIV, 2), { arxiv: "2401.12345v1" }, "arxiv_version_mismatch"],
  ];
  for (const [name, request, identifiers, reason] of cases) {
    const out = interpretSourceResolution(request, {
      source: "synthetic_source",
      status: 200,
      body: { records: [{ sourceRecordId: "rec-x", identifiers }] },
    });
    assert.equal(out.outcome, "identifier_mismatch", name);
    assert.ok(out.reasons.includes(reason), name + ":" + out.reasons.join(","));
    assert.equal(out.candidateCount, 0);
    assertNoSelection(out);
  }
  // missing expected identifier in candidate
  const missing = interpretSourceResolution(req("doi", DOI, DOI), {
    source: "synthetic_source",
    status: 200,
    body: { records: [{ sourceRecordId: "rec-x", identifiers: { pmid: PMID } }] },
  });
  assert.equal(missing.outcome, "identifier_mismatch");
  assert.ok(missing.reasons.includes("expected_identifier_missing"));
  // malformed candidate identifier
  const malformed = interpretSourceResolution(req("doi", DOI, DOI), {
    source: "synthetic_source",
    status: 200,
    body: { records: [{ sourceRecordId: "rec-x", identifiers: { doi: "not-a-doi" } }] },
  });
  assert.equal(malformed.outcome, "invalid_response");
  assert.ok(malformed.reasons.includes("candidate_identifier_invalid"));
  // one matching and one mismatching candidate is rejected as mismatch
  const mixed = interpretSourceResolution(req("doi", DOI, DOI), {
    source: "synthetic_source",
    status: 200,
    body: {
      records: [
        { sourceRecordId: "rec-ok", identifiers: { doi: DOI } },
        { sourceRecordId: "rec-bad", identifiers: { doi: "10.8300/other.001" } },
      ],
    },
  });
  assert.equal(mixed.outcome, "identifier_mismatch");
});

test("ISBN-10 candidate is equivalent to ISBN-13 request and arXiv unspecified version is accepted", () => {
  const isbn = interpretSourceResolution(req("isbn", ISBN13, ISBN13), {
    source: "synthetic_openlibrary",
    status: 200,
    body: { records: [{ sourceRecordId: "ed-1", identifiers: { isbn: "0-306-40615-2" } }] },
  });
  assert.equal(isbn.outcome, "unique");
  assert.equal(isbn.candidates[0].identifiers.isbn, ISBN13);
  const arx = interpretSourceResolution(req("arxiv", ARXIV, ARXIV, null), {
    source: "synthetic_arxiv",
    status: 200,
    body: { records: [{ sourceRecordId: "arx-1", identifiers: { arxiv: "arXiv:2401.12345v1" } }] },
  });
  assert.equal(arx.outcome, "unique");
  assert.equal(arx.candidates[0].identifiers.arxiv, "2401.12345v1");
});

test("multiple sources agreeing yield unique; conflicting sources yield source_conflict without selection", () => {
  const agreeReq = req("doi", DOI, DOI);
  const agree = interpretResolutionFixtures(agreeReq, [
    {
      source: "synthetic_a",
      status: 200,
      body: {
        records: [
          { sourceRecordId: "a1", identifiers: { doi: DOI, isbn: ISBN13 }, title: "Synthetic Agreement", year: "2024" },
        ],
      },
    },
    {
      source: "synthetic_b",
      status: 200,
      body: {
        records: [
          { sourceRecordId: "b1", identifiers: { doi: DOI, isbn: "0-306-40615-2" }, title: "Synthetic Agreement", year: "2024" },
        ],
      },
    },
  ]);
  assert.equal(agree.outcome, "unique");
  assert.equal(agree.sourcesAgree, true);
  assert.equal(agree.candidateCount, 2);
  assert.equal(agree.sourceOutcomes.length, 2);
  assertNoSelection(agree);

  const conflict = interpretResolutionFixtures(agreeReq, [
    {
      source: "synthetic_a",
      status: 200,
      body: {
        records: [
          { sourceRecordId: "a1", identifiers: { doi: DOI, isbn: ISBN13 }, title: "Synthetic Agreement", year: "2024" },
        ],
      },
    },
    {
      source: "synthetic_b",
      status: 200,
      body: {
        records: [
          { sourceRecordId: "b1", identifiers: { doi: DOI, isbn: ISBN13_B }, title: "Different Synthetic Work", year: "2020" },
        ],
      },
    },
  ]);
  assert.equal(conflict.outcome, "source_conflict");
  assert.equal(conflict.sourcesAgree, false);
  assert.equal(conflict.candidateCount, 2);
  assertNoSelection(conflict);

  const disagreeTitle = interpretResolutionFixtures(agreeReq, [
    {
      source: "synthetic_a",
      status: 200,
      body: { records: [{ sourceRecordId: "a1", identifiers: { doi: DOI }, title: "Synthetic Alpha", year: "2024" }] },
    },
    {
      source: "synthetic_b",
      status: 200,
      body: { records: [{ sourceRecordId: "b1", identifiers: { doi: DOI }, title: "Synthetic Beta", year: "2024" }] },
    },
  ]);
  assert.equal(disagreeTitle.outcome, "source_conflict");
});

test("unsafe arXiv versions are rejected in requests and source candidates without rounding", () => {
  const max = "9007199254740991";
  const okReq = { identifierType: "arxiv", normalized: ARXIV + "v" + max, equivalenceKey: ARXIV, version: 9007199254740991 };
  const ok = interpretSourceResolution(okReq, {
    source: "synthetic_arxiv",
    status: 200,
    body: { records: [{ sourceRecordId: "rec-max", identifiers: { arxiv: "2401.12345v" + max } }] },
  });
  assert.equal(ok.outcome, "unique");
  assert.equal(ok.candidates[0].identifiers.arxiv, "2401.12345v" + max);
  for (const badVersion of [9007199254740992, 9007199254740993, Number.MAX_VALUE, Infinity, NaN, 0, -1, 1.5]) {
    const req = { identifierType: "arxiv", normalized: ARXIV + "v" + badVersion, equivalenceKey: ARXIV, version: badVersion };
    const out = interpretSourceResolution(req, { source: "synthetic_arxiv", status: 200, body: { records: [] } });
    assert.equal(out.outcome, "invalid_request", String(badVersion));
    assertNoSelection(out);
  }
  for (const badCandidate of ["2401.12345v9007199254740992", "2401.12345v9007199254740993", "2401.12345v" + "9".repeat(350), "2401.12345vInfinity"]) {
    const out = interpretSourceResolution({ identifierType: "arxiv", normalized: ARXIV, equivalenceKey: ARXIV, version: null }, {
      source: "synthetic_arxiv",
      status: 200,
      body: { records: [{ sourceRecordId: "rec-bad", identifiers: { arxiv: badCandidate } }] },
    });
    assert.equal(out.outcome, "invalid_response", badCandidate.slice(0, 40));
    assert.ok(out.reasons.includes("candidate_identifier_invalid"));
    assert.equal(out.candidateCount, 0);
    assertNoSelection(out);
  }
  // version mismatch must not collapse through rounding
  const mismatch = interpretSourceResolution(okReq, {
    source: "synthetic_arxiv",
    status: 200,
    body: { records: [{ sourceRecordId: "rec-other", identifiers: { arxiv: "2401.12345v9007199254740990" } }] },
  });
  assert.equal(mismatch.outcome, "identifier_mismatch");
  assert.ok(mismatch.reasons.includes("arxiv_version_mismatch"));
  assert.equal(networkCalls, 0);
});
test("aggregate outcomes keep per-source failures distinct and never select", () => {
  const request = req("doi", DOI, DOI);
  const oneFailure = interpretResolutionFixtures(request, [
    { source: "synthetic_a", status: 200, body: { records: [] } },
    { source: "synthetic_b", timeout: true },
  ]);
  assert.equal(oneFailure.sourceOutcomes[0].outcome, "no_result");
  assert.equal(oneFailure.sourceOutcomes[1].outcome, "timeout");
  assert.equal(oneFailure.outcome, "no_result");
  assert.equal(oneFailure.incomplete, true);
  assert.equal(oneFailure.reasons.includes("source_timeout"), true);
  assertNoSelection(oneFailure);

  const allTimeout = interpretResolutionFixtures(request, [
    { source: "synthetic_a", timeout: true },
    { source: "synthetic_b", status: 504 },
  ]);
  assert.equal(allTimeout.outcome, "timeout");
  assert.equal(allTimeout.retryable, true);
  assertNoSelection(allTimeout);

  const limited = interpretResolutionFixtures(request, [
    { source: "synthetic_a", status: 429 },
    { source: "synthetic_b", status: 429 },
  ]);
  assert.equal(limited.outcome, "rate_limited");
  assert.equal(limited.retryable, true);

  const mismatch = interpretResolutionFixtures(request, [
    {
      source: "synthetic_a",
      status: 200,
      body: { records: [{ sourceRecordId: "a1", identifiers: { doi: "10.8300/other.001" } }] },
    },
    { source: "synthetic_b", status: 200, body: { records: [] } },
  ]);
  assert.equal(mismatch.outcome, "identifier_mismatch");
  assertNoSelection(mismatch);

  const multiple = interpretResolutionFixtures(request, [
    {
      source: "synthetic_a",
      status: 200,
      body: {
        records: [
          { sourceRecordId: "a1", identifiers: { doi: DOI }, title: "Synthetic A", year: "2024" },
          { sourceRecordId: "a2", identifiers: { doi: DOI }, title: "Synthetic B", year: "2024" },
        ],
      },
    },
  ]);
  assert.equal(multiple.outcome, "multiple");
  assertNoSelection(multiple);

  // empty fixture list is rejected as invalid_response
  const none = interpretResolutionFixtures(request, []);
  assert.equal(none.outcome, "invalid_response");
  assertNoSelection(none);
  assert.equal(networkCalls, 0);
});
