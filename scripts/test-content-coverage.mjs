// Run with node --test scripts/test-content-coverage.mjs after npm ci.
// Synthetic Zotero objects and in-memory files only. Read-only; spies guard against
// parsing, indexing, downloading and write entry points.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const sourceRoot = process.env.M02A_SRC
  ? resolve(process.env.M02A_SRC)
  : fileURLToPath(new URL("../src", import.meta.url));
const entry = sourceRoot.endsWith(".ts")
  ? sourceRoot
  : join(sourceRoot, "modules", "streamableMCPServer.ts");

const { outputFiles } = await build({
  entryPoints: [entry],
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});

const { StreamableMCPServer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const forbidden = {};
function forbid(name) {
  forbidden[name] = 0;
  return (...args) => {
    void args;
    forbidden[name]++;
    throw new Error("Forbidden native call: " + name);
  };
}
let parseTriggered = 0;
let indexMetadataAvailable = true;

const files = new Map([
  ["D:\\synthetic\\pdfcpl.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfcpl.pdf.cache", "PDF complete text 🧪 first line\n\nSecond paragraph."],
  ["D:\\synthetic\\pdfpart.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfpart.pdf.cache", "PDF partial text 🧪 only first hundred pages."],
  ["D:\\synthetic\\pdfunk2.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfunk2.pdf.cache", "Cache text with unknown index pages."],
  ["D:\\synthetic\\pdfincon.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfincon.pdf.cache", "Cache text with inconsistent page counts."],
  ["D:\\synthetic\\pdfincom.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfincom.pdf.cache", "Cache text with incomplete page counts."],
  ["D:\\synthetic\\pdfinval.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfinval.pdf.cache", "Cache text with invalid page counts."],
  ["D:\\synthetic\\pdfempty.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfempty.pdf.cache", ""],
  ["D:\\synthetic\\pdferr.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdferr.pdf.cache", { error: Object.assign(new Error("EACCES: permission denied"), { name: "NotAllowedError", code: "EACCES" }) }],
  ["D:\\synthetic\\pdfcacheonly.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfcacheonly.pdf.cache", "Cache only text without index row."],
  ["D:\\synthetic\\pdfunk1.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfnoidx.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfzero.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfidxerr.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\pdfidxerr.pdf.cache", "Cache text while index metadata throws."],
  ["D:\\synthetic\\mdok.md", "MD content 🧪"],
  ["D:\\synthetic\\htmlok.html", "<html><body><p>HTML content 🧪</p></body></html>"],
  ["D:\\synthetic\\bin.bin", "BINARY"],
  ["D:\\synthetic\\sample.docx", "PK\\u0003\\u0004fake-zip-binary"],
  ["D:\\synthetic\\empty.txt", ""],
  ["D:\\synthetic\\standalone.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\standalone.pdf.cache", "Standalone PDF cache text."],
  ["D:\\synthetic\\page.md", "CD😀EF"],
  ["D:\\synthetic\\pagemissing.txt", undefined],
  ["D:\\synthetic\\notesrc.pdf", "%PDF-1.4"],
  ["D:\\synthetic\\notesrc.pdf.cache", "No abstract item PDF cache."],
]);

// Cached-text fixtures. HTML/EPUB text is read from the Zotero fulltext cache and
// its coverage must follow the native character statistics, not the cache length.
const htmlOkCache = "HTML content \u{1F9EA}";
const htmlPartialCache = "HTML partial cache \u{1F9EA} text.";
const htmlMissingRowCache = "HTML cache without an index row.";
const htmlNullCharsCache = "HTML cache with missing character statistics.";
const htmlInconsistentCache = "HTML cache with inconsistent character statistics.";
const htmlMismatchCache = "HTML cache whose length disagrees with its statistics.";
const htmlStateConflictCache = "HTML cache with complete statistics but a negative index state.";
const pdfState7Cache = "PDF state fixture cache text.";
files.set("D:\\synthetic\\htmlok.html.cache", htmlOkCache);
files.set("D:\\synthetic\\hpart.html", "<html><body><p>partial</p></body></html>");
files.set("D:\\synthetic\\hpart.html.cache", htmlPartialCache);
files.set("D:\\synthetic\\hmiss.html", "<html><body><p>missing row</p></body></html>");
files.set("D:\\synthetic\\hmiss.html.cache", htmlMissingRowCache);
files.set("D:\\synthetic\\hnull.html", "<html><body><p>null chars</p></body></html>");
files.set("D:\\synthetic\\hnull.html.cache", htmlNullCharsCache);
files.set("D:\\synthetic\\hincon.html", "<html><body><p>inconsistent</p></body></html>");
files.set("D:\\synthetic\\hincon.html.cache", htmlInconsistentCache);
files.set("D:\\synthetic\\hmismatch.html", "<html><body><p>mismatch</p></body></html>");
files.set("D:\\synthetic\\hmismatch.html.cache", htmlMismatchCache);
files.set("D:\\synthetic\\hstate.html", "<html><body><p>state conflict</p></body></html>");
files.set("D:\\synthetic\\hstate.html.cache", htmlStateConflictCache);
files.set("D:\\synthetic\\hnoca.html", "<html><body><p>no cache</p></body></html>");
files.set("D:\\synthetic\\pdfstate7.pdf", "%PDF-1.4");
files.set("D:\\synthetic\\pdfstate7.pdf.cache", pdfState7Cache);
files.set("D:\\synthetic\\pdfeqnocache.pdf", "%PDF-1.4");

const indexRows = new Map();
const indexStates = new Map();

// --- M02b: original-file fixtures and native read seams ----------------------
// Byte-level fixtures for the original read path: {text} is what the native
// text reader returns, {bytes} is what the byte probe sees, {charsets} records
// the encoding labels the reader asked for.
const originalFiles = new Map();
// DOCX packages are in-memory entry maps; {error} makes the ZIP layer fail.
const zipFixtures = new Map();
const originalCounters = {byteReads: 0, stats: 0, zipOpens: 0, zipReads: 0, converts: 0, charsetRequests: 0};
const SYN = "D:\\synthetic\\";
function registerOriginalFile(path, spec) {
  originalFiles.set(path, {charsets: [], ...spec});
  return path;
}
function registerZip(path, spec) {
  zipFixtures.set(path, spec);
  return path;
}
// Read-only fulltextItems character statistics (indexedChars/totalChars), the
// same columns the native FullText module reads through its private getChars().
const charsRows = new Map();
let charsMetadataAvailable = true;

function replaceFile(path, value) {
  files.set(path, value);
}

function makeAttachment(id, key, parent, opts = {}) {
  const parentRef = parent
    ? { parentItemID: parent.id, parentID: parent.id, parentKey: parent.key }
    : { parentItemID: null, parentID: null, parentKey: null };
  if (opts.parentItemID !== undefined) parentRef.parentItemID = opts.parentItemID;
  if (opts.parentID !== undefined) parentRef.parentID = opts.parentID;
  if (opts.parentKey !== undefined) parentRef.parentKey = opts.parentKey;
  const contentType = opts.contentType ?? "text/plain";
  return {
    id,
    key,
    libraryID: opts.libraryID ?? 1,
    deleted: opts.deleted ?? false,
    itemType: "attachment",
    ...parentRef,
    attachmentContentType: contentType,
    attachmentFilename: opts.filename ?? `${key}.txt`,
    attachmentLinkMode: opts.linkMode ?? 0,
    attachmentCharset: "utf-8",
    isAttachment: () => true,
    isNote: () => false,
    isAnnotation: () => false,
    isRegularItem: () => false,
    isEmbeddedImageAttachment: () => (opts.linkMode ?? 0) === 4,
    isPDFAttachment: () => contentType === "application/pdf",
    getFilePath: () => (opts.filePath === undefined ? false : opts.filePath),
    getField: (f) => (f === "title" ? opts.title || opts.filename || key : ""),
    getAnnotations: () => opts.annotations || [],
    get attachmentText() {
      parseTriggered++;
      throw new Error("Auto PDF extraction must not be triggered");
    },
  };
}

function makeNote(id, key, parent, html, opts = {}) {
  const parentRef = parent
    ? { parentItemID: parent.id, parentID: parent.id, parentKey: parent.key }
    : { parentItemID: null, parentID: null, parentKey: null };
  if (opts.parentItemID !== undefined) parentRef.parentItemID = opts.parentItemID;
  if (opts.parentID !== undefined) parentRef.parentID = opts.parentID;
  if (opts.parentKey !== undefined) parentRef.parentKey = opts.parentKey;
  return {
    id,
    key,
    libraryID: opts.libraryID ?? 1,
    deleted: opts.deleted ?? false,
    itemType: "note",
    ...parentRef,
    dateModified: "2026-12-16T00:00:00Z",
    isAttachment: () => false,
    isNote: () => true,
    isAnnotation: () => false,
    isRegularItem: () => false,
    getNote: opts.getNoteError
      ? () => {
          throw new Error("note read failed");
        }
      : () => html,
    getNoteTitle: () => opts.title || "Synthetic Note",
    getAttachments: opts.getAttachments ?? (() => []),
    getTags: () => [],
  };
}

const itemsById = new Map();
const itemsByLibraryKey = new Map();
// Lets a test make a same-library key lookup return an object with another key,
// reproducing an identity mismatch the coverage path must reject.
let lookupOverride = null;
function registerItem(obj) {
  itemsById.set(obj.id, obj);
  itemsByLibraryKey.set(`${obj.libraryID}:${obj.key}`, obj);
  return obj;
}

const docMix = registerItem({
  id: 100,
  key: "DOCMIX01",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Mixed Document",
  getField: (f) =>
    f === "abstractNote"
      ? "Abstract content 🧪"
      : f === "url"
        ? "https://example.test/mix"
        : "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () =>
    [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111].filter((id) =>
      itemsById.has(id),
    ),
  getNotes: () => [120, 121],
});

const attPdfComplete = registerItem(
  makeAttachment(101, "PDFCPL01", docMix, {
    contentType: "application/pdf",
    filename: "pdfcpl.pdf",
    filePath: "D:\\synthetic\\pdfcpl.pdf",
  }),
);
const attPdfPartial = registerItem(
  makeAttachment(102, "PDFPART1", docMix, {
    contentType: "application/pdf",
    filename: "pdfpart.pdf",
    filePath: "D:\\synthetic\\pdfpart.pdf",
  }),
);
const attPdfUnknownNoCache = registerItem(
  makeAttachment(103, "PDFUNKN1", docMix, {
    contentType: "application/pdf",
    filename: "pdfunk1.pdf",
    filePath: "D:\\synthetic\\pdfunk1.pdf",
  }),
);
const attPdfNoIndex = registerItem(
  makeAttachment(104, "PDFNOIDX", docMix, {
    contentType: "application/pdf",
    filename: "pdfnoidx.pdf",
    filePath: "D:\\synthetic\\pdfnoidx.pdf",
  }),
);
const attPdfMissing = registerItem(
  makeAttachment(105, "PDFMISS1", docMix, {
    contentType: "application/pdf",
    filename: "pdfmiss.pdf",
    filePath: "D:\\synthetic\\pdfmissing.pdf",
  }),
);
const attPdfEmpty = registerItem(
  makeAttachment(106, "PDFEMPT1", docMix, {
    contentType: "application/pdf",
    filename: "pdfempty.pdf",
    filePath: "D:\\synthetic\\pdfempty.pdf",
  }),
);
const attPdfError = registerItem(
  makeAttachment(107, "PDFERR01", docMix, {
    contentType: "application/pdf",
    filename: "pdferr.pdf",
    filePath: "D:\\synthetic\\pdferr.pdf",
  }),
);
const attPdfCacheOnly = registerItem(
  makeAttachment(108, "PDFCACH1", docMix, {
    contentType: "application/pdf",
    filename: "pdfcacheonly.pdf",
    filePath: "D:\\synthetic\\pdfcacheonly.pdf",
  }),
);
const attMd = registerItem(
  makeAttachment(109, "MDOK0001", docMix, {
    contentType: "text/markdown",
    filename: "mdok.md",
    filePath: "D:\\synthetic\\mdok.md",
  }),
);
const attHtml = registerItem(
  makeAttachment(110, "HTMLOK01", docMix, {
    contentType: "text/html",
    filename: "htmlok.html",
    filePath: "D:\\synthetic\\htmlok.html",
  }),
);
const attBin = registerItem(
  makeAttachment(111, "BINUNS01", docMix, {
    contentType: "application/octet-stream",
    filename: "bin.bin",
    filePath: "D:\\synthetic\\bin.bin",
  }),
);
const docDocx = registerItem({
  id: 180,
  key: "DOCDOCX1",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Docx Parent",
  getField: () => "",
  getAttachments: () => [112],
  getNotes: () => [],
});
const attDocx = registerItem(
  makeAttachment(112, "DOCXUNS1", docDocx, {
    contentType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    filename: "sample.docx",
    filePath: "D:\\synthetic\\sample.docx",
  }),
);
const noteOk = registerItem(makeNote(120, "NOTEOK01", docMix, "<p>Note ok text.</p>"));
const noteEmpty = registerItem(makeNote(121, "NOTEEMP1", docMix, "   <p> </p>  "));

indexRows.set(101, { indexedPages: 10, total: 10 });
indexStates.set(101, 3);
indexRows.set(102, { indexedPages: 100, total: 132 });
indexStates.set(102, 2);
indexRows.set(103, { indexedPages: null, total: null });
indexStates.set(103, 1);
// 104 has no index row
indexRows.set(105, { indexedPages: 5, total: 5 });
indexStates.set(105, 3);
indexRows.set(106, { indexedPages: 3, total: 3 });
indexStates.set(106, 3);
indexRows.set(107, { indexedPages: 4, total: 4 });
indexStates.set(107, 3);
// 108 has cache but no index row
indexRows.set(114, { indexedPages: null, total: null });
indexStates.set(114, 1);
indexRows.set(115, { indexedPages: 150, total: 100 });
indexStates.set(115, 1);
indexRows.set(116, { indexedPages: 5, total: null });
indexStates.set(116, 1);
indexRows.set(117, { indexedPages: "x", total: 10 });
indexStates.set(117, 1);
indexRows.set(118, { indexedPages: 0, total: 50 });
indexStates.set(118, 1);

const docPdfStates = registerItem({
  id: 160,
  key: "DOCPDFST",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic PDF States",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [114, 115, 116, 117, 118],
  getNotes: () => [],
});
const attUnk2 = registerItem(
  makeAttachment(114, "PDFUNKN2", docPdfStates, {
    contentType: "application/pdf",
    filename: "pdfunk2.pdf",
    filePath: "D:\\synthetic\\pdfunk2.pdf",
  }),
);
const attIncon = registerItem(
  makeAttachment(115, "PDFINCON", docPdfStates, {
    contentType: "application/pdf",
    filename: "pdfincon.pdf",
    filePath: "D:\\synthetic\\pdfincon.pdf",
  }),
);
const attIncom = registerItem(
  makeAttachment(116, "PDFINCOM", docPdfStates, {
    contentType: "application/pdf",
    filename: "pdfincom.pdf",
    filePath: "D:\\synthetic\\pdfincom.pdf",
  }),
);
const attInval = registerItem(
  makeAttachment(117, "PDFINVAL", docPdfStates, {
    contentType: "application/pdf",
    filename: "pdfinval.pdf",
    filePath: "D:\\synthetic\\pdfinval.pdf",
  }),
);
const attZero = registerItem(
  makeAttachment(118, "PDFZERO1", docPdfStates, {
    contentType: "application/pdf",
    filename: "pdfzero.pdf",
    filePath: "D:\\synthetic\\pdfzero.pdf",
  }),
);

const docIdxErr = registerItem({
  id: 170,
  key: "DOCIDXER",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Index Error",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [171],
  getNotes: () => [],
});
const attIdxErr = registerItem(
  makeAttachment(171, "PDFIDXE1", docIdxErr, {
    contentType: "application/pdf",
    filename: "pdfidxerr.pdf",
    filePath: "D:\\synthetic\\pdfidxerr.pdf",
  }),
);
indexRows.set(171, { throw: true });

const attStandalone = registerItem(
  makeAttachment(210, "ATTSTND1", null, {
    contentType: "application/pdf",
    filename: "standalone.pdf",
    filePath: "D:\\synthetic\\standalone.pdf",
  }),
);
indexRows.set(210, { indexedPages: 2, total: 2 });
indexStates.set(210, 3);

const noteStandalone = registerItem(
  makeNote(200, "NOTEST01", null, "<p>Standalone note 🧪</p>"),
);
const noteChildDirect = registerItem(
  makeNote(201, "NOTECH01", docMix, "<p>Child note direct text.</p>"),
);

const docManyNotes = registerItem({
  id: 150,
  key: "DOCNOTES",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Many Notes",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [],
  getNotes: () => [151, 152, 153, 154, 155, 156, 157, 158, 159, 160],
});
for (let i = 0; i < 10; i++) {
  registerItem(
    makeNote(151 + i, "MANYNT" + String(i + 1).padStart(2, "0"), docManyNotes, `<p>Note ${i + 1}</p>`),
  );
}

const docNoSrc = registerItem({
  id: 250,
  key: "DOCNOSRC",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic No Sources",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [],
  getNotes: () => [],
});

const docNoAbs = registerItem({
  id: 260,
  key: "DOCNOABS",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic No Abstract",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [261],
  getNotes: () => [],
});
const attNoAbsPdf = registerItem(
  makeAttachment(261, "NOABSPDF", docNoAbs, {
    contentType: "application/pdf",
    filename: "notesrc.pdf",
    filePath: "D:\\synthetic\\notesrc.pdf",
  }),
);
indexRows.set(261, { indexedPages: 7, total: 7 });
indexStates.set(261, 3);

const docEnumAttErr = registerItem({
  id: 270,
  key: "DOCENUME",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Enumeration Error",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => {
    throw new Error("attachment enumeration failed");
  },
  getNotes: () => [],
});
const docEnumNoteErr = registerItem({
  id: 271,
  key: "DOCENUMNT",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Note Enumeration Error",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [],
  getNotes: () => {
    throw new Error("note enumeration failed");
  },
});

const docCross = registerItem({
  id: 280,
  key: "DOCCROSS",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Cross Library Child",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [281],
  getNotes: () => [],
});
const otherLibraryParent = registerItem({
  id: 999,
  key: "PARENTX2",
  libraryID: 2,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getAttachments: () => [],
  getNotes: () => [],
});
const attCross = registerItem(
  makeAttachment(281, "ATTCROSS", null, {
    contentType: "text/markdown",
    filename: "cross.md",
    filePath: "D:\\synthetic\\mdok.md",
    parentItemID: 999,
    parentID: 999,
    parentKey: "PARENTX2",
  }),
);

const docBroken = registerItem({
  id: 290,
  key: "DOCBROKN",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Broken Parent",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [291],
  getNotes: () => [],
});
const attBroken = registerItem(
  makeAttachment(291, "ATTBROKN", null, {
    contentType: "text/markdown",
    filename: "broken.md",
    filePath: "D:\\synthetic\\mdok.md",
    parentItemID: 7777,
    parentID: 7777,
    parentKey: "MISSING7",
  }),
);

const attParentWrong = registerItem(
  makeAttachment(302, "PARENTAT", null, {
    contentType: "application/pdf",
    filename: "pdfcpl.pdf",
    filePath: "D:\\synthetic\\pdfcpl.pdf",
  }),
);
const attWrongParent = registerItem(
  makeAttachment(301, "ATTWRONG", null, {
    contentType: "text/markdown",
    filename: "wrong.md",
    filePath: "D:\\synthetic\\mdok.md",
    parentItemID: 302,
    parentID: 302,
    parentKey: "PARENTAT",
  }),
);

const annotation = registerItem({
  id: 303,
  key: "ANNOT001",
  libraryID: 1,
  deleted: false,
  itemType: "annotation",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => true,
  isRegularItem: () => false,
  getDisplayTitle: () => "Synthetic Annotation",
});

const parentOk = registerItem({
  id: 312,
  key: "PARENTOK",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getAttachments: () => [],
  getNotes: () => [],
});
const attMismatchParentKey = registerItem(
  makeAttachment(311, "ATTMISMT", null, {
    contentType: "text/markdown",
    filename: "mm.md",
    filePath: "D:\\synthetic\\mdok.md",
    parentItemID: 312,
    parentID: 312,
    parentKey: "OTHERKEY",
  }),
);

const docDeleted = registerItem({
  id: 320,
  key: "DOCDEL01",
  libraryID: 1,
  deleted: true,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Deleted",
  getField: () => "",
  getAttachments: () => [],
  getNotes: () => [],
});

const docDeletedChild = registerItem({
  id: 322,
  key: "DOCDELCH",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Deleted Child",
  getField: () => "",
  getAttachments: () => [323],
  getNotes: () => [],
});
const attDeletedChild = registerItem(
  makeAttachment(323, "ATTDELE1", docDeletedChild, {
    contentType: "text/markdown",
    filename: "del.md",
    filePath: "D:\\synthetic\\mdok.md",
    deleted: true,
  }),
);

const docWrongChild = registerItem({
  id: 330,
  key: "DOCWRGCH",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Wrong Child Type",
  getField: () => "",
  getAttachments: () => [331],
  getNotes: () => [],
});
const wrongChildRegular = registerItem({
  id: 331,
  key: "WRGCH001",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getField: () => "",
  getAttachments: () => [],
  getNotes: () => [],
});

const docPage = registerItem({
  id: 400,
  key: "DOCPAG01",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Paged Document",
  getField: (f) => (f === "abstractNote" ? "A😀B" : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [401],
  getNotes: () => [402],
});
const attPage = registerItem(
  makeAttachment(401, "PAGEMD01", docPage, {
    contentType: "text/markdown",
    filename: "page.md",
    filePath: "D:\\synthetic\\page.md",
  }),
);
const notePage = registerItem(
  makeNote(402, "PAGENT01", docPage, "<p>GH𠮷IJ</p>"),
);

const noteReadErr = registerItem(
  makeNote(203, "NOTEERR1", null, "", { getNoteError: true }),
);
const noteEmbeddedParent = registerItem(
  makeNote(204, "NOTEEMB1", docMix, "<p>Note with embedded image.</p>", {
    getAttachments: () => [205],
  }),
);
const embeddedImage = registerItem(
  makeAttachment(205, "EMBIMG01", null, {
    contentType: "image/png",
    filename: "embed.png",
    filePath: "D:\\synthetic\\embed.png",
    linkMode: 4,
    parentItemID: 204,
    parentID: 204,
    parentKey: "NOTEEMB1",
  }),
);
const noteBadParent = registerItem(
  makeNote(206, "NOTEBAD1", null, "<p>Broken note parent.</p>", {
    parentItemID: 8888,
    parentID: 8888,
    parentKey: "MISSINGP",
  }),
);
const noteCrossParent = registerItem(
  makeNote(207, "NOTECRS1", null, "<p>Cross library note parent.</p>", {
    parentItemID: 999,
    parentID: 999,
    parentKey: "PARENTX2",
  }),
);
const noteAnnoParent = registerItem(
  makeNote(208, "NOTEBAD2", null, "<p>Annotation note parent.</p>", {
    parentItemID: 303,
    parentID: 303,
    parentKey: "ANNOT001",
  }),
);

const docHtmlChars = registerItem({
  id: 140,
  key: "DOCHTMLC",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic HTML Character Coverage",
  getField: (f) => (f === "abstractNote" ? "HTML character coverage abstract." : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [141, 142, 143, 144, 145, 146, 147],
  getNotes: () => [],
});
const attHtmlCharPartial = registerItem(
  makeAttachment(141, "HCPART1", docHtmlChars, {
    contentType: "text/html",
    filename: "hpart.html",
    filePath: "D:\\synthetic\\hpart.html",
  }),
);
const attHtmlCharMissingRow = registerItem(
  makeAttachment(142, "HCMISS1", docHtmlChars, {
    contentType: "text/html",
    filename: "hmiss.html",
    filePath: "D:\\synthetic\\hmiss.html",
  }),
);
const attHtmlCharNull = registerItem(
  makeAttachment(143, "HCNULL1", docHtmlChars, {
    contentType: "text/html",
    filename: "hnull.html",
    filePath: "D:\\synthetic\\hnull.html",
  }),
);
const attHtmlCharInconsistent = registerItem(
  makeAttachment(144, "HCINCON1", docHtmlChars, {
    contentType: "text/html",
    filename: "hincon.html",
    filePath: "D:\\synthetic\\hincon.html",
  }),
);
const attHtmlCharMismatch = registerItem(
  makeAttachment(145, "HCMISMT", docHtmlChars, {
    contentType: "text/html",
    filename: "hmismatch.html",
    filePath: "D:\\synthetic\\hmismatch.html",
  }),
);
const attHtmlCharStateConflict = registerItem(
  makeAttachment(146, "HCSTAT1", docHtmlChars, {
    contentType: "text/html",
    filename: "hstate.html",
    filePath: "D:\\synthetic\\hstate.html",
  }),
);
const attHtmlCharNoCache = registerItem(
  makeAttachment(147, "HCNOCA1", docHtmlChars, {
    contentType: "text/html",
    filename: "hnoca.html",
    filePath: "D:\\synthetic\\hnoca.html",
  }),
);

const docPdfState7 = registerItem({
  id: 220,
  key: "DOCSTAT7",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic PDF Index State",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [221],
  getNotes: () => [],
});
const attPdfState7 = registerItem(
  makeAttachment(221, "PDFSTAT7", docPdfState7, {
    contentType: "application/pdf",
    filename: "pdfstate7.pdf",
    filePath: "D:\\synthetic\\pdfstate7.pdf",
  }),
);

const docCacheMissing = registerItem({
  id: 240,
  key: "DOCCHSMG",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Cache Missing",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [241],
  getNotes: () => [],
});
const attPdfCacheMissing = registerItem(
  makeAttachment(241, "EQNOCA1", docCacheMissing, {
    contentType: "application/pdf",
    filename: "pdfeqnocache.pdf",
    filePath: "D:\\synthetic\\pdfeqnocache.pdf",
  }),
);

const docDuplicateSource = registerItem({
  id: 230,
  key: "DOCDUPSR",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Duplicate Source Key",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [231, 232],
  getNotes: () => [],
});
const dupChildA = registerItem(
  makeAttachment(231, "DUPSRC01", docDuplicateSource, {
    contentType: "text/markdown",
    filename: "dup.md",
    filePath: "D:\\synthetic\\mdok.md",
  }),
);
const dupChildB = registerItem(
  makeAttachment(232, "DUPSRC01", docDuplicateSource, {
    contentType: "text/markdown",
    filename: "dup.md",
    filePath: "D:\\synthetic\\mdok.md",
  }),
);

const docDuplicateMixed = registerItem({
  id: 234,
  key: "DOCDUPMX",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Duplicate Mixed Key",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [235],
  getNotes: () => [236],
});
const dupMixedAtt = registerItem(
  makeAttachment(235, "DUPMX001", docDuplicateMixed, {
    contentType: "text/markdown",
    filename: "dup.md",
    filePath: "D:\\synthetic\\mdok.md",
  }),
);
const dupMixedNote = registerItem(
  makeNote(236, "DUPMX001", docDuplicateMixed, "<p>Duplicate identity note.</p>"),
);

const docDupOverflow = registerItem({
  id: 1000,
  key: "DOCDUPOV",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Duplicate Overflow",
  getField: () => "",
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [1001, 1002, 1003, 1004, 1005, 1006, 1007],
  getNotes: () => [],
});
for (let i = 0; i < 7; i++) {
  const key = i < 5 ? "DUPOV0" + (i + 1) : "DUPOV06";
  registerItem(
    makeAttachment(1001 + i, key, docDupOverflow, {
      contentType: "text/markdown",
      filename: "dupov.md",
      filePath: "D:\\synthetic\\mdok.md",
    }),
  );
}

indexStates.set(110, 3);
indexStates.set(141, 2);
indexStates.set(146, 1);
indexStates.set(147, 1);
indexStates.set(221, 3);
indexStates.set(241, 3);
charsRows.set(110, { indexedChars: htmlOkCache.length, total: htmlOkCache.length });
charsRows.set(141, { indexedChars: htmlPartialCache.length, total: htmlPartialCache.length + 30 });
charsRows.set(143, { indexedChars: null, total: null });
charsRows.set(144, { indexedChars: 40, total: 10 });
charsRows.set(145, { indexedChars: htmlMismatchCache.length + 3, total: htmlMismatchCache.length + 3 });
charsRows.set(146, { indexedChars: htmlStateConflictCache.length, total: htmlStateConflictCache.length });
indexRows.set(221, { indexedPages: 7, total: 7 });
indexRows.set(241, { indexedPages: 7, total: 7 });

// --- M02b original-mode fixtures -------------------------------------------
const mdShortText = "# 标题 Heading\n\n公式 $E=mc^2$ 与链接 [示例](https://example.test/x) 保持字面量。\n\n    const a = 1; // 🧪 代码行\n";
const mdLongText = "## 段落 Paragraph 🧪\n\n" + "长文本 line AB ".repeat(1200) + "\n";
const txtCrlfText = "第一行 CRLF\r\nSecond line 😀\r\n第三行\r\n";
const txtUtf16Text = "UTF-16 内容 🧪\r\n";
const txtMojibakeText = "乱码 \uFFFD 内容\n";
const txtEmptyText = "   \n";
const htmlOriginalText = "<html><head><style>.a{color:red}</style><script>var secret='SCRIPTLEAK';</script></head><body><h1>标题一</h1><p>实体 &amp; &lt;tag&gt; 与段落</p><!-- 注释 COMMENTLEAK --><table><tr><td>单元格A</td><td>单元格B</td></tr></table><p>末尾 TAILMARK✅</p></body></html>";
const noExtText = "无扩展名纯文本 🧪\n";
const htmlCacheText = "ORIGINAL-CACHE-ONLY-PARTIAL";
const wNs = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const docxBodyPlain =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="' + wNs + '"><w:body>' +
  '<w:p><w:r><w:t>第一段 para one</w:t></w:r><w:r><w:t xml:space="preserve"> 两个空格</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t></w:r></w:p>' +
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>R1C1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>R1C2</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:p><w:r><w:t>R2C1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>R2C2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
  '<w:p><w:r><w:t>末段 🧪</w:t></w:r></w:p><w:sectPr/></w:body></w:document>';
const docxExpectedPlain = "第一段 para one 两个空格\nA\tB\nC\nR1C1\tR1C2\nR2C1\tR2C2\n末段 🧪";
const docxBodyParts =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="' + wNs + '"><w:body>' +
  '<w:p><w:r><w:t>带部件文档</w:t></w:r></w:p>' +
  '<w:p><w:r><w:txbxContent><w:p><w:r><w:t>TEXTBOXLEAK</w:t></w:r></w:p></w:txbxContent></w:r></w:p>' +
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>PARTC1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
  '</w:body></w:document>';
const docxBodyEmpty = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="' + wNs + '"><w:body><w:sectPr/></w:body></w:document>';
const docxBodyDoctype = '<!DOCTYPE w:document [<!ENTITY leak "boom">]>' +
  '<w:document xmlns:w="' + wNs + '"><w:body><w:p><w:r><w:t>DTD</w:t></w:r></w:p></w:body></w:document>';
const oleMagic = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const zipMagic = [0x50, 0x4b, 0x03, 0x04];

registerOriginalFile("D:\\synthetic\\md-short.md", {text: mdShortText});
registerOriginalFile("D:\\synthetic\\md-long.md", {text: mdLongText});
function utf8Bytes(text) {
  return Array.from(new TextEncoder().encode(text));
}
function utf16leBytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    out.push(unit & 0xff, (unit >> 8) & 0xff);
  }
  return out;
}
registerOriginalFile("D:\\synthetic\\txt-crlf.txt", {text: txtCrlfText, bytes: [0xef, 0xbb, 0xbf].concat(utf8Bytes(txtCrlfText))});
registerOriginalFile("D:\\synthetic\\txt-utf16.txt", {text: txtUtf16Text, bytes: [0xff, 0xfe].concat(utf16leBytes(txtUtf16Text))});
registerOriginalFile("D:\\synthetic\\txt-bad.txt", {text: txtMojibakeText, bytes: utf8Bytes("乱码 ").concat([0xff, 0xff]).concat(utf8Bytes(" 内容\\n"))});
registerOriginalFile("D:\\synthetic\\mdok.md", {text: "MD content 🧪"});
registerOriginalFile("D:\\synthetic\\htmlok.html", {text: "<html><body><p>HTML content 🧪</p></body></html>"});
registerOriginalFile("D:\\synthetic\\sample.docx", {text: "PK", bytes: [0x50, 0x4b, 0x03, 0x04]});
registerOriginalFile("D:\\synthetic\\slides.pptx", {text: "PK", bytes: [0x50, 0x4b, 0x03, 0x04]});
registerOriginalFile("D:\\synthetic\\txt-empty.txt", {text: txtEmptyText});
registerOriginalFile("D:\\synthetic\\hporig.html", {text: htmlOriginalText});
registerOriginalFile("D:\\synthetic\\noext_data", {text: noExtText});
registerOriginalFile("D:\\synthetic\\mismatch.md", {text: "PK-binary", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\big.md", {text: "small", size: 40 * 1024 * 1024});
registerOriginalFile("D:\\synthetic\\md-empty.md", {text: "   \n"});
registerOriginalFile("D:\\synthetic\\docxbody.docx", {text: "PK", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\docxparts.docx", {text: "PK", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\docxenc.docx", {text: "x", bytes: oleMagic});
registerOriginalFile("D:\\synthetic\\docxdoctype.docx", {text: "PK", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\docxbig.docx", {text: "PK", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\docxbad.docx", {text: "PK", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\docxnod.docx", {text: "PK", bytes: zipMagic});
registerOriginalFile("D:\\synthetic\\docxempty.docx", {text: "PK", bytes: zipMagic});
registerZip("D:\\synthetic\\docxbody.docx", {entries: new Map([["[Content_Types].xml", "<Types/>"], ["word/document.xml", docxBodyPlain]])});
registerZip("D:\\synthetic\\docxparts.docx", {entries: new Map([["[Content_Types].xml", "<Types/>"], ["word/document.xml", docxBodyParts], ["word/header1.xml", "<w:hdr xmlns:w=\"" + wNs + "\"/>"], ["word/footnotes.xml", "<w:ftn xmlns:w=\"" + wNs + "\"/>"], ["word/comments.xml", "<w:cmt xmlns:w=\"" + wNs + "\"/>"]])});
registerZip("D:\\synthetic\\docxbad.docx", {entries: new Map(), error: "corrupt"});
registerZip("D:\\synthetic\\docxnod.docx", {entries: new Map([["[Content_Types].xml", "<Types/>"], ["word/styles.xml", "<w:styles xmlns:w=\"" + wNs + "\"/>"]])});
registerZip("D:\\synthetic\\docxempty.docx", {entries: new Map([["word/document.xml", docxBodyEmpty]])});
registerZip("D:\\synthetic\\docxdoctype.docx", {entries: new Map([["word/document.xml", docxBodyDoctype]])});
registerZip("D:\\synthetic\\docxbig.docx", {entries: new Map([["word/document.xml", docxBodyPlain]]), entryTooLarge: true});
registerZip("D:\\synthetic\\sample.docx", {entries: new Map([["[Content_Types].xml", "<Types/>"], ["word/document.xml", docxBodyPlain]])});

// The legacy (cache-mode) harness resolves files through its own map, so every
// original fixture also exists as a stored local file there.
for (const [path, spec] of originalFiles) {
  if (!files.has(path) && typeof spec.text === "string") files.set(path, spec.text);
}

files.set("D:\\synthetic\\hporig.html.cache", htmlCacheText);
charsRows.set(1016, {indexedChars: htmlCacheText.length, total: htmlCacheText.length + 10000});
indexStates.set(1016, 2);

const docOriginal = registerItem({
  id: 1010,
  key: "DOCORIG1",
  libraryID: 1,
  deleted: false,
  itemType: "journalArticle",
  isAttachment: () => false,
  isNote: () => false,
  isAnnotation: () => false,
  isRegularItem: () => true,
  getDisplayTitle: () => "Synthetic Original Sources",
  getField: (f) => (f === "abstractNote" ? "原文摘要 Original abstract 🧪" : ""),
  getCreators: () => [],
  getTags: () => [],
  getAttachments: () => [1011, 1012, 1013, 1014, 1015, 1016, 1017, 1018, 1019, 1020, 1021, 1022, 1023, 1024, 1025, 1026, 1027, 1028, 1030],
  getNotes: () => [],
});
const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
function registerOriginalChild(id, key, opts) {
  return registerItem(makeAttachment(id, key, docOriginal, opts));
}
const MDORIG01 = registerOriginalChild(1011, "MDORIG01", {contentType: "text/markdown", filename: "md-short.md", filePath: "D:\\synthetic\\md-short.md"});
const MDLONG01 = registerOriginalChild(1012, "MDLONG01", {contentType: "text/markdown", filename: "md-long.md", filePath: "D:\\synthetic\\md-long.md"});
const TXTORIG1 = registerOriginalChild(1013, "TXTORIG1", {contentType: "application/octet-stream", filename: "txt-crlf.txt", filePath: "D:\\synthetic\\txt-crlf.txt"});
const TXTBOM01 = registerOriginalChild(1014, "TXTBOM01", {contentType: "text/plain", filename: "txt-utf16.txt", filePath: "D:\\synthetic\\txt-utf16.txt"});
const TXTBAD01 = registerOriginalChild(1015, "TXTBAD01", {contentType: "text/plain", filename: "txt-bad.txt", filePath: "D:\\synthetic\\txt-bad.txt"});
const HTMLORIG1 = registerOriginalChild(1016, "HTMLORIG1", {contentType: "text/html", filename: "hporig.html", filePath: "D:\\synthetic\\hporig.html"});
const DOCXBODY1 = registerOriginalChild(1017, "DOCXBODY1", {contentType: docxMime, filename: "docxbody.docx", filePath: "D:\\synthetic\\docxbody.docx"});
const DOCXPARTS1 = registerOriginalChild(1018, "DOCXPARTS1", {contentType: docxMime, filename: "docxparts.docx", filePath: "D:\\synthetic\\docxparts.docx"});
const DOCXBAD01 = registerOriginalChild(1019, "DOCXBAD01", {contentType: docxMime, filename: "docxbad.docx", filePath: "D:\\synthetic\\docxbad.docx"});
const DOCXNOD01 = registerOriginalChild(1020, "DOCXNOD01", {contentType: docxMime, filename: "docxnod.docx", filePath: "D:\\synthetic\\docxnod.docx"});
const DOCXEMPT1 = registerOriginalChild(1021, "DOCXEMPT1", {contentType: docxMime, filename: "docxempty.docx", filePath: "D:\\synthetic\\docxempty.docx"});
const DOCXENC01 = registerOriginalChild(1022, "DOCXENC01", {contentType: docxMime, filename: "docxenc.docx", filePath: "D:\\synthetic\\docxenc.docx"});
const NOEXT001 = registerOriginalChild(1023, "NOEXT001", {contentType: "application/octet-stream", filename: "noext_data", filePath: "D:\\synthetic\\noext_data"});
const MISMATCH = registerOriginalChild(1024, "MISMATCH", {contentType: "text/markdown", filename: "mismatch.md", filePath: "D:\\synthetic\\mismatch.md"});
const OSIZE001 = registerOriginalChild(1025, "OSIZE001", {contentType: "text/markdown", filename: "big.md", filePath: "D:\\synthetic\\big.md"});
const MDEMPTY1 = registerOriginalChild(1026, "MDEMPTY1", {contentType: "text/markdown", filename: "md-empty.md", filePath: "D:\\synthetic\\md-empty.md"});
const DOCXDTD1 = registerOriginalChild(1027, "DOCXDTD1", {contentType: docxMime, filename: "docxdoctype.docx", filePath: "D:\\synthetic\\docxdoctype.docx"});
const DOCXBIG1 = registerOriginalChild(1028, "DOCXBIG1", {contentType: docxMime, filename: "docxbig.docx", filePath: "D:\\synthetic\\docxbig.docx"});
const PPTXUNS1 = registerItem(
  makeAttachment(1030, "PPTXUNS1", docOriginal, {
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    filename: "slides.pptx",
    filePath: "D:\\synthetic\\slides.pptx",
  }),
);

globalThis.ztoolkit = { log() {} };
globalThis.IOUtils = {
  async read(path) {
    originalCounters.byteReads++;
    if (!originalFiles.has(path)) {
      throw Object.assign(new Error(`File not found: ${path}`), {name: "NotFoundError"});
    }
    const entry = originalFiles.get(path);
    if (entry.bytes) return Uint8Array.from(entry.bytes);
    return new TextEncoder().encode(entry.text ?? "");
  },
  async stat(path) {
    originalCounters.stats++;
    if (path === "D:\\synthetic" || path === "D:\\") {
      return {size: 0, type: "directory", isSymlink: false};
    }
    if (!originalFiles.has(path)) {
      throw Object.assign(new Error(`File not found: ${path}`), {name: "NotFoundError"});
    }
    const entry = originalFiles.get(path);
    return {size: entry.size ?? (entry.bytes ? entry.bytes.length : (entry.text ?? "").length), type: "regular"};
  },
  async exists(path) {
    return files.has(path) && files.get(path) !== undefined;
  },
  async readUTF8(path) {
    if (!files.has(path) || files.get(path) === undefined) {
      throw Object.assign(new Error(`File not found: ${path}`), {
        name: "NotFoundError",
      });
    }
    const entry = files.get(path);
    if (entry && typeof entry === "object" && entry.error) {
      throw entry.error;
    }
    return entry;
  },
};

function makeZipReader() {
  let fixture = null;
  let names = [];
  let index = 0;
  return {
    open(file) {
      originalCounters.zipOpens++;
      const path = typeof file === "string" ? file : file?.path;
      const found = zipFixtures.get(path);
      if (!found) throw new Error("zip fixture missing: " + path);
      if (found.error) throw new Error("zip open failed: " + found.error);
      fixture = found;
      names = Array.from(found.entries.keys());
      index = 0;
    },
    findEntries() {
      index = 0;
      return {hasMore: () => index < names.length, getNext: () => names[index++]};
    },
    hasEntry(name) {
      return Boolean(fixture && fixture.entries.has(name));
    },
    getEntry(name) {
      const value = fixture?.entries.get(name) ?? "";
      const size = fixture?.entryTooLarge && name === "word/document.xml" ? 20_000_000 : value.length;
      return {name, realSize: size, actualSize: size};
    },
    getInputStream(name) {
      originalCounters.zipReads++;
      const value = fixture?.entries.get(name);
      if (typeof value !== "string") throw new Error("zip entry missing: " + name);
      return {__text: value};
    },
    close() {
      fixture = null;
      names = [];
    },
  };
}

globalThis.Components = {
  interfaces: {
    nsIZipReader: {},
    nsIFile: {},
    nsIConverterInputStream: { DEFAULT_REPLACEMENT_CHARACTER: 0xfffd },
  },
  classes: {
    "@mozilla.org/file/local;1": {
      createInstance: () => ({
        path: "",
        initWithPath(value) {
          this.path = value;
          return this;
        },
      }),
    },
    "@mozilla.org/libjar/zip-reader;1": {
      createInstance: () => makeZipReader(),
    },
    "@mozilla.org/intl/converter-input-stream;1": {
      createInstance: () => ({
        __text: "",
        __pos: 0,
        init(stream) {
          originalCounters.converts++;
          this.__text = typeof stream?.__text === "string" ? stream.__text : "";
          this.__pos = 0;
        },
        readString(size, out) {
          if (this.__pos >= this.__text.length) return 0;
          const part = this.__text.slice(this.__pos, this.__pos + size);
          this.__pos += part.length;
          out.value = part;
          return part.length;
        },
        close() {},
      }),
    },
  },
};

const allowedCounters = { getPages: 0, getIndexedState: 0, getItemCacheFile: 0, fulltextChars: 0 };

globalThis.Zotero = {
  Libraries: { userLibraryID: 1 },
  Prefs: { get: () => undefined },
  DB: {
    // Read-only character statistics for cached text; no other query is allowed.
    rowQueryAsync: async (sql, params) => {
      const itemID = Array.isArray(params) ? params[0] : params;
      allowedCounters.fulltextChars++;
      if (!/fulltextItems/.test(String(sql)) || !/indexedChars/.test(String(sql))) {
        throw new Error("unexpected fulltext statistics query");
      }
      if (!charsMetadataAvailable) throw new Error("chars metadata unavailable");
      const entry = charsRows.get(itemID);
      if (entry && typeof entry === "object" && entry.throw === true) {
        throw new Error("chars statistics query failed");
      }
      return entry === undefined ? false : entry;
    },
  },
  ItemTypes: { getName: () => "journalArticle" },
  CreatorTypes: { getName: () => "author" },
  FullText: {
    INDEX_STATE_UNAVAILABLE: 0,
    INDEX_STATE_UNINDEXED: 1,
    INDEX_STATE_PARTIAL: 2,
    INDEX_STATE_INDEXED: 3,
    INDEX_STATE_QUEUED: 4,
    // Native Zotero.FullText.isCachedMIMEType covers exactly PDF, HTML and EPUB:
    // their text is extracted and cached before indexing, so the readable text of
    // an HTML snapshot comes from the fulltext cache, not from the HTML file.
    isCachedMIMEType: (type) =>
      type === "application/pdf" ||
      type === "text/html" ||
      type === "application/epub+zip",
    getItemCacheFile: (att) => {
      allowedCounters.getItemCacheFile++;
      const fp = att.getFilePath?.();
      return fp ? { path: `${fp}.cache`, exists: () => files.has(`${fp}.cache`) } : null;
    },
    getPages: async (itemID) => {
      allowedCounters.getPages++;
      if (!indexMetadataAvailable) throw new Error("index metadata unavailable");
      if (!indexRows.has(itemID)) return undefined;
      const row = indexRows.get(itemID);
      if (row && row.throw) throw new Error("getPages failed");
      return row;
    },
    getIndexedState: async (att) => {
      allowedCounters.getIndexedState++;
      if (!indexMetadataAvailable) throw new Error("index state unavailable");
      const entry = indexStates.get(att.id);
      if (entry && typeof entry === "object" && entry.throw === true) {
        throw new Error("getIndexedState failed");
      }
      if (entry !== undefined) return entry;
      return 0;
    },
    indexItems: forbid("FullText.indexItems"),
    rebuildIndex: forbid("FullText.rebuildIndex"),
    clearIndex: forbid("FullText.clearIndex"),
    indexPDF: forbid("FullText.indexPDF"),
    indexEPUB: forbid("FullText.indexEPUB"),
    indexDocument: forbid("FullText.indexDocument"),
    indexFromProcessorCache: forbid("FullText.indexFromProcessorCache"),
    clearItemWords: forbid("FullText.clearItemWords"),
    purgeUnusedWords: forbid("FullText.purgeUnusedWords"),
  },
  PDFWorker: {
    getFullText: forbid("PDFWorker.getFullText"),
  },
  Attachments: {
    // Synthetic library storage root: every fixture file lives inside it, so the
    // original-read gate can validate ownership the same way it does natively.
    // The directory objects carry the same native predicates and parent chain
    // as Zotero's nsIFile storage directory/storage root.
    getStorageDirectory: () => ({
      path: "D:\\synthetic",
      isDirectory: () => true,
      isSymlink: () => false,
      parent: {
        path: "D:\\",
        isDirectory: () => true,
        isSymlink: () => false,
      },
    }),
    importFromFile: forbid("Attachments.importFromFile"),
    importSnapshotFromFile: forbid("Attachments.importSnapshotFromFile"),
    importFromURL: forbid("Attachments.importFromURL"),
    retrieveFromURL: forbid("Attachments.retrieveFromURL"),
  },
  HTTP: {
    request: forbid("HTTP.request"),
  },
  File: {
    getContentsAsync: async (path, charset) => {
      const record = originalFiles.get(path);
      if (record) {
        originalCounters.converts++;
        if (charset) {
          originalCounters.charsetRequests++;
          record.charsets.push(charset);
        }
        return record.text ?? "";
      }
      return IOUtils.readUTF8(path);
    },
    putContentsAsync: forbid("File.putContentsAsync"),
  },
  Items: {
    get: (idOrIds) =>
      Array.isArray(idOrIds)
        ? idOrIds.map((id) => itemsById.get(id)).filter(Boolean)
        : (itemsById.get(idOrIds) ?? null),
    getAsync: async (ids) => {
      if (Array.isArray(ids)) {
        return ids.map((id) => itemsById.get(id)).filter(Boolean);
      }
      return itemsById.get(ids) ?? null;
    },
    getByLibraryAndKeyAsync: async (library, key) => {
      const override = lookupOverride;
      if (override && override.library === library && override.key === key) {
        return override.item;
      }
      return itemsByLibraryKey.get(`${library}:${key}`) ?? null;
    },
    save: forbid("Items.save"),
    saveTx: forbid("Items.saveTx"),
  },
  Search: class {
    conditions = [];
    addCondition(...args) {
      this.conditions.push(args);
    }
    async search() {
      return [];
    }
  },
};

const server = new StreamableMCPServer();

async function callRaw(name, args) {
  const response = await server.handleMCPRequest(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  return JSON.parse(response.body);
}

async function call(name, args) {
  const rpc = await callRaw(name, args);
  assert.equal(rpc.error, undefined, rpc.error?.message);
  return JSON.parse(rpc.result.content[0].text);
}

async function callError(name, args) {
  const rpc = await callRaw(name, args);
  assert.ok(rpc.error, "expected JSON-RPC error");
  return rpc.error;
}

function normalizeTimestamps(value) {
  return JSON.parse(
    JSON.stringify(value, (key, val) => (key === "extractedAt" ? "<timestamp>" : val)),
  );
}

function stripCoverage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy = JSON.parse(JSON.stringify(value));
  delete copy.coverage;
  return normalizeTimestamps(copy);
}

const sourceByKey = (coverage, key) =>
  coverage.sources.find((source) => source.key === key);

test("includeCoverage is declared as a strict boolean and does not change legacy output or index reads", async () => {
  const listed = await server.handleMCPRequest(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  );
  const tools = JSON.parse(listed.body).result.tools;
  const getContent = tools.find((tool) => tool.name === "get_content");
  assert.ok(getContent);
  assert.equal(getContent.inputSchema.properties.includeCoverage?.type, "boolean");

  for (const bad of ["true", 1, null, {}, [], 0, "false"]) {
    for (const args of [
      { itemKey: docMix.key, mode: "complete", includeCoverage: bad },
      { attachmentKey: attPdfComplete.key, mode: "complete", includeCoverage: bad },
    ]) {
      const err = await callError("get_content", args);
      assert.equal(err.code, -32603);
      assert.match(err.message, /includeCoverage must be a boolean/);
    }
  }

  const beforeReads = allowedCounters.getPages;
  const legacyItem = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
  });
  const legacyItemFalse = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: false,
  });
  assert.equal(legacyItem.coverage, undefined);
  assert.equal(legacyItemFalse.coverage, undefined);
  assert.deepEqual(normalizeTimestamps(legacyItemFalse), normalizeTimestamps(legacyItem));
  assert.equal(allowedCounters.getPages, beforeReads, "legacy calls must not read index metadata");

  const legacyAtt = await call("get_content", {
    attachmentKey: attPdfComplete.key,
    mode: "complete",
  });
  const legacyAttFalse = await call("get_content", {
    attachmentKey: attPdfComplete.key,
    mode: "complete",
    includeCoverage: false,
  });
  assert.equal(legacyAtt.coverage, undefined);
  assert.deepEqual(normalizeTimestamps(legacyAttFalse), normalizeTimestamps(legacyAtt));
  assert.equal(allowedCounters.getPages, beforeReads);

  const coveredItem = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.ok(coveredItem.coverage);
  assert.deepEqual(stripCoverage(coveredItem), normalizeTimestamps(legacyItem));

  const coveredAtt = await call("get_content", {
    attachmentKey: attPdfComplete.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.ok(coveredAtt.coverage);
  assert.deepEqual(stripCoverage(coveredAtt), normalizeTimestamps(legacyAtt));
  assert.ok(allowedCounters.getPages > beforeReads);
});

test("regular item coverage enumerates all sources, separates axes and never claims partial success is complete", async () => {
  const result = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
  });
  const c = result.coverage;
  assert.equal(c.version, 1);
  assert.equal(c.target.kind, "regular_item");
  assert.equal(c.target.key, docMix.key);
  assert.equal(c.target.libraryID, 1);
  assert.equal(c.target.parent, null);
  assert.equal(c.request.access, "itemKey");
  assert.equal(c.enumeration.abstract.status, "present");
  assert.deepEqual(c.enumeration.attachments, { status: "enumerated", count: 11 });
  assert.deepEqual(c.enumeration.notes, { status: "enumerated", count: 2 });
  assert.equal(c.sources.length, 14);
  assert.equal(new Set(c.sources.map((s) => s.sourceId)).size, c.sources.length);
  assert.equal(c.status, "partial");
  assert.equal(c.fullyCovered, false);
  assert.equal(c.reason, "partial_source_coverage");

  const abstract = sourceByKey(c, docMix.key);
  assert.equal(abstract.kind, "abstract");
  assert.equal(abstract.relation, "field_of_target");
  assert.equal(abstract.read.status, "ok");
  assert.equal(abstract.read.source, "abstract");
  assert.equal(abstract.coverage, "covered");
  assert.equal(abstract.reason, "abstract_read");
  assert.equal(abstract.read.textLength, "Abstract content 🧪".length);

  const complete = sourceByKey(c, "PDFCPL01");
  assert.equal(complete.kind, "attachment");
  assert.equal(complete.relation, "child_of_target");
  assert.equal(complete.parentKey, docMix.key);
  assert.equal(complete.parentLibraryID, 1);
  assert.equal(complete.access, "itemKey");
  assert.equal(complete.selected, true);
  assert.equal(complete.read.status, "ok");
  assert.equal(complete.read.source, "fulltext_cache");
  assert.equal(complete.index.applicable, true);
  assert.equal(complete.index.status, "complete");
  assert.equal(complete.index.indexedPages, 10);
  assert.equal(complete.index.totalPages, 10);
  assert.equal(complete.index.pageMapping, "unavailable");
  assert.equal(complete.index.pageTextVerified, false);
  assert.equal(complete.coverage, "covered");
  assert.equal(complete.reason, "pdf_index_complete_cache_read");
  assert.equal("filePath" in complete, false);

  const partial = sourceByKey(c, "PDFPART1");
  assert.equal(partial.read.status, "ok");
  assert.equal(partial.index.status, "partial");
  assert.equal(partial.index.indexedPages, 100);
  assert.equal(partial.index.totalPages, 132);
  assert.equal(partial.coverage, "partial");
  assert.equal(partial.reason, "pdf_index_partial");

  const unknownNoCache = sourceByKey(c, "PDFUNKN1");
  assert.equal(unknownNoCache.read.status, "unindexed");
  assert.equal(unknownNoCache.index.status, "unknown");
  assert.equal(unknownNoCache.index.reason, "page_counts_missing");
  assert.equal(unknownNoCache.index.indexedPages, null);
  assert.equal(unknownNoCache.coverage, "unindexed");
  assert.ok(c.reasons.includes("page_counts_missing"));

  const noIndex = sourceByKey(c, "PDFNOIDX");
  assert.equal(noIndex.read.status, "unindexed");
  assert.equal(noIndex.index.status, "unindexed");
  assert.equal(noIndex.index.reason, "no_index_record");
  assert.equal(noIndex.coverage, "unindexed");

  const missing = sourceByKey(c, "PDFMISS1");
  assert.equal(missing.read.status, "missing_file");
  assert.equal(missing.read.statusReason, "file_not_found");
  assert.equal(missing.index.status, "complete");
  assert.equal(missing.index.indexedPages, 5);
  assert.equal(missing.coverage, "missing_file");
  assert.equal(missing.reason, "file_not_found");

  const emptyPdf = sourceByKey(c, "PDFEMPT1");
  assert.equal(emptyPdf.read.status, "empty");
  assert.equal(emptyPdf.read.statusReason, "empty_fulltext_cache");
  assert.equal(emptyPdf.index.status, "complete");
  assert.equal(emptyPdf.coverage, "empty");

  const errPdf = sourceByKey(c, "PDFERR01");
  assert.equal(errPdf.read.status, "read_error");
  assert.equal(errPdf.read.statusReason, "cache_read_failed");
  assert.equal(errPdf.index.status, "complete");
  assert.equal(errPdf.coverage, "read_error");

  const cacheOnly = sourceByKey(c, "PDFCACH1");
  assert.equal(cacheOnly.read.status, "ok");
  assert.equal(cacheOnly.index.status, "unknown");
  assert.equal(cacheOnly.index.reason, "cache_without_index_record");
  assert.equal(cacheOnly.coverage, "unknown");
  assert.equal(cacheOnly.reason, "pdf_index_unknown");

  const md = sourceByKey(c, "MDOK0001");
  assert.equal(md.read.status, "ok");
  assert.equal(md.read.source, "file");
  assert.equal(md.index.status, "not_applicable");
  assert.equal(md.index.applicable, false);
  assert.equal(md.coverage, "covered");
  assert.equal(md.reason, "text_file_read");

  // Native semantics: an HTML snapshot is a cached MIME type, so its readable
  // text comes from the fulltext cache and its coverage follows the native
  // character statistics (here indexedChars === totalChars).
  const html = sourceByKey(c, "HTMLOK01");
  assert.equal(html.read.status, "ok");
  assert.equal(html.read.source, "fulltext_cache");
  assert.equal(html.read.textLength, htmlOkCache.length);
  assert.equal(html.index.applicable, true);
  assert.equal(html.index.metric, "chars");
  assert.equal(html.index.status, "complete");
  assert.equal(html.index.reason, "chars_indexed_fully");
  assert.equal(html.index.indexedChars, htmlOkCache.length);
  assert.equal(html.index.totalChars, htmlOkCache.length);
  assert.equal(html.index.indexedPages, null);
  assert.equal(html.index.totalPages, null);
  assert.equal(html.index.nativeState, "indexed");
  assert.equal(html.coverage, "covered");
  assert.equal(html.reason, "fulltext_cache_chars_complete");

  const bin = sourceByKey(c, "BINUNS01");
  assert.equal(bin.read.status, "skipped");
  assert.equal(bin.read.statusReason, "unsupported_content_type");
  assert.equal(bin.coverage, "unsupported");
  assert.equal(bin.reason, "unsupported_content_type");



  const note1 = sourceByKey(c, "NOTEOK01");
  assert.equal(note1.read.status, "ok");
  assert.equal(note1.read.source, "note");
  assert.equal(note1.coverage, "covered");
  assert.equal(note1.reason, "note_read");
  assert.equal(note1.parentKey, docMix.key);

  const emptyNote = sourceByKey(c, "NOTEEMP1");
  assert.equal(emptyNote.read.status, "empty");
  assert.equal(emptyNote.coverage, "empty");

  assert.equal(c.counts.total, 14);
  assert.equal(c.counts.absent, 0);
  assert.equal(c.counts.covered >= 5, true);
  assert.equal(c.index.applicable, 9);
  assert.equal(c.index.complete, 5);
  assert.equal(c.index.partial, 1);
  assert.equal(c.index.unknown, 2);
  assert.equal(c.index.unindexed, 1);
  assert.equal(c.index.fullyIndexed, false);

  // All sources appear in the first complete response slice.
  for (const source of c.sources) {
    if (source.read.status === "ok") {
      assert.equal(source.response.inThisResponse, true, source.sourceId);
      assert.equal(source.response.returnedLength, source.read.textLength);
    } else {
      assert.equal(source.response.inThisResponse, false, source.sourceId);
      assert.equal(source.response.returnedLength, 0);
    }
  }
  assert.equal(c.response.offset, 0);
  assert.equal(c.response.hasMore, false);
  assert.equal(c.response.atEnd, true);
  assert.equal(c.response.truncated, false);
});

test("PDF page metadata variants distinguish unknown, inconsistent, incomplete, invalid and unindexed", async () => {
  const result = await call("get_content", {
    itemKey: docPdfStates.key,
    mode: "complete",
    includeCoverage: true,
  });
  const c = result.coverage;
  const unk = sourceByKey(c, "PDFUNKN2");
  assert.equal(unk.coverage, "unknown");
  assert.equal(unk.index.status, "unknown");
  assert.equal(unk.index.reason, "page_counts_missing");
  assert.equal(unk.index.indexedPages, null);
  assert.equal(unk.index.totalPages, null);
  assert.equal(unk.read.status, "ok");

  const incon = sourceByKey(c, "PDFINCON");
  assert.equal(incon.index.status, "unknown");
  assert.equal(incon.index.reason, "page_counts_inconsistent");
  assert.equal(incon.index.indexedPages, 150);
  assert.equal(incon.index.totalPages, 100);
  assert.equal(incon.coverage, "unknown");

  const incom = sourceByKey(c, "PDFINCOM");
  assert.equal(incom.index.status, "unknown");
  assert.equal(incom.index.reason, "page_counts_incomplete");
  assert.equal(incom.index.indexedPages, 5);
  assert.equal(incom.index.totalPages, null);

  const inval = sourceByKey(c, "PDFINVAL");
  assert.equal(inval.index.status, "unknown");
  assert.equal(inval.index.reason, "page_counts_invalid");
  assert.equal(inval.index.indexedPages, null);
  assert.equal(inval.index.totalPages, 10);

  const zero = sourceByKey(c, "PDFZERO1");
  assert.equal(zero.read.status, "unindexed");
  assert.equal(zero.index.status, "unindexed");
  assert.equal(zero.index.reason, "no_pages_indexed");
  assert.equal(zero.index.indexedPages, 0);
  assert.equal(zero.index.totalPages, 50);
  assert.equal(zero.coverage, "unindexed");

  const err = await call("get_content", {
    itemKey: docIdxErr.key,
    mode: "complete",
    includeCoverage: true,
  });
  const errSrc = sourceByKey(err.coverage, "PDFIDXE1");
  assert.equal(errSrc.read.status, "ok");
  assert.equal(errSrc.index.status, "unknown");
  assert.equal(errSrc.index.reason, "index_metadata_read_failed");
  assert.equal(errSrc.coverage, "unknown");
  assert.equal(err.coverage.status, "unknown");
});

test("response pagination and index coverage are independent and source coverage stays stable across pages", async () => {
  const full = await call("get_content", {
    itemKey: docPage.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(full.metadata.hasMore, false);
  assert.equal(full.coverage.status, "covered");
  assert.equal(full.coverage.fullyCovered, true);
  assert.equal(full.coverage.reason, "all_sources_covered");
  assert.equal(full.coverage.sources.length, 3);
  const baseCore = full.coverage.sources.map((source) => {
    const copy = JSON.parse(JSON.stringify(source));
    delete copy.response;
    return copy;
  });
  const fullStream = full.content.abstract.content + full.content.attachments[0].content + full.content.notes[0].content;
  assert.equal(fullStream, "A😀B" + "CD😀EF" + "GH𠮷IJ");

  let offset = 0;
  let stitched = "";
  const pages = [];
  const returnedBySource = new Map();
  while (true) {
    const res = await call("get_content", {
      itemKey: docPage.key,
      mode: "complete",
      includeCoverage: true,
      offset,
      maxLength: 2,
    });
    const c = res.coverage;
    assert.equal(c.sources.length, 3);
    assert.deepEqual(
      c.sources.map((source) => {
        const copy = JSON.parse(JSON.stringify(source));
        delete copy.response;
        return copy;
      }),
      baseCore,
      "source coverage must not change with response offset",
    );
    for (const source of c.sources) {
      if (source.response.returnedLength > 0) {
        returnedBySource.set(
          source.sourceId,
          (returnedBySource.get(source.sourceId) || 0) + source.response.returnedLength,
        );
      }
    }
    const piece =
      (res.content.abstract?.content || "") +
      (res.content.attachments?.[0]?.content || "") +
      (res.content.notes?.[0]?.content || "");
    assert.equal(hasLoneSurrogate(piece), false);
    stitched += piece;
    pages.push(c);
    if (!c.response.hasMore) {
      assert.equal(c.response.atEnd, true);
      break;
    }
    assert.equal(c.response.atEnd, false);
    assert.equal(c.response.truncated, true);
    offset = c.response.nextOffset;
    assert.ok(offset > 0);
  }
  assert.equal(stitched, fullStream);
  assert.equal(pages.length > 1, true);
  assert.equal(returnedBySource.size, 3);
  for (const source of full.coverage.sources) {
    assert.equal(returnedBySource.get(source.sourceId), source.read.textLength);
  }

  const partialPdf = await call("get_content", {
    attachmentKey: attPdfPartial.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(partialPdf.hasMore, false);
  assert.equal(partialPdf.coverage.response.hasMore, false);
  assert.equal(partialPdf.coverage.response.atEnd, true);
  assert.equal(partialPdf.coverage.status, "partial");
  assert.equal(partialPdf.coverage.fullyCovered, false);
  assert.equal(partialPdf.coverage.sources[0].coverage, "partial");
});

test("standalone PDF, direct attachment and parent reads share source identity and page coverage", async () => {
  const directStandalone = await call("get_content", {
    attachmentKey: attStandalone.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(directStandalone.status, "ok");
  assert.equal(directStandalone.coverage.target.kind, "attachment");
  assert.equal(directStandalone.coverage.target.key, attStandalone.key);
  assert.equal(directStandalone.coverage.target.standalone, true);
  assert.equal(directStandalone.coverage.target.parent, null);
  const standaloneSource = directStandalone.coverage.sources[0];
  assert.equal(standaloneSource.relation, "standalone_attachment");
  assert.equal(standaloneSource.parentKey, null);
  assert.equal(standaloneSource.key, attStandalone.key);
  assert.equal(standaloneSource.access, "attachmentKey");
  assert.equal(standaloneSource.coverage, "covered");
  assert.equal(standaloneSource.index.indexedPages, 2);
  assert.equal(standaloneSource.index.totalPages, 2);

  const itemKeyStandalone = await call("get_content", {
    itemKey: attStandalone.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(itemKeyStandalone.coverage.target.standalone, true);
  assert.equal(itemKeyStandalone.coverage.sources[0].key, attStandalone.key);
  assert.equal(itemKeyStandalone.coverage.sources[0].coverage, "covered");

  const skippedStandalone = await call("get_content", {
    itemKey: attStandalone.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false },
  });
  assert.equal(skippedStandalone.content.attachments[0].status, "skipped");
  assert.equal(skippedStandalone.coverage.sources[0].coverage, "excluded");
  assert.equal(skippedStandalone.coverage.sources[0].selectionReason, "excluded_by_include_pdf");
  assert.equal(skippedStandalone.coverage.status, "excluded");
  assert.equal(skippedStandalone.coverage.fullyCovered, false);

  const direct = await call("get_content", {
    attachmentKey: attPdfComplete.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(direct.coverage.target.kind, "attachment");
  assert.equal(direct.coverage.target.standalone, false);
  assert.equal(direct.coverage.target.parent.key, docMix.key);
  assert.equal(direct.coverage.target.parent.kind, "regular_item");
  const directSource = direct.coverage.sources[0];
  assert.equal(directSource.relation, "child_attachment");
  assert.equal(directSource.access, "attachmentKey");
  assert.equal(directSource.parentKey, docMix.key);

  const viaParent = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
  });
  const parentSource = sourceByKey(viaParent.coverage, attPdfComplete.key);
  assert.equal(parentSource.access, "itemKey");
  assert.equal(parentSource.relation, "child_of_target");
  for (const field of [
    "key",
    "libraryID",
    "contentType",
    "parentKind",
    "parentKey",
    "parentLibraryID",
    "read",
    "index",
    "coverage",
    "reason",
  ]) {
    assert.deepEqual(directSource[field], parentSource[field], field);
  }
  assert.equal(direct.content.length > 0, true);
  assert.equal(direct.length, parentSource.read.textLength);
  assert.equal(direct.totalLength, parentSource.read.textLength);
});

test("note targets validate parent identity, report standalone and child notes, and do not read sibling content", async () => {
  const standalone = await call("get_content", {
    itemKey: noteStandalone.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(standalone.coverage.target.kind, "note");
  assert.equal(standalone.coverage.target.standalone, true);
  assert.equal(standalone.coverage.target.parent, null);
  const sSource = standalone.coverage.sources[0];
  assert.equal(sSource.kind, "note");
  assert.equal(sSource.relation, "standalone_note");
  assert.equal(sSource.read.status, "ok");
  assert.equal(sSource.coverage, "covered");
  assert.equal(sSource.reason, "note_read");
  assert.equal(standalone.coverage.status, "covered");
  assert.equal(standalone.coverage.fullyCovered, true);

  const child = await call("get_content", {
    itemKey: noteChildDirect.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: true, attachments: true, notes: false, abstract: true, webpage: false },
  });
  assert.equal(child.coverage.target.kind, "note");
  assert.equal(child.coverage.target.parent.kind, "regular_item");
  assert.equal(child.coverage.target.parent.key, docMix.key);
  assert.equal(child.coverage.target.standalone, false);
  const cSource = child.coverage.sources[0];
  assert.equal(cSource.relation, "child_note");
  assert.equal(cSource.parentKey, docMix.key);
  assert.equal(child.coverage.sources.length, 1);
  assert.equal(child.content.abstract, undefined);

  const noteErr = await call("get_content", {
    itemKey: noteReadErr.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(noteErr.coverage.sources[0].read.status, "read_error");
  assert.equal(noteErr.coverage.sources[0].coverage, "read_error");
  assert.equal(noteErr.coverage.status, "read_error");

  const embedded = await call("get_content", {
    itemKey: noteEmbeddedParent.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.deepEqual(embedded.coverage.enumeration.attachments, {
    status: "enumerated",
    count: 1,
  });
  assert.deepEqual(embedded.coverage.enumeration.notes, {
    status: "not_applicable",
    count: 0,
  });
  const embeddedSource = sourceByKey(embedded.coverage, embeddedImage.key);
  assert.equal(embeddedSource.relation, "attachment_of_note");
  assert.equal(embeddedSource.parentKey, noteEmbeddedParent.key);
  assert.equal(embeddedSource.selected, false);
  assert.equal(embeddedSource.coverage, "excluded");
  assert.equal(embeddedSource.selectionReason, "excluded_note_target_attachments");
  assert.equal(embedded.coverage.status, "partial");

  const badParent = await callError("get_content", {
    itemKey: noteBadParent.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(badParent.message, /Note parent not found/);
  const crossParent = await callError("get_content", {
    itemKey: noteCrossParent.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(crossParent.message, /Note parent outside the selected library/);
  const annoParent = await callError("get_content", {
    itemKey: noteAnnoParent.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(annoParent.message, /Invalid note parent type/);

  const textItem = await call("get_content", {
    itemKey: noteChildDirect.key,
    mode: "complete",
    format: "text",
    includeCoverage: true,
  });
  assert.equal(typeof textItem, "string");
  assert.ok(textItem.includes("Child note direct text."));
  const textAtt = await call("get_content", {
    attachmentKey: attPdfComplete.key,
    mode: "complete",
    format: "text",
    includeCoverage: true,
  });
  assert.equal(textAtt, "PDF complete text 🧪 first line\n\nSecond paragraph.");
});

test("active exclusion, mode caps, absent sources and enumeration failures are represented distinctly", async () => {
  const excluded = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: false, attachments: true, notes: false, abstract: true, webpage: false },
  });
  const c = excluded.coverage;
  const excludedPdf = sourceByKey(c, "PDFCPL01");
  assert.equal(excludedPdf.requested, false);
  assert.equal(excludedPdf.selected, false);
  assert.equal(excludedPdf.selection, "excluded");
  assert.equal(excludedPdf.selectionReason, "excluded_by_include_pdf");
  assert.equal(excludedPdf.coverage, "excluded");
  assert.equal(excludedPdf.read.attempted, false);
  assert.equal(excludedPdf.index.status, "complete");
  assert.equal(sourceByKey(c, "NOTEOK01").coverage, "excluded");
  assert.equal(sourceByKey(c, "NOTEOK01").selectionReason, "excluded_by_include_notes");

  const minimal = await call("get_content", {
    itemKey: docMix.key,
    mode: "minimal",
    includeCoverage: true,
  });
  const minimalPdf = sourceByKey(minimal.coverage, "PDFCPL01");
  assert.equal(minimalPdf.selected, true);
  assert.equal(minimalPdf.coverage, "covered");
  const skippedAtt = sourceByKey(minimal.coverage, "PDFEMPT1");
  assert.equal(skippedAtt.selection, "skipped_limit");
  assert.equal(skippedAtt.coverage, "skipped_limit");
  assert.equal(skippedAtt.reason, "max_attachments_limit");
  assert.equal(skippedAtt.index.status, "complete");
  assert.equal(sourceByKey(minimal.coverage, "BINUNS01").coverage, "skipped_limit");
  assert.equal(minimal.coverage.fullyCovered, false);

  const manyNotes = await call("get_content", {
    itemKey: docManyNotes.key,
    mode: "minimal",
    includeCoverage: true,
  });
  assert.equal(manyNotes.coverage.enumeration.notes.count, 10);
  const skippedNotes = manyNotes.coverage.sources.filter(
    (source) => source.coverage === "skipped_limit",
  );
  assert.equal(skippedNotes.length, 2);
  for (const source of skippedNotes) {
    assert.equal(source.kind, "note");
    assert.equal(source.reason, "max_notes_limit");
  }

  const docxLegacy = await call("get_content", {
    attachmentKey: attDocx.key,
    mode: "complete",
  });
  assert.equal(docxLegacy.status, "ok");
  assert.equal(docxLegacy.source, "html_file");
  const docxCovered = await call("get_content", {
    attachmentKey: attDocx.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(docxCovered.status, "skipped");
  assert.equal(docxCovered.statusReason, "unsupported_content_type");
  assert.equal(docxCovered.length, 0);
  const docxSource = docxCovered.coverage.sources[0];
  assert.equal(docxSource.read.status, "skipped");
  assert.equal(docxSource.read.statusReason, "unsupported_content_type");
  assert.equal(docxSource.coverage, "unsupported");
  assert.equal(docxSource.reason, "unsupported_content_type");
  assert.equal(docxSource.index.status, "not_applicable");
  assert.equal(docxCovered.coverage.status, "unsupported");
  assert.equal(docxCovered.coverage.fullyCovered, false);

  const noSources = await call("get_content", {
    itemKey: docNoSrc.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(noSources.coverage.status, "empty");
  assert.equal(noSources.coverage.reason, "no_content_sources");
  assert.equal(noSources.coverage.fullyCovered, false);
  assert.deepEqual(noSources.coverage.enumeration.attachments, { status: "enumerated", count: 0 });
  assert.deepEqual(noSources.coverage.enumeration.notes, { status: "enumerated", count: 0 });
  assert.equal(noSources.coverage.sources.length, 1);
  assert.equal(noSources.coverage.sources[0].coverage, "absent");
  assert.equal(noSources.coverage.sources[0].reason, "no_abstract");

  const noAbstractButCovered = await call("get_content", {
    itemKey: docNoAbs.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(noAbstractButCovered.coverage.status, "covered");
  assert.equal(noAbstractButCovered.coverage.fullyCovered, true);
  assert.equal(noAbstractButCovered.coverage.counts.absent, 1);
  assert.equal(sourceByKey(noAbstractButCovered.coverage, "NOABSPDF").coverage, "covered");

  const attEnumErr = await callError("get_content", {
    itemKey: docEnumAttErr.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(attEnumErr.code, -32603);
  assert.match(attEnumErr.message, /Unable to read attachments for a content item/);
  const noteEnumErr = await callError("get_content", {
    itemKey: docEnumNoteErr.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(noteEnumErr.message, /Unable to read notes for a content item/);
});

test("webpage snapshot reads an HTML attachment and updates that source coverage instead of lying excluded", async () => {
  const result = await call("get_content", {
    itemKey: docMix.key,
    mode: "standard",
    includeCoverage: true,
    include: { pdf: false, attachments: false, notes: false, abstract: true, webpage: true },
  });
  assert.ok(result.content.webpage);
  assert.equal(result.coverage.enumeration.webpage.status, "read");
  const html = sourceByKey(result.coverage, "HTMLOK01");
  assert.equal(html.selected, true);
  assert.equal(html.requested, true);
  assert.equal(html.selectionReason, "included_webpage_snapshot");
  assert.equal(html.read.status, "ok");
  assert.equal(html.read.source, "webpage_snapshot");
  assert.equal(html.read.textLength, result.metadata.totalLength - result.content.abstract.content.length);
  assert.equal(html.coverage, "covered");
  assert.equal(html.reason, "webpage_snapshot_read");
  assert.equal(sourceByKey(result.coverage, "PDFCPL01").coverage, "excluded");
});

test("strict target validation rejects deleted, wrong type, broken parent, cross-library child, identity conflicts and relation mismatches", async () => {
  const deleted = await callError("get_content", {
    itemKey: docDeleted.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(deleted.message, /Content target is in the trash/);

  const deletedAtt = await callError("get_content", {
    attachmentKey: attDeletedChild.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(deletedAtt.message, /Content target is in the trash/);

  const annotationTarget = await callError("get_content", {
    itemKey: annotation.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(annotationTarget.message, /Invalid content target type/);

  const wrongAtt = await callError("get_content", {
    attachmentKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(wrongAtt.message, /Invalid content target type/);

  const crossParent = await callError("get_content", {
    attachmentKey: attCross.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(crossParent.message, /Attachment parent outside the selected library/);

  const crossChild = await callError("get_content", {
    itemKey: docCross.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(crossChild.message, /Invalid attachment relation/);

  const brokenParent = await callError("get_content", {
    attachmentKey: attBroken.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(brokenParent.message, /Attachment parent not found/);

  const brokenChild = await callError("get_content", {
    itemKey: docBroken.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(brokenChild.message, /Invalid attachment relation/);

  const wrongParentType = await callError("get_content", {
    attachmentKey: attWrongParent.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(wrongParentType.message, /Invalid attachment parent type/);

  const parentKeyMismatch = await callError("get_content", {
    attachmentKey: attMismatchParentKey.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(parentKeyMismatch.message, /Invalid attachment parent relation/);

  const deletedChild = await callError("get_content", {
    itemKey: docDeletedChild.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(deletedChild.message, /Invalid attachment relation/);

  const wrongChildType = await callError("get_content", {
    itemKey: docWrongChild.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(wrongChildType.message, /Invalid attachment relation/);

  // Numeric ID, libraryRef and dual-identifier rules at the MCP boundary.
  const byId = await call("get_content", {
    itemID: docMix.id,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(byId.itemKey, docMix.key);
  assert.ok(byId.coverage);
  const byRef = await call("get_content", {
    itemKey: docMix.key,
    libraryRef: "user",
    libraryID: 1,
    mode: "complete",
    includeCoverage: true,
  });
  assert.ok(byRef.coverage);
  const conflictKey = await callError("get_content", {
    itemKey: docMix.key,
    itemID: 260,
    includeCoverage: true,
  });
  assert.match(conflictKey.message, /Conflicting itemKey and itemID/);
  const conflictLibrary = await callError("get_content", {
    itemKey: docMix.key,
    libraryRef: "user",
    libraryID: 2,
    includeCoverage: true,
  });
  assert.match(conflictLibrary.message, /Conflicting libraryRef and libraryID/);
  const unknownId = await callError("get_content", {
    attachmentID: 777777,
    includeCoverage: true,
  });
  assert.match(unknownId.message, /attachmentID not found in selected library/);
});

test("get_item_abstract keeps its legacy item-only entry contract", async () => {
  const json = await call("get_item_abstract", { itemKey: docMix.key });
  assert.equal(json.itemKey, docMix.key);
  assert.equal(json.abstract, "Abstract content 🧪");
  assert.equal(json.length, "Abstract content 🧪".length);
  assert.ok(json.extractedAt);
  const text = await call("get_item_abstract", { itemKey: docMix.key, format: "text" });
  assert.equal(text, "Abstract content 🧪");
  const none = await call("get_item_abstract", { itemKey: docNoSrc.key });
  assert.deepEqual(none, { error: "No abstract found for this item" });
  const noneText = await call("get_item_abstract", { itemKey: docNoSrc.key, format: "text" });
  assert.deepEqual(noneText, { error: "No abstract found for this item" });
  const byId = await call("get_item_abstract", { itemID: docMix.id, format: "json" });
  assert.equal(byId.itemKey, docMix.key);
});

test("non-PDF cached sources are judged by native character statistics, never by cache length or byte counts", async () => {
  const result = await call("get_content", {
    itemKey: docHtmlChars.key,
    mode: "complete",
    includeCoverage: true,
  });
  const c = result.coverage;
  assert.equal(c.enumeration.attachments.count, 7);
  assert.equal(new Set(c.sources.map((s) => s.sourceId)).size, c.sources.length);

  const partial = sourceByKey(c, "HCPART1");
  assert.equal(partial.read.status, "ok");
  assert.equal(partial.read.source, "fulltext_cache");
  assert.equal(partial.read.textLength, htmlPartialCache.length);
  assert.equal(partial.coverage, "partial");
  assert.equal(partial.reason, "fulltext_cache_chars_partial");
  assert.equal(partial.index.applicable, true);
  assert.equal(partial.index.metric, "chars");
  assert.equal(partial.index.status, "partial");
  assert.equal(partial.index.reason, "chars_partial");
  assert.equal(partial.index.nativeState, "partial");
  assert.equal(partial.index.pageMapping, "unavailable");
  assert.equal(partial.index.pageTextVerified, false);
  // Character statistics are UTF-16 units: never byte counts, and a surrogate
  // pair counts as two units.
  assert.equal(partial.index.indexedChars, htmlPartialCache.length);
  assert.equal(partial.index.totalChars, htmlPartialCache.length + 30);
  assert.equal(
    Buffer.byteLength(htmlPartialCache, "utf8") > htmlPartialCache.length,
    true,
  );
  assert.equal(htmlPartialCache.length > [...htmlPartialCache].length, true);
  // Page statistics stay out of the character metric.
  assert.equal(partial.index.indexedPages, null);
  assert.equal(partial.index.totalPages, null);
  assert.equal(c.status, "partial");
  assert.equal(c.fullyCovered, false);

  const missingRow = sourceByKey(c, "HCMISS1");
  assert.equal(missingRow.read.status, "ok");
  assert.equal(missingRow.index.status, "unknown");
  assert.equal(missingRow.index.reason, "cache_without_index_record");
  assert.equal(missingRow.coverage, "unknown");
  assert.equal(missingRow.reason, "fulltext_cache_chars_unknown");

  const nullChars = sourceByKey(c, "HCNULL1");
  assert.equal(nullChars.read.status, "ok");
  assert.equal(nullChars.index.status, "unknown");
  assert.equal(nullChars.index.reason, "char_counts_missing");
  assert.equal(nullChars.index.indexedChars, null);
  assert.equal(nullChars.index.totalChars, null);
  assert.equal(nullChars.coverage, "unknown");

  const inconsistent = sourceByKey(c, "HCINCON1");
  assert.equal(inconsistent.index.status, "unknown");
  assert.equal(inconsistent.index.reason, "char_counts_inconsistent");
  assert.equal(inconsistent.index.indexedChars, 40);
  assert.equal(inconsistent.index.totalChars, 10);
  assert.equal(inconsistent.coverage, "unknown");

  const mismatch = sourceByKey(c, "HCMISMT");
  assert.equal(mismatch.read.status, "ok");
  assert.equal(mismatch.read.textLength, htmlMismatchCache.length);
  assert.equal(mismatch.index.status, "unknown");
  assert.equal(mismatch.index.reason, "cache_length_mismatch");
  assert.equal(mismatch.coverage, "unknown");

  const stateConflict = sourceByKey(c, "HCSTAT1");
  assert.equal(stateConflict.read.status, "ok");
  assert.equal(stateConflict.index.status, "unindexed");
  assert.equal(stateConflict.index.reason, "index_state_unindexed");
  assert.equal(stateConflict.coverage, "unknown");
  assert.equal(stateConflict.reason, "fulltext_cache_readable_index_unindexed");

  const noCache = sourceByKey(c, "HCNOCA1");
  assert.equal(noCache.read.status, "unindexed");
  assert.equal(noCache.read.statusReason, "cache_file_missing");
  assert.equal(noCache.coverage, "unindexed");
  assert.equal(noCache.reason, "cache_file_missing");
  assert.equal(noCache.index.status, "unindexed");
  assert.equal(noCache.index.reason, "no_index_record");

  assert.equal(c.index.applicable, 7);
  assert.equal(c.index.complete, 0);
  assert.equal(c.index.partial, 1);
  assert.equal(c.index.unknown, 4);
  assert.equal(c.index.unindexed, 2);
  assert.equal(c.index.fullyIndexed, false);
  assert.equal(c.reasons.includes("chars_partial"), true);
  assert.equal(c.reasons.includes("char_counts_missing"), true);
  assert.equal(c.counts.partial, 1);

  // Equal native character counts keep a cached source covered, and the direct
  // attachment read shares the same character decision.
  const okDirect = await call("get_content", {
    attachmentKey: attHtml.key,
    mode: "complete",
    includeCoverage: true,
  });
  const okSource = okDirect.coverage.sources[0];
  assert.equal(okSource.read.source, "fulltext_cache");
  assert.equal(okSource.index.metric, "chars");
  assert.equal(okSource.index.status, "complete");
  assert.equal(okSource.index.reason, "chars_indexed_fully");
  assert.equal(okSource.index.indexedChars, htmlOkCache.length);
  assert.equal(okSource.index.totalChars, htmlOkCache.length);
  assert.equal(okSource.index.nativeState, "indexed");
  assert.equal(okSource.coverage, "covered");
  assert.equal(okSource.reason, "fulltext_cache_chars_complete");
  assert.equal(okDirect.coverage.fullyCovered, true);

  // Missing statistics interface and a failed statistics query are distinct.
  charsMetadataAvailable = false;
  const queryFailed = await call("get_content", {
    attachmentKey: attHtml.key,
    mode: "complete",
    includeCoverage: true,
  });
  charsMetadataAvailable = true;
  assert.equal(queryFailed.coverage.sources[0].index.status, "unknown");
  assert.equal(
    queryFailed.coverage.sources[0].index.reason,
    "chars_metadata_read_failed",
  );
  assert.equal(queryFailed.coverage.sources[0].coverage, "unknown");
  assert.equal(queryFailed.coverage.sources[0].index.nativeState, "indexed");

  const savedRows = Zotero.DB.rowQueryAsync;
  delete Zotero.DB.rowQueryAsync;
  try {
    const interfaceAbsent = await call("get_content", {
      attachmentKey: attHtml.key,
      mode: "complete",
      includeCoverage: true,
    });
    assert.equal(interfaceAbsent.coverage.sources[0].index.status, "unknown");
    assert.equal(
      interfaceAbsent.coverage.sources[0].index.reason,
      "chars_metadata_unavailable",
    );
  } finally {
    Zotero.DB.rowQueryAsync = savedRows;
  }
});

test("native index state cannot be overridden by equal page counts, and interface absence differs from call failure", async () => {
  indexStates.set(attPdfState7.id, 3);
  const ok = await call("get_content", {
    attachmentKey: attPdfState7.key,
    mode: "complete",
    includeCoverage: true,
  });
  const okSource = ok.coverage.sources[0];
  assert.equal(okSource.read.status, "ok");
  assert.equal(okSource.read.textLength, pdfState7Cache.length);
  assert.equal(okSource.index.applicable, true);
  assert.equal(okSource.index.metric, "pages");
  assert.equal(okSource.index.status, "complete");
  assert.equal(okSource.index.reason, "pages_indexed_fully");
  assert.equal(okSource.index.nativeState, "indexed");
  assert.equal(okSource.index.indexedPages, 7);
  assert.equal(okSource.index.totalPages, 7);
  assert.equal(okSource.index.indexedChars, null);
  assert.equal(okSource.coverage, "covered");
  assert.equal(ok.coverage.fullyCovered, true);
  assert.equal(ok.coverage.index.fullyIndexed, true);

  const states = [
    [1, "unindexed", "index_state_unindexed", "unindexed", "unknown", "fulltext_cache_readable_index_unindexed"],
    [2, "partial", "index_state_partial", "partial", "partial", "pdf_index_partial"],
    [4, "unknown", "index_state_queued", "queued", "unknown", "pdf_index_unknown"],
    [0, "unknown", "index_state_unavailable", "unavailable", "unknown", "pdf_index_unknown"],
  ];
  for (const [state, status, reason, nativeName, coverage, covReason] of states) {
    indexStates.set(attPdfState7.id, state);
    const r = await call("get_content", {
      attachmentKey: attPdfState7.key,
      mode: "complete",
      includeCoverage: true,
    });
    const source = r.coverage.sources[0];
    assert.equal(source.read.status, "ok", nativeName);
    assert.equal(source.read.textLength, pdfState7Cache.length, nativeName);
    assert.equal(source.index.nativeState, nativeName);
    assert.equal(source.index.status, status, nativeName);
    assert.equal(source.index.reason, reason, nativeName);
    // Trustworthy page numbers and the readable text stay reported.
    assert.equal(source.index.indexedPages, 7, nativeName);
    assert.equal(source.index.totalPages, 7, nativeName);
    assert.equal(source.index.pageTextVerified, false, nativeName);
    assert.equal(source.coverage, coverage, nativeName);
    assert.equal(source.reason, covReason, nativeName);
    assert.equal(r.coverage.fullyCovered, false, nativeName);
    assert.equal(r.coverage.index.fullyIndexed, false, nativeName);
    // The index axis never rewrites the legacy read status.
    assert.equal(r.status, "ok", nativeName);
    assert.equal(r.length, pdfState7Cache.length, nativeName);
  }

  indexStates.set(attPdfState7.id, 1);
  const parent = await call("get_content", {
    itemKey: docPdfState7.key,
    mode: "complete",
    includeCoverage: true,
  });
  const parentSource = sourceByKey(parent.coverage, attPdfState7.key);
  assert.equal(parentSource.index.status, "unindexed");
  assert.equal(parent.coverage.status, "unknown");
  assert.equal(parent.coverage.fullyCovered, false);

  indexStates.set(attPdfState7.id, { throw: true });
  const failed = await call("get_content", {
    attachmentKey: attPdfState7.key,
    mode: "complete",
    includeCoverage: true,
  });
  const failedSource = failed.coverage.sources[0];
  assert.equal(failedSource.index.status, "unknown");
  assert.equal(failedSource.index.reason, "index_state_read_failed");
  assert.equal(failedSource.index.nativeState, null);
  assert.equal(failedSource.index.indexedPages, 7);
  assert.equal(failedSource.coverage, "unknown");
  assert.equal(failed.coverage.fullyCovered, false);

  const savedState = Zotero.FullText.getIndexedState;
  delete Zotero.FullText.getIndexedState;
  try {
    const absent = await call("get_content", {
      attachmentKey: attPdfState7.key,
      mode: "complete",
      includeCoverage: true,
    });
    assert.equal(absent.coverage.sources[0].index.status, "unknown");
    assert.equal(
      absent.coverage.sources[0].index.reason,
      "index_state_interface_absent",
    );
    assert.equal(absent.coverage.sources[0].index.indexedPages, 7);
    assert.equal(absent.coverage.sources[0].coverage, "unknown");
  } finally {
    Zotero.FullText.getIndexedState = savedState;
    indexStates.set(attPdfState7.id, 3);
  }
});

test("content target keys must match the resolved object and duplicate source identities are rejected", async () => {
  lookupOverride = { library: 1, key: "OTHER001", item: docNoAbs };
  try {
    const wrongItem = await callError("get_content", {
      itemKey: "OTHER001",
      mode: "complete",
      includeCoverage: true,
    });
    assert.equal(wrongItem.code, -32603);
    assert.match(wrongItem.message, /Invalid content target identity/);
  } finally {
    lookupOverride = null;
  }

  lookupOverride = { library: 1, key: "OTHER002", item: attNoAbsPdf };
  try {
    const wrongAttachment = await callError("get_content", {
      attachmentKey: "OTHER002",
      mode: "complete",
      includeCoverage: true,
    });
    assert.equal(wrongAttachment.code, -32603);
    assert.match(wrongAttachment.message, /Invalid content target identity/);
  } finally {
    lookupOverride = null;
  }

  const duplicate = await callError("get_content", {
    itemKey: docDuplicateSource.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(duplicate.code, -32603);
  assert.match(duplicate.message, /Conflicting content source identity/);
  // The error must not carry any source text.
  assert.equal(duplicate.message.includes("MD content"), false);

  const duplicateAcrossKinds = await callError("get_content", {
    itemKey: docDuplicateMixed.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.match(duplicateAcrossKinds.message, /Conflicting content source identity/);

  // The same conflict is rejected while the duplicated source is excluded by
  // include flags and while it would be skipped by the mode cap.
  const duplicateExcluded = await callError("get_content", {
    itemKey: docDuplicateMixed.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: true, attachments: true, notes: false, abstract: true, webpage: false },
  });
  assert.match(duplicateExcluded.message, /Conflicting content source identity/);
  const duplicateOverflow = await callError("get_content", {
    itemKey: docDupOverflow.key,
    mode: "minimal",
    includeCoverage: true,
  });
  assert.match(duplicateOverflow.message, /Conflicting content source identity/);

  // Legitimate source sets are not misjudged: abstract plus children of one
  // item, and an attachment that is its own only source.
  const legit = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(new Set(legit.coverage.sources.map((s) => s.sourceId)).size, legit.coverage.sources.length);
  const selfAttachment = await call("get_content", {
    itemKey: attStandalone.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(selfAttachment.coverage.sources.length, 1);
  assert.equal(selfAttachment.coverage.sources[0].key, attStandalone.key);

  // Per-source contributions add up to each page's actual returned length,
  // with no duplication or omission across pages.
  const streamOfPage = (r) =>
    [
      r.content.abstract?.status === "ok" ? r.content.abstract.content : "",
      ...(r.content.attachments || []).filter((a) => a.status === "ok").map((a) => a.content),
      ...(r.content.notes || []).filter((n) => n.status === "ok").map((n) => n.content),
      r.content.webpage?.status === "ok" ? r.content.webpage.content : "",
    ].join("");
  const coreOf = (coverage) =>
    coverage.sources.map((source) => {
      const copy = JSON.parse(JSON.stringify(source));
      delete copy.response;
      return copy;
    });
  let offset = 0;
  let stitched = "";
  let pages = 0;
  const totals = new Map();
  while (true) {
    const page = await call("get_content", {
      itemKey: docMix.key,
      mode: "complete",
      includeCoverage: true,
      offset,
      maxLength: 9,
    });
    const attributed = page.coverage.sources.reduce(
      (sum, source) => sum + source.response.returnedLength,
      0,
    );
    assert.equal(attributed, page.coverage.response.returnedLength, "page " + pages);
    assert.equal(attributed, streamOfPage(page).length, "page " + pages);
    for (const source of page.coverage.sources) {
      if (source.response.returnedLength > 0) {
        totals.set(source.sourceId, (totals.get(source.sourceId) || 0) + source.response.returnedLength);
      }
    }
    assert.deepEqual(coreOf(page.coverage), coreOf(legit.coverage), "page " + pages);
    stitched += streamOfPage(page);
    pages++;
    if (!page.coverage.response.hasMore) break;
    offset = page.coverage.response.nextOffset;
    assert.ok(offset > 0);
  }
  assert.equal(pages > 1, true);
  assert.equal(stitched, streamOfPage(legit));
  assert.equal(totals.size, legit.coverage.sources.filter((s) => s.read.status === "ok").length);
  for (const source of legit.coverage.sources) {
    if (source.read.status === "ok") {
      assert.equal(totals.get(source.sourceId), source.read.textLength, source.sourceId);
    }
  }
});

test("active exclusion outranks mode caps, direct targets keep their own include scope, and file versus cache missing states stay distinct", async () => {
  // Default minimal mode: the cap reports the requested-but-skipped sources.
  const capped = await call("get_content", {
    itemKey: docMix.key,
    mode: "minimal",
    includeCoverage: true,
  });
  const cappedPdf = sourceByKey(capped.coverage, "PDFEMPT1");
  assert.equal(cappedPdf.selection, "skipped_limit");
  assert.equal(cappedPdf.selectionReason, "max_attachments_limit");
  assert.equal(cappedPdf.requested, true);
  assert.equal(cappedPdf.coverage, "skipped_limit");
  assert.equal(capped.coverage.counts.skippedLimit, 6);

  // The same position under an active exclusion is not a budget problem.
  const excludedFirst = await call("get_content", {
    itemKey: docMix.key,
    mode: "minimal",
    includeCoverage: true,
    include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: false },
  });
  const excludedPdf = sourceByKey(excludedFirst.coverage, "PDFEMPT1");
  assert.equal(excludedPdf.selection, "excluded");
  assert.equal(excludedPdf.selectionReason, "excluded_by_include_pdf");
  assert.equal(excludedPdf.requested, false);
  assert.equal(excludedPdf.coverage, "excluded");
  // HTML snapshots need the fulltext cache, so include.pdf also excludes them
  // (the legacy read gate), while non-PDF attachments keep include.attachments.
  assert.equal(excludedFirst.coverage.counts.excluded, 12);
  assert.equal(excludedFirst.coverage.counts.skippedLimit, 2);
  assert.equal(
    sourceByKey(excludedFirst.coverage, "HTMLOK01").selectionReason,
    "excluded_by_include_pdf",
  );
  const excludedInBudget = sourceByKey(excludedFirst.coverage, "PDFCPL01");
  assert.equal(excludedInBudget.selectionReason, "excluded_by_include_pdf");
  const skippedText = sourceByKey(excludedFirst.coverage, "MDOK0001");
  assert.equal(skippedText.selection, "skipped_limit");
  assert.equal(skippedText.selectionReason, "max_attachments_limit");
  assert.equal(skippedText.requested, true);

  // A directly addressed note is read even when include.notes is false; only
  // sibling sources obey the include flags.
  const addressedNote = await call("get_content", {
    itemKey: noteStandalone.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false },
  });
  assert.equal(addressedNote.coverage.sources.length, 1);
  const noteSource = addressedNote.coverage.sources[0];
  assert.equal(noteSource.requested, true);
  assert.equal(noteSource.selection, "selected");
  assert.equal(noteSource.selectionReason, "included_note_target");
  assert.equal(noteSource.coverage, "covered");
  assert.equal(addressedNote.coverage.fullyCovered, true);
  const notesOff = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: true, attachments: true, notes: false, abstract: true, webpage: false },
  });
  assert.equal(
    sourceByKey(notesOff.coverage, "NOTEOK01").selectionReason,
    "excluded_by_include_notes",
  );
  const addressedAttachment = await call("get_content", {
    attachmentKey: attPdfState7.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(
    addressedAttachment.coverage.sources[0].selectionReason,
    "included_attachment_target",
  );

  // A missing original file and a missing cache are different states.
  const cacheParent = await call("get_content", {
    itemKey: docCacheMissing.key,
    mode: "complete",
    includeCoverage: true,
  });
  const cacheMissing = sourceByKey(cacheParent.coverage, "EQNOCA1");
  assert.equal(cacheMissing.read.attempted, true);
  assert.equal(cacheMissing.read.status, "unindexed");
  assert.equal(cacheMissing.read.statusReason, "cache_file_missing");
  assert.equal(cacheMissing.read.textLength, 0);
  assert.equal(cacheMissing.coverage, "unindexed");
  assert.equal(cacheMissing.reason, "cache_file_missing");
  assert.equal(cacheMissing.index.status, "complete");
  assert.equal(cacheMissing.index.indexedPages, 7);
  assert.equal(cacheParent.coverage.fullyCovered, false);

  const mixRead = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: true, attachments: true, notes: false, abstract: false, webpage: false },
  });
  const fileMissing = sourceByKey(mixRead.coverage, "PDFMISS1");
  assert.equal(fileMissing.read.status, "missing_file");
  assert.equal(fileMissing.read.statusReason, "file_not_found");
  assert.equal(fileMissing.coverage, "missing_file");
  assert.equal(fileMissing.reason, "file_not_found");
});

test("attachmentSource is a strict optional enum and never adds file reads when omitted", async () => {
  const listed = await server.handleMCPRequest(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  );
  const tool = JSON.parse(listed.body).result.tools.find((t) => t.name === "get_content");
  assert.deepEqual(tool.inputSchema.properties.attachmentSource?.enum, ["cache", "original"]);
  assert.equal(tool.inputSchema.properties.attachmentSource?.default, "cache");

  const before = { ...originalCounters };
  for (const bad of ["true", "orig", "", 1, null, {}, [], true, 0]) {
    for (const args of [
      { itemKey: docOriginal.key, mode: "complete", attachmentSource: bad },
      { attachmentKey: attHtmlCharPartial.key, mode: "complete", attachmentSource: bad },
    ]) {
      const err = await callError("get_content", args);
      assert.equal(err.code, -32603);
      assert.match(err.message, /attachmentSource must be "cache" or "original"/);
    }
  }
  assert.deepEqual(originalCounters, before, "invalid values must not read files");

  const legacy = await call("get_content", { itemKey: docOriginal.key, mode: "complete" });
  const explicitCache = await call("get_content", { itemKey: docOriginal.key, mode: "complete", attachmentSource: "cache" });
  assert.equal(legacy.coverage, undefined);
  assert.deepEqual(normalizeTimestamps(explicitCache), normalizeTimestamps(legacy));
  assert.equal(originalCounters.byteReads, before.byteReads, "omitted or cache mode must not read original files");
  assert.equal(originalCounters.zipOpens, before.zipOpens);

  const attLegacy = await call("get_content", { attachmentKey: DOCXBODY1.key, mode: "complete" });
  const attCache = await call("get_content", { attachmentKey: DOCXBODY1.key, mode: "complete", attachmentSource: "cache" });
  assert.deepEqual(normalizeTimestamps(attCache), normalizeTimestamps(attLegacy));
});

test("original mode reads Markdown, TXT and HTML from the local file and reports format evidence", async () => {
  const result = await call("get_content", {
    itemKey: docOriginal.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  const c = result.coverage;
  assert.equal(c.status, "partial");
  assert.equal(c.fullyCovered, false);

  const md = sourceByKey(c, "MDORIG01");
  assert.equal(md.read.status, "ok");
  assert.equal(md.read.source, "original_file");
  assert.equal(md.index.status, "not_applicable");
  assert.equal(md.coverage, "covered");
  assert.equal(md.reason, "original_markdown_read");
  assert.equal(md.format, "markdown");
  assert.equal(md.formatSource, "mime");
  assert.equal(md.scope, "full_file");
  const mdEntry = (result.content.attachments || []).find((a) => a.attachmentKey === "MDORIG01");
  assert.equal(mdEntry.content, mdShortText);
  assert.equal(mdEntry.extractionMethod, "original_text_reading");
  assert.equal(mdEntry.scope, "full_file");

  const mdLong = sourceByKey(c, "MDLONG01");
  assert.equal(mdLong.read.textLength, mdLongText.length);
  assert.equal(mdLong.coverage, "covered");
  const longEntry = (result.content.attachments || []).find((a) => a.attachmentKey === "MDLONG01");
  assert.equal(longEntry.content, mdLongText);

  const txt = sourceByKey(c, "TXTORIG1");
  assert.equal(txt.format, "text");
  assert.equal(txt.formatSource, "extension");
  assert.equal(txt.lineEndings, "crlf");
  assert.equal(txt.coverage, "covered");
  assert.equal(txt.reason, "original_text_read");
  assert.equal(txt.read.source, "original_file");
  const txtEntry = (result.content.attachments || []).find((a) => a.attachmentKey === "TXTORIG1");
  assert.equal(txtEntry.content, txtCrlfText);

  const bom = sourceByKey(c, "TXTBOM01");
  assert.equal(bom.read.status, "ok");
  assert.equal(bom.coverage, "covered");
  const bomEntry = (result.content.attachments || []).find((a) => a.attachmentKey === "TXTBOM01");
  assert.equal(bomEntry.content, txtUtf16Text);

  const bad = sourceByKey(c, "TXTBAD01");
  assert.equal(bad.read.status, "read_error");
  assert.equal(bad.read.statusReason, "decode_failed");
  assert.equal(bad.coverage, "read_error");
  assert.equal((result.content.attachments || []).find((a) => a.attachmentKey === "TXTBAD01").length, 0);
  assert.equal(sourceByKey(c, "MDORIG01").read.status, "ok", "one failed source must not erase readable ones");

  const html = sourceByKey(c, "HTMLORIG1");
  assert.equal(html.read.status, "ok");
  assert.equal(html.read.source, "html_file");
  assert.equal(html.format, "html");
  assert.equal(html.scope, "full_file");
  assert.equal(html.coverage, "covered");
  assert.equal(html.reason, "html_file_read");
  assert.equal(html.index.metric, "chars");
  assert.equal(html.index.status, "partial");
  assert.equal(html.coverage, "covered", "index counts must not decide original completeness");
  const htmlEntry = (result.content.attachments || []).find((a) => a.attachmentKey === "HTMLORIG1");
  assert.ok(htmlEntry.content.includes("标题一"));
  assert.ok(htmlEntry.content.includes("实体 & <tag> 与段落"));
  assert.ok(htmlEntry.content.includes("单元格A\t单元格B"));
  assert.ok(htmlEntry.content.includes("末尾 TAILMARK"));
  assert.equal(htmlEntry.content.includes("SCRIPTLEAK"), false);
  assert.equal(htmlEntry.content.includes("color:red"), false);
  assert.equal(htmlEntry.content.includes("COMMENTLEAK"), false);
  assert.equal(htmlEntry.content.includes("&amp;"), false, "entities must be decoded");
  assert.equal(htmlEntry.length > htmlCacheText.length, true, "original text must extend beyond the cache prefix");
  assert.equal(htmlEntry.extractionMethod, "original_html_parsing");

  const conflict = sourceByKey(c, "MISMATCH");
  assert.equal(conflict.read.status, "read_error");
  assert.equal(conflict.read.statusReason, "format_mismatch");
  assert.equal(conflict.coverage, "read_error");
  assert.equal(conflict.format, undefined);

  const big = sourceByKey(c, "OSIZE001");
  assert.equal(big.read.status, "read_error");
  assert.equal(big.read.statusReason, "file_too_large");
  assert.equal(big.read.attempted, true);

  const empty = sourceByKey(c, "MDEMPTY1");
  assert.equal(empty.read.status, "empty");
  assert.equal(empty.read.statusReason, "empty_text_file");
  assert.equal(empty.coverage, "empty");

  const probe = sourceByKey(c, "NOEXT001");
  assert.equal(probe.format, "text");
  assert.equal(probe.formatSource, "content_probe");
  assert.equal(probe.read.status, "ok");
  assert.equal(probe.coverage, "covered");

  // Cache mode keeps reading the same snapshot through the fulltext cache.
  const cacheMode = await call("get_content", {
    itemKey: docOriginal.key,
    mode: "complete",
    attachmentSource: "cache",
    includeCoverage: true,
  });
  const cacheHtml = sourceByKey(cacheMode.coverage, "HTMLORIG1");
  assert.equal(cacheHtml.read.source, "fulltext_cache");
  assert.equal(cacheHtml.coverage, "partial");
  assert.equal(cacheHtml.reason, "fulltext_cache_chars_partial");
  assert.equal(cacheHtml.read.textLength, htmlCacheText.length);

  const missing = await call("get_content", {
    itemKey: docOriginal.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
    include: { pdf: true, attachments: true, notes: true, abstract: true, webpage: false },
  });
  assert.equal(missing.coverage.sources.length, c.sources.length);

  // Without the platform decoder the native converter route must decode the
  // same bytes through the declared charset label.
  const savedDecoder = globalThis.TextDecoder;
  delete globalThis.TextDecoder;
  try {
    const fallback = await call("get_content", {
      attachmentKey: TXTBOM01.key,
      mode: "complete",
      attachmentSource: "original",
    });
    assert.equal(fallback.status, "ok");
    assert.equal(fallback.content, txtUtf16Text);
    assert.equal(originalFiles.get(SYN + "txt-utf16.txt").charsets.includes("utf-16le"), true);
    assert.equal(originalCounters.charsetRequests > 0, true);
  } finally {
    globalThis.TextDecoder = savedDecoder;
  }
});

test("original mode extracts the DOCX body in document order and reports uncovered parts", async () => {
  const direct = await call("get_content", {
    attachmentKey: DOCXBODY1.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  const src = direct.coverage.sources[0];
  assert.equal(direct.status, "ok");
  assert.equal(src.read.status, "ok");
  assert.equal(src.read.source, "docx_body");
  assert.equal(src.format, "docx");
  assert.equal(src.scope, "body_only");
  assert.deepEqual(src.uncoveredParts, []);
  assert.equal(src.coverage, "covered");
  assert.equal(src.reason, "docx_body_read");
  assert.equal(src.index.status, "not_applicable");
  assert.equal(direct.content, docxExpectedPlain);
  assert.equal(direct.length, docxExpectedPlain.length);
  assert.equal(direct.extractionMethod, "docx_document_xml");
  assert.ok(direct.content.includes("第一段 para one 两个空格"), "split runs and preserved spaces");
  assert.ok(direct.content.includes("A\tB"));
  assert.ok(direct.content.includes("R1C1\tR1C2\nR2C1\tR2C2"), "table rows and cells in order");
  assert.equal(originalCounters.zipOpens >= 1, true);

  const parts = await call("get_content", {
    attachmentKey: DOCXPARTS1.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  const partsSrc = parts.coverage.sources[0];
  assert.equal(partsSrc.read.status, "ok");
  assert.deepEqual(partsSrc.uncoveredParts, ["headers", "footnotes", "comments", "textboxes"]);
  assert.equal(partsSrc.scope, "body_only");
  assert.equal(partsSrc.coverage, "partial");
  assert.equal(partsSrc.reason, "docx_uncovered_parts");
  assert.equal(parts.coverage.fullyCovered, false);
  assert.ok(parts.content.includes("带部件文档"));
  assert.ok(parts.content.includes("PARTC1"));
  assert.equal(parts.content.includes("TEXTBOXLEAK"), false);

  const cases = [
    [DOCXBAD01, "read_error", "docx_unreadable_zip", "read_error"],
    [DOCXNOD01, "read_error", "docx_missing_body", "read_error"],
    [DOCXENC01, "read_error", "docx_encrypted_container", "read_error"],
    [DOCXDTD1, "read_error", "docx_unsafe_doctype", "read_error"],
    [DOCXBIG1, "read_error", "docx_size_limit", "read_error"],
    [DOCXEMPT1, "empty", "docx_empty_body", "empty"],
  ];
  for (const [att, status, reason, coverage] of cases) {
    const r = await call("get_content", {
      attachmentKey: att.key,
      mode: "complete",
      attachmentSource: "original",
      includeCoverage: true,
    });
    assert.equal(r.status, status, att.key);
    assert.equal(r.statusReason, reason, att.key);
    const s = r.coverage.sources[0];
    assert.equal(s.read.status, status, att.key);
    assert.equal(s.read.statusReason, reason, att.key);
    assert.equal(s.coverage, coverage, att.key);
    assert.equal(r.length, 0, att.key);
  }

  const otherOffice = await call("get_content", {
    attachmentKey: attDocx.key,
    mode: "complete",
    attachmentSource: "original",
  });
  assert.equal(otherOffice.status, "ok");
  assert.equal(otherOffice.source, "docx_body");
  assert.equal(otherOffice.content, docxExpectedPlain);
  const cacheMarking = await call("get_content", {
    attachmentKey: attDocx.key,
    mode: "complete",
    includeCoverage: true,
  });
  assert.equal(cacheMarking.status, "skipped");
  assert.equal(cacheMarking.statusReason, "unsupported_content_type");

  const pptx = await call("get_content", {
    attachmentKey: PPTXUNS1.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  assert.equal(pptx.status, "skipped");
  assert.equal(pptx.statusReason, "other_office_format");
  assert.equal(pptx.coverage.sources[0].coverage, "unsupported");
  assert.equal(pptx.coverage.sources[0].reason, "other_office_format");
  assert.equal(pptx.coverage.sources[0].index.status, "not_applicable");
});

test("original mode keeps gating, identity, isolation and pagination contracts", async () => {
  const pdfOff = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
    include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: false },
  });
  const pdfOffCov = pdfOff.coverage;
  assert.equal(sourceByKey(pdfOffCov, "MDOK0001").coverage, "covered");
  assert.equal(sourceByKey(pdfOffCov, "MDOK0001").read.source, "original_file");
  assert.equal(sourceByKey(pdfOffCov, "HTMLOK01").coverage, "covered");
  assert.equal(sourceByKey(pdfOffCov, "HTMLOK01").read.source, "html_file");
  assert.equal(sourceByKey(pdfOffCov, "PDFCPL01").coverage, "excluded");
  assert.equal(sourceByKey(pdfOffCov, "PDFCPL01").selectionReason, "excluded_by_include_pdf");

  // Cache mode still excludes cached non-PDF text unless include.pdf is on.
  const pdfOffCache = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    includeCoverage: true,
    include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: false },
  });
  assert.equal(sourceByKey(pdfOffCache.coverage, "HTMLOK01").selectionReason, "excluded_by_include_pdf");

  const attOff = await call("get_content", {
    itemKey: docOriginal.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
    include: { pdf: true, attachments: false, notes: false, abstract: false, webpage: false },
  });
  for (const key of ["MDORIG01", "TXTORIG1", "HTMLORIG1", "DOCXBODY1"]) {
    assert.equal(sourceByKey(attOff.coverage, key).coverage, "excluded", key);
    assert.equal(sourceByKey(attOff.coverage, key).selectionReason, "excluded_by_include_attachments", key);
    assert.equal(sourceByKey(attOff.coverage, key).requested, false, key);
  }

  // Original mode reads PDFs from the cache and never parses them.
  const mixed = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  const pdfSrc = sourceByKey(mixed.coverage, "PDFCPL01");
  assert.equal(pdfSrc.read.source, "fulltext_cache");
  assert.equal(pdfSrc.index.status, "complete");

  const dup = await callError("get_content", {
    itemKey: docDuplicateSource.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  assert.equal(dup.code, -32603);
  assert.match(dup.message, /Conflicting content source identity/);
  const wrongKey = await callError("get_content", {
    itemKey: "OTHER001",
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });

  // No double counting when the same snapshot is reachable through the webpage
  // entry and the attachment entry.
  const withWebpage = await call("get_content", {
    itemKey: docMix.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
    include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: true },
  });
  assert.equal(withWebpage.coverage.enumeration.webpage.status, "no_snapshot");
  const htmlMarker = files.get(SYN + "htmlok.html").replace(/<[^>]*>/g, "").trim();
  const stream = [
    ...(withWebpage.content.attachments || []).filter((a) => a.status === "ok").map((a) => a.content),
    withWebpage.content.webpage?.content || "",
  ].join("\n---\n");
  assert.equal(stream.split(htmlMarker).length - 1, 1, "snapshot text must appear exactly once");

  const streamOf = (r) => [
    r.content.abstract?.status === "ok" ? r.content.abstract.content : "",
    ...(r.content.attachments || []).filter((a) => a.status === "ok").map((a) => a.content),
    ...(r.content.notes || []).filter((n) => n.status === "ok").map((n) => n.content),
    r.content.webpage?.status === "ok" ? r.content.webpage.content : "",
  ].join("");
  const full = await call("get_content", {
    itemKey: docOriginal.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
  });
  const scanSeq = await call("get_content", {
    itemKey: docOriginal.key,
    mode: "complete",
    attachmentSource: "original",
    includeCoverage: true,
    maxLength: 1500,
  });
  let offset = 0;
  let stitched = "";
  let pages = 0;
  const totals = new Map();
  const coreOf = (coverage) =>
    coverage.sources.map((source) => {
      const copy = JSON.parse(JSON.stringify(source));
      delete copy.response;
      return copy;
    });
  while (true) {
    const page = await call("get_content", {
      itemKey: docOriginal.key,
      mode: "complete",
      attachmentSource: "original",
      includeCoverage: true,
      offset,
      maxLength: 1500,
    });
    const attributed = page.coverage.sources.reduce((sum, s) => sum + s.response.returnedLength, 0);
    assert.equal(attributed, page.coverage.response.returnedLength, "page " + pages);
    for (const s of page.coverage.sources) {
      if (s.response.returnedLength > 0) {
        totals.set(s.sourceId, (totals.get(s.sourceId) || 0) + s.response.returnedLength);
      }
    }
    assert.deepEqual(coreOf(page.coverage), coreOf(full.coverage), "page " + pages);
    const piece = streamOf(page);
    assert.equal(hasLoneSurrogate(piece), false);
    stitched += piece;
    pages++;
    if (!page.coverage.response.hasMore) break;
    assert.ok(page.coverage.response.nextOffset > offset);
    offset = page.coverage.response.nextOffset;
  }
  assert.equal(pages > 1, true);
  assert.equal(stitched, streamOf(full));
  assert.equal(new Set(full.coverage.sources.map((s) => s.sourceId)).size, full.coverage.sources.length);
  for (const s of full.coverage.sources) {
    if (s.read.status === "ok") {
      assert.equal(totals.get(s.sourceId), s.read.textLength, s.sourceId);
    }
  }
  assert.equal(scanSeq.coverage.sources.length, full.coverage.sources.length);
});

test("original mode hits no download, index, parse or write entry points", () => {
  assert.equal(parseTriggered, 0);
  for (const [name, count] of Object.entries(forbidden)) {
    assert.equal(count, 0, name);
  }
  assert.equal(originalCounters.zipOpens > 0, true, "DOCX packages were opened read-only");
  assert.equal(originalCounters.byteReads > 0, true);
});

test("original reads honour identity, storage boundary, privacy, DOCX structure and strict decoding", async () => {
  const before = originalCounters.byteReads;
  for (const coverage of [true, false]) {
    const okArgs = {attachmentKey: MDORIG01.key, mode: "complete", attachmentSource: "original", includeCoverage: coverage};
    const ok = await call("get_content", okArgs);
    assert.equal(ok.status, "ok", "valid original read " + coverage);
    assert.equal(ok.content, mdShortText);
    assert.equal(JSON.stringify(ok).includes("filePath"), false, "no filePath in the response");
    assert.equal(JSON.stringify(ok).includes(SYN.split("\\").join("\\\\")), false, "no local path in the response");
    const readsBeforeRejects = originalCounters.byteReads;
    lookupOverride = {library: 1, key: "OTHER002", item: MDORIG01};
    const wrongKey = await callError("get_content", {...okArgs, attachmentKey: "OTHER002"});
    assert.equal(wrongKey.code, -32603, "wrong key rejected " + coverage);
    assert.match(wrongKey.message, /Invalid content target identity/);
    lookupOverride = null;
    MDORIG01.deleted = true;
    const deleted = await callError("get_content", okArgs);
    assert.equal(deleted.code, -32603, "deleted target rejected " + coverage);
    assert.match(deleted.message, /Content target is in the trash/);
    MDORIG01.deleted = false;
    assert.equal(originalCounters.byteReads, readsBeforeRejects, "rejected identities must not read bytes " + coverage);
    const parent = await call("get_content", {itemKey: docOriginal.key, mode: "complete", attachmentSource: "original", includeCoverage: coverage, include: {webpage: false, notes: false, pdf: false, attachments: true}});
    assert.equal(JSON.stringify(parent).includes("filePath"), false, "parent response has no filePath " + coverage);
    assert.equal(JSON.stringify(parent).includes(SYN.split("\\").join("\\\\")), false, "parent response has no local path " + coverage);
  }
  assert.equal(originalCounters.byteReads > before, true, "valid original reads do read bytes");

  MDORIG01.attachmentLinkMode = 2;
  MDORIG01.isStoredFileAttachment = () => false;
  MDORIG01.isLinkedFileAttachment = () => true;
  const linked = await call("get_content", {attachmentKey: MDORIG01.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
  assert.equal(linked.status, "skipped");
  assert.equal(linked.statusReason, "original_not_storage_attachment");
  assert.equal(linked.coverage.sources[0].coverage, "unsupported");
  MDORIG01.attachmentLinkMode = 0;
  MDORIG01.isStoredFileAttachment = () => true;
  MDORIG01.isLinkedFileAttachment = () => false;
  const readsBeforeNonRegular = originalCounters.byteReads;
  const savedStat = IOUtils.stat;
  IOUtils.stat = async (p) => ({...await savedStat(p), type: "symlink", isSymlink: true});
  const nonRegular = await call("get_content", {attachmentKey: MDORIG01.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
  IOUtils.stat = savedStat;
  assert.equal(nonRegular.statusReason, "original_not_regular_file");
  assert.equal(originalCounters.byteReads, readsBeforeNonRegular, "a non-regular file is never read");

  const foreign = registerItem(makeAttachment(1031, "FOREIGN01", docOriginal, {contentType: "text/markdown", filename: "foreign.md", filePath: "D:\\elsewhere\\foreign.md"}));
  registerOriginalFile("D:\\elsewhere\\foreign.md", {text: "# elsewhere"});
  const foreignRead = await call("get_content", {attachmentKey: foreign.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
  assert.equal(foreignRead.statusReason, "original_path_outside_storage");
  assert.equal(foreignRead.coverage.sources[0].coverage, "unsupported");

  const entries = zipFixtures.get("D:\\synthetic\\docxbody.docx").entries;
  const wrapXml = (inner) => '<w:document xmlns:w="' + wNs + '"><w:body>' + inner + '</w:body></w:document>';
  const paraXml = (t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>';
  const docxCases = [
    ["sdt", wrapXml(paraXml("A") + '<w:sdt><w:sdtContent>' + paraXml("B") + '</w:sdtContent></w:sdt>' + paraXml("C")), "A\nB\nC", "ok"],
    ["onlySdt", wrapXml('<w:sdt><w:sdtContent>' + paraXml("B") + '</w:sdtContent></w:sdt>'), "B", "ok"],
    ["namespaceScope", wrapXml(paraXml("A") + '<w:p xmlns:w="urn:other"/>' + paraXml("C")), "A\nC", "ok"],
    ["twoRoots", wrapXml(paraXml("A")) + wrapXml(paraXml("B")), null, "read_error"],
    ["noBody", '<w:document xmlns:w="' + wNs + '"/>', null, "read_error"],
    ["badXml", wrapXml(paraXml("A")) + "</w:document>", null, "read_error"],
  ];
  for (const [name, xml, expected, status] of docxCases) {
    entries.set("word/document.xml", xml);
    const r = await call("get_content", {attachmentKey: DOCXBODY1.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
    assert.equal(r.status, status, name);
    if (expected !== null) {
      assert.equal(r.content, expected, name);
      assert.equal(r.coverage.sources[0].coverage, "covered", name);
    } else {
      assert.equal(r.coverage.fullyCovered, false, name);
      assert.ok(["docx_multiple_roots", "docx_missing_body", "docx_invalid_xml"].includes(r.statusReason), name);
    }
  }
  entries.set("word/document.xml", docxBodyPlain);

  const htmlCases = [
    ["htmlPlain", "<p>A&amp;B</p><script>omit</script>", "A&B"],
    ["htmlEscape", "<p>A&amp;lt;B</p>", "A&lt;B"],
    ["htmlCompare", "<p>1 < 2 and 3 > 2</p>", "1 < 2 and 3 > 2"],
    ["htmlAttr", '<div><span title="x > y">A</span>B</div>', "AB"],
    ["htmlHead", "<html><head><title>hidden</title></head><body><p>OK</p></body></html>", "OK"],
  ];
  for (const [name, html, expected] of htmlCases) {
    registerOriginalFile(HTMLORIG1.getFilePath(), {text: html});
    const r = await call("get_content", {attachmentKey: HTMLORIG1.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
    assert.equal(r.content, expected, name);
    assert.equal(r.coverage.sources[0].coverage, "covered", name);
    assert.equal(r.coverage.sources[0].reason, "html_file_read", name);
  }
  registerOriginalFile(HTMLORIG1.getFilePath(), {text: htmlOriginalText});

  registerOriginalFile(TXTORIG1.getFilePath(), {text: "A\uFFFDB"});
  TXTORIG1.attachmentCharset = "utf-8";
  const literal = await call("get_content", {attachmentKey: TXTORIG1.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
  assert.equal(literal.content, "A\uFFFDB", "a literal replacement character in valid UTF-8 stays readable");
  assert.equal(literal.status, "ok");
  TXTORIG1.attachmentCharset = "gbk";
  registerOriginalFile(TXTORIG1.getFilePath(), {bytes: [65, 129]});
  const invalidGbk = await call("get_content", {attachmentKey: TXTORIG1.key, mode: "complete", attachmentSource: "original", includeCoverage: true});
  assert.equal(invalidGbk.status, "read_error");
  assert.equal(invalidGbk.statusReason, "decode_failed");
  assert.equal(invalidGbk.coverage.fullyCovered, false);
  TXTORIG1.attachmentCharset = "utf-8";
  registerOriginalFile(TXTORIG1.getFilePath(), {text: txtCrlfText, bytes: [0xef, 0xbb, 0xbf].concat(utf8Bytes(txtCrlfText))});
  registerOriginalFile(HTMLORIG1.getFilePath(), {text: htmlOriginalText});
});
test("FIX2 webpage entry uses original reader, strict decode, privacy and refuses linked snapshots in every mode", async () => {
  const localPathMarker = JSON.stringify("D:\\synthetic").slice(1, -1);
  const assertPrivate = (value, label) => {
    const raw = JSON.stringify(value);
    assert.equal(raw.includes("filePath"), false, label + " must not expose filePath");
    assert.equal(raw.includes(localPathMarker), false, label + " must not expose local paths");
  };
  const webHtml = "<html><head><title>hidden</title></head><body><p>A&amp;B</p><p>1 < 2 and 3 > 2</p><script>SCRIPTLEAK</script><!-- COMMENTLEAK --></body></html>";
  const webPath = "D:\\synthetic\\web-fix2.html";
  registerOriginalFile(webPath, {text: webHtml});
  let webAtt;
  const docWeb = registerItem({
    id: 5200,
    key: "WEBFIX01",
    libraryID: 1,
    deleted: false,
    itemType: "journalArticle",
    isAttachment: () => false,
    isNote: () => false,
    isAnnotation: () => false,
    isRegularItem: () => true,
    getDisplayTitle: () => "Synthetic Web Fix2",
    getField: (f) => (f === "url" ? "https://example.test/fix2-web" : ""),
    getCreators: () => [],
    getTags: () => [],
    getAttachments: () => [webAtt.id],
    getNotes: () => [],
  });
  webAtt = registerItem(
    makeAttachment(5201, "WEBFA001", docWeb, {
      contentType: "text/html",
      filename: "web-fix2.html",
      filePath: webPath,
    }),
  );
  const onlyWeb = { pdf: false, abstract: false, attachments: false, notes: false, webpage: true };
  const coverageModes = [true, false, undefined];
  const prevText = Zotero.File.getContentsAsync;
  let legacyTextCalls = 0;
  Zotero.File.getContentsAsync = async (...args) => {
    legacyTextCalls++;
    return prevText(...args);
  };
  try {
    for (const cov of coverageModes) {
      const covArgs = cov === undefined ? {} : { includeCoverage: cov };
      const bytesBefore = originalCounters.byteReads;
      const textBefore = legacyTextCalls;
      const json = await call("get_content", {
        itemKey: docWeb.key,
        mode: "complete",
        attachmentSource: "original",
        include: onlyWeb,
        ...covArgs,
      });
      assert.equal(originalCounters.byteReads - bytesBefore, 1, "webpage reads the stored HTML bytes once " + cov);
      assert.equal(legacyTextCalls - textBefore, 0, "webpage never falls back to the legacy text reader " + cov);
      assert.equal(json.content.webpage.status, "ok", "webpage status " + cov);
      assert.equal(json.content.webpage.source, "webpage_snapshot");
      assert.equal(json.content.webpage.type, "webpage_snapshot");
      assert.equal(json.content.webpage.url, "https://example.test/fix2-web");
      assert.equal(json.content.webpage.filename, "web-fix2.html");
      assert.ok(json.content.webpage.content.includes("A&B"));
      assert.ok(json.content.webpage.content.includes("1 < 2 and 3 > 2"));
      assert.equal(json.content.webpage.content.includes("SCRIPTLEAK"), false);
      assert.equal(json.content.webpage.content.includes("COMMENTLEAK"), false);
      assert.equal(json.content.webpage.content.includes("hidden"), false);
      assertPrivate(json, "webpage json " + cov);
      if (cov === true) {
        assert.equal(json.coverage.enumeration.webpage.status, "read");
        const html = sourceByKey(json.coverage, webAtt.key);
        assert.equal(html.selectionReason, "included_webpage_snapshot");
        assert.equal(html.read.status, "ok");
        assert.equal(html.read.source, "webpage_snapshot");
        assert.equal(html.coverage, "covered");
        assert.equal(html.reason, "webpage_snapshot_read");
        assert.equal(html.response.returnedLength, json.content.webpage.content.length);
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(json, "coverage"), false, "no coverage key " + cov);
      }

      const textBytesBefore = originalCounters.byteReads;
      const text = await call("get_content", {
        itemKey: docWeb.key,
        mode: "complete",
        attachmentSource: "original",
        include: onlyWeb,
        format: "text",
        ...covArgs,
      });
      assert.equal(originalCounters.byteReads - textBytesBefore, 1, "webpage text reads once " + cov);
      assert.equal(typeof text, "string");
      assert.ok(text.includes("A&B"));
      assert.ok(text.includes("1 < 2 and 3 > 2"));
      assert.equal(text.includes("SCRIPTLEAK"), false);
      assertPrivate(text, "webpage text " + cov);
      assert.equal((text.match(/A&B/g) || []).length, 1, "webpage appears once in text output " + cov);
    }

    // A genuinely read error (strict decoding) and a missing snapshot stay
    // identical between coverage and non-coverage paths, without path leaks.
    registerOriginalFile(webPath, {bytes: [0xff, 0xff]});
    for (const cov of coverageModes) {
      const covArgs = cov === undefined ? {} : { includeCoverage: cov };
      const bytesBefore = originalCounters.byteReads;
      const bad = await call("get_content", {
        itemKey: docWeb.key,
        mode: "complete",
        attachmentSource: "original",
        include: onlyWeb,
        ...covArgs,
      });
      assert.equal(originalCounters.byteReads - bytesBefore, 1, "invalid HTML bytes read once " + cov);
      assert.equal(bad.content.webpage, undefined, "non-ok webpage is not emitted as content " + cov);
      assert.equal(bad.metadata.sourceStatus.webpage.status, "read_error", "invalid HTML status " + cov);
      assert.equal(bad.metadata.sourceStatus.webpage.statusReason, "decode_failed");
      assertPrivate(bad, "invalid HTML " + cov);
      if (cov === true) {
        const html = sourceByKey(bad.coverage, webAtt.key);
        assert.equal(html.read.status, "read_error");
        assert.equal(html.read.statusReason, "decode_failed");
        assert.equal(html.coverage, "read_error");
        assert.equal(bad.coverage.fullyCovered, false);
      }
    }
    registerOriginalFile(webPath, {text: webHtml});
    const realGetFilePath = webAtt.getFilePath;
    webAtt.getFilePath = () => "D:\\synthetic\\web-fix2-missing.html";
    try {
      for (const cov of coverageModes) {
        const covArgs = cov === undefined ? {} : { includeCoverage: cov };
        const bytesBefore = originalCounters.byteReads;
        const missing = await call("get_content", {
          itemKey: docWeb.key,
          mode: "complete",
          attachmentSource: "original",
          include: onlyWeb,
          ...covArgs,
        });
        assert.equal(originalCounters.byteReads - bytesBefore, 0, "missing snapshot reads no bytes " + cov);
        assert.equal(missing.content.webpage, undefined, "missing snapshot is not emitted as content " + cov);
        assert.equal(missing.metadata.sourceStatus.webpage.status, "missing_file", "missing snapshot " + cov);
        assert.equal(missing.metadata.sourceStatus.webpage.statusReason, "file_not_found");
        assertPrivate(missing, "missing snapshot " + cov);
        if (cov === true) {
          const html = sourceByKey(missing.coverage, webAtt.key);
          assert.equal(html.read.status, "missing_file");
          assert.equal(html.coverage, "missing_file");
          assert.equal(missing.coverage.fullyCovered, false);
        }
      }
    } finally {
      webAtt.getFilePath = realGetFilePath;
    }

    // Linked HTML snapshots are refused before any byte, text, stat or ZIP use,
    // in direct, webpage JSON and webpage text requests.
    const savedLink = webAtt.attachmentLinkMode;
    const savedStored = webAtt.isStoredFileAttachment;
    const savedLinked = webAtt.isLinkedFileAttachment;
    webAtt.attachmentLinkMode = 2;
    webAtt.isStoredFileAttachment = () => false;
    webAtt.isLinkedFileAttachment = () => true;
    try {
      for (const cov of coverageModes) {
        const covArgs = cov === undefined ? {} : { includeCoverage: cov };
        const before = {
          bytes: originalCounters.byteReads,
          stats: originalCounters.stats,
          zips: originalCounters.zipOpens,
          text: legacyTextCalls,
        };
        const direct = await callRaw("get_content", {
          attachmentKey: webAtt.key,
          mode: "complete",
          attachmentSource: "original",
          ...covArgs,
        });
        assert.equal(direct.error, undefined, "direct linked json " + cov);
        const directJson = JSON.parse(direct.result.content[0].text);
        assert.equal(directJson.status, "skipped");
        assert.equal(directJson.statusReason, "original_not_storage_attachment");
        assert.equal(directJson.content, "");
        assertPrivate(directJson, "direct linked json " + cov);
        if (cov === true) {
          assert.equal(directJson.coverage.sources[0].coverage, "unsupported");
          assert.equal(directJson.coverage.fullyCovered, false);
        }
        const directText = await callRaw("get_content", {
          attachmentKey: webAtt.key,
          mode: "complete",
          attachmentSource: "original",
          format: "text",
          ...covArgs,
        });
        assert.equal(directText.error, undefined);
        assert.equal(JSON.parse(directText.result.content[0].text), "");
        assertPrivate(directText, "direct linked text " + cov);

        const webLinked = await call("get_content", {
          itemKey: docWeb.key,
          mode: "complete",
          attachmentSource: "original",
          include: onlyWeb,
          ...covArgs,
        });
        assert.equal(webLinked.content.webpage, undefined, "linked webpage yields no content " + cov);
        assert.equal(webLinked.metadata.sourceStatus.webpage.status, "skipped");
        assert.equal(webLinked.metadata.sourceStatus.webpage.statusReason, "original_not_storage_attachment");
        assertPrivate(webLinked, "web linked json " + cov);
        if (cov === true) {
          assert.equal(webLinked.coverage.enumeration.webpage.status, "read");
          const html = sourceByKey(webLinked.coverage, webAtt.key);
          assert.equal(html.read.status, "skipped");
          assert.equal(html.read.statusReason, "original_not_storage_attachment");
          assert.equal(html.coverage, "unsupported");
          assert.equal(webLinked.coverage.fullyCovered, false);
        }

        const webLinkedText = await call("get_content", {
          itemKey: docWeb.key,
          mode: "complete",
          attachmentSource: "original",
          include: onlyWeb,
          format: "text",
          ...covArgs,
        });
        assert.equal(webLinkedText, "");
        assertPrivate(webLinkedText, "web linked text " + cov);
        assert.equal(originalCounters.byteReads - before.bytes, 0, "linked HTML reads no bytes " + cov);
        assert.equal(originalCounters.stats - before.stats, 0, "linked HTML never stats " + cov);
        assert.equal(originalCounters.zipOpens - before.zips, 0, "linked HTML never opens ZIP " + cov);
        assert.equal(legacyTextCalls - before.text, 0, "linked HTML never uses text fallback " + cov);
      }
    } finally {
      webAtt.attachmentLinkMode = savedLink;
      if (savedStored === undefined) delete webAtt.isStoredFileAttachment;
      else webAtt.isStoredFileAttachment = savedStored;
      if (savedLinked === undefined) delete webAtt.isLinkedFileAttachment;
      else webAtt.isLinkedFileAttachment = savedLinked;
    }

    // Requesting the webpage and the attachment together reads the stored HTML
    // exactly once and keeps it as the attachment source (no duplicate webpage).
    for (const cov of coverageModes) {
      const covArgs = cov === undefined ? {} : { includeCoverage: cov };
      const bytesBefore = originalCounters.byteReads;
      const both = await call("get_content", {
        itemKey: docWeb.key,
        mode: "complete",
        attachmentSource: "original",
        include: { pdf: false, abstract: false, attachments: true, notes: false, webpage: true },
        ...covArgs,
      });
      assert.equal(originalCounters.byteReads - bytesBefore, 1, "attachment+webpage reads once " + cov);
      assert.equal(both.content.attachments.length, 1);
      assert.equal(both.content.attachments[0].status, "ok");
      assert.ok(both.content.attachments[0].content.includes("1 < 2 and 3 > 2"));
      assert.equal(both.content.webpage, undefined, "webpage is not duplicated " + cov);
      assertPrivate(both, "attachment+webpage " + cov);
      if (cov === true) {
        assert.equal(both.coverage.enumeration.webpage.status, "no_snapshot");
        const html = sourceByKey(both.coverage, webAtt.key);
        assert.equal(html.selectionReason, "included_attachment");
        assert.equal(html.coverage, "covered");
      }
    }

    // Pagination applies to webpage text without dropping path privacy.
    const pageOne = await call("get_content", {
      itemKey: docWeb.key,
      mode: "complete",
      attachmentSource: "original",
      include: onlyWeb,
      includeCoverage: true,
      maxLength: 5,
    });
    assert.equal(pageOne.content.webpage.content.length, 5);
    assert.equal(pageOne.content.webpage.hasMore, true);
    assert.equal(pageOne.coverage.response.returnedLength, 5);
    assert.equal(pageOne.coverage.sources.find((s) => s.key === webAtt.key).response.returnedLength, 5);
    assertPrivate(pageOne, "webpage page one");

    // Mode attachment cap still leaves an independent webpage switch working
    // and only reads the HTML snapshot once as the webpage source.
    let capIds;
    const capParent = registerItem({
      id: 5210,
      key: "CAPWEB01",
      libraryID: 1,
      deleted: false,
      itemType: "journalArticle",
      isAttachment: () => false,
      isNote: () => false,
      isAnnotation: () => false,
      isRegularItem: () => true,
      getDisplayTitle: () => "Synthetic Cap Web",
      getField: (f) => (f === "url" ? "https://example.test/fix2-cap" : ""),
      getCreators: () => [],
      getTags: () => [],
      getAttachments: () => capIds,
      getNotes: () => [],
    });
    capIds = [];
    for (let i = 0; i < 5; i++) {
      const att = registerItem(
        makeAttachment(5211 + i, "CAPMD00" + (i + 1), capParent, {
          contentType: "text/markdown",
          filename: "cap" + i + ".md",
          filePath: "D:\\synthetic\\mdok.md",
        }),
      );
      capIds.push(att.id);
    }
    const capHtml = registerItem(
      makeAttachment(5216, "CAPHT001", capParent, {
        contentType: "text/html",
        filename: "web-fix2.html",
        filePath: webPath,
      }),
    );
    capIds.push(capHtml.id);
    for (const cov of coverageModes) {
      const covArgs = cov === undefined ? {} : { includeCoverage: cov };
      const bytesBefore = originalCounters.byteReads;
      const capped = await call("get_content", {
        itemKey: capParent.key,
        mode: "minimal",
        attachmentSource: "original",
        include: { pdf: false, abstract: false, attachments: true, notes: false, webpage: true },
        ...covArgs,
      });
      assert.equal(originalCounters.byteReads - bytesBefore, 6, "five capped markdown plus one webpage " + cov);
      assert.equal(capped.content.attachments.filter((a) => a.status === "ok").length, 5, "attachment cap keeps five markdown " + cov);
      assert.equal(capped.content.attachments.find((a) => a.attachmentKey === capHtml.key).statusReason, "max_attachments_limit");
      assert.equal(capped.content.webpage.status, "ok");
      assert.ok(capped.content.webpage.content.includes("1 < 2 and 3 > 2"));
      assert.equal(JSON.stringify(capped).split("1 < 2 and 3 > 2").length - 1, 1, "capped webpage read once " + cov);
      assertPrivate(capped, "capped webpage " + cov);
      if (cov === true) {
        const html = sourceByKey(capped.coverage, capHtml.key);
        assert.equal(html.selectionReason, "included_webpage_snapshot");
        assert.equal(html.read.source, "webpage_snapshot");
        assert.equal(html.coverage, "covered");
      }
      const bytesBeforeOff = originalCounters.byteReads;
      const cappedOff = await call("get_content", {
        itemKey: capParent.key,
        mode: "minimal",
        attachmentSource: "original",
        include: { pdf: false, abstract: false, attachments: true, notes: false, webpage: false },
        ...covArgs,
      });
      assert.equal(originalCounters.byteReads - bytesBeforeOff, 5, "webpage off reads only five capped markdown " + cov);
      assert.equal(cappedOff.content.webpage, undefined);
      assert.equal(cappedOff.content.attachments.filter((a) => a.status === "ok").length, 5);
      assert.equal(cappedOff.content.attachments.find((a) => a.attachmentKey === capHtml.key).statusReason, "max_attachments_limit");
      if (cov === true) {
        const html = sourceByKey(cappedOff.coverage, capHtml.key);
        assert.equal(html.selection, "skipped_limit");
        assert.equal(html.selectionReason, "max_attachments_limit");
        assert.equal(html.coverage, "skipped_limit");
      }
      assertPrivate(cappedOff, "capped webpage off " + cov);
    }
  } finally {
    Zotero.File.getContentsAsync = prevText;
  }
});

test("FIX2 parent identity validation rejects every invalid child before reads in all coverage modes", async () => {
  const prevText = Zotero.File.getContentsAsync;
  let legacyTextCalls = 0;
  Zotero.File.getContentsAsync = async (...args) => {
    legacyTextCalls++;
    return prevText(...args);
  };
  let noteBodies = 0;
  const makeParent = (id, key, attIds, noteIds, abstract = "") =>
    registerItem({
      id,
      key,
      libraryID: 1,
      deleted: false,
      itemType: "journalArticle",
      isAttachment: () => false,
      isNote: () => false,
      isAnnotation: () => false,
      isRegularItem: () => true,
      getDisplayTitle: () => "Synthetic " + key,
      getField: (f) => (f === "abstractNote" ? abstract : ""),
      getCreators: () => [],
      getTags: () => [],
      getAttachments: () => attIds,
      getNotes: () => noteIds,
    });
  const coverageModes = [true, false, undefined];
  const rejectAll = async (label, baseArgs, expectedMessage, opts = {}) => {
    for (const cov of coverageModes) {
      const args = {
        mode: "complete",
        attachmentSource: "original",
        ...baseArgs,
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      };
      const beforeBytes = originalCounters.byteReads;
      const beforeText = legacyTextCalls;
      const beforeNote = noteBodies;
      const rpc = await callRaw("get_content", args);
      assert.ok(rpc.error, label + " must reject cov=" + cov);
      assert.equal(rpc.error.code, -32603, label + " code cov=" + cov);
      if (expectedMessage) assert.match(rpc.error.message, expectedMessage, label + " cov=" + cov);
      assert.equal(originalCounters.byteReads, beforeBytes, label + " zero byte reads cov=" + cov);
      assert.equal(legacyTextCalls, beforeText, label + " zero text calls cov=" + cov);
      if (opts.zeroNoteReads) {
        assert.equal(noteBodies, beforeNote, label + " zero note body reads cov=" + cov);
      }
      if (opts.rawMarker) {
        assert.equal(JSON.stringify(rpc).includes(opts.rawMarker), false, label + " no partial marker cov=" + cov);
      }
      assert.equal(JSON.stringify(rpc).includes("D:\\synthetic"), false, label + " no path cov=" + cov);
    }
  };
  try {
    // Duplicate attachment key, including when every source is excluded.
    await rejectAll("duplicateKey", { itemKey: docDuplicateSource.key }, /Conflicting content source identity/);
    await rejectAll(
      "duplicateKeyExcluded",
      {
        itemKey: docDuplicateSource.key,
        include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false },
      },
      /Conflicting content source identity/,
    );
    // Note and attachment sharing one key across the parent.
    await rejectAll("noteAttachmentConflict", { itemKey: docDuplicateMixed.key }, /Conflicting content source identity/);

    // Duplicate child ID in the parent listing.
    const dupAttIds = [];
    const pDupAtt = makeParent(5300, "IDDUPP01", dupAttIds, []);
    const dupAtt = registerItem(
      makeAttachment(5301, "IDDUP001", pDupAtt, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
      }),
    );
    dupAttIds.push(dupAtt.id, dupAtt.id);
    await rejectAll("duplicateAttachmentId", { itemKey: pDupAtt.key }, /Invalid attachment relation/);

    const dupNoteIds = [];
    const pDupNoteId = makeParent(5310, "NDUPP001", [], dupNoteIds);
    const dupNoteId = registerItem(makeNote(5311, "NDUP0001", pDupNoteId, "<p>duplicate id note</p>"));
    dupNoteIds.push(dupNoteId.id, dupNoteId.id);
    await rejectAll("duplicateNoteId", { itemKey: pDupNoteId.key }, /Invalid note relation/);

    // Duplicate note key on two different note objects.
    const dupNoteKeyIds = [];
    const pDupNoteKey = makeParent(5320, "DUPNKEY1", [], dupNoteKeyIds);
    const dupNoteA = registerItem(makeNote(5321, "DUPN0001", pDupNoteKey, "<p>dup A</p>"));
    const dupNoteB = registerItem(makeNote(5322, "DUPN0001", pDupNoteKey, "<p>dup B</p>"));
    dupNoteKeyIds.push(dupNoteA.id, dupNoteB.id);
    await rejectAll("duplicateNoteKey", { itemKey: pDupNoteKey.key }, /Conflicting content source identity/);

    // Wrong parent for a note and for an attachment; neither body nor partial
    // abstract may leak and the note body must never be read.
    const otherParent = makeParent(5332, "PARENTN2", [], []);
    const wrongNoteIds = [];
    const wrongNoteParent = makeParent(5330, "PARENTN1", [], wrongNoteIds, "PARTIAL_ABSTRACT_NOTE");
    const wrongNote = registerItem(makeNote(5331, "NOTEWR01", otherParent, "<p>SECRET_NOTE_BODY</p>"));
    wrongNote.getNote = () => {
      noteBodies++;
      return "<p>SECRET_NOTE_BODY</p>";
    };
    wrongNoteIds.push(wrongNote.id);
    await rejectAll(
      "wrongNoteParent",
      { itemKey: wrongNoteParent.key },
      /Invalid note relation/,
      { zeroNoteReads: true, rawMarker: "PARTIAL_ABSTRACT_NOTE" },
    );

    const wrongAttIds = [];
    const wrongAttParent = makeParent(5340, "PARENTA1", wrongAttIds, [], "PARTIAL_ABSTRACT_ATT");
    const otherAttParent = makeParent(5342, "PARENTA2", [], []);
    const wrongAtt = registerItem(
      makeAttachment(5341, "ATTWR001", otherAttParent, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
      }),
    );
    wrongAttIds.push(wrongAtt.id);
    await rejectAll(
      "wrongAttachmentParent",
      { itemKey: wrongAttParent.key },
      /Invalid attachment relation/,
      { rawMarker: "PARTIAL_ABSTRACT_ATT" },
    );
    const textReject = await callRaw("get_content", {
      itemKey: wrongAttParent.key,
      mode: "complete",
      attachmentSource: "original",
      format: "text",
      includeCoverage: true,
    });
    assert.equal(textReject.error?.code, -32603);
    assert.equal(JSON.stringify(textReject).includes("PARTIAL_ABSTRACT_ATT"), false);

    // Cross-library children (attachment and note).
    const crossAttIds = [];
    const pCrossAtt = makeParent(5350, "CROSP001", crossAttIds, []);
    const crossAtt = registerItem(
      makeAttachment(5351, "CROSC001", null, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
        libraryID: 2,
        parentItemID: pCrossAtt.id,
        parentID: pCrossAtt.id,
        parentKey: pCrossAtt.key,
      }),
    );
    crossAttIds.push(crossAtt.id);
    await rejectAll("crossLibraryAttachment", { itemKey: pCrossAtt.key }, /Invalid attachment relation/);

    const crossNoteIds = [];
    const pCrossNote = makeParent(5352, "CROSP002", [], crossNoteIds);
    const crossNote = registerItem(
      makeNote(5353, "CROSC002", null, "<p>cross library note</p>", {
        libraryID: 2,
        parentItemID: pCrossNote.id,
        parentID: pCrossNote.id,
        parentKey: pCrossNote.key,
      }),
    );
    crossNoteIds.push(crossNote.id);
    await rejectAll("crossLibraryNote", { itemKey: pCrossNote.key }, /Invalid note relation/);

    // Deleted child attachment and deleted child note.
    const delAttIds = [];
    const pDelAtt = makeParent(5360, "DELCHP01", delAttIds, []);
    const delAtt = registerItem(
      makeAttachment(5361, "DELCHA01", pDelAtt, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
        deleted: true,
      }),
    );
    delAttIds.push(delAtt.id);
    await rejectAll("deletedChildAttachment", { itemKey: pDelAtt.key }, /Invalid attachment relation/);

    const delNoteIds = [];
    const pDelNote = makeParent(5362, "DELCHQ01", [], delNoteIds);
    const delNote = registerItem(makeNote(5363, "DELCHN01", pDelNote, "<p>deleted note</p>", { deleted: true }));
    delNoteIds.push(delNote.id);
    await rejectAll("deletedChildNote", { itemKey: pDelNote.key }, /Invalid note relation/);

    // Excluded sources are still validated before any other source is read.
    const exclAttIds = [];
    const exclNoteIds = [];
    const pExcluded = makeParent(5370, "EXCLP001", exclAttIds, exclNoteIds);
    const exclGood = registerItem(
      makeAttachment(5371, "EXCLGD01", pExcluded, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
      }),
    );
    const exclBadNote = registerItem(makeNote(5372, "EXCLBD01", otherParent, "<p>bad excluded note</p>"));
    exclAttIds.push(exclGood.id);
    exclNoteIds.push(exclBadNote.id);
    await rejectAll(
      "excludedSourcesStillValidated",
      {
        itemKey: pExcluded.key,
        include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false },
      },
      /Invalid note relation/,
    );

    // Over-limit duplicate attachment identity is rejected before the capped
    // readable attachments are read.
    await rejectAll(
      "overLimitDuplicate",
      { itemKey: docDupOverflow.key, mode: "minimal" },
      /Conflicting content source identity/,
    );

    // Over-limit wrong-parent note is validated too (maxNotes 8, 9th is wrong).
    const overNoteIds = [];
    const pOverNote = makeParent(5380, "OVRNOT01", [], overNoteIds);
    for (let i = 0; i < 8; i++) {
      const okNote = registerItem(
        makeNote(5381 + i, "OVRN" + String(i + 1).padStart(4, "0"), pOverNote, "<p>ok " + i + "</p>"),
      );
      okNote.getNote = () => {
        noteBodies++;
        return "<p>ok</p>";
      };
      overNoteIds.push(okNote.id);
    }
    const overOtherParent = makeParent(5395, "OTHERO01", [], []);
    const overBadNote = registerItem(makeNote(5396, "OVRN0009", overOtherParent, "<p>bad over note</p>"));
    overBadNote.getNote = () => {
      noteBodies++;
      return "<p>bad over note</p>";
    };
    overNoteIds.push(overBadNote.id);
    await rejectAll(
      "overLimitWrongNote",
      {
        itemKey: pOverNote.key,
        mode: "minimal",
        include: { pdf: false, attachments: false, notes: true, abstract: false, webpage: false },
      },
      /Invalid note relation/,
      { zeroNoteReads: true },
    );

    // One readable source and one same-library source whose file fails to
    // decode: the valid content still comes back in every coverage mode.
    const mixIds = [];
    const pMix = makeParent(5420, "MIXFAIL1", mixIds, []);
    const mixGood = registerItem(
      makeAttachment(5421, "MIXGD001", pMix, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
      }),
    );
    const mixBadPath = "D:\\synthetic\\fix2-bad.txt";
    registerOriginalFile(mixBadPath, {bytes: [0x41, 0xff, 0xff]});
    const mixBad = registerItem(
      makeAttachment(5422, "MIXBD001", pMix, {
        contentType: "text/plain",
        filename: "fix2-bad.txt",
        filePath: mixBadPath,
      }),
    );
    mixIds.push(mixGood.id, mixBad.id);
    const mixInclude = { pdf: false, attachments: true, notes: false, abstract: false, webpage: false };
    for (const cov of coverageModes) {
      const bytesBefore = originalCounters.byteReads;
      const mixed = await call("get_content", {
        itemKey: pMix.key,
        mode: "complete",
        attachmentSource: "original",
        include: mixInclude,
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      assert.equal(originalCounters.byteReads - bytesBefore, 2, "both files attempted " + cov);
      assert.equal(mixed.content.attachments.length, 2, "both entries returned " + cov);
      const good = mixed.content.attachments.find((a) => a.attachmentKey === mixGood.key);
      const bad = mixed.content.attachments.find((a) => a.attachmentKey === mixBad.key);
      assert.equal(good.status, "ok");
      assert.equal(good.content, mdShortText);
      assert.equal(bad.status, "read_error");
      assert.equal(bad.statusReason, "decode_failed");
      assert.equal(bad.content, "");
      assert.equal(JSON.stringify(mixed).includes("D:\\synthetic"), false, "no path in mixed response " + cov);
      if (cov === true) {
        assert.equal(mixed.coverage.status, "partial");
        assert.equal(mixed.coverage.fullyCovered, false);
        assert.equal(sourceByKey(mixed.coverage, mixGood.key).coverage, "covered");
        assert.equal(sourceByKey(mixed.coverage, mixBad.key).coverage, "read_error");
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(mixed, "coverage"), false);
      }
    }
  } finally {
    Zotero.File.getContentsAsync = prevText;
  }
});

test("FIX2 active exclusion skips non-PDF files, keeps PDF cache reads, switches and original pagination consistent", async () => {
  const coverageModes = [true, false, undefined];
  const prevText = Zotero.File.getContentsAsync;
  let legacyTextCalls = 0;
  Zotero.File.getContentsAsync = async (...args) => {
    legacyTextCalls++;
    return prevText(...args);
  };
  const makeParent = (id, key, attIds, opts = {}) =>
    registerItem({
      id,
      key,
      libraryID: 1,
      deleted: false,
      itemType: "journalArticle",
      isAttachment: () => false,
      isNote: () => false,
      isAnnotation: () => false,
      isRegularItem: () => true,
      getDisplayTitle: () => "Synthetic " + key,
      getField: (f) =>
        f === "abstractNote" ? opts.abstract || "" : f === "url" ? opts.url || "" : "",
      getCreators: () => [],
      getTags: () => [],
      getAttachments: () => attIds,
      getNotes: () => [],
    });
  const streamOf = (r) =>
    (r.content.attachments || [])
      .filter((a) => a.status === "ok")
      .map((a) => a.content)
      .join("");
  const assertNoPath = (value, label) => {
    const raw = JSON.stringify(value);
    assert.equal(raw.includes("filePath"), false, label + " filePath");
    assert.equal(raw.includes(JSON.stringify("D:\\synthetic").slice(1, -1)), false, label + " path");
  };
  try {
    // excludeFiles: no non-PDF source may be read or returned in any mode.
    for (const cov of coverageModes) {
      const beforeBytes = originalCounters.byteReads;
      const beforeText = legacyTextCalls;
      const excluded = await call("get_content", {
        itemKey: docOriginal.key,
        mode: "complete",
        attachmentSource: "original",
        include: { pdf: true, attachments: false, notes: false, abstract: false, webpage: false },
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      assert.equal(originalCounters.byteReads - beforeBytes, 0, "excludeFiles reads no non-PDF bytes " + cov);
      assert.equal(legacyTextCalls - beforeText, 0, "excludeFiles uses no text fallback " + cov);
      assert.equal(excluded.content.attachments, undefined, "excludeFiles returns no attachment content " + cov);
      assert.equal((excluded.content.attachments || []).filter((a) => a.status === "ok").length, 0);
      const raw = JSON.stringify(excluded);
      for (const marker of ["标题 Heading", "第一行 CRLF", "标题一", "第一段 para one", "原文摘要"]) {
        assert.equal(raw.includes(marker), false, "excludeFiles must not leak " + marker + " cov=" + cov);
      }
      assertNoPath(excluded, "excludeFiles " + cov);
      if (cov === true) {
        const attSources = excluded.coverage.sources.filter((s) => s.kind === "attachment");
        assert.equal(attSources.length, 19);
        for (const s of attSources) {
          assert.equal(s.coverage, "excluded", s.key);
          assert.equal(s.requested, false, s.key);
          assert.equal(s.selected, false, s.key);
          assert.equal(s.read.attempted, false, s.key);
          assert.equal(s.selectionReason, "excluded_by_include_attachments", s.key);
        }
        assert.equal(sourceByKey(excluded.coverage, docOriginal.key).coverage, "excluded");
        assert.equal(excluded.coverage.fullyCovered, false);
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(excluded, "coverage"), false);
      }
    }

    // attachments=false + pdf=true keeps reading PDF caches while skipping
    // every non-PDF original file.
    for (const cov of coverageModes) {
      const beforeBytes = originalCounters.byteReads;
      const beforeText = legacyTextCalls;
      const pdfOnly = await call("get_content", {
        itemKey: docMix.key,
        mode: "complete",
        attachmentSource: "original",
        include: { pdf: true, attachments: false, notes: false, abstract: false, webpage: false },
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      assert.equal(originalCounters.byteReads - beforeBytes, 0, "PDF cache path reads no original bytes " + cov);
      assert.equal(legacyTextCalls - beforeText, 0, "PDF cache path uses no text fallback " + cov);
      const pdfEntry = (pdfOnly.content.attachments || []).find((a) => a.attachmentKey === "PDFCPL01");
      assert.equal(pdfEntry.status, "ok");
      assert.ok(pdfEntry.content.includes("PDF complete text"));
      assert.equal((pdfOnly.content.attachments || []).some((a) => a.attachmentKey === "MDOK0001"), false);
      assert.equal((pdfOnly.content.attachments || []).some((a) => a.attachmentKey === "HTMLOK01"), false);
      const rawPdf = JSON.stringify(pdfOnly);
      assert.equal(rawPdf.includes("MD content"), false, "non-PDF markdown not leaked " + cov);
      assert.equal(rawPdf.includes("HTML content"), false, "non-PDF HTML not leaked " + cov);
      if (cov === true) {
        assert.equal(sourceByKey(pdfOnly.coverage, "PDFCPL01").coverage, "covered");
        assert.equal(sourceByKey(pdfOnly.coverage, "PDFCPL01").read.source, "fulltext_cache");
        for (const key of ["MDOK0001", "HTMLOK01", "BINUNS01"]) {
          const s = sourceByKey(pdfOnly.coverage, key);
          assert.equal(s.coverage, "excluded", key);
          assert.equal(s.selectionReason, "excluded_by_include_attachments", key);
          assert.equal(s.read.attempted, false, key);
        }
        assert.equal(sourceByKey(pdfOnly.coverage, "NOTEOK01").coverage, "excluded");
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(pdfOnly, "coverage"), false);
      }
    }

    // Reverse: pdf=false + attachments=true still reads all four original formats.
    let reverseBytes = null;
    let reverseContent = null;
    for (const cov of coverageModes) {
      const beforeBytes = originalCounters.byteReads;
      const reverse = await call("get_content", {
        itemKey: docOriginal.key,
        mode: "complete",
        attachmentSource: "original",
        include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: false },
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      const delta = originalCounters.byteReads - beforeBytes;
      assert.equal(delta > 0, true, "reverse mode reads original files " + cov);
      if (reverseBytes === null) reverseBytes = delta;
      else assert.equal(delta, reverseBytes, "same byte work in every coverage mode " + cov);
      const atts = reverse.content.attachments || [];
      const byKey = (key) => atts.find((a) => a.attachmentKey === key);
      assert.equal(byKey("MDORIG01").content, mdShortText, "markdown " + cov);
      assert.equal(byKey("TXTORIG1").content, txtCrlfText, "txt " + cov);
      assert.ok(byKey("HTMLORIG1").content.includes("标题一"), "html " + cov);
      assert.equal(byKey("DOCXBODY1").content, docxExpectedPlain, "docx " + cov);
      assert.equal(byKey("MDORIG01").source, "original_file");
      assert.equal(byKey("HTMLORIG1").source, "html_file");
      assert.equal(byKey("DOCXBODY1").source, "docx_body");
      assertNoPath(reverse, "reverse " + cov);
      if (cov === true) {
        for (const key of ["MDORIG01", "TXTORIG1", "HTMLORIG1", "DOCXBODY1"]) {
          assert.equal(sourceByKey(reverse.coverage, key).read.status, "ok", key);
          assert.equal(sourceByKey(reverse.coverage, key).selectionReason, "included_attachment", key);
          assert.equal(sourceByKey(reverse.coverage, key).response.returnedLength, byKey(key).content.length, key);
        }
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(reverse, "coverage"), false);
      }
      const normalized = normalizeTimestamps({ content: reverse.content, metadata: reverse.metadata });
      if (reverseContent === null) reverseContent = JSON.stringify(normalized);
      else assert.equal(JSON.stringify(normalized), reverseContent, "content identical across coverage modes " + cov);
    }

    // Independent webpage switch and attachment switch on one HTML snapshot.
    const switchIds = [];
    const pSwitch = makeParent(5430, "SWITCH01", switchIds, { url: "https://example.test/switch" });
    const switchHtmlPath = "D:\\synthetic\\htmlok.html";
    const switchAtt = registerItem(
      makeAttachment(5431, "SWITCHH1", pSwitch, {
        contentType: "text/html",
        filename: "htmlok.html",
        filePath: switchHtmlPath,
      }),
    );
    switchIds.push(switchAtt.id);
    const scenarios = [
      { label: "webOnly", include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: true }, bytes: 1, webpage: true, attachment: false },
      { label: "webOff", include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false }, bytes: 0, webpage: false, attachment: false },
      { label: "bothOn", include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: true }, bytes: 1, webpage: false, attachment: true },
      { label: "attOnly", include: { pdf: false, attachments: true, notes: false, abstract: false, webpage: false }, bytes: 1, webpage: false, attachment: true },
    ];
    for (const cov of coverageModes) {
      for (const sc of scenarios) {
        const beforeBytes = originalCounters.byteReads;
        const r = await call("get_content", {
          itemKey: pSwitch.key,
          mode: "complete",
          attachmentSource: "original",
          include: sc.include,
          ...(cov === undefined ? {} : { includeCoverage: cov }),
        });
        assert.equal(originalCounters.byteReads - beforeBytes, sc.bytes, sc.label + " byte count " + cov);
        assert.equal(Boolean(r.content.webpage), sc.webpage, sc.label + " webpage presence " + cov);
        assert.equal(Boolean(r.content.attachments), sc.attachment, sc.label + " attachment presence " + cov);
        if (sc.webpage) {
          assert.equal(r.content.webpage.status, "ok");
          assert.equal(r.content.webpage.content, "HTML content 🧪");
        }
        if (sc.attachment) {
          assert.equal(r.content.attachments.length, 1);
          assert.equal(r.content.attachments[0].status, "ok");
          assert.equal(r.content.attachments[0].content, "HTML content 🧪");
        }
        assertNoPath(r, sc.label + " " + cov);
        if (cov === true) {
          const s = sourceByKey(r.coverage, switchAtt.key);
          if (sc.label === "webOnly") {
            assert.equal(s.selectionReason, "included_webpage_snapshot");
            assert.equal(s.coverage, "covered");
            assert.equal(s.read.source, "webpage_snapshot");
          } else if (sc.label === "webOff") {
            assert.equal(s.coverage, "excluded");
            assert.equal(s.selectionReason, "excluded_by_include_attachments");
            assert.equal(s.read.attempted, false);
            assert.equal(r.coverage.enumeration.webpage.status, "not_requested");
          } else {
            assert.equal(s.selectionReason, "included_attachment");
            assert.equal(s.read.source, "html_file");
            assert.equal(s.coverage, "covered");
            if (sc.label === "bothOn") {
              assert.equal(r.coverage.enumeration.webpage.status, "no_snapshot");
            }
          }
        } else {
          assert.equal(Object.prototype.hasOwnProperty.call(r, "coverage"), false);
        }
      }
    }

    // Direct attachment target ignores sibling include switches.
    for (const cov of coverageModes) {
      const beforeBytes = originalCounters.byteReads;
      const direct = await call("get_content", {
        attachmentKey: MDORIG01.key,
        mode: "complete",
        attachmentSource: "original",
        include: { pdf: false, attachments: false, notes: false, abstract: false, webpage: false },
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      assert.equal(originalCounters.byteReads - beforeBytes, 1, "direct target reads once " + cov);
      assert.equal(direct.status, "ok");
      assert.equal(direct.content, mdShortText);
      assertNoPath(direct, "direct " + cov);
      if (cov === true) {
        assert.equal(direct.coverage.sources[0].selectionReason, "included_attachment_target");
        assert.equal(direct.coverage.sources[0].caller, undefined);
        assert.equal(direct.coverage.sources[0].access, "attachmentKey");
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(direct, "coverage"), false);
      }
    }

    // Pagination crosses source boundaries deterministically in all modes and
    // coverage attributes every returned unit to its source.
    const pageIds = [];
    const pPage = makeParent(5440, "PAGEFIX1", pageIds);
    const pageA = registerItem(
      makeAttachment(5441, "PGFA0001", pPage, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
      }),
    );
    const pageB = registerItem(
      makeAttachment(5442, "PGFB0001", pPage, {
        contentType: "text/markdown",
        filename: "md-short.md",
        filePath: "D:\\synthetic\\md-short.md",
      }),
    );
    pageIds.push(pageA.id, pageB.id);
    const expectedStream = mdShortText + mdShortText;
    const pageInclude = { pdf: false, attachments: true, notes: false, abstract: false, webpage: false };
    const fullNoCoverage = await call("get_content", {
      itemKey: pPage.key,
      mode: "complete",
      attachmentSource: "original",
      include: pageInclude,
    });
    assert.equal(streamOf(fullNoCoverage), expectedStream);
    for (const cov of coverageModes) {
      let offset = 0;
      let stitched = "";
      let pages = 0;
      const totals = new Map();
      const ranges = [];
      while (true) {
        const page = await call("get_content", {
          itemKey: pPage.key,
          mode: "complete",
          attachmentSource: "original",
          include: pageInclude,
          offset,
          maxLength: 30,
          ...(cov === undefined ? {} : { includeCoverage: cov }),
        });
        const piece = streamOf(page);
        assert.equal(page.metadata.returnedLength, piece.length, "returned length " + cov + " p" + pages);
        assert.equal(page.metadata.offset, offset);
        stitched += piece;
        ranges.push(piece.length);
        if (cov === true) {
          assert.equal(page.coverage.response.returnedLength, piece.length, "coverage returned " + pages);
          const attributed = page.coverage.sources.reduce((sum, s) => sum + s.response.returnedLength, 0);
          assert.equal(attributed, page.coverage.response.returnedLength, "attribution " + pages);
          assert.equal(new Set(page.coverage.sources.map((s) => s.sourceId)).size, page.coverage.sources.length);
          for (const s of page.coverage.sources) {
            if (s.response.returnedLength > 0) {
              totals.set(s.sourceId, (totals.get(s.sourceId) || 0) + s.response.returnedLength);
            }
          }
        } else {
          assert.equal(Object.prototype.hasOwnProperty.call(page, "coverage"), false);
        }
        pages++;
        if (!page.metadata.hasMore) {
          assert.equal(page.metadata.nextOffset, undefined);
          break;
        }
        assert.ok(page.metadata.nextOffset > offset);
        offset = page.metadata.nextOffset;
        assert.ok(pages < 100, "pagination guard");
      }
      assert.ok(pages > 1, "pagination splits original sources " + cov);
      assert.equal(stitched, expectedStream, "stitched content " + cov);
      assertNoPath({ ranges, stitched }, "pagination " + cov);
      if (cov === true) {
        const finalPage = await call("get_content", {
          itemKey: pPage.key,
          mode: "complete",
          attachmentSource: "original",
          include: pageInclude,
          includeCoverage: true,
        });
        assert.equal(totals.get("attachment:1:PGFA0001"), mdShortText.length);
        assert.equal(totals.get("attachment:1:PGFB0001"), mdShortText.length);
        assert.equal(sourceByKey(finalPage.coverage, "PGFA0001").read.textLength, mdShortText.length);
        assert.equal(sourceByKey(finalPage.coverage, "PGFB0001").read.textLength, mdShortText.length);
      }
    }
  } finally {
    Zotero.File.getContentsAsync = prevText;
  }
});

test("FIX2 storage boundary conservatively refuses unknown types, linked directories/roots and unconfirmed ownership while missing paths stay missing", async () => {
  const boundaryPath = "D:\\synthetic\\boundary-fix2.md";
  const boundaryText = "Boundary content 🧪\n";
  registerOriginalFile(boundaryPath, {text: boundaryText});
  const boundaryAtt = registerItem(
    makeAttachment(5500, "BOUND001", null, {
      contentType: "text/markdown",
      filename: "boundary-fix2.md",
      filePath: boundaryPath,
    }),
  );
  const noPathAtt = registerItem(
    makeAttachment(5501, "NOPATH01", null, {
      contentType: "text/markdown",
      filename: "no-path.md",
    }),
  );
  const emptyPathAtt = registerItem(
    makeAttachment(5502, "EMPTYPT1", null, {
      contentType: "text/markdown",
      filename: "empty-path.md",
      filePath: "",
    }),
  );
  const localPathMarker = JSON.stringify("D:\\synthetic").slice(1, -1);
  const coverageModes = [true, false, undefined];
  const prevText = Zotero.File.getContentsAsync;
  let legacyTextCalls = 0;
  Zotero.File.getContentsAsync = async (...args) => {
    legacyTextCalls++;
    return prevText(...args);
  };
  const savedGetStorageDirectory = Zotero.Attachments.getStorageDirectory;
  const savedStat = IOUtils.stat;
  const assertReject = async (label, expectedStatus, expectedReason) => {
    for (const cov of coverageModes) {
      const beforeBytes = originalCounters.byteReads;
      const beforeText = legacyTextCalls;
      const r = await call("get_content", {
        attachmentKey: boundaryAtt.key,
        mode: "complete",
        attachmentSource: "original",
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      assert.equal(originalCounters.byteReads - beforeBytes, 0, label + " reads no bytes cov=" + cov);
      assert.equal(legacyTextCalls - beforeText, 0, label + " uses no text fallback cov=" + cov);
      assert.equal(r.status, expectedStatus, label + " status cov=" + cov);
      assert.equal(r.statusReason, expectedReason, label + " reason cov=" + cov);
      assert.equal(r.content, "", label + " no body cov=" + cov);
      assert.equal(r.length, 0, label + " zero length cov=" + cov);
      const raw = JSON.stringify(r);
      assert.equal(raw.includes("filePath"), false, label + " no filePath cov=" + cov);
      assert.equal(raw.includes(localPathMarker), false, label + " no local path cov=" + cov);
      assert.equal(raw.includes("Boundary content"), false, label + " no content leak cov=" + cov);
      if (cov === true) {
        const s = r.coverage.sources[0];
        assert.equal(s.read.status, expectedStatus, label + " coverage status " + cov);
        assert.equal(s.read.statusReason, expectedReason, label + " coverage reason " + cov);
        assert.equal(s.read.attempted, expectedStatus !== "skipped");
        assert.equal(
          s.coverage,
          expectedStatus === "skipped" ? "unsupported" : "missing_file",
          label + " coverage cov=" + cov,
        );
        assert.equal(r.coverage.fullyCovered, false, label + " not fully covered cov=" + cov);
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(r, "coverage"), false);
      }
    }
  };
  const restoreStorage = () => {
    Zotero.Attachments.getStorageDirectory = savedGetStorageDirectory;
  };
  try {
    // Baseline: the real stored fixture is readable in every mode.
    for (const cov of coverageModes) {
      const beforeBytes = originalCounters.byteReads;
      const ok = await call("get_content", {
        attachmentKey: boundaryAtt.key,
        mode: "complete",
        attachmentSource: "original",
        ...(cov === undefined ? {} : { includeCoverage: cov }),
      });
      assert.equal(originalCounters.byteReads - beforeBytes, 1);
      assert.equal(ok.status, "ok");
      assert.equal(ok.content, boundaryText);
      assert.equal(JSON.stringify(ok).includes("filePath"), false);
      if (cov === true) {
        assert.equal(ok.coverage.fullyCovered, true);
        assert.equal(ok.coverage.sources[0].coverage, "covered");
      }
    }

    // File stat type missing, symlink flag, or another non-regular type.
    IOUtils.stat = async (p) => {
      if (p === boundaryPath) {
        const info = await savedStat(p);
        return { size: info.size };
      }
      return savedStat(p);
    };
    await assertReject("missingFileType", "skipped", "original_not_regular_file");
    IOUtils.stat = async (p) => {
      if (p === boundaryPath) {
        const info = await savedStat(p);
        return { ...info, isSymlink: true };
      }
      return savedStat(p);
    };
    await assertReject("fileSymlinkFlag", "skipped", "original_not_regular_file");
    IOUtils.stat = async (p) => {
      if (p === boundaryPath) {
        const info = await savedStat(p);
        return { ...info, type: "other" };
      }
      return savedStat(p);
    };
    await assertReject("fileOtherType", "skipped", "original_not_regular_file");
    IOUtils.stat = savedStat;

    // Directory type anomalies: storage directory and storage root.
    const dirPatches = [
      ["dirRegular", async (p) => (p === "D:\\synthetic" ? { size: 0, type: "regular" } : savedStat(p))],
      ["dirSymlinkType", async (p) => (p === "D:\\synthetic" ? { size: 0, type: "symlink", isSymlink: true } : savedStat(p))],
      ["dirLinkFlag", async (p) => (p === "D:\\synthetic" ? { size: 0, type: "directory", isSymlink: true } : savedStat(p))],
      ["dirMissingType", async (p) => (p === "D:\\synthetic" ? { size: 0 } : savedStat(p))],
      ["dirStatThrows", async (p) => {
        if (p === "D:\\synthetic") throw new Error("directory stat failed");
        return savedStat(p);
      }],
      ["rootSymlinkType", async (p) => (p === "D:\\" ? { size: 0, type: "symlink", isSymlink: true } : savedStat(p))],
      ["rootRegular", async (p) => (p === "D:\\" ? { size: 0, type: "regular" } : savedStat(p))],
      ["rootStatThrows", async (p) => {
        if (p === "D:\\") throw new Error("root stat failed");
        return savedStat(p);
      }],
    ];
    for (const [label, patch] of dirPatches) {
      IOUtils.stat = patch;
      await assertReject(label, "skipped", "original_path_outside_storage");
    }
    IOUtils.stat = savedStat;

    // Native directory/root predicates: links, non-directories, missing
    // predicates and missing parent all refuse conservatively, while the native
    // isSymlink predicate is actually consulted for a linked directory.
    let nativeChecks = 0;
    const parentMock = (overrides = {}) => ({
      path: "D:\\",
      isDirectory: () => true,
      isSymlink: () => false,
      ...overrides,
    });
    const dirMock = (overrides = {}) => ({
      path: "D:\\synthetic",
      isDirectory: () => true,
      isSymlink: () => false,
      parent: parentMock(),
      ...overrides,
    });
    Zotero.Attachments.getStorageDirectory = () => ({
      path: "D:\\synthetic",
      isSymlink: () => {
        nativeChecks++;
        return true;
      },
    });
    await assertReject("nativeDirSymlink", "skipped", "original_path_outside_storage");
    assert.ok(nativeChecks > 0, "native isSymlink predicate must be consulted");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => dirMock({ isDirectory: () => false });
    await assertReject("nativeDirNotDirectory", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => dirMock({ parent: null });
    await assertReject("nativeParentMissing", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => ({
      path: "D:\\synthetic",
      isDirectory: () => true,
      parent: parentMock(),
    });
    await assertReject("nativePredicateMissing", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => dirMock({ parent: parentMock({ isSymlink: () => true }) });
    await assertReject("nativeRootSymlink", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => dirMock({ parent: parentMock({ isDirectory: () => false }) });
    await assertReject("nativeRootNotDirectory", "skipped", "original_path_outside_storage");
    restoreStorage();

    // Unconfirmed ownership: missing/throwing native directory or a different
    // storage directory path.
    Zotero.Attachments.getStorageDirectory = () => null;
    await assertReject("nativeDirectoryNull", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => {
      throw new Error("cannot resolve D:\\synthetic\\boundary-fix2.md");
    };
    await assertReject("nativeDirectoryThrows", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () =>
      dirMock({ path: "D:\\otherroot", parent: { path: "D:\\", isDirectory: () => true, isSymlink: () => false } });
    await assertReject("foreignStorageDir", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () =>
      dirMock({ path: "D:\\synthetic-extra", parent: { path: "D:\\", isDirectory: () => true, isSymlink: () => false } });
    await assertReject("prefixLookalikeDir", "skipped", "original_path_outside_storage");
    restoreStorage();
    Zotero.Attachments.getStorageDirectory = () => dirMock({ path: "" });
    await assertReject("emptyStorageDir", "skipped", "original_path_outside_storage");
    restoreStorage();

    // No path is an ordinary missing original, not a boundary refusal.
    for (const att of [noPathAtt, emptyPathAtt]) {
      for (const cov of coverageModes) {
        const beforeBytes = originalCounters.byteReads;
        const r = await call("get_content", {
          attachmentKey: att.key,
          mode: "complete",
          attachmentSource: "original",
          ...(cov === undefined ? {} : { includeCoverage: cov }),
        });
        assert.equal(originalCounters.byteReads - beforeBytes, 0);
        assert.equal(r.status, "missing_file");
        assert.equal(r.statusReason, "no_file_path");
        assert.equal(r.content, "");
        assert.equal(JSON.stringify(r).includes("filePath"), false);
        if (cov === true) {
          assert.equal(r.coverage.sources[0].read.status, "missing_file");
          assert.equal(r.coverage.sources[0].read.statusReason, "no_file_path");
          assert.equal(r.coverage.sources[0].coverage, "missing_file");
          assert.equal(r.coverage.fullyCovered, false);
        }
      }
    }

    // After restoring the mocks the same stored file is still readable.
    IOUtils.stat = savedStat;
    restoreStorage();
    const after = await call("get_content", {
      attachmentKey: boundaryAtt.key,
      mode: "complete",
      attachmentSource: "original",
      includeCoverage: true,
    });
    assert.equal(after.status, "ok");
    assert.equal(after.coverage.fullyCovered, true);
  } finally {
    IOUtils.stat = savedStat;
    restoreStorage();
    Zotero.File.getContentsAsync = prevText;
  }
});

test("coverage path never calls parsing, indexing, download or write entry points", () => {
  assert.equal(parseTriggered, 0);
  for (const [name, count] of Object.entries(forbidden)) {
    assert.equal(count, 0, name);
  }
});
